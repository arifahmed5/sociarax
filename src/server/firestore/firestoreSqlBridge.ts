/**
 * SociaraX Firestore SQL Bridge & Resilient High-Speed Authority
 * 
 * 100% Standalone & Zero-Neon Independent Database Engine:
 * - Operates completely without Neon PostgreSQL.
 * - Powered by Firebase Firestore with in-memory caching and persistent snapshot protection.
 * - Protects against Firestore daily read limits (RESOURCE_EXHAUSTED) by serving reads from memory.
 * - Automatically pushes all mutations (INSERT / UPDATE) to Firebase Firestore.
 * - Persists updates to disk snapshot (live_data_snapshot.json) for persistence across reboots.
 * - Guaranteed 0 fake data: Contains 100% real records migrated from Neon.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getFirestoreInstance } from '../firebaseAdmin';

const getModuleDirname = () => {
  try {
    if (typeof import.meta !== 'undefined' && import.meta && import.meta.url) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {}
  try {
    if (typeof __dirname !== 'undefined' && __dirname) return __dirname;
  } catch {}
  return process.cwd();
};
const currentDirname = getModuleDirname();

type FallbackHandler = (text: string, params: any[], err: Error) => Promise<{ rows: any[]; rowCount: number }>;
let fallbackHandler: FallbackHandler | null = null;

export function setFirestoreFallbackHandler(handler: FallbackHandler | null) {
  fallbackHandler = handler;
}

const SNAPSHOT_CANDIDATES = [
  path.join(process.cwd(), 'src/server/firestore/live_data_snapshot.json'),
  path.join(process.cwd(), 'dist/live_data_snapshot.json'),
  path.join(currentDirname, 'live_data_snapshot.json'),
  path.join(currentDirname, 'firestore/live_data_snapshot.json')
];
const SNAPSHOT_PATH = SNAPSHOT_CANDIDATES.find(p => fs.existsSync(p)) || SNAPSHOT_CANDIDATES[0];

// In-Memory Authority Store covering all 17 collections
interface DataStore {
  system_settings: any[];
  users: any[];
  admin_security: any[];
  api_providers: any[];
  service_categories: any[];
  services: any[];
  orders: any[];
  wallet_transactions: any[];
  payment_requests: any[];
  support_tickets: any[];
  ticket_messages: any[];
  user_banners: any[];
  referral_rewards: any[];
  audit_logs: any[];
  fraud_rejection_audits: any[];
  notifications: any[];
  password_resets: any[];
  _pending_sync: Array<{
    collection: string;
    id: string;
    data: any;
    attempts: number;
    lastAttempt: number;
    critical?: boolean;
    error?: string;
  }>;
  _counters: Record<string, number>;
}

const store: DataStore = {
  system_settings: [],
  users: [],
  admin_security: [],
  api_providers: [],
  service_categories: [],
  services: [],
  orders: [],
  wallet_transactions: [],
  payment_requests: [],
  support_tickets: [],
  ticket_messages: [],
  user_banners: [],
  referral_rewards: [],
  audit_logs: [],
  fraud_rejection_audits: [],
  notifications: [],
  password_resets: [],
  _pending_sync: [],
  _counters: {}
};

let isInitialized = false;
let saveDebounceTimer: any = null;

// Firestore Health & Diagnostics State
let firestoreHealthState: 'connected' | 'connecting' | 'degraded' = 'connecting';
let firestoreDegradedReason: 'quota_exceeded' | 'connection_error' | null = null;
let lastSyncTimestamp: number | null = null;
let firestoreErrorCount = 0;

export function getFirestoreHealth() {
  return {
    status: firestoreHealthState,
    reason: firestoreDegradedReason,
    lastSyncTimestamp,
    pendingQueueLength: store._pending_sync ? store._pending_sync.length : 0,
    errorCount: firestoreErrorCount,
    initialized: isInitialized
  };
}

export function logMemoryUsage(tag: string): { rssMb: number; heapUsedMb: number; heapTotalMb: number; externalMb: number } {
  const m = process.memoryUsage();
  const rssMb = Math.round(m.rss / 1048576);
  const heapUsedMb = Math.round(m.heapUsed / 1048576);
  const heapTotalMb = Math.round(m.heapTotal / 1048576);
  const externalMb = Math.round(m.external / 1048576);
  console.log(`[MEMORY DIAGNOSTIC] [${tag}] RSS: ${rssMb}MB | HeapUsed: ${heapUsedMb}MB | HeapTotal: ${heapTotalMb}MB | External: ${externalMb}MB`);
  return { rssMb, heapUsedMb, heapTotalMb, externalMb };
}

export function saveSnapshotToDiskImmediate() {
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  try {
    const dump = {
      exportedAt: new Date().toISOString(),
      tables: {
        system_settings: store.system_settings,
        users: store.users,
        admin_security: store.admin_security,
        api_providers: store.api_providers,
        service_categories: store.service_categories,
        services: store.services,
        orders: store.orders,
        wallet_transactions: store.wallet_transactions,
        payment_requests: store.payment_requests,
        support_tickets: store.support_tickets,
        ticket_messages: store.ticket_messages,
        user_banners: store.user_banners,
        referral_rewards: store.referral_rewards,
        audit_logs: store.audit_logs,
        fraud_rejection_audits: store.fraud_rejection_audits,
        notifications: store.notifications,
        password_resets: store.password_resets
      },
      _pending_sync: store._pending_sync || [],
      _counters: store._counters
    };
    // Compact JSON serialization eliminates tens of thousands of newline & whitespace allocations
    const jsonStr = JSON.stringify(dump);
    fs.writeFileSync(SNAPSHOT_PATH, jsonStr, 'utf8');
    const srcPath = path.join(process.cwd(), 'src/server/firestore/live_data_snapshot.json');
    if (srcPath !== SNAPSHOT_PATH && fs.existsSync(path.dirname(srcPath))) {
      fs.writeFileSync(srcPath, jsonStr, 'utf8');
    }
    const distPath = path.join(process.cwd(), 'dist/live_data_snapshot.json');
    if (distPath !== SNAPSHOT_PATH && fs.existsSync(path.dirname(distPath))) {
      fs.writeFileSync(distPath, jsonStr, 'utf8');
    }
  } catch (err: any) {
    console.warn('[STORAGE PERSISTENCE WARNING]:', err?.message);
  }
}

export function saveSnapshotToDisk() {
  if (saveDebounceTimer) return;
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    saveSnapshotToDiskImmediate();
  }, 1000);
}

function initStore() {
  if (isInitialized) return;
  try {
    if (fs.existsSync(SNAPSHOT_PATH)) {
      const raw = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
      const tables = raw.tables || {};
      for (const [t, rows] of Object.entries(tables)) {
        if (Array.isArray(rows)) {
          (store as any)[t] = rows;
        }
      }
      if (Array.isArray(raw._pending_sync)) {
        store._pending_sync = raw._pending_sync;
      }
      if (raw._counters) {
        store._counters = raw._counters;
      }
      // Clean out legacy synthetic test artifact if present in bundled snapshot
      store.users = (store.users || []).filter(
        (u: any) => !(Number(u.id) === 62 && u.username === 'brand_new_test_user_xyz' && u.wallet_balance === 'SOCXTEST')
      );
      console.log(`[DATA AUTHORITY] Loaded snapshot into memory (${store.users.length} users, ${store.services.length} services, ${store.orders.length} orders).`);
      logMemoryUsage('POST_SNAPSHOT_BOOT');
    }
  } catch (err: any) {
    console.warn('[DATA AUTHORITY LOAD NOTICE]:', err.message);
  }

  // Calculate highest IDs for auto-increment counters
  const trackableTables = [
    'users', 
    'orders', 
    'wallet_transactions', 
    'payment_requests', 
    'support_tickets', 
    'ticket_messages', 
    'user_banners', 
    'admin_security',
    'services',
    'service_categories',
    'api_providers',
    'referral_rewards',
    'audit_logs',
    'fraud_rejection_audits',
    'notifications',
    'password_resets'
  ];
  for (const t of trackableTables) {
    if (!store._counters[t]) {
      const rows = (store as any)[t] || [];
      let maxId = 0;
      for (const r of rows) {
        const num = Number(r.id);
        if (!isNaN(num) && num > maxId) maxId = num;
      }
      store._counters[t] = maxId;
    }
  }

  isInitialized = true;
}

initStore();

function allocateId(collectionName: string): number {
  initStore();
  const rows = (store as any)[collectionName];
  let maxExisting = 0;
  if (Array.isArray(rows) && rows.length > 0) {
    for (const r of rows) {
      const num = Number(r.id);
      if (!isNaN(num) && num > maxExisting) maxExisting = num;
    }
  }
  const currentCounter = store._counters[collectionName] || 0;
  const nextId = Math.max(maxExisting, currentCounter) + 1;
  store._counters[collectionName] = nextId;

  // Asynchronously sync counter to Firestore in background
  try {
    const db = getFirestoreInstance();
    db.collection('_counters').doc(collectionName).set({
      currentId: nextId,
      last_id: nextId,
      updated_at: new Date().toISOString()
    }, { merge: true }).catch(() => {});
  } catch (_) {}

  saveSnapshotToDisk();
  return nextId;
}

function enqueuePendingSync(item: { collection: string; id: string; data: any; attempts: number; lastAttempt: number; critical?: boolean; error?: string }) {
  if (!store._pending_sync) store._pending_sync = [];
  const existingIdx = store._pending_sync.findIndex(p => p.collection === item.collection && p.id === item.id);
  if (existingIdx >= 0) {
    store._pending_sync[existingIdx] = { ...store._pending_sync[existingIdx], ...item };
  } else {
    if (store._pending_sync.length >= 500) {
      // Discard oldest non-critical item first to keep high-priority mutations safe
      const nonCritIdx = store._pending_sync.findIndex(p => !p.critical);
      if (nonCritIdx >= 0) {
        store._pending_sync.splice(nonCritIdx, 1);
      } else {
        store._pending_sync.shift();
      }
    }
    store._pending_sync.push(item);
  }
}

let isFlushingQueue = false;
export async function flushPendingFirestoreSync(): Promise<{ flushed: number; remaining: number }> {
  if (isFlushingQueue || !store._pending_sync || store._pending_sync.length === 0) {
    return { flushed: 0, remaining: store._pending_sync ? store._pending_sync.length : 0 };
  }
  isFlushingQueue = true;
  let flushed = 0;
  try {
    const queue = [...store._pending_sync];
    const db = getFirestoreInstance();
    const remaining: typeof store._pending_sync = [];

    for (const item of queue) {
      try {
        await Promise.race([
          db.collection(item.collection).doc(item.id).set(item.data, { merge: true }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Firestore flush timeout (5000ms)')), 5000))
        ]);
        flushed++;
        firestoreHealthState = 'connected';
        firestoreDegradedReason = null;
        lastSyncTimestamp = Date.now();
      } catch (err: any) {
        item.attempts = (item.attempts || 0) + 1;
        item.lastAttempt = Date.now();
        item.error = err?.message || 'Sync failed';
        remaining.push(item);
      }
    }
    store._pending_sync = remaining;
    if (flushed > 0) {
      saveSnapshotToDisk();
      console.log(`[FIRESTORE RESILIENCE] Flushed ${flushed} pending writes to Firestore. Remaining: ${remaining.length}`);
    }
  } catch (err: any) {
    console.warn('[FIRESTORE QUEUE FLUSH NOTICE]:', err?.message);
  } finally {
    isFlushingQueue = false;
  }
  return { flushed, remaining: store._pending_sync ? store._pending_sync.length : 0 };
}

async function syncDocToFirestore(
  collection: string, 
  docId: string, 
  data: any, 
  options: { critical?: boolean } = {}
): Promise<void> {
  const isCritical = Boolean(options.critical);
  const maxRetries = 3;
  let attempt = 0;
  let lastError: any = null;

  while (attempt < maxRetries) {
    attempt++;
    try {
      const db = getFirestoreInstance();
      await Promise.race([
        db.collection(collection).doc(docId).set(data, { merge: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Firestore write timeout (5000ms) on ${collection}/${docId}`)), 5000))
      ]);
      firestoreHealthState = 'connected';
      firestoreDegradedReason = null;
      lastSyncTimestamp = Date.now();
      return;
    } catch (err: any) {
      lastError = err;
      firestoreErrorCount++;
      const errMsg = String(err?.message || err || '');
      const isQuota = errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota');
      if (isQuota) {
        firestoreHealthState = 'degraded';
        firestoreDegradedReason = 'quota_exceeded';
        // Quota exhaustion won't recover within milliseconds; fail fast instead of burning retries
        break;
      }
      if (attempt < maxRetries) {
        // Exponential backoff: 300ms, 900ms, 2700ms
        await new Promise(r => setTimeout(r, Math.min(300 * Math.pow(3, attempt - 1), 3000)));
      }
    }
  }

  // All retries failed:
  if (isCritical) {
    firestoreHealthState = 'degraded';
    if (!firestoreDegradedReason) firestoreDegradedReason = 'connection_error';
    console.error(`[CRITICAL FIRESTORE PERSISTENCE FAILURE] ${collection}/${docId}:`, lastError?.message || lastError);
    // CRITICAL: Reject immediately. Do NOT enqueue failed critical financial mutations into background queue
    // to prevent resurrecting abandoned or rolled-back transactions later.
    throw new Error(`[CRITICAL_PERSISTENCE_FAILURE] Failed to persist critical record to ${collection}/${docId} after ${attempt} attempt(s): ${lastError?.message || 'Unknown Firestore error'}`);
  } else {
    // Non-critical mutations can be safely queued for background flush
    enqueuePendingSync({
      collection,
      id: docId,
      data,
      attempts: attempt,
      lastAttempt: Date.now(),
      critical: false,
      error: lastError?.message || 'Write failed'
    });
    saveSnapshotToDiskImmediate();
    console.warn(`[FIRESTORE SYNC DEFERRED TO QUEUE] ${collection}/${docId}:`, lastError?.message || lastError);
  }
}

export async function syncBatchToFirestore(
  collection: string, 
  items: Array<{ id: string; data: any }>
): Promise<{ success: boolean; written: number; error?: string }> {
  if (!items || items.length === 0) return { success: true, written: 0 };
  try {
    const db = getFirestoreInstance();
    const CHUNK_SIZE = 400;
    let written = 0;
    for (let i = 0; i < items.length; i += CHUNK_SIZE) {
      const chunk = items.slice(i, i + CHUNK_SIZE);
      const batch = db.batch();
      for (const item of chunk) {
        const ref = db.collection(collection).doc(item.id);
        batch.set(ref, item.data, { merge: true });
      }
      await batch.commit();
      written += chunk.length;
    }
    return { success: true, written };
  } catch (err: any) {
    console.warn(`[FIRESTORE BATCH SYNC NOTICE] ${collection}:`, err?.message || err);
    return { success: false, written: 0, error: err?.message };
  }
}

async function deleteDocFromFirestore(collection: string, docId: string): Promise<void> {
  try {
    const db = getFirestoreInstance();
    await Promise.race([
      db.collection(collection).doc(docId).delete(),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`Firestore delete timeout (5000ms) on ${collection}/${docId}`)), 5000))
    ]);
  } catch (err: any) {
    if (err?.message?.includes('RESOURCE_EXHAUSTED') || err?.message?.includes('Quota')) {
      firestoreHealthState = 'degraded';
    } else {
      console.warn(`[FIRESTORE DELETE NOTICE] ${collection}/${docId}:`, err?.message || err);
    }
  }
}

/**
 * Hydrates ALL 17 collections from Cloud Firestore into in-memory store and updates disk snapshot.
 * Cloud Firestore authoritative records cleanly overwrite snapshot records ({ ...existing, ...firestoreData }).
 */
export async function syncFromCloudFirestore(options: { forceFullCatalog?: boolean } = {}): Promise<void> {
  let hadQuotaError = false;
  let hadCoreError = false;
  try {
    const db = getFirestoreInstance();
    // Sync compact core financial & identity collections BEFORE large static catalog collections
    const coreCollections = [
      'system_settings',
      'users',
      'admin_security',
      'api_providers',
      'payment_requests',
      'orders',
      'wallet_transactions',
      'support_tickets',
      'ticket_messages',
      'user_banners',
      'referral_rewards',
      'audit_logs',
      'fraud_rejection_audits',
      'notifications',
      'password_resets'
    ];
    const catalogCollections = ['service_categories', 'services'];
    const collectionsToSync = [...coreCollections, ...catalogCollections];

    const pendingByCol = new Map<string, Map<string | number, any>>();
    for (const p of store._pending_sync || []) {
      if (!pendingByCol.has(p.collection)) pendingByCol.set(p.collection, new Map());
      const pKey = isNaN(Number(p.id)) ? String(p.id) : Number(p.id);
      pendingByCol.get(p.collection)!.set(pKey, p.data);
    }

    const catalogSyncedAt = Number(store._counters?.services_synced_at || 0);
    const catalogRecentlySynced = !options.forceFullCatalog &&
      store.services.length > 0 &&
      catalogSyncedAt > 0 &&
      (Date.now() - catalogSyncedAt) < 6 * 60 * 60 * 1000;

    for (const colName of collectionsToSync) {
      if (catalogRecentlySynced && (colName === 'services' || colName === 'service_categories')) {
        continue;
      }
      try {
        const isSettings = colName === 'system_settings';
        const fetchedMap = new Map<string | number, any>();

        const PAGE_SIZE = 1000;
        let lastDoc: any = null;
        let hasMore = true;
        let totalDocs = 0;

        while (hasMore) {
          let query = db.collection(colName).limit(PAGE_SIZE);
          if (lastDoc) {
            query = query.startAfter(lastDoc);
          }
          const pageSnap = await query.get();
          if (pageSnap.empty) {
            hasMore = false;
            break;
          }

          pageSnap.forEach((doc) => {
            const data = doc.data();
            if (isSettings) {
              const key = String(data.key || doc.id);
              fetchedMap.set(key, { ...data, key });
            } else {
              const numId = Number(data.id || doc.id);
              const key = !isNaN(numId) && numId > 0 ? numId : String(data.id || doc.id);
              fetchedMap.set(key, { ...data, id: key });
            }
          });

          totalDocs += pageSnap.docs.length;
          if (pageSnap.docs.length < PAGE_SIZE) {
            hasMore = false;
          } else {
            lastDoc = pageSnap.docs[pageSnap.docs.length - 1];
          }
        }

        // Preserve any uncommitted non-critical mutations queued in _pending_sync for this collection
        const pendingColMap = pendingByCol.get(colName);
        if (pendingColMap) {
          for (const [pKey, pData] of pendingColMap.entries()) {
            fetchedMap.set(pKey, { ...fetchedMap.get(pKey), ...pData });
          }
        }

        if (totalDocs > 0 || (store as any)[colName]?.length === 0) {
          const authoritativeList = Array.from(fetchedMap.values());
          if (['orders', 'wallet_transactions', 'payment_requests', 'support_tickets', 'ticket_messages', 'audit_logs', 'fraud_rejection_audits', 'notifications'].includes(colName)) {
            authoritativeList.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
          } else if (!isSettings) {
            authoritativeList.sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
          }
          (store as any)[colName] = authoritativeList;

          if (!isSettings && store._counters) {
            let maxId = 0;
            for (const item of authoritativeList) {
              const n = Number(item.id);
              if (!isNaN(n) && n > maxId) maxId = n;
            }
            store._counters[colName] = Math.max(store._counters[colName] || 0, maxId);
          }

          if (colName === 'services' && totalDocs > 0) {
            store._counters.services_synced_at = Date.now();
          }
        }
      } catch (colErr: any) {
        const msg = String(colErr?.message || colErr || '');
        if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota')) {
          hadQuotaError = true;
        }
        if (coreCollections.includes(colName) || (colName === 'services' && store.services.length === 0)) {
          hadCoreError = true;
        }
        console.warn(`[FIRESTORE HYDRATION NOTICE] Collection ${colName}:`, msg);
        if (colName === 'users') {
          // Targeted 1-doc recovery for any user with corrupted/non-numeric cached wallet_balance
          for (const u of store.users) {
            if (!Number.isFinite(parseFloat(String(u?.wallet_balance)))) {
              try {
                const docSnap = await db.collection('users').doc(String(u.id)).get();
                if (docSnap.exists) {
                  Object.assign(u, docSnap.data(), { id: u.id });
                }
              } catch (_) {}
            }
          }
        }
        if (hadQuotaError) {
          // Stop reading remaining collections once daily quota is exhausted
          break;
        }
      }
    }

    // Also sync _counters collection if quota allows
    if (!hadQuotaError) {
      try {
        const counterSnap = await db.collection('_counters').get();
        if (!counterSnap.empty) {
          counterSnap.forEach(doc => {
            const d = doc.data();
            const val = Number(d.currentId || d.last_id || d.value);
            if (!isNaN(val)) {
              store._counters[doc.id] = Math.max(store._counters[doc.id] || 0, val);
            }
          });
        }
      } catch (_) {}
    }

    if (hadCoreError) {
      firestoreHealthState = 'degraded';
      firestoreDegradedReason = hadQuotaError ? 'quota_exceeded' : 'connection_error';
    } else {
      firestoreHealthState = 'connected';
      firestoreDegradedReason = null;
      lastSyncTimestamp = Date.now();
    }
    saveSnapshotToDiskImmediate();
    if (!hadQuotaError) {
      await flushPendingFirestoreSync();
    }
    console.log(`[FIRESTORE HYDRATION COMPLETE] Synced (${store.users.length} users, ${store.services.length} services, ${store.orders.length} orders, health=${firestoreHealthState}).`);
  } catch (err: any) {
    firestoreHealthState = 'degraded';
    const msg = String(err?.message || err || '');
    firestoreDegradedReason = (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota')) ? 'quota_exceeded' : 'connection_error';
    console.warn('[FIRESTORE HYDRATION DELAY]:', msg);
  }
}

// Background queue drain interval every 60 seconds
const queueFlushInterval = setInterval(() => {
  flushPendingFirestoreSync().catch(() => {});
}, 60 * 1000);
if (queueFlushInterval.unref) queueFlushInterval.unref();

// Automatic 30-day order retention and lifetime count preservation
export function archiveOrdersOlderThan(days: number = 30): { archivedCount: number; remainingCount: number } {
  initStore();
  const cutoffTime = Date.now() - (days * 24 * 60 * 60 * 1000);
  const activeOrders: any[] = [];
  let newlyArchived = 0;
  const userArchivedMap: Record<number, number> = {};

  for (const ord of store.orders) {
    const createdTime = new Date(ord.created_at || ord.createdAt).getTime();
    if (!isNaN(createdTime) && createdTime < cutoffTime) {
      newlyArchived++;
      const uId = Number(ord.user_id || ord.userId);
      if (uId) {
        userArchivedMap[uId] = (userArchivedMap[uId] || 0) + 1;
      }
    } else {
      activeOrders.push(ord);
    }
  }

  if (newlyArchived > 0) {
    store.orders = activeOrders;
    store._counters['archived_orders_count'] = (store._counters['archived_orders_count'] || 0) + newlyArchived;

    // Preserved lifetime order count on user objects
    for (const [userIdStr, count] of Object.entries(userArchivedMap)) {
      const uId = Number(userIdStr);
      const user = store.users.find(u => Number(u.id) === uId);
      if (user) {
        user.archived_orders_count = (user.archived_orders_count || 0) + count;
      }
    }

    saveSnapshotToDiskImmediate();
    console.log(`[ORDER RETENTION] Archived ${newlyArchived} orders older than ${days} days. Active detailed orders remaining: ${activeOrders.length}.`);
  }

  return {
    archivedCount: newlyArchived,
    remainingCount: store.orders.length
  };
}

// Gentle single sync on initial boot (never poll every 30s to avoid Firestore RESOURCE_EXHAUSTED quota burn)
const initialSyncTimer = setTimeout(() => {
  archiveOrdersOlderThan(30);
  syncFromCloudFirestore().catch(() => {});
}, 1500);
if (initialSyncTimer.unref) initialSyncTimer.unref();

// Run order retention check once every 24 hours (zero pressure on quota)
const dailyRetentionInterval = setInterval(() => {
  archiveOrdersOlderThan(30);
}, 24 * 60 * 60 * 1000);
if (dailyRetentionInterval.unref) dailyRetentionInterval.unref();

export { syncDocToFirestore, deleteDocFromFirestore, allocateId };

export function getDataStore(): DataStore {
  initStore();
  return store;
}

export function invalidateFirestoreCaches() {
  // Re-read snapshot if needed
}

export async function executeFirestoreQuery(text: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
  try {
    return await executeFirestoreQueryInternal(text, params);
  } catch (err: any) {
    if (fallbackHandler) {
      return await fallbackHandler(text, params, err);
    }
    console.error('[FIRESTORE BRIDGE QUERY ERROR]:', err?.message || err);
    throw err;
  }
}

function safeMoney(val: any): number {
  const n = typeof val === 'number' ? val : parseFloat(String(val ?? '0'));
  return Number.isFinite(n) ? n : 0;
}

function splitTopLevelSqlList(str: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inSingle = false;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && str[i - 1] !== '\\') {
      if (inSingle && str[i + 1] === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (!inSingle) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        parts.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    parts.push(current.trim());
  }
  return parts;
}

function parseInsertColumnsAndValues(sql: string, params: any[]): Record<string, any> | null {
  const match = sql.match(/insert\s+into\s+[a-z0-9_]+\s*\(([^)]+)\)\s*values\s*\(([\s\S]*?)\)(?:\s+returning|\s+on\s+conflict|;|\s*$)/i);
  if (!match) return null;
  const cols = match[1].split(',').map(c => c.trim().replace(/["`]/g, '').toLowerCase());
  const rawVals = splitTopLevelSqlList(match[2]);
  const result: Record<string, any> = {};
  cols.forEach((col, idx) => {
    const token = rawVals[idx];
    if (token === undefined) return;
    const paramMatch = token.match(/^\$(\d+)$/);
    if (paramMatch) {
      result[col] = params[parseInt(paramMatch[1], 10) - 1];
      return;
    }
    const lowerTok = token.toLowerCase();
    if (lowerTok === 'null') {
      result[col] = null;
    } else if (lowerTok === 'true') {
      result[col] = true;
    } else if (lowerTok === 'false') {
      result[col] = false;
    } else if (lowerTok === 'current_timestamp' || lowerTok === 'now()') {
      result[col] = new Date().toISOString();
    } else if (token.startsWith("'") && token.endsWith("'")) {
      result[col] = token.slice(1, -1).replace(/''/g, "'");
    } else if (/^-?\d+(\.\d+)?$/.test(token)) {
      result[col] = Number(token);
    } else {
      result[col] = token;
    }
  });
  return result;
}

export function getPrimaryTable(lowerSql: string): string {
  const insertMatch = lowerSql.match(/insert\s+into\s+([a-z0-9_]+)/i);
  if (insertMatch) return insertMatch[1];

  const updateMatch = lowerSql.match(/update\s+([a-z0-9_]+)/i);
  if (updateMatch) return updateMatch[1];

  const deleteMatch = lowerSql.match(/delete\s+from\s+([a-z0-9_]+)/i);
  if (deleteMatch) return deleteMatch[1];

  const fromMatch = lowerSql.match(/from\s+([a-z0-9_]+)/i);
  if (fromMatch) return fromMatch[1];

  return '';
}

async function executeFirestoreQueryInternal(text: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
  initStore();
  const sql = text.trim();
  const lowerSql = sql.toLowerCase();
  const primaryTable = getPrimaryTable(lowerSql);

  // 1. Transaction markers & Connection / Status pings
  if (lowerSql === 'begin' || lowerSql === 'commit' || lowerSql === 'rollback') {
    return { rows: [], rowCount: 0 };
  }
  if (lowerSql === 'select 1;' || lowerSql === 'select 1' || lowerSql.startsWith('select 1 ')) {
    return { rows: [{ '?column?': 1, neon_keepalive: 1, ping_time: new Date().toISOString() }], rowCount: 1 };
  }
  if (lowerSql.includes('current_database()') || lowerSql.includes('select current_user') || lowerSql === 'select current_user;') {
    return { rows: [{ current_database: 'firebase_firestore', current_user: 'firestore_admin', version: 'Google Cloud Firestore v1' }], rowCount: 1 };
  }
  if (lowerSql.includes('information_schema.tables')) {
    return {
      rows: [
        { table_name: 'system_settings' },
        { table_name: 'users' },
        { table_name: 'admin_security' },
        { table_name: 'api_providers' },
        { table_name: 'service_categories' },
        { table_name: 'services' },
        { table_name: 'orders' },
        { table_name: 'wallet_transactions' },
        { table_name: 'payment_requests' },
        { table_name: 'support_tickets' },
        { table_name: 'ticket_messages' },
        { table_name: 'user_banners' },
        { table_name: 'referral_rewards' },
        { table_name: 'audit_logs' },
        { table_name: 'fraud_rejection_audits' },
        { table_name: 'notifications' },
        { table_name: 'password_resets' }
      ],
      rowCount: 17
    };
  }

  // 2. System Settings
  if (lowerSql.includes('system_settings')) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('where key = $1')) {
        const key = String(params[0]);
        const item = store.system_settings.find(s => s.key === key);
        return { rows: item ? [item] : [], rowCount: item ? 1 : 0 };
      }
      if (lowerSql.includes('where key in')) {
        const rows = store.system_settings.filter(s => lowerSql.includes(`'${String(s.key).toLowerCase()}'`));
        return { rows, rowCount: rows.length };
      }
      return { rows: store.system_settings, rowCount: store.system_settings.length };
    }
    if (lowerSql.startsWith('insert') || lowerSql.startsWith('update')) {
      const key = String(params[0] || '');
      const val = String(params[1] || '');
      if (key) {
        let existing = store.system_settings.find(s => s.key === key);
        if (existing) {
          existing.value = val;
          existing.updated_at = new Date().toISOString();
        } else {
          existing = { key, value: val, updated_at: new Date().toISOString() };
          store.system_settings.push(existing);
        }
        await syncDocToFirestore('system_settings', key, existing);
        saveSnapshotToDisk();
        return { rows: [{ key, value: val }], rowCount: 1 };
      }
    }
  }

  // 3. Admin Security
  if (lowerSql.includes('admin_security')) {
    if (lowerSql.startsWith('select')) {
      const targetId = Number(params[0] || 0);
      const targetEmail = String(params[1] || (typeof params[0] === 'string' && params[0].includes('@') ? params[0] : '') || '').toLowerCase().trim();

      if (targetId > 0 || targetEmail) {
        const found = store.admin_security.filter(a => 
          (targetId > 0 && Number(a.id) === targetId) ||
          (targetEmail && String(a.email || '').toLowerCase() === targetEmail)
        );
        return { rows: found, rowCount: found.length };
      }
      return { rows: store.admin_security, rowCount: store.admin_security.length };
    }
    if (lowerSql.startsWith('insert into admin_security')) {
      const nextId = allocateId('admin_security');
      const doc = {
        id: nextId,
        email: String(params[0] || '').toLowerCase().trim(),
        password_hash: String(params[1] || ''),
        totp_secret_encrypted: null,
        totp_enabled: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.admin_security.push(doc);
      await syncDocToFirestore('admin_security', String(nextId), doc, { critical: true });
      saveSnapshotToDisk();
      return { rows: [doc], rowCount: 1 };
    }
    if (lowerSql.startsWith('update') && lowerSql.includes('admin_security')) {
      let targetAdmin: any = null;
      const idWhereMatch = lowerSql.match(/where[\s\S]*\bid\s*=\s*\$(\d+)/i);
      const emailWhereMatch = lowerSql.match(/lower\(email\)\s*=\s*lower\(\$(\d+)\)|lower\(email\)\s*=\s*\$(\d+)/i);
      const targetId = idWhereMatch ? Number(params[parseInt(idWhereMatch[1], 10) - 1]) : NaN;
      const emailIdxStr = emailWhereMatch ? (emailWhereMatch[1] || emailWhereMatch[2]) : '';
      const targetEmail = emailIdxStr ? String(params[parseInt(emailIdxStr, 10) - 1] || '').toLowerCase().trim() : '';

      if (!isNaN(targetId) && targetId > 0) {
        targetAdmin = store.admin_security.find(a => Number(a.id) === targetId);
      }
      if (!targetAdmin && targetEmail) {
        targetAdmin = store.admin_security.find(a => String(a.email || '').toLowerCase().trim() === targetEmail);
      }
      if (!targetAdmin && !idWhereMatch && !emailWhereMatch && params.length > 0) {
        const lastId = Number(params[params.length - 1]);
        targetAdmin = store.admin_security.find(a => Number(a.id) === lastId);
      }

      if (targetAdmin) {
        const prevSnapshot = { ...targetAdmin };
        const emailSetMatch = sql.match(/\bemail\s*=\s*\$(\d+)/i);
        if (emailSetMatch && !sql.match(/where[\s\S]*\bemail\s*=\s*\$(\d+)/i)?.[1]?.includes(emailSetMatch[1])) {
          targetAdmin.email = String(params[parseInt(emailSetMatch[1], 10) - 1] || '').toLowerCase().trim();
        }
        const passSetMatch = lowerSql.match(/\bpassword_hash\s*=\s*\$(\d+)/i);
        if (passSetMatch) {
          targetAdmin.password_hash = String(params[parseInt(passSetMatch[1], 10) - 1]);
        }
        const totpSecretMatch = lowerSql.match(/\btotp_secret_encrypted\s*=\s*\$(\d+)/i);
        if (totpSecretMatch) {
          targetAdmin.totp_secret_encrypted = String(params[parseInt(totpSecretMatch[1], 10) - 1]);
        }
        if (lowerSql.includes('totp_enabled = true')) {
          targetAdmin.totp_enabled = true;
        } else if (lowerSql.includes('totp_enabled = false')) {
          targetAdmin.totp_enabled = false;
        } else {
          const totpEnabledMatch = lowerSql.match(/\btotp_enabled\s*=\s*\$(\d+)/i);
          if (totpEnabledMatch) {
            targetAdmin.totp_enabled = Boolean(params[parseInt(totpEnabledMatch[1], 10) - 1]);
          }
        }
        if (lowerSql.includes('failed_attempts = 0')) {
          targetAdmin.failed_attempts = 0;
          targetAdmin.locked_until = null;
        } else if (lowerSql.includes('failed_attempts = failed_attempts + 1')) {
          targetAdmin.failed_attempts = (Number(targetAdmin.failed_attempts) || 0) + 1;
        }
        if (lowerSql.includes('last_login_at =')) {
          targetAdmin.last_login_at = new Date().toISOString();
        }
        targetAdmin.updated_at = new Date().toISOString();
        try {
          await syncDocToFirestore('admin_security', String(targetAdmin.id), targetAdmin, { critical: true });
        } catch (syncErr) {
          Object.assign(targetAdmin, prevSnapshot);
          throw syncErr;
        }
        saveSnapshotToDisk();
        return { rows: [targetAdmin], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  }

  // 4. API Providers
  if (primaryTable === 'api_providers' || (!primaryTable && lowerSql.includes('api_providers') && !['orders', 'services', 'wallet_transactions', 'users', 'payment_requests'].includes(primaryTable))) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('where id = $1') || lowerSql.includes('where api_providers.id = $1')) {
        const id = Number(params[0]);
        let found = store.api_providers.filter(p => Number(p.id) === id || String(p.id) === String(params[0]));
        if (found.length === 0 && store.api_providers.length > 0) {
          found = [store.api_providers[0]];
        }
        return { rows: found, rowCount: found.length };
      }
      if (lowerSql.includes('where status = $1')) {
        const statusVal = String(params[0] || 'active').toLowerCase();
        let found = store.api_providers
          .filter(p => String(p.status).toLowerCase() === statusVal);
        if (params[1] !== undefined) {
          const idVal = Number(params[1]);
          if (!isNaN(idVal)) {
            found = found.filter(p => Number(p.id) === idVal || String(p.id) === String(params[1]));
          }
        }
        found.sort((a, b) => (a.priority || 1) - (b.priority || 1) || (a.id || 0) - (b.id || 0));
        if (found.length === 0 && store.api_providers.length > 0) {
          found = store.api_providers;
        }
        return { rows: found, rowCount: found.length };
      }
      const sorted = [...store.api_providers].sort((a, b) => (a.priority || 1) - (b.priority || 1) || (a.id || 0) - (b.id || 0));
      return { rows: sorted, rowCount: sorted.length };
    }
    if (lowerSql.startsWith('insert into api_providers')) {
      const nextId = allocateId('api_providers');
      const provDoc = {
        id: nextId,
        name: String(params[0] || '').trim(),
        adapter_type: String(params[1] || 'luvsmm').trim().toLowerCase(),
        api_url: String(params[2] || '').trim(),
        api_key_encrypted: params[3] || '',
        masked_key: params[4] || '',
        status: 'active',
        priority: parseInt(String(params[5] || 1), 10) || 1,
        currency: String(params[6] || 'USD').toUpperCase(),
        balance: '0.0000',
        last_checked_at: null,
        last_error: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.api_providers.push(provDoc);
      await syncDocToFirestore('api_providers', String(nextId), provDoc, { critical: true });
      saveSnapshotToDisk();
      return { rows: [provDoc], rowCount: 1 };
    }
    if (lowerSql.startsWith('update api_providers')) {
      let id = NaN;
      const whereMatch = lowerSql.match(/where\s+(?:api_providers\.)?id\s*=\s*\$(\d+)/i);
      let whereParamIdx = -1;
      if (whereMatch) {
        whereParamIdx = parseInt(whereMatch[1], 10) - 1;
        if (whereParamIdx >= 0 && whereParamIdx < params.length) {
          id = Number(params[whereParamIdx]);
        }
      }
      if (isNaN(id)) {
        const first = Number(params[0]);
        if (!isNaN(first) && store.api_providers.some(p => Number(p.id) === first)) {
          id = first;
          whereParamIdx = 0;
        }
      }
      if (isNaN(id)) {
        const last = Number(params[params.length - 1]);
        if (!isNaN(last) && store.api_providers.some(p => Number(p.id) === last)) {
          id = last;
          whereParamIdx = params.length - 1;
        }
      }
      if (isNaN(id) && store.api_providers.length === 1) {
        id = Number(store.api_providers[0].id);
      }

      const prov = store.api_providers.find(p => Number(p.id) === Number(id));
      if (prov) {
        if (lowerSql.includes('balance = $1')) {
          prov.balance = String(params[0]);
          if (params[1] && typeof params[1] === 'string' && params[1].length <= 5) prov.currency = params[1].toUpperCase();
          prov.last_checked_at = new Date().toISOString();
          prov.last_error = null;
        } else if (lowerSql.includes('last_error = $1') || lowerSql.includes('last_error = $')) {
          prov.last_error = params[0];
          prov.last_checked_at = new Date().toISOString();
        } else if (lowerSql.includes('status = $1') && params.length === 2) {
          prov.status = String(params[0]);
        } else {
          // Robust column-by-column parameter extraction
          const nameMatch = lowerSql.match(/\bname\s*=\s*\$(\d+)/i);
          if (nameMatch) {
            const v = params[parseInt(nameMatch[1], 10) - 1];
            if (v !== undefined && v !== null) prov.name = String(v).trim();
          }
          const urlMatch = lowerSql.match(/\bapi_url\s*=\s*\$(\d+)/i);
          if (urlMatch) {
            const v = params[parseInt(urlMatch[1], 10) - 1];
            if (v !== undefined && v !== null) prov.api_url = String(v).trim();
          }
          const statusMatch = lowerSql.match(/\bstatus\s*=\s*\$(\d+)/i);
          if (statusMatch) {
            const v = params[parseInt(statusMatch[1], 10) - 1];
            if (v !== undefined && v !== null) prov.status = String(v).toLowerCase();
          }
          const curMatch = lowerSql.match(/\bcurrency\s*=\s*\$(\d+)/i);
          if (curMatch) {
            const v = params[parseInt(curMatch[1], 10) - 1];
            if (v !== undefined && v !== null) prov.currency = String(v).toUpperCase();
          }
          const adapterMatch = lowerSql.match(/\badapter_type\s*=\s*\$(\d+)/i);
          if (adapterMatch) {
            const v = params[parseInt(adapterMatch[1], 10) - 1];
            if (v !== undefined && v !== null) prov.adapter_type = String(v).toLowerCase();
          }
          const encKeyMatch = lowerSql.match(/\bapi_key_encrypted\s*=\s*\$(\d+)/i);
          if (encKeyMatch) {
            const v = params[parseInt(encKeyMatch[1], 10) - 1];
            if (v !== undefined && v !== null && String(v).length > 0) {
              prov.api_key_encrypted = String(v);
              prov.last_error = null;
            }
          }
          const maskedMatch = lowerSql.match(/\bmasked_key\s*=\s*\$(\d+)/i);
          if (maskedMatch) {
            const v = params[parseInt(maskedMatch[1], 10) - 1];
            if (v !== undefined && v !== null && String(v).length > 0) {
              prov.masked_key = String(v);
            }
          }
          const priorityMatch = lowerSql.match(/\bpriority\s*=\s*\$(\d+)/i);
          if (priorityMatch) {
            const v = params[parseInt(priorityMatch[1], 10) - 1];
            if (v !== undefined && v !== null) prov.priority = parseInt(String(v), 10) || 1;
          }
        }
        prov.updated_at = new Date().toISOString();
        await syncDocToFirestore('api_providers', String(prov.id), prov, { critical: true });
        saveSnapshotToDisk();
        return { rows: [prov], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (lowerSql.startsWith('delete from api_providers')) {
      const id = Number(params[0]);
      const idx = store.api_providers.findIndex(p => p.id === id);
      if (idx !== -1) {
        const [deleted] = store.api_providers.splice(idx, 1);
        await deleteDocFromFirestore('api_providers', String(id));
        saveSnapshotToDisk();
        return { rows: [deleted], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  }

  // 5. Users
  if (primaryTable === 'users' || (!primaryTable && (lowerSql.includes('from users') || lowerSql.includes('update users') || lowerSql.includes('insert into users')))) {
    if (lowerSql.startsWith('select')) {
      // 5a. Admin report aggregation for users
      if (lowerSql.includes('total_users') || (lowerSql.includes('count(*)') && lowerSql.includes('total_user_wallet_balance'))) {
        const total = store.users.length;
        const active = store.users.filter(u => u.status === 'active').length;
        const totalBal = store.users.reduce((s, u) => s + safeMoney(u.wallet_balance), 0);
        return {
          rows: [{
            total_users: total,
            active_users: active,
            total_user_wallet_balance: totalBal.toFixed(4)
          }],
          rowCount: 1
        };
      }

      // 5a2. Referral aggregate stats on users table
      if (lowerSql.includes('active_referrers_count') || lowerSql.includes('total_referred_signups')) {
        const referrers = new Set(store.users.map(u => Number(u.referred_by_id)).filter(id => Number.isFinite(id) && id > 0));
        const referredCount = store.users.filter(u => u.referred_by_id !== null && u.referred_by_id !== undefined && Number(u.referred_by_id) > 0).length;
        return {
          rows: [{
            active_referrers_count: String(referrers.size),
            total_referred_signups: String(referredCount)
          }],
          rowCount: 1
        };
      }

      if (lowerSql.includes('count(distinct id)') && lowerSql.includes('referred_by_id = $1')) {
        const refById = Number(params[0]);
        const referred = store.users.filter(u =>
          Number(u.referred_by_id) === refById &&
          (!lowerSql.includes("status = 'active'") || String(u.status).toLowerCase() === 'active')
        );
        return { rows: [{ total: String(referred.length), count: String(referred.length) }], rowCount: 1 };
      }

      // 5b. Admin Users List with joined order totals (LEFT JOIN orders)
      if (lowerSql.includes('left join orders') || lowerSql.includes('count(o.id)') || lowerSql.includes('total_spent')) {
        let userList = [...store.users];

        // Status filter
        if (lowerSql.includes('u.status = $')) {
          const statusParam = params.find(p => typeof p === 'string' && ['active', 'suspended'].includes(p.toLowerCase()));
          if (statusParam && statusParam.toLowerCase() !== 'all') {
            userList = userList.filter(u => String(u.status).toLowerCase() === statusParam.toLowerCase());
          }
        }

        // Search filter
        const searchParam = params.find(p => typeof p === 'string' && p.startsWith('%') && p.endsWith('%'));
        if (searchParam) {
          const term = searchParam.slice(1, -1).toLowerCase().trim();
          if (term) {
            userList = userList.filter(u => 
              String(u.id).includes(term) ||
              String(u.username || '').toLowerCase().includes(term) ||
              String(u.email || '').toLowerCase().includes(term)
            );
          }
        }

        // Calculate order counts and amounts spent per user
        const orderCountMap = new Map<number, number>();
        const orderSpentMap = new Map<number, number>();
        for (const o of store.orders) {
          const uId = Number(o.user_id);
          orderCountMap.set(uId, (orderCountMap.get(uId) || 0) + 1);
          orderSpentMap.set(uId, (orderSpentMap.get(uId) || 0) + safeMoney(o.charge));
        }

        const rows = userList.map(u => {
          const uId = Number(u.id);
          return {
            ...u,
            wallet_balance: safeMoney(u.wallet_balance).toFixed(4),
            total_orders: orderCountMap.get(uId) || 0,
            total_spent: (orderSpentMap.get(uId) || 0).toFixed(4)
          };
        });

        rows.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
        return { rows, rowCount: rows.length };
      }

      if (lowerSql.includes('group by role')) {
        const grouped = new Map<string, number>();
        for (const u of store.users) {
          const r = String(u.role || 'user').toLowerCase();
          grouped.set(r, (grouped.get(r) || 0) + 1);
        }
        const rows = Array.from(grouped.entries()).map(([role, count]) => ({
          role,
          count: String(count)
        }));
        return { rows, rowCount: rows.length };
      }

      if (lowerSql.includes('count(*)')) {
        return { rows: [{ c: store.users.length, count: store.users.length, user_count: store.users.length }], rowCount: 1 };
      }

      // 5b2. Profile conflict check: (LOWER(username) = $1 OR LOWER(email) = $2) AND id != $3
      if (lowerSql.includes('id != $3') || lowerSql.includes('id <> $3')) {
        const uName = String(params[0] || '').toLowerCase().trim();
        const uEmail = String(params[1] || '').toLowerCase().trim();
        const selfId = Number(params[2]);
        const conflicts = store.users.filter(u =>
          Number(u.id) !== selfId && (
            (uName && String(u.username || '').toLowerCase().trim() === uName) ||
            (uEmail && String(u.email || '').toLowerCase().trim() === uEmail)
          )
        );
        return { rows: conflicts, rowCount: conflicts.length };
      }

      // 5b3. Referred users lookup: WHERE referred_by_id = $1
      if (lowerSql.includes('where referred_by_id = $1')) {
        const refById = Number(params[0]);
        const list = store.users
          .filter(u => Number(u.referred_by_id) === refById)
          .sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
        return { rows: list, rowCount: list.length };
      }

      // 5c. User lookup by ID (parameterized $1 or literal number e.g. WHERE id = 2)
      const litIdMatch = lowerSql.match(/where\s+(?:u\.)?id\s*=\s*(\d+)/i);
      if (
        litIdMatch ||
        lowerSql.includes('where id = $1') || 
        lowerSql.includes('where u.id = $1') ||
        lowerSql.includes('where (id = $1') ||
        lowerSql.includes('(id = $1')
      ) {
        const uId = litIdMatch ? Number(litIdMatch[1]) : Number(params[0] || 0);
        const emailParam = params[1] ? String(params[1]).toLowerCase().trim() : '';
        let found = store.users.find(u => (uId > 0 && Number(u.id) === uId) || (emailParam && String(u.email || '').toLowerCase().trim() === emailParam));
        if (!found && uId > 0) {
          found = store.users.find(u => Number(u.id) === uId);
        }

        // Check if admin filter was requested
        if (found && (lowerSql.includes("role = 'admin'") || lowerSql.includes('arifahmed87204@gmail.com'))) {
          const isAdm = found.role === 'admin' || 
            String(found.email || '').toLowerCase() === 'arifahmed87204@gmail.com' || 
            String(found.username || '').toLowerCase() === 'arifahmed56';
          if (!isAdm) {
            return { rows: [], rowCount: 0 };
          }
        }
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }

      // 5d. User existence / duplicate check: WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2)
      if (
        (lowerSql.includes('lower(username) = lower($1) or lower(email) = lower($2)') ||
         lowerSql.includes('lower(username) = $1 or lower(email) = $2') ||
         lowerSql.includes('username = $1 or email = $2')) &&
        params.length >= 2
      ) {
        const uName = String(params[0] || '').toLowerCase().trim();
        const uEmail = String(params[1] || '').toLowerCase().trim();
        const matches = store.users.filter(u => 
          (uName && String(u.username || '').toLowerCase() === uName) ||
          (uEmail && String(u.email || '').toLowerCase() === uEmail)
        );
        return { rows: matches, rowCount: matches.length };
      }

      // 5e. User login lookup: WHERE LOWER(username) = $1 OR LOWER(email) = $1 (single identifier parameter)
      if (
        (lowerSql.includes('lower(username) = $1 or lower(email) = $1') ||
         lowerSql.includes('lower(username) = lower($1) or lower(email) = lower($1)') ||
         lowerSql.includes('username = $1 or email = $1')) &&
        !lowerSql.includes('id =')
      ) {
        const identifier = String(params[0] || '').toLowerCase().trim();
        const found = store.users.find(u => 
          String(u.username || '').toLowerCase() === identifier || 
          String(u.email || '').toLowerCase() === identifier
        );
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }

      if (lowerSql.includes('where email = $1') || lowerSql.includes('where lower(email) = $1') || lowerSql.includes('where lower(email) = lower($1)')) {
        const email = String(params[0] || '').toLowerCase().trim();
        const found = store.users.find(u => String(u.email || '').toLowerCase() === email);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (lowerSql.includes('where username = $1') || lowerSql.includes('where lower(username) = $1') || lowerSql.includes('where lower(username) = lower($1)')) {
        const uname = String(params[0] || '').toLowerCase().trim();
        const found = store.users.find(u => String(u.username || '').toLowerCase() === uname);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (lowerSql.includes('where referral_code = $1') || lowerSql.includes('where upper(referral_code) = $1')) {
        const code = String(params[0] || '').toUpperCase().trim();
        const found = store.users.filter(u => String(u.referral_code || '').toUpperCase() === code);
        return { rows: found, rowCount: found.length };
      }

      // Default: list users
      return { rows: store.users, rowCount: store.users.length };
    }

    if (lowerSql.startsWith('update users')) {
      let id = NaN;
      const whereParamMatch = lowerSql.match(/where[\s\S]*\b(?:u\.)?id\s*=\s*\$(\d+)/i);
      const idLitMatch = lowerSql.match(/where\s+(?:u\.)?id\s*=\s*(\d+)/i);
      if (whereParamMatch) {
        id = Number(params[parseInt(whereParamMatch[1], 10) - 1]);
      } else if (idLitMatch) {
        id = Number(idLitMatch[1]);
      } else if (params && params.length > 0) {
        id = Number(params[params.length - 1]);
      }

      const user = Number.isFinite(id) ? store.users.find(u => Number(u.id) === Number(id)) : undefined;
      if (!user) {
        return { rows: [], rowCount: 0 };
      }

      const prevSnapshot = { ...user };

      // Extract SET section cleanly so WHERE predicates do not interfere
      const setSectionMatch = sql.match(/update\s+users\s+set\s+([\s\S]*?)(?:\s+where\s+|\s+returning\s+|;|$)/i);
      const setSql = setSectionMatch ? setSectionMatch[1] : sql;
      const setLower = setSql.toLowerCase();

      // Wallet balance mutations (strictly validate numeric finiteness)
      const walSubMatch = setLower.match(/wallet_balance\s*=\s*wallet_balance\s*-\s*\$(\d+)/i);
      const walAddMatch = setLower.match(/wallet_balance\s*=\s*wallet_balance\s*\+\s*\$(\d+)/i);
      const walSetMatch = setLower.match(/\bwallet_balance\s*=\s*\$(\d+)/i);
      if (walSubMatch) {
        const current = parseFloat(String(user.wallet_balance ?? '0'));
        const delta = parseFloat(String(params[parseInt(walSubMatch[1], 10) - 1]));
        if (!Number.isFinite(current) || !Number.isFinite(delta)) {
          throw new Error(`Invalid wallet balance arithmetic on user #${user.id}`);
        }
        user.wallet_balance = (current - delta).toFixed(4);
      } else if (walAddMatch) {
        const current = parseFloat(String(user.wallet_balance ?? '0'));
        const delta = parseFloat(String(params[parseInt(walAddMatch[1], 10) - 1]));
        if (!Number.isFinite(current) || !Number.isFinite(delta)) {
          throw new Error(`Invalid wallet balance arithmetic on user #${user.id}`);
        }
        user.wallet_balance = (current + delta).toFixed(4);
      } else if (walSetMatch) {
        const nextVal = parseFloat(String(params[parseInt(walSetMatch[1], 10) - 1]));
        if (!Number.isFinite(nextVal)) {
          throw new Error(`Invalid non-numeric wallet_balance assignment on user #${user.id}`);
        }
        user.wallet_balance = nextVal.toFixed(4);
      }

      // Named SET field extraction (by exact placeholder index!)
      const emailSetMatch = setLower.match(/\bemail\s*=\s*\$(\d+)/i);
      if (emailSetMatch) {
        const v = params[parseInt(emailSetMatch[1], 10) - 1];
        if (v !== undefined && v !== null) user.email = String(v).toLowerCase().trim();
      }
      const phoneSetMatch = setLower.match(/\bphone\s*=\s*\$(\d+)/i);
      if (phoneSetMatch) {
        const v = params[parseInt(phoneSetMatch[1], 10) - 1];
        user.phone = v ? String(v).trim() : null;
      }
      const usernameSetMatch = setLower.match(/\busername\s*=\s*\$(\d+)/i);
      if (usernameSetMatch) {
        const v = params[parseInt(usernameSetMatch[1], 10) - 1];
        if (v !== undefined && v !== null) user.username = String(v).trim();
      }
      const refCodeSetMatch = setLower.match(/\breferral_code\s*=\s*\$(\d+)/i);
      if (refCodeSetMatch) {
        const v = params[parseInt(refCodeSetMatch[1], 10) - 1];
        if (v !== undefined && v !== null) user.referral_code = String(v).trim();
      }
      const passHashSetMatch = setLower.match(/\bpassword_hash\s*=\s*\$(\d+)/i);
      if (passHashSetMatch) {
        user.password_hash = String(params[parseInt(passHashSetMatch[1], 10) - 1] || '');
      }
      if (setLower.includes("role = 'admin'")) {
        user.role = 'admin';
      } else {
        const roleSetMatch = setLower.match(/\brole\s*=\s*\$(\d+)/i);
        if (roleSetMatch) {
          user.role = String(params[parseInt(roleSetMatch[1], 10) - 1] || 'user').toLowerCase();
        }
      }
      if (setLower.includes("status = 'suspended'")) {
        user.status = 'suspended';
      } else if (setLower.includes("status = 'active'")) {
        user.status = 'active';
      } else {
        const statusSetMatch = setLower.match(/\bstatus\s*=\s*\$(\d+)/i);
        if (statusSetMatch) {
          user.status = String(params[parseInt(statusSetMatch[1], 10) - 1] || 'active').toLowerCase();
        }
      }
      const suspReasonMatch = setLower.match(/\bsuspension_reason\s*=\s*\$(\d+)/i);
      if (suspReasonMatch) {
        user.suspension_reason = String(params[parseInt(suspReasonMatch[1], 10) - 1] || '');
      }
      if (setLower.includes('suspended_at =')) {
        user.suspended_at = new Date().toISOString();
      }
      const suspByMatch = setLower.match(/\bsuspended_by_admin_id\s*=\s*\$(\d+)/i);
      if (suspByMatch) {
        const v = Number(params[parseInt(suspByMatch[1], 10) - 1]);
        user.suspended_by_admin_id = Number.isFinite(v) ? v : null;
      }
      if (setLower.includes('last_reminder_sent_at =')) {
        user.last_reminder_sent_at = new Date().toISOString();
      }

      user.updated_at = new Date().toISOString();
      try {
        await syncDocToFirestore('users', String(user.id), user, { critical: true });
      } catch (syncErr) {
        Object.assign(user, prevSnapshot);
        throw syncErr;
      }
      saveSnapshotToDisk();
      return { rows: [user], rowCount: 1 };
    }

    if (lowerSql.startsWith('insert into users')) {
      const nextId = allocateId('users');
      const parsedCols = parseInsertColumnsAndValues(sql, params);
      let username = '';
      let email = '';
      let password_hash = '';
      let phone: string | null = null;
      let role = 'user';
      let referral_code = `SOCX${nextId}${Date.now().toString(36).toUpperCase().slice(-4)}`;
      let referred_by_id: number | null = null;
      let wallet_balance = '0.0000';
      let status = 'active';

      if (parsedCols) {
        if (parsedCols.username !== undefined) username = String(parsedCols.username || '').trim();
        if (parsedCols.email !== undefined) email = String(parsedCols.email || '').toLowerCase().trim();
        if (parsedCols.phone !== undefined) phone = parsedCols.phone ? String(parsedCols.phone).trim() : null;
        if (parsedCols.password_hash !== undefined) password_hash = String(parsedCols.password_hash || '');
        if (parsedCols.role !== undefined) role = parsedCols.role ? String(parsedCols.role).trim().toLowerCase() : 'user';
        if (parsedCols.referral_code !== undefined && parsedCols.referral_code) referral_code = String(parsedCols.referral_code).trim();
        if (parsedCols.referred_by_id !== undefined && parsedCols.referred_by_id !== null) {
          const refNum = Number(parsedCols.referred_by_id);
          referred_by_id = Number.isFinite(refNum) && refNum > 0 ? refNum : null;
        }
        if (parsedCols.wallet_balance !== undefined) {
          wallet_balance = safeMoney(parsedCols.wallet_balance).toFixed(4);
        }
        if (parsedCols.status !== undefined) status = parsedCols.status ? String(parsedCols.status).trim().toLowerCase() : 'active';
      } else {
        username = String(params[0] || '').trim();
        email = String(params[1] || '').toLowerCase().trim();
        password_hash = String(params[2] || '');
        role = params[3] ? String(params[3]).trim().toLowerCase() : 'user';
      }

      // Check owner status
      if (email === 'arifahmed87204@gmail.com' || username === 'arifahmed56') {
        role = 'admin';
      }

      const userDoc = {
        id: nextId,
        username,
        email,
        password_hash,
        wallet_balance,
        currency: 'INR',
        status,
        role,
        api_key: null,
        phone,
        referral_code,
        referred_by_id,
        custom_discount_pct: '0.00',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.users.push(userDoc);
      try {
        await syncDocToFirestore('users', String(nextId), userDoc, { critical: true });
      } catch (syncErr) {
        const uIdx = store.users.indexOf(userDoc);
        if (uIdx !== -1) store.users.splice(uIdx, 1);
        throw syncErr;
      }
      saveSnapshotToDisk();
      return { rows: [userDoc], rowCount: 1 };
    }
    if (lowerSql.startsWith('delete from users')) {
      const id = Number(params[0]);
      const idx = store.users.findIndex(u => Number(u.id) === id);
      if (idx !== -1) {
        const [deleted] = store.users.splice(idx, 1);
        await deleteDocFromFirestore('users', String(id));
        saveSnapshotToDisk();
        return { rows: [deleted], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  }

  // 6. Service Categories
  if (lowerSql.includes('service_categories')) {
    if (lowerSql.startsWith('select')) {
      return { rows: store.service_categories, rowCount: store.service_categories.length };
    }
    if (lowerSql.startsWith('insert into service_categories')) {
      const nextId = allocateId('service_categories');
      const catDoc = {
        id: nextId,
        name: String(params[0] || '').trim(),
        platform: String(params[1] || 'general').toLowerCase(),
        status: 'active',
        display_order: parseInt(String(params[2] || 0), 10) || 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.service_categories.push(catDoc);
      await syncDocToFirestore('service_categories', String(nextId), catDoc);
      saveSnapshotToDisk();
      return { rows: [catDoc], rowCount: 1 };
    }
    if (lowerSql.startsWith('update service_categories')) {
      const id = Number(params[params.length - 1]);
      const cat = store.service_categories.find(c => c.id === id);
      if (cat) {
        if (params[0]) cat.name = String(params[0]);
        if (params[1]) cat.status = String(params[1]);
        cat.updated_at = new Date().toISOString();
        await syncDocToFirestore('service_categories', String(id), cat);
        saveSnapshotToDisk();
        return { rows: [cat], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (lowerSql.startsWith('delete from service_categories')) {
      const id = Number(params[0]);
      const idx = store.service_categories.findIndex(c => c.id === id);
      if (idx !== -1) {
        const [deleted] = store.service_categories.splice(idx, 1);
        await deleteDocFromFirestore('service_categories', String(id));
        saveSnapshotToDisk();
        return { rows: [deleted], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  }

  // 7. Services
  if (primaryTable === 'services' || (!primaryTable && lowerSql.includes('services') && !lowerSql.includes('service_categories') && !['orders', 'wallet_transactions'].includes(primaryTable))) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('group by platform')) {
        const grouped = new Map<string, number>();
        const activeOnly = lowerSql.includes("status = 'active'");
        for (const s of store.services) {
          if (activeOnly && String(s.status || '').toLowerCase() !== 'active') continue;
          const plat = String(s.platform || 'other').toLowerCase();
          grouped.set(plat, (grouped.get(plat) || 0) + 1);
        }
        const rows = Array.from(grouped.entries()).map(([platform, count]) => ({
          platform,
          count: String(count)
        }));
        return { rows, rowCount: rows.length };
      }

      if (lowerSql.includes('count(*)')) {
        return { rows: [{ count: store.services.length, c: store.services.length, srv_count: store.services.length }], rowCount: 1 };
      }
      if (lowerSql.includes('where id = $1') || lowerSql.includes('where s.id = $1')) {
        const sId = Number(params[0]);
        const s = store.services.find(item => Number(item.id) === sId);
        return { rows: s ? [s] : [], rowCount: s ? 1 : 0 };
      }
      // Start with all services or active-only if requested
      let list = [...store.services];
      if (lowerSql.includes("status = 'active'") || lowerSql.includes('where status = $1')) {
        list = list.filter(s => s.status === 'active');
      }

      // Provider filter
      if (lowerSql.includes('s.provider_id = $') || lowerSql.includes('provider_id = $')) {
        const provId = params.find(p => typeof p === 'number' || (typeof p === 'string' && /^\d+$/.test(p)));
        if (provId) list = list.filter(s => Number(s.provider_id) === Number(provId));
      }
      // Platform filter
      if (lowerSql.includes('platform') && lowerSql.includes('lower(')) {
        const platParam = params.find(p => typeof p === 'string' && ['instagram', 'youtube', 'facebook', 'telegram', 'tiktok', 'twitter', 'snapchat', 'spotify', 'discord', 'traffic', 'google', 'other'].includes(p.toLowerCase()));
        if (platParam) list = list.filter(s => String(s.platform || '').toLowerCase() === platParam.toLowerCase());
      }
      // Category filter
      if (lowerSql.includes('category_name = $')) {
        const catParam = params.find(p => typeof p === 'string' && !p.startsWith('%') && p !== 'active' && p !== 'inactive');
        if (catParam) list = list.filter(s => String(s.category_name || '') === catParam);
      }
      // Status filter
      if (lowerSql.includes('status = $') && !lowerSql.includes('where status = $1')) {
        const statParam = params.find(p => typeof p === 'string' && ['active', 'inactive'].includes(p.toLowerCase()));
        if (statParam) list = list.filter(s => String(s.status || '').toLowerCase() === statParam.toLowerCase());
      }
      // Search filter
      const searchParam = params.find(p => typeof p === 'string' && p.startsWith('%') && p.endsWith('%'));
      if (searchParam) {
        const term = searchParam.slice(1, -1).toLowerCase().trim();
        if (term) {
          list = list.filter(s => 
            String(s.name || '').toLowerCase().includes(term) ||
            String(s.category_name || '').toLowerCase().includes(term) ||
            String(s.provider_service_id || '').toLowerCase().includes(term)
          );
        }
      }

      if (lowerSql.includes('provider_name') || lowerSql.includes('api_providers')) {
        const providerMap = new Map(store.api_providers.map(p => [Number(p.id), p.name]));
        for (let i = 0; i < list.length; i++) {
          const s = list[i];
          (s as any).provider_name = providerMap.get(Number(s.provider_id)) || 'Manual / None';
        }
      }
      return { rows: list, rowCount: list.length };
    }

    if (lowerSql.startsWith('insert into services')) {
      const nextId = allocateId('services');
      const sDoc = {
        id: nextId,
        name: String(params[0] || ''),
        category_name: String(params[1] || 'General Services'),
        platform: String(params[2] || 'other').toLowerCase(),
        description: String(params[3] || ''),
        min_quantity: parseInt(params[4], 10) || 10,
        max_quantity: parseInt(params[5], 10) || 100000,
        provider_id: params[6] ? Number(params[6]) : null,
        provider_service_id: params[7] ? String(params[7]) : null,
        provider_rate: parseFloat(params[8]) || 0,
        rate_per_1000: parseFloat(params[9]) || 10,
        markup_percentage: parseFloat(params[10]) || 30,
        refill_available: Boolean(params[11]),
        cancel_available: Boolean(params[12]),
        average_time: String(params[13] || 'Instant - 1 Hour'),
        status: String(params[14] || 'active'),
        provider_rate_usd: 0,
        type: 'Default',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.services.push(sDoc);
      await syncDocToFirestore('services', String(nextId), sDoc);
      saveSnapshotToDisk();
      return { rows: [sDoc], rowCount: 1 };
    }

    if (lowerSql.startsWith('update services')) {
      // Bulk exchange rate recalculation from settingsRoutes
      if (lowerSql.includes('provider_rate_usd * $1')) {
        const newUsdRate = parseFloat(String(params[0] || '0'));
        if (Number.isFinite(newUsdRate) && newUsdRate > 0) {
          const changedServices: Array<{ id: string; data: any }> = [];
          const nowIso = new Date().toISOString();
          for (const s of store.services) {
            const usd = parseFloat(String(s.provider_rate_usd || '0'));
            if (Number.isFinite(usd) && usd > 0) {
              const markup = Number.isFinite(parseFloat(String(s.markup_percentage))) ? parseFloat(String(s.markup_percentage)) : 30;
              const newProvRate = Number((usd * newUsdRate).toFixed(4));
              const newRatePer1000 = Number((newProvRate * (1 + markup / 100)).toFixed(4));
              if (s.provider_rate !== newProvRate || s.rate_per_1000 !== newRatePer1000) {
                s.provider_rate = newProvRate;
                s.rate_per_1000 = newRatePer1000;
                s.updated_at = nowIso;
                changedServices.push({ id: String(s.id), data: s });
              }
            }
          }
          if (changedServices.length > 0) {
            const batchRes = await syncBatchToFirestore('services', changedServices);
            if (!batchRes.success) {
              throw new Error(batchRes.error || 'Failed to sync recalculated service rates to Firestore');
            }
            saveSnapshotToDisk();
          }
          return { rows: [], rowCount: changedServices.length };
        }
        return { rows: [], rowCount: 0 };
      }

      // Toggle status: UPDATE services SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2
      if (lowerSql.includes('status = $1') && lowerSql.includes('where id = $2')) {
        const newStat = String(params[0]);
        const sId = Number(params[1]);
        const s = store.services.find(item => Number(item.id) === sId);
        if (s) {
          s.status = newStat;
          s.updated_at = new Date().toISOString();
          await syncDocToFirestore('services', String(sId), s);
          saveSnapshotToDisk();
          return { rows: [s], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      // Full edit update: WHERE id = $16
      const sId = Number(params[15] !== undefined ? params[15] : params[params.length - 1]);
      const s = store.services.find(item => Number(item.id) === sId);
      if (s) {
        if (params[0] !== null && params[0] !== undefined) s.name = String(params[0]);
        if (params[1] !== null && params[1] !== undefined) s.category_name = String(params[1]);
        if (params[2] !== null && params[2] !== undefined) s.platform = String(params[2]);
        if (params[3] !== null && params[3] !== undefined) s.description = String(params[3]);
        if (params[4] !== null && params[4] !== undefined) s.min_quantity = parseInt(params[4], 10);
        if (params[5] !== null && params[5] !== undefined) s.max_quantity = parseInt(params[5], 10);
        if (params[6] !== null && params[6] !== undefined) s.provider_id = params[6] ? Number(params[6]) : null;
        if (params[7] !== null && params[7] !== undefined) s.provider_service_id = params[7] ? String(params[7]) : null;
        if (params[8] !== null && params[8] !== undefined) s.provider_rate = parseFloat(params[8]);
        if (params[9] !== null && params[9] !== undefined) s.rate_per_1000 = parseFloat(params[9]);
        if (params[10] !== null && params[10] !== undefined) s.markup_percentage = parseFloat(params[10]);
        if (params[11] !== null && params[11] !== undefined) s.refill_available = Boolean(params[11]);
        if (params[12] !== null && params[12] !== undefined) s.cancel_available = Boolean(params[12]);
        if (params[13] !== null && params[13] !== undefined) s.average_time = String(params[13]);
        if (params[14] !== null && params[14] !== undefined) s.status = String(params[14]);
        s.updated_at = new Date().toISOString();
        await syncDocToFirestore('services', String(sId), s);
        saveSnapshotToDisk();
        return { rows: [s], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (lowerSql.startsWith('delete from services')) {
      const sId = Number(params[0]);
      const idx = store.services.findIndex(s => Number(s.id) === sId);
      if (idx !== -1) {
        const [deleted] = store.services.splice(idx, 1);
        await deleteDocFromFirestore('services', String(sId));
        saveSnapshotToDisk();
        return { rows: [deleted], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  }

  // 8. Orders
  if (primaryTable === 'orders' || (!primaryTable && lowerSql.includes('orders'))) {
    if (lowerSql.startsWith('select')) {
      // 8a. Platform breakdown aggregation (Check first before generic total_revenue)
      if (lowerSql.includes('group by platform') || lowerSql.includes('order_count')) {
        const platformMap = new Map<string, { count: number; rev: number; profit: number }>();
        for (const o of store.orders) {
          const plat = o.platform || 'general';
          const cur = platformMap.get(plat) || { count: 0, rev: 0, profit: 0 };
          cur.count++;
          cur.rev += parseFloat(o.charge) || 0;
          cur.profit += parseFloat(o.profit) || 0;
          platformMap.set(plat, cur);
        }
        const rows = Array.from(platformMap.entries()).map(([plat, data]) => ({
          platform: plat,
          order_count: String(data.count),
          total_revenue: data.rev.toFixed(4),
          total_profit: data.profit.toFixed(4)
        })).sort((a, b) => parseFloat(b.total_revenue) - parseFloat(a.total_revenue));
        return { rows, rowCount: rows.length };
      }

      // 8b. Daily Revenue trend aggregation
      if (lowerSql.includes('date(created_at)') || lowerSql.includes('order_date')) {
        const dateMap = new Map<string, { count: number; rev: number; profit: number }>();
        for (const o of store.orders) {
          const dateStr = (o.created_at || '').slice(0, 10);
          if (!dateStr) continue;
          const cur = dateMap.get(dateStr) || { count: 0, rev: 0, profit: 0 };
          cur.count++;
          cur.rev += parseFloat(o.charge) || 0;
          cur.profit += parseFloat(o.profit) || 0;
          dateMap.set(dateStr, cur);
        }
        const rows = Array.from(dateMap.entries()).map(([d, val]) => ({
          order_date: d,
          daily_orders: String(val.count),
          daily_revenue: val.rev.toFixed(4),
          daily_profit: val.profit.toFixed(4)
        })).sort((a, b) => a.order_date.localeCompare(b.order_date)).slice(-7);
        return { rows, rowCount: rows.length };
      }

      // 8c. Admin Financial Reports - Order Overall Aggregation
      if (lowerSql.includes('total_orders') || (lowerSql.includes('count(*)') && lowerSql.includes('total_revenue'))) {
        const total = store.orders.length;
        const pending = store.orders.filter(o => o.status === 'pending').length;
        const processing = store.orders.filter(o => o.status === 'processing' || o.status === 'in_progress').length;
        const completed = store.orders.filter(o => o.status === 'completed').length;
        const cancelled = store.orders.filter(o => o.status === 'cancelled' || o.status === 'failed').length;
        const refunded = store.orders.filter(o => o.status === 'refunded').length;
        const rev = store.orders.reduce((s, o) => s + (parseFloat(o.charge) || 0), 0);
        const cost = store.orders.reduce((s, o) => s + (parseFloat(o.provider_cost) || 0), 0);
        const profit = store.orders.reduce((s, o) => s + (parseFloat(o.profit) || 0), 0);
        return {
          rows: [{
            total_orders: total,
            pending_orders: pending,
            processing_orders: processing,
            completed_orders: completed,
            cancelled_orders: cancelled,
            refunded_orders: refunded,
            total_revenue: rev.toFixed(4),
            total_provider_cost: cost.toFixed(4),
            total_profit: profit.toFixed(4)
          }],
          rowCount: 1
        };
      }

      if (lowerSql.includes('group by status')) {
        const grouped = new Map<string, number>();
        for (const o of store.orders) {
          const st = String(o.status || 'pending').toLowerCase();
          grouped.set(st, (grouped.get(st) || 0) + 1);
        }
        const rows = Array.from(grouped.entries()).map(([status, count]) => ({
          status,
          count: String(count)
        }));
        return { rows, rowCount: rows.length };
      }

      if (lowerSql.includes('count(*)')) {
        return { rows: [{ count: store.orders.length, c: store.orders.length }], rowCount: 1 };
      }

      if (lowerSql.includes('where id = $1') || lowerSql.includes('where o.id = $1')) {
        const ord = store.orders.find(o => Number(o.id) === Number(params[0]));
        if (!ord) return { rows: [], rowCount: 0 };
        const u = store.users.find(user => Number(user.id) === Number(ord.user_id));
        const prov = store.api_providers.find(p => Number(p.id) === Number(ord.provider_id));
        const s = store.services.find(srv => Number(srv.id) === Number(ord.service_id));
        const enrichedOrd = {
          ...ord,
          username: u?.username || 'Anonymous',
          email: u?.email || '-',
          phone: u?.phone || '',
          provider_name: prov?.name || 'Direct',
          category_name: s?.category_name || ''
        };
        return { rows: [enrichedOrd], rowCount: 1 };
      }

      let list = [...store.orders];

      // Handle user_id filter:
      if (lowerSql.includes('user_id = $')) {
        const uIdMatch = lowerSql.match(/user_id\s*=\s*\$(\d+)/i);
        if (uIdMatch) {
          const uId = Number(params[parseInt(uIdMatch[1], 10) - 1]);
          if (!isNaN(uId)) {
            list = list.filter(o => Number(o.user_id) === uId);
          }
        }
      }

      // Handle idempotency_key filter:
      if (lowerSql.includes('idempotency_key = $')) {
        const idemMatch = lowerSql.match(/idempotency_key\s*=\s*\$(\d+)/i);
        if (idemMatch) {
          const idemVal = String(params[parseInt(idemMatch[1], 10) - 1] || '').trim();
          if (idemVal) {
            list = list.filter(o => o.idempotency_key === idemVal);
          }
        }
      }

      // Handle status filter (supports dynamic IN ('a', 'b') lists & single status comparisons):
      const statusInMatch = lowerSql.match(/status\s+in\s*\(([^)]+)\)/i);
      if (statusInMatch) {
        const allowedStatuses = statusInMatch[1]
          .split(',')
          .map(s => s.trim().replace(/^'+|'+$/g, '').toLowerCase())
          .filter(Boolean);
        list = list.filter(o => allowedStatuses.includes(String(o.status || '').toLowerCase()));
      } else if (lowerSql.includes('status) = $') || lowerSql.includes('status = $')) {
        const stMatch = lowerSql.match(/(?:lower\(o\.)?status\)?\s*=\s*\$(\d+)/i);
        if (stMatch) {
          const stVal = String(params[parseInt(stMatch[1], 10) - 1] || '').toLowerCase();
          if (stVal && stVal !== 'all') {
            list = list.filter(o => String(o.status || '').toLowerCase() === stVal);
          }
        }
      }

      // Handle refund watchdog filter: charge > 0 and NOT EXISTS matching REFUND wallet_transaction
      if (lowerSql.includes('cast(o.charge as numeric) > 0')) {
        list = list.filter(o => safeMoney(o.charge) > 0);
      }
      if (lowerSql.includes('not exists') && lowerSql.includes("type = 'refund'")) {
        const refundedOrderIds = new Set(
          store.wallet_transactions
            .filter(w =>
              String(w.reference_type || '').toLowerCase() === 'order' &&
              w.reference_id &&
              (
                String(w.type || '').toUpperCase() === 'REFUND' ||
                (String(w.type || '').toUpperCase() === 'ORDER_PAYMENT' && safeMoney(w.amount) > 0)
              )
            )
            .map(w => String(w.reference_id).trim())
        );
        list = list.filter(o => !refundedOrderIds.has(String(o.id)));
      }

      // Handle platform filter:
      if (lowerSql.includes('platform) = $')) {
        const pMatch = lowerSql.match(/lower\(o\.platform\)\s*=\s*\$(\d+)/i);
        if (pMatch) {
          const platVal = String(params[parseInt(pMatch[1], 10) - 1] || '').toLowerCase();
          if (platVal && platVal !== 'all') {
            list = list.filter(o => String(o.platform || '').toLowerCase() === platVal);
          }
        }
      }

      // Handle search filter:
      const searchParam = params.find(p => typeof p === 'string' && p.startsWith('%') && p.endsWith('%'));
      if (searchParam) {
        const q = searchParam.slice(1, -1).toLowerCase().trim();
        if (q) {
          list = list.filter(o => {
            const u = store.users.find(user => Number(user.id) === Number(o.user_id));
            return String(o.id).includes(q) ||
              String(o.service_name || '').toLowerCase().includes(q) ||
              String(o.link || '').toLowerCase().includes(q) ||
              String(o.provider_order_id || '').toLowerCase().includes(q) ||
              (u && (String(u.username || '').toLowerCase().includes(q) || String(u.email || '').toLowerCase().includes(q)));
          });
        }
      }

      list.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));

      const limitMatch = lowerSql.match(/\blimit\s+(\d+)/i);
      const maxRows = limitMatch ? Math.min(300, parseInt(limitMatch[1], 10)) : 300;
      const enrichedList = list.slice(0, maxRows).map(o => {
        const u = store.users.find(user => Number(user.id) === Number(o.user_id));
        const prov = store.api_providers.find(p => Number(p.id) === Number(o.provider_id));
        const s = store.services.find(srv => Number(srv.id) === Number(o.service_id));
        return {
          ...o,
          username: u?.username || 'Anonymous',
          email: u?.email || '-',
          phone: u?.phone || '',
          provider_name: prov?.name || 'Direct',
          category_name: s?.category_name || ''
        };
      });

      return { rows: enrichedList, rowCount: enrichedList.length };
    }

    if (lowerSql.startsWith('insert into orders')) {
      const nextId = allocateId('orders');
      const orderDoc = {
        id: nextId,
        user_id: Number(params[0]),
        service_id: Number(params[1]),
        service_name: String(params[2] || ''),
        platform: String(params[3] || ''),
        link: String(params[4] || ''),
        quantity: Number(params[5] || 0),
        charge: safeMoney(params[6]).toFixed(4),
        provider_cost: safeMoney(params[7]).toFixed(4),
        provider_cost_usd: safeMoney(params[8]).toFixed(4),
        exchange_rate_used: String(params[9] || '88.0'),
        profit: safeMoney(params[10]).toFixed(4),
        currency: 'INR',
        provider_id: params[11] ? Number(params[11]) : 1,
        provider_status: 'pending',
        status: 'pending',
        idempotency_key: params[12] || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.orders.unshift(orderDoc);
      try {
        await syncDocToFirestore('orders', String(nextId), orderDoc, { critical: true });
      } catch (syncErr) {
        const oIdx = store.orders.indexOf(orderDoc);
        if (oIdx !== -1) store.orders.splice(oIdx, 1);
        throw syncErr;
      }
      saveSnapshotToDisk();
      return { rows: [orderDoc], rowCount: 1 };
    }

    if (lowerSql.startsWith('update orders')) {
      // Find the order ID from WHERE id = $X or WHERE id = 123 or last param
      let id = 0;
      const whereMatch = lowerSql.match(/where\s+(?:o\.)?id\s*=\s*\$(\d+)/i);
      if (whereMatch) {
        const paramIdx = parseInt(whereMatch[1], 10) - 1;
        id = Number(params[paramIdx]);
      } else {
        const litWhereMatch = lowerSql.match(/where\s+(?:o\.)?id\s*=\s*(\d+)/i);
        if (litWhereMatch) {
          id = Number(litWhereMatch[1]);
        } else if (params && params.length > 0) {
          id = Number(params[params.length - 1]);
        }
      }

      const ord = store.orders.find(o => Number(o.id) === id);
      if (ord) {
        const prevSnapshot = { ...ord };
        // 1. provider_order_id
        const pOrderIdMatch = lowerSql.match(/provider_order_id\s*=\s*\$(\d+)/i);
        if (pOrderIdMatch) {
          const val = params[parseInt(pOrderIdMatch[1], 10) - 1];
          if (val !== undefined && val !== null) ord.provider_order_id = String(val);
        }

        // 2. provider_status
        if (lowerSql.includes("provider_status = 'processing'")) {
          ord.provider_status = 'processing';
        } else if (lowerSql.includes("provider_status = 'pending'")) {
          ord.provider_status = 'pending';
        } else if (lowerSql.includes("provider_status = 'completed'")) {
          ord.provider_status = 'completed';
        } else {
          const pStatusMatch = lowerSql.match(/provider_status\s*=\s*\$(\d+)/i);
          if (pStatusMatch) {
            const val = params[parseInt(pStatusMatch[1], 10) - 1];
            if (val !== undefined && val !== null && typeof val === 'string') {
              ord.provider_status = val;
            }
          }
        }

        // 3. status
        if (lowerSql.includes("status = 'processing'")) {
          ord.status = 'processing';
        } else if (lowerSql.includes("status = 'pending'")) {
          ord.status = 'pending';
        } else if (lowerSql.includes("status = 'in_progress'")) {
          ord.status = 'in_progress';
        } else if (lowerSql.includes("status = 'completed'")) {
          ord.status = 'completed';
        } else if (lowerSql.includes("status = 'failed'")) {
          ord.status = 'failed';
        } else if (lowerSql.includes("status = 'cancelled'")) {
          ord.status = 'cancelled';
        } else if (lowerSql.includes("status = 'refunded'")) {
          ord.status = 'refunded';
        } else {
          const statusMatch = lowerSql.match(/\bstatus\s*=\s*\$(\d+)/i);
          if (statusMatch) {
            const val = params[parseInt(statusMatch[1], 10) - 1];
            if (val !== undefined && val !== null && typeof val === 'string') {
              ord.status = val.toLowerCase();
            }
          }
        }

        // 4. start_count & remains
        const startCountMatch = lowerSql.match(/start_count\s*=\s*(?:coalesce\(\s*)?\$(\d+)/i);
        if (startCountMatch) {
          const val = params[parseInt(startCountMatch[1], 10) - 1];
          if (val !== undefined && val !== null && !isNaN(Number(val))) {
            ord.start_count = Number(val);
          }
        }
        const remainsMatch = lowerSql.match(/remains\s*=\s*(?:coalesce\(\s*)?\$(\d+)/i);
        if (remainsMatch) {
          const val = params[parseInt(remainsMatch[1], 10) - 1];
          if (val !== undefined && val !== null && !isNaN(Number(val))) {
            ord.remains = Number(val);
          }
        }

        // 5. provider_error
        if (lowerSql.includes('provider_error = null')) {
          ord.provider_error = null;
        } else {
          const pErrorMatch = lowerSql.match(/provider_error\s*=\s*\$(\d+)/i);
          if (pErrorMatch) {
            const val = params[parseInt(pErrorMatch[1], 10) - 1];
            ord.provider_error = val ? String(val) : null;
          }
        }

        ord.updated_at = new Date().toISOString();
        try {
          await syncDocToFirestore('orders', String(id), ord, { critical: true });
        } catch (syncErr) {
          Object.assign(ord, prevSnapshot);
          throw syncErr;
        }
        saveSnapshotToDisk();
        return { rows: [ord], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  }

  // 9. Wallet Transactions
  if (primaryTable === 'wallet_transactions' || (!primaryTable && lowerSql.includes('wallet_transactions'))) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('reference_type =') && lowerSql.includes('reference_id = $1') && lowerSql.includes('type =')) {
        const refId = String(params[0] ?? '').trim();
        const refTypeMatch = lowerSql.match(/reference_type\s*=\s*'([^']+)'/i);
        const typeMatch = lowerSql.match(/\btype\s*=\s*'([^']+)'/i);
        const targetRefType = refTypeMatch ? refTypeMatch[1].toLowerCase() : 'order';
        const targetType = typeMatch ? typeMatch[1].toUpperCase() : 'REFUND';
        const includesLegacyPositive = lowerSql.includes("order_payment") && lowerSql.includes("> 0");
        const list = store.wallet_transactions.filter(w => {
          if (String(w.reference_type || '').toLowerCase() !== targetRefType) return false;
          if (String(w.reference_id || '').trim() !== refId) return false;
          const t = String(w.type || '').toUpperCase();
          if (t === targetType) return true;
          if (includesLegacyPositive && t === 'ORDER_PAYMENT' && safeMoney(w.amount) > 0) return true;
          return false;
        });
        return { rows: list, rowCount: list.length };
      }
      if (lowerSql.includes('where user_id = $1')) {
        const uId = Number(params[0]);
        const list = store.wallet_transactions.filter(w => Number(w.user_id) === uId).sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
        return { rows: list, rowCount: list.length };
      }
      const list = [...store.wallet_transactions].sort((a, b) => Number(b.id || 0) - Number(a.id || 0)).slice(0, 150);
      return { rows: list, rowCount: list.length };
    }

    if (lowerSql.startsWith('insert into wallet_transactions')) {
      const nextId = allocateId('wallet_transactions');
      const parsedCols = parseInsertColumnsAndValues(sql, params);

      const userId = parsedCols ? Number(parsedCols.user_id) : Number(params[0]);
      const txType = parsedCols?.type ? String(parsedCols.type) : (params[1] && typeof params[1] === 'string' && isNaN(Number(params[1])) ? String(params[1]) : 'ORDER_PAYMENT');
      const txAmountNum = parsedCols ? safeMoney(parsedCols.amount) : safeMoney(params[1]);
      const balBeforeNum = parsedCols ? safeMoney(parsedCols.balance_before) : safeMoney(params[2]);
      const balAfterNum = parsedCols ? safeMoney(parsedCols.balance_after) : safeMoney(params[3]);
      const refType = parsedCols?.reference_type ? String(parsedCols.reference_type) : 'system';
      const refId = parsedCols && parsedCols.reference_id !== undefined && parsedCols.reference_id !== null
        ? String(parsedCols.reference_id)
        : (params[4] !== undefined && params[4] !== null ? String(params[4]) : null);
      const txDesc = parsedCols ? String(parsedCols.description || '') : String(params[5] || '');
      const admIdRaw = parsedCols ? parsedCols.admin_id : params[6];
      const admId = admIdRaw !== undefined && admIdRaw !== null && Number.isFinite(Number(admIdRaw)) ? Number(admIdRaw) : null;

      const txDoc = {
        id: nextId,
        user_id: userId,
        type: txType,
        amount: txAmountNum.toFixed(4),
        balance_before: balBeforeNum.toFixed(4),
        balance_after: balAfterNum.toFixed(4),
        currency: String(parsedCols?.currency || 'INR'),
        reference_type: refType,
        reference_id: refId,
        description: txDesc,
        admin_id: admId,
        created_at: new Date().toISOString()
      };
      store.wallet_transactions.unshift(txDoc);
      try {
        await syncDocToFirestore('wallet_transactions', String(nextId), txDoc, { critical: true });
      } catch (syncErr) {
        const tIdx = store.wallet_transactions.indexOf(txDoc);
        if (tIdx !== -1) store.wallet_transactions.splice(tIdx, 1);
        throw syncErr;
      }
      saveSnapshotToDisk();
      return { rows: [txDoc], rowCount: 1 };
    }
  }

  // 10. Payment Requests
  if (primaryTable === 'payment_requests' || (!primaryTable && lowerSql.includes('payment_requests'))) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('group by status')) {
        const grouped = new Map<string, { count: number; total: number }>();
        for (const p of store.payment_requests) {
          const st = String(p.status || 'pending').toLowerCase();
          const cur = grouped.get(st) || { count: 0, total: 0 };
          cur.count++;
          cur.total += safeMoney(p.amount);
          grouped.set(st, cur);
        }
        const rows = Array.from(grouped.entries()).map(([status, agg]) => ({
          status,
          count: String(agg.count),
          total: agg.total.toFixed(4)
        }));
        return { rows, rowCount: rows.length };
      }

      if (lowerSql.includes('pending_deposits_count') || lowerSql.includes('count(*)')) {
        const pending = store.payment_requests.filter(p => p.status === 'pending');
        const approved = store.payment_requests.filter(p => p.status === 'approved');
        const pendingAmt = pending.reduce((sum, p) => sum + safeMoney(p.amount), 0);
        const approvedAmt = approved.reduce((sum, p) => sum + safeMoney(p.amount), 0);
        return {
          rows: [{
            total_payment_requests: store.payment_requests.length,
            pending_deposits_count: pending.length,
            pending_deposits_amount: pendingAmt.toFixed(4),
            approved_deposits_count: approved.length,
            total_approved_deposits: approvedAmt.toFixed(4)
          }],
          rowCount: 1
        };
      }

      if (lowerSql.includes('where id = $1') || lowerSql.includes('where id = $2')) {
        const id = Number(params[0] !== undefined ? params[0] : params[1]);
        const found = store.payment_requests.find(p => Number(p.id) === id);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }

      if (lowerSql.includes('where utr_number = $1')) {
        const utr = String(params[0] || '').toUpperCase().trim();
        const found = store.payment_requests.filter(p => String(p.utr_number || '').toUpperCase().trim() === utr);
        return { rows: found, rowCount: found.length };
      }

      if (lowerSql.includes('where user_id = $1')) {
        const uId = Number(params[0]);
        const list = store.payment_requests.filter(p => Number(p.user_id) === uId).sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
        return { rows: list, rowCount: list.length };
      }

      let prs = [...store.payment_requests];
      if (
        lowerSql.includes("where p.status = 'pending'") ||
        lowerSql.includes('where p.status = "pending"') ||
        lowerSql.includes("where status = 'pending'") ||
        lowerSql.includes('where status = "pending"')
      ) {
        prs = prs.filter(p => p.status === 'pending');
      } else if (lowerSql.includes('where p.status != \'pending\'') || lowerSql.includes("status != 'pending'")) {
        prs = prs.filter(p => p.status !== 'pending');
      } else if (lowerSql.includes('lower(p.status) = $') || lowerSql.includes('status = $1') || lowerSql.includes('status = $2')) {
        const statusParam = params.find(p => typeof p === 'string' && ['pending', 'approved', 'rejected'].includes(p.toLowerCase()));
        if (statusParam && statusParam.toLowerCase() !== 'all') {
          prs = prs.filter(p => String(p.status).toLowerCase() === statusParam.toLowerCase());
        }
      }

      // If joined with users
      if (lowerSql.includes('join users') || lowerSql.includes('u.username') || lowerSql.includes('current_user_balance')) {
        const userMap = new Map<number, any>();
        for (const u of store.users) {
          userMap.set(Number(u.id), u);
        }

        const rows = prs.map(p => {
          const u = userMap.get(Number(p.user_id));
          return {
            ...p,
            username: u?.username || 'user',
            email: u?.email || '',
            current_user_balance: u ? safeMoney(u.wallet_balance).toFixed(4) : '0.0000'
          };
        });

        rows.sort((a, b) => {
          if (lowerSql.includes('order by p.id asc')) {
            return Number(a.id || 0) - Number(b.id || 0);
          }
          return Number(b.id || 0) - Number(a.id || 0);
        });

        return { rows, rowCount: rows.length };
      }

      prs.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
      return { rows: prs, rowCount: prs.length };
    }

    if (lowerSql.startsWith('insert into payment_requests')) {
      const nextId = allocateId('payment_requests');
      const payDoc = {
        id: nextId,
        user_id: Number(params[0]),
        amount: safeMoney(params[1]).toFixed(4),
        currency: 'INR',
        payment_method: String(params[2] || 'UPI'),
        utr_number: String(params[3] || ''),
        payer_vpa_or_account: params[4] || null,
        status: 'pending',
        rejection_reason: null,
        approved_by_admin_id: null,
        approved_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.payment_requests.unshift(payDoc);
      try {
        await syncDocToFirestore('payment_requests', String(nextId), payDoc, { critical: true });
      } catch (syncErr) {
        const pIdx = store.payment_requests.indexOf(payDoc);
        if (pIdx !== -1) store.payment_requests.splice(pIdx, 1);
        throw syncErr;
      }
      saveSnapshotToDisk();
      return { rows: [payDoc], rowCount: 1 };
    }

    if (lowerSql.startsWith('update payment_requests')) {
      const whereMatch = lowerSql.match(/where[\s\S]*\bid\s*=\s*\$(\d+)/i);
      const id = whereMatch
        ? Number(params[parseInt(whereMatch[1], 10) - 1])
        : Number(params[params.length - 1]);
      const pay = Number.isFinite(id) ? store.payment_requests.find(p => Number(p.id) === id) : undefined;
      if (!pay) {
        return { rows: [], rowCount: 0 };
      }

      const prevSnapshot = { ...pay };
      const approvedByMatch = lowerSql.match(/approved_by_admin_id\s*=\s*\$(\d+)/i);
      const adminIdVal = approvedByMatch ? Number(params[parseInt(approvedByMatch[1], 10) - 1]) : NaN;
      const safeAdminId = Number.isFinite(adminIdVal) && adminIdVal > 0 ? adminIdVal : null;

      if (lowerSql.includes("status = 'approved'")) {
        pay.status = 'approved';
        pay.approved_by_admin_id = safeAdminId;
        pay.approved_at = new Date().toISOString();
      } else if (lowerSql.includes("status = 'rejected'")) {
        pay.status = 'rejected';
        const reasonParamMatch = lowerSql.match(/rejection_reason\s*=\s*\$(\d+)/i);
        const reasonLitMatch = sql.match(/rejection_reason\s*=\s*'([^']+)'/i);
        if (reasonParamMatch) {
          pay.rejection_reason = String(params[parseInt(reasonParamMatch[1], 10) - 1] || 'Rejected by administrator');
        } else if (reasonLitMatch) {
          pay.rejection_reason = reasonLitMatch[1];
        } else {
          pay.rejection_reason = 'Rejected by administrator';
        }
        pay.approved_by_admin_id = safeAdminId;
      }

      pay.updated_at = new Date().toISOString();
      try {
        await syncDocToFirestore('payment_requests', String(id), pay, { critical: true });
      } catch (syncErr) {
        Object.assign(pay, prevSnapshot);
        throw syncErr;
      }
      saveSnapshotToDisk();
      return { rows: [pay], rowCount: 1 };
    }
  }

  // 11. Support Tickets & Messages
  if (lowerSql.includes('support_tickets')) {
    if (lowerSql.startsWith('select')) {
      let list = [...store.support_tickets];
      const matchTIdParam = lowerSql.match(/where\s+(?:t\.)?id\s*=\s*\$(\d+)/);
      const matchTIdLiteral = lowerSql.match(/where\s+(?:t\.)?id\s*=\s*(\d+)/);
      const matchUIdParam = lowerSql.match(/where\s+(?:t\.)?user_id\s*=\s*\$(\d+)/);
      const matchUIdLiteral = lowerSql.match(/where\s+(?:t\.)?user_id\s*=\s*(\d+)/);

      if (matchTIdParam) {
        const targetId = Number(params[Number(matchTIdParam[1]) - 1]);
        list = list.filter(t => Number(t.id) === targetId);
      } else if (matchTIdLiteral) {
        const targetId = Number(matchTIdLiteral[1]);
        list = list.filter(t => Number(t.id) === targetId);
      } else if (matchUIdParam) {
        const targetUserId = Number(params[Number(matchUIdParam[1]) - 1]);
        list = list.filter(t => Number(t.user_id) === targetUserId);
      } else if (matchUIdLiteral) {
        const targetUserId = Number(matchUIdLiteral[1]);
        list = list.filter(t => Number(t.user_id) === targetUserId);
      }
      
      const enriched = list.map(t => {
        const u = store.users.find(usr => Number(usr.id) === Number(t.user_id));
        const msgs = store.ticket_messages.filter(m => Number(m.ticket_id) === Number(t.id));
        return {
          ...t,
          id: Number(t.id),
          user_id: Number(t.user_id),
          order_id: t.order_id || null,
          username: u?.username || 'Client',
          email: u?.email || '',
          user_name: u?.username || 'Client',
          message_count: msgs.length,
          messageCount: msgs.length,
          created_at: t.created_at || new Date().toISOString(),
          updated_at: t.updated_at || t.created_at || new Date().toISOString()
        };
      }).sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

      return { rows: enriched, rowCount: enriched.length };
    }

    if (lowerSql.startsWith('insert into support_tickets')) {
      const nextId = allocateId('support_tickets');
      let userId = Number(params[0]);
      let orderId: number | null = null;
      let subject = '';
      let category = 'general';
      let priority = 'medium';

      if (params.length >= 5) {
        // (user_id, order_id, subject, category, priority)
        orderId = params[1] ? Number(params[1]) : null;
        subject = String(params[2] || '');
        category = String(params[3] || 'order');
        priority = String(params[4] || 'medium');
      } else if (params.length === 4) {
        subject = String(params[1] || '');
        priority = String(params[2] || 'medium');
        category = String(params[3] || 'general');
      } else {
        subject = String(params[1] || '');
      }

      const u = store.users.find(usr => Number(usr.id) === userId);
      const ticketDoc = {
        id: nextId,
        user_id: userId,
        order_id: orderId,
        subject: subject,
        category: category,
        status: 'open',
        priority: priority,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.support_tickets.unshift(ticketDoc);
      await syncDocToFirestore('support_tickets', String(nextId), ticketDoc, { critical: true });
      saveSnapshotToDisk();

      const returnedDoc = {
        ...ticketDoc,
        username: u?.username || 'Client',
        email: u?.email || '',
        message_count: 0
      };
      return { rows: [returnedDoc], rowCount: 1 };
    }

    if (lowerSql.startsWith('update support_tickets')) {
      let updatedCount = 0;
      let targetId = 0;
      let newStatus = '';

      // Pattern: UPDATE support_tickets SET updated_at = CURRENT_TIMESTAMP, status = $1 WHERE id = $2
      if (params.length >= 2) {
        newStatus = String(params[0] || '').trim();
        targetId = Number(params[1]);
      } else if (params.length === 1) {
        targetId = Number(params[0]);
      }

      for (const t of store.support_tickets) {
        if (Number(t.id) === targetId) {
          if (newStatus) t.status = newStatus;
          t.updated_at = new Date().toISOString();
          updatedCount++;
          await syncDocToFirestore('support_tickets', String(t.id), t, { critical: true });
        }
      }
      if (updatedCount > 0) saveSnapshotToDisk();
      return { rows: [], rowCount: updatedCount };
    }
  }

  if (lowerSql.includes('ticket_messages')) {
    if (lowerSql.startsWith('select')) {
      let msgs = [...store.ticket_messages];
      const matchMsgTIdParam = lowerSql.match(/where\s+ticket_id\s*=\s*\$(\d+)/);
      const matchMsgTIdLiteral = lowerSql.match(/where\s+ticket_id\s*=\s*(\d+)/);
      if (matchMsgTIdParam) {
        const tId = Number(params[Number(matchMsgTIdParam[1]) - 1]);
        msgs = msgs.filter(m => Number(m.ticket_id) === tId);
      } else if (matchMsgTIdLiteral) {
        const tId = Number(matchMsgTIdLiteral[1]);
        msgs = msgs.filter(m => Number(m.ticket_id) === tId);
      }
      const formatted = msgs.map(m => {
        const role = m.sender_role || (m.sender_type === 'admin' ? 'admin' : 'user');
        const sId = Number(m.sender_id || m.user_id || 0);
        const ticket = store.support_tickets.find(tk => Number(tk.id) === Number(m.ticket_id));
        const u = role === 'user' ? (store.users.find(usr => Number(usr.id) === sId) || (ticket ? store.users.find(usr => Number(usr.id) === Number(ticket.user_id)) : null)) : null;
        const customerDisplayName = u?.username ? `@${u.username}` : (u?.email ? `@${u.email.split('@')[0]}` : 'Customer');
        return {
          ...m,
          id: Number(m.id),
          ticket_id: Number(m.ticket_id),
          ticketId: Number(m.ticket_id),
          sender_role: role,
          senderRole: role,
          sender_id: sId,
          senderId: sId,
          sender_name: role === 'admin' ? 'SociaraX Support (Admin)' : customerDisplayName,
          senderName: role === 'admin' ? 'SociaraX Support (Admin)' : customerDisplayName,
          message: m.message || (typeof m.sender_type === 'string' && m.sender_type !== 'user' && m.sender_type !== 'admin' ? m.sender_type : ''),
          created_at: m.created_at || new Date().toISOString(),
          createdAt: m.created_at || new Date().toISOString()
        };
      }).sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

      return { rows: formatted, rowCount: formatted.length };
    }

    if (lowerSql.startsWith('insert into ticket_messages')) {
      const nextId = allocateId('ticket_messages');
      let ticketId = Number(params[0]);
      let role = 'user';
      let senderId = 0;
      let message = '';

      if (params.length === 3) {
        // ticket_id, sender_id, message (sender_role was 'user' in SQL literal)
        senderId = Number(params[1] || 0);
        message = String(params[2] || '');
        role = 'user';
      } else if (params.length >= 4) {
        // ticket_id, sender_role, sender_id, message
        role = String(params[1] || 'user');
        senderId = Number(params[2] || 0);
        message = String(params[3] || '');
      }

      const u = role === 'user' ? store.users.find(usr => Number(usr.id) === senderId) : null;
      const msgDoc = {
        id: nextId,
        ticket_id: ticketId,
        sender_id: senderId,
        sender_role: role,
        sender_type: role,
        message: message,
        created_at: new Date().toISOString()
      };
      store.ticket_messages.push(msgDoc);
      await syncDocToFirestore('ticket_messages', String(nextId), msgDoc, { critical: true });
      saveSnapshotToDisk();

      const returnedDoc = {
        ...msgDoc,
        ticketId,
        senderRole: role,
        senderId,
        senderName: role === 'admin' ? 'SociaraX Support (Admin)' : (u?.username ? `@${u.username}` : 'Customer'),
        createdAt: msgDoc.created_at
      };
      return { rows: [returnedDoc], rowCount: 1 };
    }
  }

  // 12. User Banners
  if (lowerSql.includes('user_banners')) {
    if (lowerSql.startsWith('select')) {
      const activeOnly = lowerSql.includes('where is_active = true') || lowerSql.includes('where is_active = $1');
      let banners = activeOnly ? store.user_banners.filter(b => b.is_active) : [...store.user_banners];
      if (lowerSql.includes('expires_at > current_timestamp') || lowerSql.includes('expires_at > now()')) {
        const nowMs = Date.now();
        banners = banners.filter(b => !b.expires_at || new Date(b.expires_at).getTime() > nowMs);
      }
      banners.sort((a, b) => (new Date(b.published_at || 0).getTime() - new Date(a.published_at || 0).getTime()) || (Number(b.id || 0) - Number(a.id || 0)));
      const rows = banners.map(b => {
        const remaining = b.expires_at ? Math.max(0, Math.floor((new Date(b.expires_at).getTime() - Date.now()) / 1000)) : 0;
        return {
          id: b.id,
          image_url: b.image_url || null,
          target_url: b.target_url || null,
          duration_hours: Number(b.duration_hours || 24),
          published_at: b.published_at,
          expires_at: b.expires_at,
          is_active: Boolean(b.is_active),
          created_by: b.created_by,
          seconds_remaining: remaining
        };
      });
      if (lowerSql.includes('limit 1')) {
        return { rows: rows.slice(0, 1), rowCount: rows.length > 0 ? 1 : 0 };
      }
      return { rows, rowCount: rows.length };
    }
    if (lowerSql.startsWith('update user_banners')) {
      let count = 0;
      for (const b of store.user_banners) {
        if (!lowerSql.includes('where is_active = true') || b.is_active) {
          b.is_active = false;
          b.updated_at = new Date().toISOString();
          count++;
          await syncDocToFirestore('user_banners', String(b.id), b);
        }
      }
      saveSnapshotToDisk();
      return { rows: [], rowCount: count };
    }
    if (lowerSql.startsWith('insert into user_banners')) {
      const nextId = allocateId('user_banners');
      const now = new Date();
      const validHours = Number(params[2] || 24);
      const expiresAt = params[3] ? new Date(params[3]) : new Date(now.getTime() + validHours * 3600 * 1000);
      const secondsRemaining = Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
      const bannerDoc = {
        id: nextId,
        image_url: params[0] || null,
        target_url: params[1] || null,
        duration_hours: validHours,
        published_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
        is_active: true,
        created_by: Number(params[4] || 1),
        created_at: now.toISOString(),
        seconds_remaining: secondsRemaining
      };
      store.user_banners.push(bannerDoc);
      await syncDocToFirestore('user_banners', String(nextId), bannerDoc);
      saveSnapshotToDisk();
      return { rows: [bannerDoc], rowCount: 1 };
    }
    if (lowerSql.startsWith('delete from user_banners')) {
      const count = store.user_banners.length;
      for (const b of store.user_banners) {
        await deleteDocFromFirestore('user_banners', String(b.id));
      }
      store.user_banners = [];
      saveSnapshotToDisk();
      return { rows: [], rowCount: count };
    }
  }

  // 13. Referral Rewards
  if (primaryTable === 'referral_rewards' || (!primaryTable && lowerSql.includes('referral_rewards'))) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('total_rewards_count') || lowerSql.includes('total_bonus_disbursed')) {
        const totalBonus = store.referral_rewards.reduce((s, r) => s + safeMoney(r.bonus_amount), 0);
        return {
          rows: [{
            total_rewards_count: String(store.referral_rewards.length),
            total_bonus_disbursed: totalBonus.toFixed(4)
          }],
          rowCount: 1
        };
      }
      if (lowerSql.includes('count(id) as awarded') || lowerSql.includes('count(*)')) {
        const referrerId = Number(params[0] || 0);
        const awarded = store.referral_rewards.filter(r =>
          Number(r.referrer_id) === referrerId &&
          ['awarded', 'credited'].includes(String(r.status || 'credited').toLowerCase())
        ).length;
        return { rows: [{ awarded, count: awarded }], rowCount: 1 };
      }
      if (lowerSql.includes('where referred_user_id = $1')) {
        const referredId = Number(params[0] || 0);
        const found = store.referral_rewards.filter(r => Number(r.referred_user_id) === referredId);
        return { rows: found, rowCount: found.length };
      }
      const referrerId = Number(params[0] || 0);
      const list = store.referral_rewards
        .filter(r => !referrerId || Number(r.referrer_id) === referrerId)
        .map(r => {
          const refUser = store.users.find(usr => Number(usr.id) === Number(r.referrer_id));
          const u = store.users.find(usr => Number(usr.id) === Number(r.referred_user_id));
          return {
            ...r,
            referrer_username: refUser?.username || 'Referrer',
            referrer_email: refUser?.email || '',
            referred_username: u?.username || 'User',
            referred_email: u?.email || 'user@sociarax.com'
          };
        })
        .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
      return { rows: list, rowCount: list.length };
    }
    if (lowerSql.startsWith('insert into referral_rewards')) {
      const nextId = allocateId('referral_rewards');
      const parsedCols = parseInsertColumnsAndValues(sql, params);
      const rewardDoc = {
        id: nextId,
        referrer_id: parsedCols ? Number(parsedCols.referrer_id) : Number(params[0]),
        referred_user_id: parsedCols ? Number(parsedCols.referred_user_id) : Number(params[1]),
        bonus_amount: safeMoney(parsedCols ? parsedCols.bonus_amount : params[2]).toFixed(4),
        currency: String(parsedCols?.currency || 'INR'),
        status: String(parsedCols?.status || 'credited'),
        deposit_id: parsedCols?.deposit_id !== undefined && parsedCols?.deposit_id !== null ? Number(parsedCols.deposit_id) : null,
        notes: parsedCols?.notes ? String(parsedCols.notes) : '',
        created_at: new Date().toISOString()
      };
      store.referral_rewards.unshift(rewardDoc);
      try {
        await syncDocToFirestore('referral_rewards', String(nextId), rewardDoc, { critical: true });
      } catch (syncErr) {
        const rIdx = store.referral_rewards.indexOf(rewardDoc);
        if (rIdx !== -1) store.referral_rewards.splice(rIdx, 1);
        throw syncErr;
      }
      saveSnapshotToDisk();
      return { rows: [rewardDoc], rowCount: 1 };
    }
  }

  // 14. Audit Logs
  if (lowerSql.includes('audit_logs')) {
    if (lowerSql.startsWith('select')) {
      return { rows: [...store.audit_logs].slice(0, 100), rowCount: Math.min(store.audit_logs.length, 100) };
    }
    if (lowerSql.startsWith('insert into audit_logs')) {
      const nextId = allocateId('audit_logs');
      const logDoc = {
        id: nextId,
        actor_type: String(params[0] || 'admin'),
        actor_id: params[1] !== undefined ? Number(params[1]) : null,
        action: String(params[2] || ''),
        target_type: String(params[3] || ''),
        target_id: params[4] !== undefined ? String(params[4]) : null,
        details: typeof params[5] === 'object' ? JSON.stringify(params[5]) : String(params[5] || ''),
        ip_address: params[6] ? String(params[6]) : null,
        created_at: new Date().toISOString()
      };
      store.audit_logs.unshift(logDoc);
      await syncDocToFirestore('audit_logs', String(nextId), logDoc);
      saveSnapshotToDisk();
      return { rows: [logDoc], rowCount: 1 };
    }
  }

  // 15. Fraud Rejection Audits
  if (lowerSql.includes('fraud_rejection_audits')) {
    if (lowerSql.startsWith('select')) {
      return { rows: [...store.fraud_rejection_audits].slice(0, 100), rowCount: Math.min(store.fraud_rejection_audits.length, 100) };
    }
    if (lowerSql.startsWith('insert into fraud_rejection_audits')) {
      const nextId = allocateId('fraud_rejection_audits');
      const auditDoc = {
        id: nextId,
        user_id: Number(params[0]),
        payment_id: Number(params[1]),
        rejection_reason: String(params[2] || 'Fraud / Scam'),
        admin_id: Number(params[3] || 1),
        admin_email: String(params[4] || 'admin@sociarax.com'),
        suspension_action: String(params[5] || 'account_suspended'),
        details: String(params[6] || ''),
        created_at: new Date().toISOString()
      };
      store.fraud_rejection_audits.unshift(auditDoc);
      await syncDocToFirestore('fraud_rejection_audits', String(nextId), auditDoc, { critical: true });
      saveSnapshotToDisk();
      return { rows: [auditDoc], rowCount: 1 };
    }
  }

  // 16. Notifications
  if (lowerSql.includes('notifications')) {
    if (lowerSql.startsWith('select')) {
      const uId = Number(params[0] || 0);
      const list = store.notifications.filter(n => !uId || Number(n.user_id) === uId).sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
      return { rows: list, rowCount: list.length };
    }
    if (lowerSql.startsWith('insert into notifications')) {
      const nextId = allocateId('notifications');
      const notifDoc = {
        id: nextId,
        user_id: Number(params[0]),
        title: String(params[1] || ''),
        message: String(params[2] || ''),
        type: String(params[3] || 'info'),
        is_read: false,
        created_at: new Date().toISOString()
      };
      store.notifications.unshift(notifDoc);
      await syncDocToFirestore('notifications', String(nextId), notifDoc);
      saveSnapshotToDisk();
      return { rows: [notifDoc], rowCount: 1 };
    }
    if (lowerSql.startsWith('update notifications')) {
      const id = Number(params[params.length - 1]);
      const notif = store.notifications.find(n => n.id === id);
      if (notif) {
        notif.is_read = true;
        await syncDocToFirestore('notifications', String(id), notif);
        saveSnapshotToDisk();
        return { rows: [notif], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  }

  // 17. Password Resets (Secure Verified OTPs)
  if (lowerSql.includes('password_resets')) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('where token = $1') || lowerSql.includes('where token = $')) {
        const token = String(params[0]);
        const found = store.password_resets.find(p => p.token === token && !p.verified && new Date(p.expires_at).getTime() > Date.now());
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (lowerSql.includes('where identifier = $1') || lowerSql.includes('where user_id = $1')) {
        const target = params[0];
        const found = store.password_resets.filter(p => p.identifier === target || p.user_id === Number(target));
        return { rows: found, rowCount: found.length };
      }
      return { rows: store.password_resets, rowCount: store.password_resets.length };
    }
    if (lowerSql.startsWith('insert into password_resets')) {
      const nextId = allocateId('password_resets');
      const resetDoc = {
        id: nextId,
        user_id: Number(params[0]),
        identifier: String(params[1] || ''),
        otp_code: String(params[2] || ''),
        token: params[3] ? String(params[3]) : null,
        channel: String(params[4] || 'email'),
        destination: String(params[5] || ''),
        expires_at: params[6] ? new Date(params[6]).toISOString() : new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        verified: false,
        attempts: 0,
        created_at: new Date().toISOString()
      };
      store.password_resets.unshift(resetDoc);
      await syncDocToFirestore('password_resets', String(nextId), resetDoc);
      saveSnapshotToDisk();
      return { rows: [resetDoc], rowCount: 1 };
    }
    if (lowerSql.startsWith('update password_resets')) {
      const id = Number(params[params.length - 1]);
      const reset = store.password_resets.find(p => p.id === id);
      if (reset) {
        if (lowerSql.includes('verified = true')) reset.verified = true;
        if (lowerSql.includes('attempts = attempts + 1')) reset.attempts = (reset.attempts || 0) + 1;
        await syncDocToFirestore('password_resets', String(id), reset);
        saveSnapshotToDisk();
        return { rows: [reset], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (lowerSql.startsWith('delete from password_resets')) {
      const before = store.password_resets.length;
      store.password_resets = store.password_resets.filter(p => !p.verified && new Date(p.expires_at).getTime() > Date.now());
      saveSnapshotToDisk();
      return { rows: [], rowCount: before - store.password_resets.length };
    }
    return { rows: [], rowCount: 0 };
  }

  return { rows: [], rowCount: 0 };
}
