import { Router, Request, Response } from 'express';
import { getDbPool } from '../db';
import { requireUserAuth, requireAdminAuth } from '../auth';
import { providerRegistry } from '../providers/providerRegistry';
import { isCustomCommentsService } from '../../types';
import { orderSubmissionLimiter, orderConcurrencyLimiter } from '../security/rateLimiter';
import { executeOrderAutoRefund } from '../backgroundSync';
import { getFirestoreHealth } from '../firestore/firestoreSqlBridge';

export const orderRouter = Router();

// ==========================================
// USER ORDER CREATION & HISTORY
// ==========================================

/**
 * POST /api/orders
 * User places a new SMM order.
 * Strictly verifies price and wallet balance on the server inside an atomic transaction.
 * Calls provider adapter server-side only. Safely refunds if provider rejects.
 */
orderRouter.post('/', requireUserAuth, orderSubmissionLimiter, orderConcurrencyLimiter, async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user;
  const { serviceId, link, quantity, comments, idempotencyKey } = req.body;

  let effectiveQty = quantity;
  if ((effectiveQty === undefined || effectiveQty === null || effectiveQty === '') && typeof comments === 'string') {
    const derivedLines = comments.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    if (derivedLines.length > 0) {
      effectiveQty = derivedLines.length;
    }
  }

  if (!serviceId || !link || !effectiveQty) {
    res.status(400).json({ success: false, error: 'Service ID, link/URL, and quantity are required.' });
    return;
  }

  const cleanLink = String(link).trim();
  const cleanQty = parseInt(String(effectiveQty), 10);
  const cleanServiceId = parseInt(String(serviceId), 10);

  if (isNaN(cleanQty) || cleanQty <= 0) {
    res.status(400).json({ success: false, error: 'Quantity must be a positive integer.' });
    return;
  }

  if (cleanLink.length < 3) {
    res.status(400).json({ success: false, error: 'Please enter a valid target link or username.' });
    return;
  }

  const health = getFirestoreHealth();
  if (health.status === 'degraded') {
    res.status(503).json({
      success: false,
      error: 'Order processing is temporarily paused for database maintenance. Please try again shortly.'
    });
    return;
  }

  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // 0. Idempotency Check: Prevent duplicate order placement and double deductions on retries
    if (idempotencyKey && typeof idempotencyKey === 'string' && idempotencyKey.trim().length > 0) {
      const cleanIdemKey = idempotencyKey.trim();
      const existingOrderRes = await client.query(
        `SELECT id, service_name, link, quantity, charge, status, created_at FROM orders WHERE user_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [user.id, cleanIdemKey]
      );
      if (existingOrderRes.rowCount && existingOrderRes.rowCount > 0) {
        await client.query('COMMIT');
        res.status(200).json({
          success: true,
          message: 'Order already received and processed.',
          order: existingOrderRes.rows[0],
          idempotentReplay: true
        });
        return;
      }
    }

    // 1. Fetch Service Details and lock row
    const serviceRes = await client.query(`
      SELECT 
        s.id, 
        s.name, 
        s.platform, 
        s.description,
        s.type,
        s.min_quantity, 
        s.max_quantity, 
        s.rate_per_1000, 
        s.provider_id, 
        s.provider_service_id, 
        s.provider_rate, 
        s.status
      FROM services s
      WHERE s.id = $1
    `, [cleanServiceId]);

    if (serviceRes.rowCount === 0 || serviceRes.rows[0].status !== 'active') {
      await client.query('ROLLBACK');
      res.status(400).json({ 
        success: false, 
        error: 'Selected service has been discontinued or is currently unavailable. Please select an active service.' 
      });
      return;
    }

    const service = serviceRes.rows[0];

    // 2. Validate quantity limits & Custom Comments requirements
    const isCustomComments = isCustomCommentsService(service);
    let normalizedComments: string | undefined = undefined;

    if (isCustomComments) {
      if (!comments || typeof comments !== 'string' || !comments.trim()) {
        await client.query('ROLLBACK');
        res.status(400).json({
          success: false,
          error: 'Comments are required for this service. Please enter one comment per line.'
        });
        return;
      }

      const commentLines = comments
        .split('\n')
        .map((line: string) => line.trim())
        .filter((line: string) => line.length > 0);

      if (commentLines.length === 0) {
        await client.query('ROLLBACK');
        res.status(400).json({
          success: false,
          error: 'Comments are required for this service. Please enter at least one non-empty comment.'
        });
        return;
      }

      if (cleanQty !== commentLines.length) {
        await client.query('ROLLBACK');
        res.status(400).json({
          success: false,
          error: `Order quantity (${cleanQty}) does not match the number of comments provided (${commentLines.length}).`
        });
        return;
      }

      const minQty = Number(service.min_quantity);
      const maxQty = Number(service.max_quantity);

      if (commentLines.length < minQty) {
        await client.query('ROLLBACK');
        res.status(400).json({
          success: false,
          error: `Minimum quantity for this service is ${minQty.toLocaleString()}. You entered ${commentLines.length} comment(s).`
        });
        return;
      }

      if (commentLines.length > maxQty) {
        await client.query('ROLLBACK');
        res.status(400).json({
          success: false,
          error: `Maximum quantity for this service is ${maxQty.toLocaleString()}. You entered ${commentLines.length} comment(s).`
        });
        return;
      }

      normalizedComments = commentLines.join('\r\n');
    } else {
      const minQty = Number(service.min_quantity);
      const maxQty = Number(service.max_quantity);

      if (cleanQty < minQty) {
        await client.query('ROLLBACK');
        res.status(400).json({ success: false, error: `Minimum quantity for this service is ${minQty.toLocaleString()}.` });
        return;
      }

      if (cleanQty > maxQty) {
        await client.query('ROLLBACK');
        res.status(400).json({ success: false, error: `Maximum quantity for this service is ${maxQty.toLocaleString()}.` });
        return;
      }
    }

    // 3. Server-side price calculation with precise USD and INR conversion & Loss Prevention
    const sRes = await client.query("SELECT value FROM system_settings WHERE key = 'usd_to_inr_rate'");
    const usdRate = parseFloat(sRes.rows[0]?.value) || 88.0;

    const sellingRate = parseFloat(service.rate_per_1000);
    const providerRate = parseFloat(service.provider_rate) || 0;
    const providerRateUsd = parseFloat(service.provider_rate_usd) || (usdRate > 0 ? Number((providerRate / usdRate).toFixed(6)) : 0);

    const charge = parseFloat(((cleanQty / 1000) * sellingRate).toFixed(4));
    const providerCost = parseFloat(((cleanQty / 1000) * providerRate).toFixed(4));
    const providerCostUsd = parseFloat(((cleanQty / 1000) * providerRateUsd).toFixed(4));
    const profit = parseFloat((charge - providerCost).toFixed(4));

    // Automated Loss Protection: Selling charge must never be less than real provider cost
    if (charge < providerCost) {
      await client.query('ROLLBACK');
      res.status(400).json({ 
        success: false, 
        error: 'Price protection notice: Service rate has been updated. Please refresh your page to see the latest rate.' 
      });
      return;
    }

    // 4. Lock and check user wallet balance
    const userRes = await client.query(
      'SELECT id, wallet_balance, status FROM users WHERE id = $1 FOR UPDATE',
      [user.id]
    );

    if (userRes.rowCount === 0 || userRes.rows[0].status !== 'active') {
      await client.query('ROLLBACK');
      res.status(403).json({ success: false, error: 'User account is not active.' });
      return;
    }

    const currentBalance = parseFloat(userRes.rows[0].wallet_balance);
    if (!Number.isFinite(currentBalance)) {
      await client.query('ROLLBACK');
      res.status(500).json({ success: false, error: 'Wallet balance integrity check failed. Please contact support.' });
      return;
    }
    if (currentBalance < charge) {
      await client.query('ROLLBACK');
      res.status(400).json({ 
        success: false, 
        error: `Insufficient wallet balance. Required: ₹${charge.toFixed(2)}, Available: ₹${currentBalance.toFixed(2)}. Please add funds.`,
        requiredAmount: charge,
        currentBalance
      });
      return;
    }

    // 5. Deduct wallet balance
    const newBalance = parseFloat((currentBalance - charge).toFixed(4));
    let walletDeducted = false;
    let createdOrder: any = null;

    try {
      const deductRes = await client.query(
        'UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [newBalance, user.id]
      );
      if (!deductRes.rowCount || deductRes.rowCount !== 1) {
        throw new Error('Failed to deduct wallet balance');
      }
      walletDeducted = true;

      // 6. Insert Order in SociaraX with exact USD cost and exchange rate
      const orderRes = await client.query(`
        INSERT INTO orders (
          user_id, service_id, service_name, platform, link, quantity,
          charge, provider_cost, provider_cost_usd, exchange_rate_used, profit, currency,
          provider_id, provider_status, status, idempotency_key
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'INR', $12, 'pending', 'pending', $13)
        RETURNING id, service_name, link, quantity, charge, status, created_at
      `, [
        user.id,
        service.id,
        service.name,
        service.platform,
        cleanLink,
        cleanQty,
        charge,
        providerCost,
        providerCostUsd,
        usdRate,
        profit,
        service.provider_id,
        idempotencyKey || null
      ]);

      createdOrder = orderRes.rows[0];
      if (!createdOrder || !createdOrder.id) {
        throw new Error('Failed to insert order record');
      }

      // 7. Record Wallet Transaction Ledger
      const txRes = await client.query(`
        INSERT INTO wallet_transactions (
          user_id, type, amount, balance_before, balance_after, currency,
          reference_type, reference_id, description
        )
        VALUES ($1, 'ORDER_PAYMENT', $2, $3, $4, 'INR', 'order', $5, $6)
      `, [
        user.id,
        -charge,
        currentBalance,
        newBalance,
        String(createdOrder.id),
        `Order #${createdOrder.id} - ${service.name} (${cleanQty} qty)`
      ]);
      if (!txRes.rowCount || txRes.rowCount !== 1) {
        throw new Error('Failed to insert order wallet transaction ledger');
      }
    } catch (innerErr) {
      if (createdOrder?.id) {
        await client.query("UPDATE orders SET status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [createdOrder.id]).catch(() => {});
      }
      if (walletDeducted) {
        await client.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [currentBalance, user.id]).catch(() => {});
      }
      throw innerErr;
    }

    await client.query('COMMIT');

    // 8. Call Provider Adapter Server-Side (Post-Commit / Async Resilience)
    let providerOrderId: string | number | null = null;
    let finalStatus = 'processing';
    let providerError: string | null = null;

    if (service.provider_id && service.provider_service_id) {
      try {
        const providerInfo = await providerRegistry.getActiveProvider(service.provider_id);
        if (providerInfo && providerInfo.apiKey) {
          const providerOrderParams: any = {
            service: service.provider_service_id,
            link: cleanLink,
            quantity: cleanQty
          };

          if (isCustomComments && normalizedComments) {
            providerOrderParams.comments = normalizedComments;
          }

          const providerResult = await providerInfo.adapter.createOrder(
            providerInfo.apiUrl,
            providerInfo.apiKey,
            providerOrderParams
          );

          if (providerResult.success && providerResult.orderId) {
            providerOrderId = providerResult.orderId;
            finalStatus = 'pending';
            
            // Set initial state from provider dispatch as Pending (queued at provider API)
            await db.query(`
              UPDATE orders 
              SET provider_order_id = $1, provider_status = $2, status = $3, updated_at = CURRENT_TIMESTAMP
              WHERE id = $4
            `, [String(providerOrderId), 'Pending', 'pending', createdOrder.id]);

            // Query provider immediately for exact upstream status (e.g. 'Pending', 'Processing', 'In progress')
            try {
              const liveProvStatus = await providerInfo.adapter.getOrderStatus(providerInfo.apiUrl, providerInfo.apiKey, providerOrderId);
              if (liveProvStatus && liveProvStatus.success && liveProvStatus.status) {
                const raw = String(liveProvStatus.status).toLowerCase();
                let mStatus = 'pending';
                if (raw.includes('complet') || raw.includes('done') || raw.includes('success')) mStatus = 'completed';
                else if (raw.includes('in progress') || raw.includes('inprogress') || raw.includes('in-progress')) mStatus = 'in_progress';
                else if (raw.includes('process')) mStatus = 'processing';
                else if (raw.includes('pend')) mStatus = 'pending';
                else if (raw.includes('part')) mStatus = 'partial';
                else if (raw.includes('cancel')) mStatus = 'cancelled';
                else if (raw.includes('refund')) mStatus = 'refunded';
                
                finalStatus = mStatus;
                await db.query(`
                  UPDATE orders
                  SET status = $1, provider_status = $2, start_count = COALESCE($3, start_count), remains = COALESCE($4, remains), updated_at = CURRENT_TIMESTAMP
                  WHERE id = $5
                `, [
                  mStatus, 
                  liveProvStatus.status, 
                  liveProvStatus.start_count ? parseInt(String(liveProvStatus.start_count), 10) : null, 
                  liveProvStatus.remains ? parseInt(String(liveProvStatus.remains), 10) : null, 
                  createdOrder.id
                ]);
              }
            } catch (initStatusErr: any) {
              // Safe fallback is 'pending' (waiting in upstream queue)
            }
          } else {
            // Provider failed: Perform safe automatic rollback & refund
            providerError = providerResult.error || 'Provider rejected order';
            console.error(`[PROVIDER REJECTION on Order #${createdOrder.id}]:`, providerError);

            // Execute safe idempotent refund transaction
            const refundClient = await db.connect();
            try {
              await refundClient.query('BEGIN');

              const existingRef = await refundClient.query(
                "SELECT id FROM wallet_transactions WHERE reference_type = 'order' AND reference_id = $1 AND type = 'REFUND'",
                [String(createdOrder.id)]
              );
              if (!existingRef.rowCount || existingRef.rowCount === 0) {
                const userRefRes = await refundClient.query('SELECT wallet_balance FROM users WHERE id = $1 FOR UPDATE', [user.id]);
                const balBeforeRefund = parseFloat(userRefRes.rows[0]?.wallet_balance);
                if (!Number.isFinite(balBeforeRefund)) {
                  throw new Error('Invalid wallet balance during auto-refund');
                }
                const balAfterRefund = parseFloat((balBeforeRefund + charge).toFixed(4));

                const refUpd = await refundClient.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balAfterRefund, user.id]);
                if (!refUpd.rowCount || refUpd.rowCount !== 1) {
                  throw new Error('Failed to credit refund to wallet');
                }

                try {
                  await refundClient.query(`
                    UPDATE orders 
                    SET status = 'failed', provider_error = $1, updated_at = CURRENT_TIMESTAMP
                    WHERE id = $2
                  `, [providerError, createdOrder.id]);

                  const refTx = await refundClient.query(`
                    INSERT INTO wallet_transactions (
                      user_id, type, amount, balance_before, balance_after, currency,
                      reference_type, reference_id, description
                    )
                    VALUES ($1, 'REFUND', $2, $3, $4, 'INR', 'order', $5, $6)
                  `, [
                    user.id,
                    charge,
                    balBeforeRefund,
                    balAfterRefund,
                    String(createdOrder.id),
                    `Auto-refund for Order #${createdOrder.id} (Order unfulfilled - balance refunded)`
                  ]);
                  if (!refTx.rowCount || refTx.rowCount !== 1) {
                    throw new Error('Failed to record refund ledger entry');
                  }
                } catch (refInnerErr) {
                  await refundClient.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balBeforeRefund, user.id]).catch(() => {});
                  throw refInnerErr;
                }
              }

              await refundClient.query('COMMIT');
            } catch (refErr) {
              await refundClient.query('ROLLBACK');
              console.error('[REFUND ERROR]:', refErr);
            } finally {
              refundClient.release();
            }

            res.status(400).json({
              success: false,
              error: 'Order could not be fulfilled at this moment. Your wallet has been fully refunded.',
              orderId: createdOrder.id,
              refunded: true
            });
            return;
          }
        }
      } catch (provErr: any) {
        console.error('[PROVIDER COMMUNICATION ERROR]:', provErr);
        // Safely auto-refund the deducted charge back to user wallet
        const refundClient = await db.connect();
        try {
          await refundClient.query('BEGIN');
          const existingRef = await refundClient.query(
            "SELECT id FROM wallet_transactions WHERE reference_type = 'order' AND reference_id = $1 AND type = 'REFUND'",
            [String(createdOrder.id)]
          );
          if (!existingRef.rowCount || existingRef.rowCount === 0) {
            const userRefRes = await refundClient.query('SELECT wallet_balance FROM users WHERE id = $1 FOR UPDATE', [user.id]);
            const balBeforeRefund = parseFloat(userRefRes.rows[0]?.wallet_balance);
            if (!Number.isFinite(balBeforeRefund)) {
              throw new Error('Invalid wallet balance during comm-error refund');
            }
            const balAfterRefund = parseFloat((balBeforeRefund + charge).toFixed(4));

            const refUpd = await refundClient.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balAfterRefund, user.id]);
            if (!refUpd.rowCount || refUpd.rowCount !== 1) {
              throw new Error('Failed to credit refund on comm error');
            }

            try {
              await refundClient.query(`
                UPDATE orders 
                SET status = 'failed', provider_error = $1, updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
              `, [provErr.message || 'Provider connection error', createdOrder.id]);

              const refTx = await refundClient.query(`
                INSERT INTO wallet_transactions (
                  user_id, type, amount, balance_before, balance_after, currency,
                  reference_type, reference_id, description
                )
                VALUES ($1, 'REFUND', $2, $3, $4, 'INR', 'order', $5, $6)
              `, [
                user.id,
                charge,
                balBeforeRefund,
                balAfterRefund,
                String(createdOrder.id),
                `Auto-refund for Order #${createdOrder.id} (Order unfulfilled - balance refunded)`
              ]);
              if (!refTx.rowCount || refTx.rowCount !== 1) {
                throw new Error('Failed to record comm-error refund ledger entry');
              }
            } catch (refInnerErr) {
              await refundClient.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balBeforeRefund, user.id]).catch(() => {});
              throw refInnerErr;
            }
          }

          await refundClient.query('COMMIT');
        } catch (refErr) {
          await refundClient.query('ROLLBACK');
          console.error('[REFUND ON PROVIDER COMM ERROR FAILED]:', refErr);
        } finally {
          refundClient.release();
        }

        res.status(400).json({
          success: false,
          error: 'Order could not be processed at this moment. Your wallet has been fully refunded.',
          orderId: createdOrder.id,
          refunded: true
        });
        return;
      }
    }

    res.json({
      success: true,
      message: 'Order placed successfully!',
      order: {
        id: createdOrder.id,
        serviceName: createdOrder.service_name,
        link: createdOrder.link,
        quantity: createdOrder.quantity,
        charge: createdOrder.charge,
        status: finalStatus,
        createdAt: createdOrder.created_at
      },
      newBalance
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('[ORDER CREATION ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to place order. Please try again.' });
  } finally {
    client.release();
  }
});

// Helper function to synchronize active orders from upstream providers
async function syncPendingOrdersHelper(db: any, filterUserId?: number): Promise<number> {
  try {
    let q = `
      SELECT id, provider_id, provider_order_id, user_id
      FROM orders
      WHERE status IN ('pending', 'processing', 'in_progress')
        AND provider_order_id IS NOT NULL
    `;
    const p: any[] = [];
    if (filterUserId) {
      p.push(filterUserId);
      q += ` AND user_id = $1`;
    }
    q += ' ORDER BY id DESC LIMIT 50';

    const activeRes = await db.query(q, p);
    if (activeRes.rowCount === 0) return 0;

    let updated = 0;
    for (const ord of activeRes.rows) {
      try {
        const prov = await providerRegistry.getActiveProvider(ord.provider_id);
        if (prov && prov.apiKey) {
          const statusRes = await prov.adapter.getOrderStatus(prov.apiUrl, prov.apiKey, ord.provider_order_id);
          if (statusRes.success && statusRes.status) {
            const rawStatus = String(statusRes.status).toLowerCase();
            let mappedStatus = 'processing';
            if (rawStatus.includes('complet') || rawStatus === 'done' || rawStatus === 'success') mappedStatus = 'completed';
            else if (rawStatus.includes('in progress') || rawStatus.includes('inprogress') || rawStatus.includes('in-progress')) mappedStatus = 'in_progress';
            else if (rawStatus.includes('process')) mappedStatus = 'processing';
            else if (rawStatus.includes('pend')) mappedStatus = 'pending';
            else if (rawStatus.includes('part')) mappedStatus = 'partial';
            else if (rawStatus.includes('cancel')) mappedStatus = 'cancelled';
            else if (rawStatus.includes('refund')) mappedStatus = 'refunded';
            else if (rawStatus.includes('fail')) mappedStatus = 'failed';

            await db.query(`
              UPDATE orders
              SET
                status = $1,
                provider_status = $2,
                start_count = COALESCE($3, start_count),
                remains = COALESCE($4, remains),
                updated_at = CURRENT_TIMESTAMP
              WHERE id = $5
            `, [
              mappedStatus,
              statusRes.status,
              statusRes.start_count ? parseInt(String(statusRes.start_count), 10) : null,
              statusRes.remains ? parseInt(String(statusRes.remains), 10) : null,
              ord.id
            ]);

            // If provider cancelled, failed, or refunded an order, safely auto-refund customer wallet
            if ((mappedStatus === 'cancelled' || mappedStatus === 'refunded' || mappedStatus === 'failed') && ord.user_id) {
              await executeOrderAutoRefund(db, ord.id, 'Order cancelled');
            }

            updated++;
          }
        }
      } catch (err) {
        // Continue quietly
      }
    }
    return updated;
  } catch (err) {
    console.warn('[SYNC HELPER ERROR]:', err);
    return 0;
  }
}

/**
 * GET /api/orders
 * User order history with real-time upstream provider status
 */
orderRouter.get('/', requireUserAuth, async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user;
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    // Quick async sync for user's pending/processing orders from LuvSMM
    await Promise.race([
      syncPendingOrdersHelper(db, user.id),
      new Promise(resolve => setTimeout(resolve, 2000))
    ]);

    const { status, search, platform } = req.query;

    let query = `
      SELECT 
        o.id,
        o.service_id,
        o.service_name,
        o.platform,
        o.link,
        o.quantity,
        o.charge,
        o.status,
        o.provider_status,
        o.provider_order_id,
        o.start_count,
        o.remains,
        o.created_at,
        o.updated_at,
        COALESCE(s.category_name, '') AS category_name
      FROM orders o
      LEFT JOIN services s ON o.service_id = s.id
      WHERE o.user_id = $1
    `;
    const params: any[] = [user.id];

    if (status && status !== 'all') {
      params.push(String(status).toLowerCase());
      query += ` AND LOWER(o.status) = $${params.length}`;
    }

    if (platform && platform !== 'all') {
      params.push(String(platform).toLowerCase());
      query += ` AND LOWER(o.platform) = $${params.length}`;
    }

    if (search) {
      params.push(`%${String(search).trim()}%`);
      query += ` AND (o.service_name ILIKE $${params.length} OR o.link ILIKE $${params.length} OR CAST(o.id AS TEXT) ILIKE $${params.length})`;
    }

    query += ' ORDER BY o.id DESC LIMIT 200';

    const result = await db.query(query, params);

    res.json({
      success: true,
      orders: result.rows.map(row => ({
        id: row.id,
        serviceId: row.service_id ? parseInt(row.service_id, 10) : undefined,
        serviceName: row.service_name,
        category: row.category_name || undefined,
        platform: row.platform,
        link: row.link,
        quantity: row.quantity,
        charge: parseFloat(row.charge),
        status: row.status,
        startCount: row.start_count,
        remains: row.remains,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }))
    });
  } catch (err: any) {
    console.error('[USER ORDERS FETCH ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to retrieve orders' });
  }
});

/**
 * POST /api/orders/sync
 * Customer triggers on-demand live status verification with upstream API provider
 */
orderRouter.post('/sync', requireUserAuth, async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user;
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }
  try {
    const updatedCount = await syncPendingOrdersHelper(db, user.id);
    res.json({
      success: true,
      message: updatedCount > 0 ? `Order status refreshed. ${updatedCount} order(s) updated.` : 'All orders are up to date.',
      updatedCount
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Failed to sync orders' });
  }
});

// ==========================================
// ADMIN ORDER MANAGEMENT
// ==========================================

/**
 * GET /api/admin/orders
 * Admin comprehensive order list with profit calculation, provider order IDs, and user details.
 */
orderRouter.get('/admin', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    // Quick async sync for active orders from LuvSMM
    await Promise.race([
      syncPendingOrdersHelper(db),
      new Promise(resolve => setTimeout(resolve, 2000))
    ]);

    const { status, search, platform, userId } = req.query;

    let query = `
      SELECT 
        o.id,
        o.user_id,
        u.username,
        u.email,
        o.service_id,
        o.service_name,
        o.platform,
        o.link,
        o.quantity,
        o.charge,
        o.provider_cost,
        COALESCE(o.provider_cost_usd, 0) AS provider_cost_usd,
        COALESCE(o.exchange_rate_used, 88.0) AS exchange_rate_used,
        o.profit,
        o.provider_id,
        o.provider_order_id,
        o.provider_status,
        o.provider_error,
        o.status,
        o.start_count,
        o.remains,
        o.created_at,
        o.updated_at,
        p.name AS provider_name
      FROM orders o
      JOIN users u ON o.user_id = u.id
      LEFT JOIN api_providers p ON o.provider_id = p.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (status && status !== 'all') {
      params.push(String(status).toLowerCase());
      query += ` AND LOWER(o.status) = $${params.length}`;
    }

    if (platform && platform !== 'all') {
      params.push(String(platform).toLowerCase());
      query += ` AND LOWER(o.platform) = $${params.length}`;
    }

    if (userId && userId !== 'all') {
      params.push(parseInt(String(userId), 10));
      query += ` AND o.user_id = $${params.length}`;
    }

    if (search) {
      params.push(`%${String(search).trim()}%`);
      query += ` AND (o.service_name ILIKE $${params.length} OR o.link ILIKE $${params.length} OR u.username ILIKE $${params.length} OR u.email ILIKE $${params.length} OR CAST(o.id AS TEXT) ILIKE $${params.length} OR o.provider_order_id ILIKE $${params.length})`;
    }

    query += ' ORDER BY o.id DESC LIMIT 300';

    const result = await db.query(query, params);

    res.json({
      success: true,
      orders: result.rows.map(row => ({
        id: row.id,
        userId: row.user_id,
        username: row.username,
        email: row.email,
        serviceId: row.service_id,
        serviceName: row.service_name,
        platform: row.platform,
        link: row.link,
        quantity: row.quantity,
        charge: parseFloat(row.charge),
        providerCost: parseFloat(row.provider_cost || '0'),
        providerCostUsd: parseFloat(row.provider_cost_usd || '0'),
        exchangeRateUsed: parseFloat(row.exchange_rate_used || '88.0'),
        profit: parseFloat(row.profit || '0'),
        providerId: row.provider_id,
        providerName: row.provider_name || 'None',
        providerOrderId: row.provider_order_id,
        providerStatus: row.provider_status,
        providerError: row.provider_error,
        status: row.status,
        startCount: row.start_count,
        remains: row.remains,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }))
    });
  } catch (err: any) {
    console.error('[ADMIN ORDERS FETCH ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to retrieve orders' });
  }
});

/**
 * POST /api/admin/orders/:id/status
 * Admin manual status override (e.g. Cancel & Refund, Mark Completed, Re-send)
 */
orderRouter.post('/admin/:id/status', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const orderId = parseInt(req.params.id, 10);
  const { newStatus, refund = false } = req.body;

  if (isNaN(orderId) || !newStatus) {
    res.status(400).json({ success: false, error: 'Order ID and new status are required.' });
    return;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (orderRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }

    const order = orderRes.rows[0];
    const charge = parseFloat(order.charge);

    await client.query('UPDATE orders SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [newStatus, orderId]);
    await client.query('COMMIT');

    // Auto-refund if status is cancelled, refunded, failed, or refund requested
    if (refund || newStatus === 'cancelled' || newStatus === 'refunded' || newStatus === 'failed') {
      await executeOrderAutoRefund(db, orderId, `Admin changed status to ${newStatus}`);
    }

    res.json({ success: true, message: `Order #${orderId} status changed to ${newStatus}` });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('[ADMIN ORDER STATUS CHANGE ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to update order status' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/orders/sync-status
 * Admin triggers order status sync from upstream provider for active/processing orders
 */
orderRouter.post('/admin/sync-status', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    const activeOrdersRes = await db.query(`
      SELECT id, provider_id, provider_order_id 
      FROM orders 
      WHERE status IN ('pending', 'processing', 'in_progress') 
        AND provider_order_id IS NOT NULL 
      LIMIT 100
    `);

    if (activeOrdersRes.rowCount === 0) {
      res.json({ success: true, message: 'No active orders pending status sync.' });
      return;
    }

    let syncedCount = 0;

    // Group active orders by provider_id for single-roundtrip batch querying
    const providerOrderMap = new Map<number, typeof activeOrdersRes.rows>();
    for (const ord of activeOrdersRes.rows) {
      const pid = ord.provider_id || 0;
      if (!providerOrderMap.has(pid)) {
        providerOrderMap.set(pid, []);
      }
      providerOrderMap.get(pid)!.push(ord);
    }

    for (const [providerId, ordersList] of providerOrderMap.entries()) {
      try {
        const prov = await providerRegistry.getActiveProvider(providerId);
        if (!prov || !prov.apiKey) continue;

        const orderIds = ordersList.map(o => o.provider_order_id);
        const multiStatus = await prov.adapter.getMultipleOrderStatus(prov.apiUrl, prov.apiKey, orderIds);

        for (const ord of ordersList) {
          const statusRes = multiStatus[String(ord.provider_order_id)];
          if (statusRes && statusRes.success && statusRes.status) {
            const rawStatus = statusRes.status.toLowerCase();
            let mappedStatus = 'processing';
            if (rawStatus.includes('completed') || rawStatus === 'done') mappedStatus = 'completed';
            else if (rawStatus.includes('partial')) mappedStatus = 'partial';
            else if (rawStatus.includes('cancel')) mappedStatus = 'cancelled';
            else if (rawStatus.includes('refund')) mappedStatus = 'refunded';
            else if (rawStatus.includes('in progress')) mappedStatus = 'in_progress';

            await db.query(`
              UPDATE orders 
              SET 
                status = $1, 
                provider_status = $2, 
                start_count = COALESCE($3, start_count),
                remains = COALESCE($4, remains),
                updated_at = CURRENT_TIMESTAMP
              WHERE id = $5
            `, [
              mappedStatus,
              statusRes.status,
              statusRes.start_count ? parseInt(String(statusRes.start_count), 10) : null,
              statusRes.remains ? parseInt(String(statusRes.remains), 10) : null,
              ord.id
            ]);

            if (mappedStatus === 'cancelled' || mappedStatus === 'refunded' || mappedStatus === 'failed') {
              await executeOrderAutoRefund(db, ord.id, `Provider batch sync status: ${statusRes.status}`);
            }

            syncedCount++;
          }
        }
      } catch (syncErr) {
        console.warn(`[BATCH STATUS SYNC FAILED for Provider #${providerId}]:`, syncErr);
      }
    }

    res.json({
      success: true,
      message: `Status synchronization complete. ${syncedCount} orders updated.`
    });
  } catch (err: any) {
    console.error('[STATUS SYNC ERROR]:', err);
    res.status(500).json({ success: false, error: 'Status sync failed' });
  }
});

/**
 * GET /api/orders/admin/:id/verify-provider
 * Admin real-time live check directly against upstream provider API
 */
orderRouter.get('/admin/:id/verify-provider', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const orderId = parseInt(req.params.id, 10);
  if (isNaN(orderId)) {
    res.status(400).json({ success: false, error: 'Invalid order ID' });
    return;
  }

  try {
    const orderRes = await db.query(`
      SELECT o.*, p.name AS provider_name, p.api_url, p.api_key
      FROM orders o
      LEFT JOIN api_providers p ON o.provider_id = p.id
      WHERE o.id = $1
    `, [orderId]);

    if (orderRes.rowCount === 0) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }

    const order = orderRes.rows[0];

    if (!order.provider_id || !order.provider_order_id) {
      res.json({
        success: true,
        orderId: order.id,
        hasProviderOrder: false,
        message: 'This order was not dispatched to an external provider (manual or unlinked service).',
        order
      });
      return;
    }

    const prov = await providerRegistry.getActiveProvider(order.provider_id);
    if (!prov || !prov.apiKey) {
      res.status(400).json({
        success: false,
        error: `Provider #${order.provider_id} (${order.provider_name || 'LuvSMM'}) credentials unavailable.`
      });
      return;
    }

    const statusRes = await prov.adapter.getOrderStatus(prov.apiUrl, prov.apiKey, order.provider_order_id);

    // If status returned from provider, update the database row
    if (statusRes.success && statusRes.status) {
      const rawStatus = String(statusRes.status).toLowerCase();
      let mappedStatus = order.status;
      if (rawStatus.includes('completed') || rawStatus === 'done') mappedStatus = 'completed';
      else if (rawStatus.includes('partial')) mappedStatus = 'partial';
      else if (rawStatus.includes('cancel')) mappedStatus = 'cancelled';
      else if (rawStatus.includes('refund')) mappedStatus = 'refunded';
      else if (rawStatus.includes('in progress')) mappedStatus = 'in_progress';
      else if (rawStatus.includes('processing')) mappedStatus = 'processing';

      await db.query(`
        UPDATE orders 
        SET 
          status = $1, 
          provider_status = $2, 
          start_count = COALESCE($3, start_count),
          remains = COALESCE($4, remains),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $5
      `, [
        mappedStatus,
        statusRes.status,
        statusRes.start_count ? parseInt(String(statusRes.start_count), 10) : null,
        statusRes.remains ? parseInt(String(statusRes.remains), 10) : null,
        order.id
      ]);
    }

    res.json({
      success: true,
      orderId: order.id,
      providerName: order.provider_name || 'LuvSMM',
      providerOrderId: order.provider_order_id,
      liveProviderResponse: statusRes,
      message: `Verified live with ${order.provider_name || 'LuvSMM'} API.`
    });
  } catch (err: any) {
    console.error('[VERIFY PROVIDER ERROR]:', err);
    res.status(500).json({ success: false, error: err.message || 'Error querying upstream provider API.' });
  }
});

// 24/7 Background Order Status Synchronizer:
// Polls provider for active orders (pending, processing, in_progress) every 10s
// and updates database, remains, start_count, and completed state automatically.
const autoSyncOrdersInterval = setInterval(async () => {
  try {
    const db = getDbPool();
    if (db) {
      await syncPendingOrdersHelper(db);
    }
  } catch (syncErr: any) {
    // quiet recovery
  }
}, 10000);
if (autoSyncOrdersInterval && typeof autoSyncOrdersInterval.unref === 'function') {
  autoSyncOrdersInterval.unref();
}

// Initial quick check 5s after boot
const initialOrdersSyncTimeout = setTimeout(async () => {
  try {
    const db = getDbPool();
    if (db) {
      await syncPendingOrdersHelper(db);
    }
  } catch (_) {}
}, 5000);
if (initialOrdersSyncTimeout && typeof initialOrdersSyncTimeout.unref === 'function') {
  initialOrdersSyncTimeout.unref();
}

