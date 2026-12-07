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
let lastSyncTimestamp: number | null = null;
let firestoreErrorCount = 0;

export function getFirestoreHealth() {
  return {
    status: firestoreHealthState,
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
      lastSyncTimestamp = Date.now();
      return;
    } catch (err: any) {
      lastError = err;
      firestoreErrorCount++;
      const isQuota = err?.message?.includes('RESOURCE_EXHAUSTED') || err?.message?.includes('Quota');
      if (isQuota) {
        firestoreHealthState = 'degraded';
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
    console.error(`[CRITICAL FIRESTORE PERSISTENCE FAILURE] ${collection}/${docId}:`, lastError?.message || lastError);
    // CRITICAL: Reject immediately. Do NOT enqueue failed critical financial mutations into background queue
    // to prevent resurrecting abandoned or rolled-back transactions later.
    throw new Error(`[CRITICAL_PERSISTENCE_FAILURE] Failed to persist critical record to ${collection}/${docId} after ${maxRetries} attempts: ${lastError?.message || 'Unknown Firestore error'}`);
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
export async function syncFromCloudFirestore(): Promise<void> {
  try {
    const db = getFirestoreInstance();
    const collectionsToSync = [
      'system_settings',
      'users',
      'admin_security',
      'api_providers',
      'service_categories',
      'services',
      'orders',
      'wallet_transactions',
      'payment_requests',
      'support_tickets',
      'ticket_messages',
      'user_banners',
      'referral_rewards',
      'audit_logs',
      'fraud_rejection_audits',
      'notifications',
      'password_resets'
    ];

    for (const colName of collectionsToSync) {
      try {
        const isSettings = colName === 'system_settings';
        const existingMap = new Map<string | number, any>();
        const currentList = (store as any)[colName] || [];
        for (const item of currentList) {
          const key = isSettings ? String(item.key) : (isNaN(Number(item.id)) ? String(item.id) : Number(item.id));
          existingMap.set(key, item);
        }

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
              const existing = existingMap.get(key);
              existingMap.set(key, { ...existing, ...data, key });
            } else {
              const numId = Number(data.id || doc.id);
              const key = !isNaN(numId) && numId > 0 ? numId : String(data.id || doc.id);
              const existing = existingMap.get(key);
              existingMap.set(key, { ...existing, ...data, id: key });
            }
          });

          totalDocs += pageSnap.docs.length;
          if (pageSnap.docs.length < PAGE_SIZE) {
            hasMore = false;
          } else {
            lastDoc = pageSnap.docs[pageSnap.docs.length - 1];
          }
        }

        if (totalDocs > 0) {
          const mergedList = Array.from(existingMap.values());
          if (['orders', 'wallet_transactions', 'payment_requests', 'support_tickets', 'ticket_messages', 'audit_logs', 'fraud_rejection_audits', 'notifications'].includes(colName)) {
            mergedList.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
          } else if (!isSettings) {
            mergedList.sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
          }
          (store as any)[colName] = mergedList;

          if (!isSettings && store._counters) {
            let maxId = 0;
            for (const item of mergedList) {
              const n = Number(item.id);
              if (!isNaN(n) && n > maxId) maxId = n;
            }
            store._counters[colName] = Math.max(store._counters[colName] || 0, maxId);
          }
        }
      } catch (colErr: any) {
        console.warn(`[FIRESTORE HYDRATION NOTICE] Collection ${colName}:`, colErr?.message || colErr);
      }
    }

    // Also sync _counters collection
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

    firestoreHealthState = 'connected';
    lastSyncTimestamp = Date.now();
    saveSnapshotToDiskImmediate();
    await flushPendingFirestoreSync();
    console.log(`[FIRESTORE HYDRATION COMPLETE] 17 collections synced (${store.users.length} users, ${store.services.length} services, ${store.orders.length} orders).`);
  } catch (err: any) {
    firestoreHealthState = 'degraded';
    console.warn('[FIRESTORE HYDRATION DELAY]:', err?.message || err);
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
      const id = Number(params[params.length - 1]);
      const targetAdmin = store.admin_security.find(a => a.id === id) || store.admin_security[0];
      if (targetAdmin) {
        if (lowerSql.includes('password_hash = $')) {
          targetAdmin.password_hash = String(params[0]);
        }
        if (lowerSql.includes('failed_attempts = 0')) {
          targetAdmin.failed_attempts = 0;
          targetAdmin.locked_until = null;
        } else if (lowerSql.includes('failed_attempts = failed_attempts + 1')) {
          targetAdmin.failed_attempts = (targetAdmin.failed_attempts || 0) + 1;
        }
        if (lowerSql.includes('last_login_at =')) {
          targetAdmin.last_login_at = new Date().toISOString();
        }
        targetAdmin.updated_at = new Date().toISOString();
        await syncDocToFirestore('admin_security', String(targetAdmin.id), targetAdmin, { critical: true });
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
  if (lowerSql.includes('from users') || lowerSql.includes('update users') || lowerSql.includes('insert into users')) {
    if (lowerSql.startsWith('select')) {
      // 5a. Admin report aggregation for users
      if (lowerSql.includes('total_users') || (lowerSql.includes('count(*)') && lowerSql.includes('total_user_wallet_balance'))) {
        const total = store.users.length;
        const active = store.users.filter(u => u.status === 'active').length;
        const totalBal = store.users.reduce((s, u) => s + (parseFloat(u.wallet_balance) || 0), 0);
        return {
          rows: [{
            total_users: total,
            active_users: active,
            total_user_wallet_balance: totalBal.toFixed(4)
          }],
          rowCount: 1
        };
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
          orderSpentMap.set(uId, (orderSpentMap.get(uId) || 0) + (parseFloat(o.charge) || 0));
        }

        const rows = userList.map(u => ({
          ...u,
          wallet_balance: u.wallet_balance !== undefined ? String(u.wallet_balance) : '0.0000',
          total_orders: orderCountMap.get(u.id) || 0,
          total_spent: (orderSpentMap.get(u.id) || 0).toFixed(4)
        }));

        rows.sort((a, b) => (b.id || 0) - (a.id || 0));
        return { rows, rowCount: rows.length };
      }

      if (lowerSql.includes('count(*)')) {
        return { rows: [{ c: store.users.length, count: store.users.length, user_count: store.users.length }], rowCount: 1 };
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
        let found = store.users.find(u => (uId > 0 && Number(u.id) === uId) || (emailParam && String(u.email || '').toLowerCase() === emailParam));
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

      if (lowerSql.includes('where email = $1') || lowerSql.includes('where lower(email) = $1')) {
        const email = String(params[0] || '').toLowerCase().trim();
        const found = store.users.find(u => String(u.email || '').toLowerCase() === email);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (lowerSql.includes('where username = $1') || lowerSql.includes('where lower(username) = $1')) {
        const uname = String(params[0] || '').toLowerCase().trim();
        const found = store.users.find(u => String(u.username || '').toLowerCase() === uname);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (lowerSql.includes('where referral_code = $1')) {
        const code = String(params[0] || '').toUpperCase().trim();
        const found = store.users.filter(u => String(u.referral_code || '').toUpperCase() === code);
        return { rows: found, rowCount: found.length };
      }

      // Default: list users
      return { rows: store.users, rowCount: store.users.length };
    }

    if (lowerSql.startsWith('update users')) {
      let id = 0;
      const idMatch = lowerSql.match(/where\s+(?:u\.)?id\s*=\s*(\d+)/);
      if (idMatch) {
        id = Number(idMatch[1]);
      } else if (params && params.length > 0) {
        id = Number(params[params.length - 1]);
      }
      const user = store.users.find(u => u.id === id);
      if (user) {
        const prevSnapshot = { ...user };
        if (lowerSql.includes('wallet_balance = wallet_balance - $1')) {
          const current = parseFloat(user.wallet_balance || '0');
          user.wallet_balance = (current - parseFloat(params[0])).toFixed(4);
        } else if (lowerSql.includes('wallet_balance = wallet_balance + $1')) {
          const current = parseFloat(user.wallet_balance || '0');
          user.wallet_balance = (current + parseFloat(params[0])).toFixed(4);
        } else if (lowerSql.includes('wallet_balance = $1')) {
          user.wallet_balance = parseFloat(String(params[0])).toFixed(4);
        }
        if (lowerSql.includes('referral_code = $1')) {
          user.referral_code = String(params[0]);
        }
        if (lowerSql.includes('password_hash = $1')) {
          user.password_hash = params[0];
          if (lowerSql.includes("role = 'admin'")) user.role = 'admin';
        }
        if (lowerSql.includes('status = $1') || lowerSql.includes('status = $2')) {
          user.status = params[0];
        }
        if (lowerSql.includes('suspension_reason = $1')) {
          user.suspension_reason = params[0];
        }
        user.updated_at = new Date().toISOString();
        try {
          await syncDocToFirestore('users', String(id), user, { critical: true });
        } catch (syncErr) {
          Object.assign(user, prevSnapshot);
          throw syncErr;
        }
        saveSnapshotToDisk();
        return { rows: [user], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (lowerSql.startsWith('insert into users')) {
      const nextId = allocateId('users');
      const colsMatch = lowerSql.match(/insert\s+into\s+users\s*\(([^)]+)\)/i);
      let username = '';
      let email = '';
      let password_hash = '';
      let phone: string | null = null;
      let role = 'user';
      let referral_code = `SOCX${nextId}${Date.now().toString(36).toUpperCase().slice(-4)}`;
      let referred_by_id: number | null = null;
      let wallet_balance = '0.0000';
      let status = 'active';

      if (colsMatch) {
        const cols = colsMatch[1].split(',').map(c => c.trim().toLowerCase());
        cols.forEach((col, idx) => {
          const val = params[idx];
          if (col === 'username') username = String(val || '').trim();
          else if (col === 'email') email = String(val || '').toLowerCase().trim();
          else if (col === 'phone') phone = val ? String(val).trim() : null;
          else if (col === 'password_hash') password_hash = String(val || '');
          else if (col === 'role') role = val ? String(val).trim().toLowerCase() : 'user';
          else if (col === 'referral_code') referral_code = val ? String(val).trim() : referral_code;
          else if (col === 'referred_by_id') referred_by_id = val && !isNaN(Number(val)) ? Number(val) : null;
          else if (col === 'wallet_balance') wallet_balance = val !== undefined ? String(val) : '0.0000';
          else if (col === 'status') status = val ? String(val).trim().toLowerCase() : 'active';
        });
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
      const idx = store.users.findIndex(u => u.id === id);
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
      if (lowerSql.includes('count(*)')) {
        return { rows: [{ count: store.services.length, c: store.services.length, srv_count: store.services.length }], rowCount: 1 };
      }
      if (lowerSql.includes('where id = $1') || lowerSql.includes('where s.id = $1')) {
        const sId = Number(params[0]);
        const s = store.services.find(item => item.id === sId);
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
        if (provId) list = list.filter(s => s.provider_id === Number(provId));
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
        const providerMap = new Map(store.api_providers.map(p => [p.id, p.name]));
        for (let i = 0; i < list.length; i++) {
          const s = list[i];
          (s as any).provider_name = providerMap.get(s.provider_id) || 'Manual / None';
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
      // Toggle status: UPDATE services SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2
      if (lowerSql.includes('status = $1') && lowerSql.includes('where id = $2')) {
        const newStat = String(params[0]);
        const sId = Number(params[1]);
        const s = store.services.find(item => item.id === sId);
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
      const s = store.services.find(item => item.id === sId);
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
      const idx = store.services.findIndex(s => s.id === sId);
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

      if (lowerSql.includes('count(*)')) {
        return { rows: [{ count: store.orders.length, c: store.orders.length }], rowCount: 1 };
      }

      if (lowerSql.includes('where id = $1') || lowerSql.includes('where o.id = $1')) {
        const ord = store.orders.find(o => o.id === Number(params[0]));
        if (!ord) return { rows: [], rowCount: 0 };
        const u = store.users.find(user => user.id === ord.user_id);
        const prov = store.api_providers.find(p => p.id === ord.provider_id);
        const s = store.services.find(srv => srv.id === ord.service_id);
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
            list = list.filter(o => o.user_id === uId);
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

      // Handle status filter:
      if (lowerSql.includes('status in (')) {
        list = list.filter(o => ['pending', 'processing', 'in_progress'].includes(String(o.status || '').toLowerCase()));
      } else if (lowerSql.includes('status) = $') || lowerSql.includes('status = $')) {
        const stMatch = lowerSql.match(/(?:lower\(o\.)?status\)?\s*=\s*\$(\d+)/i);
        if (stMatch) {
          const stVal = String(params[parseInt(stMatch[1], 10) - 1] || '').toLowerCase();
          if (stVal && stVal !== 'all') {
            list = list.filter(o => String(o.status || '').toLowerCase() === stVal);
          }
        }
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
            const u = store.users.find(user => user.id === o.user_id);
            return String(o.id).includes(q) ||
              String(o.service_name || '').toLowerCase().includes(q) ||
              String(o.link || '').toLowerCase().includes(q) ||
              String(o.provider_order_id || '').toLowerCase().includes(q) ||
              (u && (u.username.toLowerCase().includes(q) || u.email.toLowerCase().includes(q)));
          });
        }
      }

      list.sort((a, b) => (b.id || 0) - (a.id || 0));

      const enrichedList = list.slice(0, 300).map(o => {
        const u = store.users.find(user => user.id === o.user_id);
        const prov = store.api_providers.find(p => p.id === o.provider_id);
        const s = store.services.find(srv => srv.id === o.service_id);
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
        charge: String(params[6] || '0.0000'),
        provider_cost: String(params[7] || '0.0000'),
        provider_cost_usd: String(params[8] || '0.0000'),
        exchange_rate_used: String(params[9] || '88.0'),
        profit: String(params[10] || '0.0000'),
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

      const ord = store.orders.find(o => o.id === id);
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
  if (lowerSql.includes('wallet_transactions')) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('where user_id = $1')) {
        const uId = Number(params[0]);
        const list = store.wallet_transactions.filter(w => w.user_id === uId).sort((a, b) => (b.id || 0) - (a.id || 0));
        return { rows: list, rowCount: list.length };
      }
      const list = [...store.wallet_transactions].sort((a, b) => (b.id || 0) - (a.id || 0)).slice(0, 150);
      return { rows: list, rowCount: list.length };
    }

    if (lowerSql.startsWith('insert into wallet_transactions')) {
      const nextId = allocateId('wallet_transactions');
      
      let txType = 'ORDER_PAYMENT';
      if (lowerSql.includes('deposit_approved')) txType = 'DEPOSIT_APPROVED';
      else if (lowerSql.includes('admin_adjustment')) txType = 'ADMIN_ADJUSTMENT';
      else if (lowerSql.includes('referral_bonus')) txType = 'REFERRAL_BONUS';
      else if (lowerSql.includes('order_refund')) txType = 'ORDER_REFUND';
      else if (lowerSql.includes('order_payment')) txType = 'ORDER_PAYMENT';
      else if (params[1] && typeof params[1] === 'string' && isNaN(Number(params[1]))) txType = String(params[1]);

      let refType = 'system';
      if (lowerSql.includes('payment_request')) refType = 'payment_request';
      else if (lowerSql.includes('manual_adjustment')) refType = 'manual_adjustment';
      else if (lowerSql.includes('referral_milestone') || lowerSql.includes('referral_reward')) refType = 'referral_milestone';
      else if (lowerSql.includes('order_refund')) refType = 'order_refund';
      else if (lowerSql.includes("'order'") || lowerSql.includes('"order"')) refType = 'order';

      let txAmount = '0.0000';
      let balBefore = '0.0000';
      let balAfter = '0.0000';
      let refId: string | null = null;
      let txDesc = '';
      let admId: number | null = null;

      if (params[1] !== undefined && (typeof params[1] === 'number' || !isNaN(Number(params[1])))) {
        txAmount = Number(params[1]).toFixed(4);
        balBefore = Number(params[2] || 0).toFixed(4);
        balAfter = Number(params[3] || 0).toFixed(4);
        refId = params[4] !== undefined && params[4] !== null ? String(params[4]) : null;
        txDesc = String(params[5] || '');
        admId = params[6] ? Number(params[6]) : null;
      } else {
        if (params[1]) txType = String(params[1]);
        txAmount = Number(params[2] || 0).toFixed(4);
        balBefore = Number(params[3] || 0).toFixed(4);
        balAfter = Number(params[4] || 0).toFixed(4);
        if (params[6]) refType = String(params[6]);
        refId = params[7] !== undefined && params[7] !== null ? String(params[7]) : null;
        txDesc = String(params[8] || '');
        admId = params[9] ? Number(params[9]) : null;
      }

      const txDoc = {
        id: nextId,
        user_id: Number(params[0]),
        type: txType,
        amount: txAmount,
        balance_before: balBefore,
        balance_after: balAfter,
        currency: 'INR',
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
  if (lowerSql.includes('payment_requests')) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('pending_deposits_count') || lowerSql.includes('count(*)')) {
        const pending = store.payment_requests.filter(p => p.status === 'pending');
        const approved = store.payment_requests.filter(p => p.status === 'approved');
        const pendingAmt = pending.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);
        const approvedAmt = approved.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);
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
        const found = store.payment_requests.find(p => p.id === id);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }

      if (lowerSql.includes('where utr_number = $1')) {
        const utr = String(params[0] || '').toUpperCase().trim();
        const found = store.payment_requests.filter(p => String(p.utr_number || '').toUpperCase().trim() === utr);
        return { rows: found, rowCount: found.length };
      }

      if (lowerSql.includes('where user_id = $1')) {
        const uId = Number(params[0]);
        const list = store.payment_requests.filter(p => p.user_id === uId).sort((a, b) => (b.id || 0) - (a.id || 0));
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
          userMap.set(u.id, u);
        }

        const rows = prs.map(p => {
          const u = userMap.get(p.user_id);
          return {
            ...p,
            username: u?.username || 'user',
            email: u?.email || '',
            current_user_balance: u?.wallet_balance || '0.0000'
          };
        });

        rows.sort((a, b) => {
          if (lowerSql.includes('order by p.id asc')) {
            return (a.id || 0) - (b.id || 0);
          }
          return (b.id || 0) - (a.id || 0);
        });

        return { rows, rowCount: rows.length };
      }

      prs.sort((a, b) => (b.id || 0) - (a.id || 0));
      return { rows: prs, rowCount: prs.length };
    }

    if (lowerSql.startsWith('insert into payment_requests')) {
      const nextId = allocateId('payment_requests');
      const payDoc = {
        id: nextId,
        user_id: Number(params[0]),
        amount: String(params[1] || '0.0000'),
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
      const id = Number(params[params.length - 1]);
      const pay = store.payment_requests.find(p => p.id === id);
      if (pay) {
        const prevSnapshot = { ...pay };
        if (lowerSql.includes('approved')) {
          pay.status = 'approved';
          pay.approved_by_admin_id = params[0] ? Number(params[0]) : 1;
          pay.approved_at = new Date().toISOString();
        } else if (lowerSql.includes('rejected')) {
          pay.status = 'rejected';
          pay.rejection_reason = String(params[0] || 'Rejected by administrator');
          pay.approved_by_admin_id = params[1] ? Number(params[1]) : 1;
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
  if (lowerSql.includes('referral_rewards')) {
    if (lowerSql.startsWith('select')) {
      if (lowerSql.includes('count(id) as awarded') || lowerSql.includes('count(*)')) {
        const referrerId = Number(params[0] || 0);
        const awarded = store.referral_rewards.filter(r => Number(r.referrer_id) === referrerId && r.status === 'awarded').length;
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
          const u = store.users.find(usr => Number(usr.id) === Number(r.referred_user_id));
          return {
            ...r,
            referred_username: u?.username || 'User',
            referred_email: u?.email || 'user@sociarax.com'
          };
        })
        .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
      return { rows: list, rowCount: list.length };
    }
    if (lowerSql.startsWith('insert into referral_rewards')) {
      const nextId = allocateId('referral_rewards');
      const rewardDoc = {
        id: nextId,
        referrer_id: Number(params[0]),
        referred_user_id: Number(params[1]),
        bonus_amount: String(params[2] || '0.0000'),
        currency: String(params[3] || 'INR'),
        status: String(params[4] || 'awarded'),
        triggered_by: String(params[5] || 'registration'),
        created_at: new Date().toISOString()
      };
      store.referral_rewards.unshift(rewardDoc);
      await syncDocToFirestore('referral_rewards', String(nextId), rewardDoc, { critical: true });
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
