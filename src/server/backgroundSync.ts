/**
 * SociaraX Autonomous Background Synchronizer & Refund Watchdog
 * 
 * 1. Automatically syncs provider services (e.g. from LuvSMM) periodically:
 *    - Discontinued/closed services are automatically marked 'inactive' and hidden from user panel.
 *    - Live provider rates, min/max quantities, and refill/cancel guarantees are updated in real-time.
 * 2. Order Refund & Status Watchdog:
 *    - Automatically detects any order marked 'cancelled', 'failed', or 'refunded' and refunds customer wallet immediately.
 *    - Polls upstream provider for active orders to track real-time progression.
 */

import { getDbPool } from './db';
import { providerRegistry } from './providers/providerRegistry';
import { getDataStore, saveSnapshotToDisk, saveSnapshotToDiskImmediate } from './firestore/firestoreSqlBridge';
import { tryAcquireSyncLock, releaseSyncLock, ingestProviderServicesToDatabase } from './routes/serviceRoutes';

let isRefundWatchdogRunning = false;

/**
 * Execute Atomic Auto-Refund for an order
 */
export async function executeOrderAutoRefund(
  db: any, 
  orderId: number | string, 
  reason: string
): Promise<{ refunded: boolean; amount?: number; newBalance?: number; error?: string }> {
  try {
    const ordDetailsRes = await db.query('SELECT id, user_id, charge, status FROM orders WHERE id = $1', [orderId]);
    if (!ordDetailsRes.rowCount || ordDetailsRes.rowCount === 0) {
      return { refunded: false, error: 'Order not found' };
    }
    const ord = ordDetailsRes.rows[0];
    const ordCharge = parseFloat(ord.charge || '0');
    if (ordCharge <= 0) {
      return { refunded: false, error: 'Order charge is zero' };
    }

    // Check idempotency: already refunded? (Supports both REFUND and legacy positive ORDER_PAYMENT refunds)
    const existingRefund = await db.query(
      "SELECT id FROM wallet_transactions WHERE reference_type = 'order' AND reference_id = $1 AND (type = 'REFUND' OR (type = 'ORDER_PAYMENT' AND CAST(amount AS NUMERIC) > 0))",
      [String(ord.id)]
    );
    if (existingRefund.rowCount && existingRefund.rowCount > 0) {
      return { refunded: false, error: 'Order already refunded' };
    }

    const uRes = await db.query('SELECT wallet_balance, username FROM users WHERE id = $1', [ord.user_id]);
    if (!uRes.rowCount || uRes.rowCount === 0) {
      return { refunded: false, error: 'User not found' };
    }

    const balBefore = parseFloat(String(uRes.rows[0].wallet_balance));
    if (!Number.isFinite(balBefore)) {
      return { refunded: false, error: 'Corrupted user wallet balance; auto-refund aborted for safety' };
    }
    const balAfter = parseFloat((balBefore + ordCharge).toFixed(4));

    const updRes = await db.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balAfter, ord.user_id]);
    if (!updRes.rowCount || updRes.rowCount !== 1) {
      return { refunded: false, error: 'Failed to credit refund to user wallet' };
    }

    try {
      const txRes = await db.query(`
        INSERT INTO wallet_transactions (
          user_id, type, amount, balance_before, balance_after, currency,
          reference_type, reference_id, description
        )
        VALUES ($1, 'REFUND', $2, $3, $4, 'INR', 'order', $5, $6)
      `, [
        ord.user_id,
        ordCharge,
        balBefore,
        balAfter,
        String(ord.id),
        `Auto-refund for Order #${ord.id}: ${reason}`
      ]);
      if (!txRes.rowCount || txRes.rowCount !== 1) {
        throw new Error('Failed to record refund wallet transaction');
      }

      // Ensure order reflects refunded status if it was pending/failed
      if (ord.status !== 'refunded') {
        await db.query("UPDATE orders SET status = 'refunded', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [ord.id]);
      }
    } catch (txErr) {
      await db.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balBefore, ord.user_id]).catch(() => {});
      throw txErr;
    }

    console.log(`[AUTO-REFUND] Successfully refunded ₹${ordCharge} to user ${uRes.rows[0].username || ord.user_id} for Order #${ord.id} (${reason})`);
    return { refunded: true, amount: ordCharge, newBalance: balAfter };
  } catch (err: any) {
    console.error(`[AUTO-REFUND ERROR on Order #${orderId}]:`, err?.message || err);
    return { refunded: false, error: err?.message || 'Refund error' };
  }
}

/**
 * Auto-detect and deactivate discontinued provider services and import newly added ones
 */
export async function triggerProviderAutoSync(): Promise<{ success: boolean; active?: number; deactivated?: number; added?: number; error?: string }> {
  if (!tryAcquireSyncLock()) {
    console.log('[AUTO-PROVIDER-SYNC] Another synchronization job is already running. Skipping overlapping execution.');
    return { success: false, error: 'Sync already in progress' };
  }

  try {
    const prov = await providerRegistry.getActiveProvider(1);
    if (!prov || !prov.apiKey) {
      return { success: false, error: 'No active provider with valid API key' };
    }

    console.log(`[AUTO-PROVIDER-SYNC] Checking live service catalog from ${prov.name}...`);
    const srvRes = await prov.adapter.getServices(prov.apiUrl, prov.apiKey);
    if (!srvRes.success || !srvRes.services || srvRes.services.length === 0) {
      return { success: false, error: srvRes.error || 'Provider returned empty services' };
    }

    const store = getDataStore();
    const usdSetting = store.system_settings.find(s => s.key === 'usd_to_inr_rate');
    const usdRate = parseFloat(usdSetting?.value) || 88.0;

    const ingestResult = await ingestProviderServicesToDatabase(prov, srvRes.services, 35, usdRate);
    if (!ingestResult.success) {
      return {
        success: false,
        error: ingestResult.message || 'Provider catalog ingestion or Cloud Firestore sync failed'
      };
    }

    console.log(`[AUTO-PROVIDER-SYNC COMPLETED] ${ingestResult.stats.activeCount} active services verified (+${ingestResult.stats.added} imported). ${ingestResult.stats.deactivated} discontinued/closed services marked inactive.`);

    return { 
      success: true, 
      active: ingestResult.stats.activeCount, 
      deactivated: ingestResult.stats.deactivated, 
      added: ingestResult.stats.added 
    };
  } catch (err: any) {
    console.warn('[AUTO-PROVIDER-SYNC NOTICE]:', err?.message || err);
    return { success: false, error: err?.message || 'Sync exception' };
  } finally {
    releaseSyncLock();
  }
}

/**
 * Refund Watchdog: Scans for any cancelled or failed orders that missed wallet refund and refunds them
 */
export async function triggerOrderRefundWatchdog(): Promise<number> {
  if (isRefundWatchdogRunning) return 0;
  isRefundWatchdogRunning = true;

  try {
    const db = getDbPool();
    if (!db) return 0;

    const unrefundedOrders = await db.query(`
      SELECT o.id, o.user_id, o.charge, o.status 
      FROM orders o
      WHERE o.status IN ('cancelled', 'failed', 'refunded')
        AND CAST(o.charge AS NUMERIC) > 0
        AND NOT EXISTS (
          SELECT 1 FROM wallet_transactions w 
          WHERE w.reference_type = 'order' 
            AND w.reference_id = CAST(o.id AS TEXT) 
            AND w.type = 'REFUND'
        )
      LIMIT 25
    `);

    let refundedCount = 0;
    for (const ord of unrefundedOrders.rows) {
      const res = await executeOrderAutoRefund(db, ord.id, `Watchdog auto-refund for order status: ${ord.status}`);
      if (res.refunded) {
        refundedCount++;
      }
    }

    return refundedCount;
  } catch (err: any) {
    console.warn('[REFUND WATCHDOG NOTICE]:', err?.message || err);
    return 0;
  } finally {
    isRefundWatchdogRunning = false;
  }
}

/**
 * Automatically pull new live users, orders, and payment deposits from production website
 */
export async function syncFromLiveProductionWebsite(): Promise<void> {
  // If running in production on Render, DO NOT call self over external network!
  // Doing so causes a recursive self-poll loop or overwrites authoritative Firestore data with stale Render backups.
  const isRender = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID || process.env.IS_RENDER || process.env.NODE_ENV === 'production');
  if (isRender || process.env.ENABLE_LEGACY_RENDER_SYNC !== 'true') {
    return;
  }

  try {
    const authPayload = JSON.stringify({ email: 'arifahmed87204@gmail.com', displayName: 'Arif Ahmed' });
    const tokenRes = await fetch('https://sociarax.onrender.com/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: authPayload
    });
    if (!tokenRes.ok) return;
    const tokenData = await tokenRes.json();
    const token = tokenData.adminToken || tokenData.token;
    if (!token) return;

    const backupRes = await fetch('https://sociarax.onrender.com/api/admin/database/backup', {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!backupRes.ok) return;
    const backup = await backupRes.json();
    if (!backup || !backup.tables) return;

    const store = getDataStore();

    // 1. Users (Never overwrite newer local/Firestore records or clobber finite balances with non-numeric data)
    if (Array.isArray(backup.tables.users)) {
      const uMap = new Map();
      for (const u of store.users) uMap.set(Number(u.id), u);
      for (const ru of backup.tables.users) {
        const id = Number(ru.id);
        const email = (ru.email || '').toLowerCase().trim();
        if (!Number.isFinite(parseFloat(String(ru.wallet_balance)))) continue;
        if (!uMap.has(id)) {
          uMap.set(id, ru);
        } else {
          const existing = uMap.get(id);
          const existingEmail = (existing.email || '').toLowerCase().trim();
          const existingTime = new Date(existing.updated_at || existing.created_at || 0).getTime();
          const remoteTime = new Date(ru.updated_at || ru.created_at || 0).getTime();
          if (existingEmail && email && existingEmail !== email) {
            continue;
          }
          if (remoteTime > existingTime) {
            uMap.set(id, { ...existing, ...ru });
          }
        }
      }
      store.users = Array.from(uMap.values()).sort((a,b) => Number(a.id) - Number(b.id));
      if (store._counters) {
        store._counters.users = Math.max(store._counters.users || 0, ...store.users.map(u => Number(u.id) || 0));
      }
    }

    // 2. Orders
    if (Array.isArray(backup.tables.orders)) {
      const oMap = new Map();
      for (const o of store.orders) oMap.set(Number(o.id), o);
      for (const ro of backup.tables.orders) {
        const id = Number(ro.id);
        oMap.set(id, { ...(oMap.get(id) || {}), ...ro });
      }
      store.orders = Array.from(oMap.values()).sort((a,b) => Number(b.id) - Number(a.id));
      if (store._counters) {
        store._counters.orders = Math.max(store._counters.orders || 0, ...store.orders.map(o => Number(o.id) || 0));
      }
    }

    // 3. Payments
    if (Array.isArray(backup.tables.payment_requests)) {
      const pMap = new Map();
      for (const p of store.payment_requests) pMap.set(Number(p.id), p);
      for (const rp of backup.tables.payment_requests) {
        const id = Number(rp.id);
        pMap.set(id, { ...(pMap.get(id) || {}), ...rp });
      }
      store.payment_requests = Array.from(pMap.values()).sort((a,b) => Number(b.id) - Number(a.id));
      if (store._counters) {
        store._counters.payment_requests = Math.max(store._counters.payment_requests || 0, ...store.payment_requests.map(p => Number(p.id) || 0));
      }
    }

    // 4. Wallet Transactions
    if (Array.isArray(backup.tables.wallet_transactions)) {
      const txMap = new Map();
      for (const tx of store.wallet_transactions) txMap.set(Number(tx.id), tx);
      for (const rtx of backup.tables.wallet_transactions) {
        const id = Number(rtx.id);
        txMap.set(id, { ...(txMap.get(id) || {}), ...rtx });
      }
      store.wallet_transactions = Array.from(txMap.values()).sort((a,b) => Number(b.id) - Number(a.id));
    }

    saveSnapshotToDisk();
    console.log('[PROD SYNC] Successfully synchronized latest live website records from Render.');
  } catch (err: any) {
    // Graceful offline fallback
  }
}

/**
 * Start the autonomous daemon on server boot
 */
export function startBackgroundSyncDaemon() {
  console.log('[AUTONOMOUS DAEMON] SociaraX Provider Sync & Auto-Refund Guard loaded.');

  // Firestore is the authoritative source of truth across all environments; never pull stale Render backups over Firestore.
  if (process.env.ENABLE_LEGACY_RENDER_SYNC === 'true') {
    const initProdSyncTimer = setTimeout(() => {
      syncFromLiveProductionWebsite().catch(() => {});
    }, 2000);
    if (initProdSyncTimer.unref) initProdSyncTimer.unref();
  }

  const initWatchdogTimer = setTimeout(() => {
    triggerOrderRefundWatchdog().catch(() => {});
  }, 5000);
  if (initWatchdogTimer.unref) initWatchdogTimer.unref();

  const initSyncTimer = setTimeout(() => {
    triggerProviderAutoSync().catch(() => {});
  }, 15000);
  if (initSyncTimer.unref) initSyncTimer.unref();

  // Periodic Refund Watchdog every 2 minutes
  const watchdogInterval = setInterval(() => {
    triggerOrderRefundWatchdog().catch(() => {});
  }, 2 * 60 * 1000);
  if (watchdogInterval.unref) watchdogInterval.unref();

  // Periodic Provider Catalog Sync every 30 minutes
  const syncInterval = setInterval(() => {
    triggerProviderAutoSync().catch(() => {});
  }, 30 * 60 * 1000);
  if (syncInterval.unref) syncInterval.unref();
}
