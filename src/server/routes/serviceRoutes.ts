import { Router, Request, Response } from 'express';
import { getDbPool, getActiveDataBackend } from '../db';
import { requireAdminAuth } from '../auth';
import { providerRegistry } from '../providers/providerRegistry';
import { getDataStore, syncDocToFirestore, syncBatchToFirestore, allocateId, saveSnapshotToDisk, saveSnapshotToDiskImmediate, logMemoryUsage } from '../firestore/firestoreSqlBridge';

export const serviceRouter = Router();

// Global Synchronization Mutex: guarantees at most ONE catalog sync/scan executes across entire server with 60s auto-expiry
let isCatalogSyncInProgress = false;
let syncLockAcquiredAt = 0;
const SYNC_LOCK_TIMEOUT_MS = 60 * 1000;

export function isSyncInProgress(): boolean {
  if (isCatalogSyncInProgress && Date.now() - syncLockAcquiredAt > SYNC_LOCK_TIMEOUT_MS) {
    console.warn('[SYNC LOCK AUTO-EXPIRE] Clearing stale sync lock after 60s timeout.');
    isCatalogSyncInProgress = false;
    syncLockAcquiredAt = 0;
  }
  return isCatalogSyncInProgress;
}

export function tryAcquireSyncLock(): boolean {
  const now = Date.now();
  if (isCatalogSyncInProgress) {
    if (now - syncLockAcquiredAt > SYNC_LOCK_TIMEOUT_MS) {
      console.warn('[SYNC LOCK AUTO-EXPIRE] Previous sync lock timed out after 60s. Forcing lock release and re-acquiring.');
      isCatalogSyncInProgress = true;
      syncLockAcquiredAt = now;
      return true;
    }
    return false;
  }
  isCatalogSyncInProgress = true;
  syncLockAcquiredAt = now;
  return true;
}

export function releaseSyncLock(): void {
  isCatalogSyncInProgress = false;
  syncLockAcquiredAt = 0;
}

// In-memory cache for default public services catalog (30s TTL)
let cachedPublicServicesPayload: any = null;
let cachedPublicServicesTimestamp = 0;
const PUBLIC_SERVICES_CACHE_TTL = 30 * 1000;

export function invalidatePublicServicesCache() {
  cachedPublicServicesPayload = null;
  cachedPublicServicesTimestamp = 0;
}

// ==========================================
// CUSTOMER-FACING SERVICES (SANITIZED)
// ==========================================

/**
 * GET /api/services
 * Public / User service catalog.
 * ONLY exposes SociaraX customer fields. Provider cost and IDs are strictly hidden.
 */
serviceRouter.get('/', async (req: Request, res: Response): Promise<void> => {
  const { platform, category, search } = req.query;

  // Serve from in-memory cache if default query and cache is warm
  const isDefaultQuery = !platform && !category && !search;
  const now = Date.now();
  if (isDefaultQuery && cachedPublicServicesPayload && (now - cachedPublicServicesTimestamp < PUBLIC_SERVICES_CACHE_TTL)) {
    res.json(cachedPublicServicesPayload);
    return;
  }

  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {

    let query = `
      SELECT 
        id, 
        name, 
        category_name, 
        platform, 
        description, 
        type,
        min_quantity, 
        max_quantity, 
        rate_per_1000, 
        refill_available, 
        cancel_available, 
        dripfeed_available,
        average_time,
        status,
        display_order
      FROM services
      WHERE status = 'active'
    `;
    const params: any[] = [];

    if (platform && platform !== 'all') {
      params.push(String(platform).toLowerCase());
      query += ` AND LOWER(platform) = $${params.length}`;
    }

    if (category && category !== 'all') {
      params.push(String(category));
      query += ` AND category_name = $${params.length}`;
    }

    if (search) {
      params.push(`%${String(search).trim()}%`);
      query += ` AND (name ILIKE $${params.length} OR description ILIKE $${params.length} OR category_name ILIKE $${params.length})`;
    }

    query += ' ORDER BY display_order ASC, category_name ASC, id ASC';

    const result = await db.query(query, params);

    // Derive unique categories and platforms from rows in memory (zero DB latency)
    // If filtered, fetch full distinct active categories/platforms in parallel
    let categories: string[];
    let platforms: string[];

    if (!platform && !category && !search) {
      categories = Array.from(new Set<string>(result.rows.map(r => String(r.category_name || '')))).filter(Boolean).sort();
      platforms = Array.from(new Set<string>(result.rows.map(r => String(r.platform || '')))).filter(Boolean).sort();
    } else {
      const catResult = await db.query(`
        SELECT DISTINCT category_name, platform 
        FROM services 
        WHERE status = 'active' 
        ORDER BY category_name ASC
      `);
      categories = Array.from(new Set<string>(catResult.rows.map(r => String(r.category_name || '')))).filter(Boolean);
      platforms = Array.from(new Set<string>(catResult.rows.map(r => String(r.platform || '')))).filter(Boolean);
    }

    const payload = {
      success: true,
      services: result.rows.map(row => ({
        id: row.id,
        name: row.name,
        category: row.category_name,
        platform: row.platform,
        description: row.description || '',
        type: row.type || 'Default',
        min: parseInt(row.min_quantity, 10),
        max: parseInt(row.max_quantity, 10),
        rate: parseFloat(row.rate_per_1000), // SociaraX customer rate per 1000
        refill: Boolean(row.refill_available),
        cancel: Boolean(row.cancel_available),
        dripfeed: Boolean(row.dripfeed_available),
        averageTime: row.average_time || 'Instant - 1 Hour'
      })),
      categories,
      platforms
    };

    if (isDefaultQuery) {
      cachedPublicServicesPayload = payload;
      cachedPublicServicesTimestamp = Date.now();
    }

    res.json(payload);
  } catch (err: any) {
    console.error('[SERVICES FETCH ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to load services' });
  }
});

// ==========================================
// ADMIN SERVICES MANAGEMENT
// ==========================================

/**
 * GET /api/admin/services
 * Admin catalog with provider cost, markup, profit calculation, and provider mapping.
 */
serviceRouter.get('/admin', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    const { platform, category, status, search, providerId } = req.query;

    let query = `
      SELECT 
        s.id, 
        s.name, 
        s.category_name, 
        s.platform, 
        s.description, 
        s.type,
        s.min_quantity, 
        s.max_quantity, 
        s.provider_id,
        s.provider_service_id,
        s.provider_rate,
        COALESCE(s.provider_rate_usd, 0) AS provider_rate_usd,
        s.rate_per_1000, 
        s.markup_percentage,
        s.markup_fixed,
        s.refill_available, 
        s.cancel_available, 
        s.dripfeed_available,
        s.average_time,
        s.status,
        s.display_order,
        s.created_at,
        p.name AS provider_name
      FROM services s
      LEFT JOIN api_providers p ON s.provider_id = p.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (platform && platform !== 'all') {
      params.push(String(platform).toLowerCase());
      query += ` AND LOWER(s.platform) = $${params.length}`;
    }

    if (category && category !== 'all') {
      params.push(String(category));
      query += ` AND s.category_name = $${params.length}`;
    }

    if (status && status !== 'all') {
      params.push(String(status));
      query += ` AND s.status = $${params.length}`;
    }

    if (providerId && providerId !== 'all') {
      params.push(parseInt(String(providerId), 10));
      query += ` AND s.provider_id = $${params.length}`;
    }

    if (search) {
      params.push(`%${String(search).trim()}%`);
      query += ` AND (s.name ILIKE $${params.length} OR s.provider_service_id ILIKE $${params.length} OR s.category_name ILIKE $${params.length})`;
    }

    query += ' ORDER BY s.display_order ASC, s.id ASC';

    const result = await db.query(query, params);

    const services = result.rows.map(row => {
      const providerRate = parseFloat(row.provider_rate) || 0;
      const providerRateUsd = parseFloat(row.provider_rate_usd) || 0;
      const sellingRate = parseFloat(row.rate_per_1000) || 0;
      const profitPer1000 = Math.max(0, sellingRate - providerRate);
      const profitMarginPct = sellingRate > 0 ? ((profitPer1000 / sellingRate) * 100).toFixed(1) : '0';

      return {
        id: row.id,
        name: row.name,
        category: row.category_name,
        platform: row.platform,
        description: row.description || '',
        type: row.type || 'Default',
        min: parseInt(row.min_quantity, 10),
        max: parseInt(row.max_quantity, 10),
        providerId: row.provider_id,
        providerName: row.provider_name || 'Manual / None',
        providerServiceId: row.provider_service_id || '',
        providerRate,
        providerRateUsd,
        sellingRate,
        markupPercentage: parseFloat(row.markup_percentage) || 0,
        markupFixed: parseFloat(row.markup_fixed) || 0,
        profitPer1000,
        profitMarginPct,
        refill: Boolean(row.refill_available),
        cancel: Boolean(row.cancel_available),
        dripfeed: Boolean(row.dripfeed_available),
        averageTime: row.average_time || 'Instant',
        status: row.status,
        displayOrder: row.display_order,
        createdAt: row.created_at
      };
    });

    res.json({ success: true, services });
  } catch (err: any) {
    console.error('[ADMIN SERVICES ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to load admin services' });
  }
});

/**
 * POST /api/admin/services
 * Create new service in SociaraX
 */
serviceRouter.post('/admin', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    const {
      name,
      category,
      platform,
      description,
      minQuantity = 10,
      maxQuantity = 100000,
      providerId,
      providerServiceId,
      providerRate = 0,
      sellingRate,
      markupPercentage = 30,
      refill = false,
      cancel = false,
      averageTime = 'Instant - 1 Hour',
      status = 'active'
    } = req.body;

    if (!name || !category || !platform || sellingRate === undefined) {
      res.status(400).json({ success: false, error: 'Service name, category, platform, and selling rate are required.' });
      return;
    }

    const cleanSellingRate = parseFloat(sellingRate);
    const cleanProviderRate = parseFloat(providerRate) || 0;

    const insertRes = await db.query(`
      INSERT INTO services (
        name, category_name, platform, description, min_quantity, max_quantity,
        provider_id, provider_service_id, provider_rate, rate_per_1000, markup_percentage,
        refill_available, cancel_available, average_time, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING id, name, category_name, platform, rate_per_1000, status
    `, [
      name.trim(),
      category.trim(),
      platform.trim().toLowerCase(),
      description || '',
      parseInt(minQuantity, 10),
      parseInt(maxQuantity, 10),
      providerId ? parseInt(providerId, 10) : null,
      providerServiceId ? String(providerServiceId).trim() : null,
      cleanProviderRate,
      cleanSellingRate,
      parseFloat(markupPercentage) || 0,
      Boolean(refill),
      Boolean(cancel),
      averageTime || 'Instant',
      status || 'active'
    ]);

    res.json({ success: true, service: insertRes.rows[0], message: 'Service created successfully' });
  } catch (err: any) {
    console.error('[SERVICE CREATE ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to create service' });
  }
});

/**
 * PUT /api/admin/services/:id
 * Update existing service pricing, description, provider mapping, or status
 */
serviceRouter.put('/admin/:id', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const serviceId = parseInt(req.params.id, 10);
  if (isNaN(serviceId)) {
    res.status(400).json({ success: false, error: 'Invalid service ID' });
    return;
  }

  try {
    const {
      name,
      category,
      platform,
      description,
      minQuantity,
      maxQuantity,
      providerId,
      providerServiceId,
      providerRate,
      sellingRate,
      markupPercentage,
      refill,
      cancel,
      averageTime,
      status
    } = req.body;

    const currentRes = await db.query('SELECT * FROM services WHERE id = $1', [serviceId]);
    if (currentRes.rowCount === 0) {
      res.status(404).json({ success: false, error: 'Service not found' });
      return;
    }

    const current = currentRes.rows[0];

    const updated = await db.query(`
      UPDATE services
      SET 
        name = COALESCE($1, name),
        category_name = COALESCE($2, category_name),
        platform = COALESCE($3, platform),
        description = COALESCE($4, description),
        min_quantity = COALESCE($5, min_quantity),
        max_quantity = COALESCE($6, max_quantity),
        provider_id = $7,
        provider_service_id = $8,
        provider_rate = COALESCE($9, provider_rate),
        rate_per_1000 = COALESCE($10, rate_per_1000),
        markup_percentage = COALESCE($11, markup_percentage),
        refill_available = COALESCE($12, refill_available),
        cancel_available = COALESCE($13, cancel_available),
        average_time = COALESCE($14, average_time),
        status = COALESCE($15, status),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $16
      RETURNING *
    `, [
      name !== undefined ? name.trim() : null,
      category !== undefined ? category.trim() : null,
      platform !== undefined ? platform.trim().toLowerCase() : null,
      description !== undefined ? description : null,
      minQuantity !== undefined ? parseInt(minQuantity, 10) : null,
      maxQuantity !== undefined ? parseInt(maxQuantity, 10) : null,
      providerId !== undefined ? (providerId ? parseInt(providerId, 10) : null) : current.provider_id,
      providerServiceId !== undefined ? (providerServiceId ? String(providerServiceId).trim() : null) : current.provider_service_id,
      providerRate !== undefined ? parseFloat(providerRate) : null,
      sellingRate !== undefined ? parseFloat(sellingRate) : null,
      markupPercentage !== undefined ? parseFloat(markupPercentage) : null,
      refill !== undefined ? Boolean(refill) : null,
      cancel !== undefined ? Boolean(cancel) : null,
      averageTime !== undefined ? averageTime : null,
      status !== undefined ? status : null,
      serviceId
    ]);

    res.json({ success: true, service: updated.rows[0], message: 'Service updated successfully' });
  } catch (err: any) {
    console.error('[SERVICE UPDATE ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to update service' });
  }
});

/**
 * DELETE /api/admin/services/:id
 * Remove a service from the database (Admin only)
 */
serviceRouter.delete('/admin/:id', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const serviceId = parseInt(req.params.id, 10);
  if (isNaN(serviceId)) {
    res.status(400).json({ success: false, error: 'Invalid service ID' });
    return;
  }

  try {
    const result = await db.query('DELETE FROM services WHERE id = $1 RETURNING id, name', [serviceId]);
    if (result.rowCount === 0) {
      res.status(404).json({ success: false, error: 'Service not found or already deleted' });
      return;
    }

    res.json({ 
      success: true, 
      message: `Service #${serviceId} (${result.rows[0].name}) was removed successfully.`,
      deletedId: serviceId
    });
  } catch (err: any) {
    console.error('[SERVICE DELETE ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to delete service. It may be linked to existing orders.' });
  }
});

/**
 * PATCH /api/admin/services/:id/toggle-status
 * Toggle service active/inactive status (Admin only)
 */
serviceRouter.patch('/admin/:id/toggle-status', requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const serviceId = parseInt(req.params.id, 10);
  if (isNaN(serviceId)) {
    res.status(400).json({ success: false, error: 'Invalid service ID' });
    return;
  }

  try {
    const current = await db.query('SELECT id, status, name FROM services WHERE id = $1', [serviceId]);
    if (current.rowCount === 0) {
      res.status(404).json({ success: false, error: 'Service not found' });
      return;
    }

    const newStatus = current.rows[0].status === 'active' ? 'inactive' : 'active';
    await db.query('UPDATE services SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [newStatus, serviceId]);

    res.json({
      success: true,
      message: `Service #${serviceId} status changed to ${newStatus}.`,
      status: newStatus
    });
  } catch (err: any) {
    console.error('[SERVICE STATUS TOGGLE ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to toggle service status' });
  }
});

/**
 * POST /api/admin/services/sync
 * Admin: Synchronize services from provider API to Neon database
 * Checks existing IDs, updates rates/mappings, adds new services safely. NEVER drops or deletes.
 */
serviceRouter.post(['/admin/sync', '/sync'], requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  if (!tryAcquireSyncLock()) {
    res.status(429).json({
      success: false,
      busy: true,
      error: 'A service catalog synchronization is already running. Please wait a moment.'
    });
    return;
  }

  const { providerId, defaultMarkupPct = 35, usdToInrRate } = req.body;

  try {
    const providerInfo = await providerRegistry.getActiveProvider(providerId ? parseInt(providerId, 10) : undefined);
    if (!providerInfo) {
      res.status(400).json({ 
        success: false, 
        error: 'No active provider configured. Please add an API Provider or check LUVSMM_API_KEY in environment.' 
      });
      return;
    }

    const apiKey = (req.body?.apiKey ? String(req.body.apiKey).trim() : '') ||
                   (req.headers['x-api-key'] as string) ||
                   (req.headers['x-provider-api-key'] as string) ||
                   providerInfo.apiKey ||
                   (process.env.LUVSMM_API_KEY?.trim() || '');

    if (!apiKey) {
      res.status(400).json({
        success: false,
        error: `Provider "${providerInfo.name}" is missing an API Key. Please update it in API Providers.`
      });
      return;
    }
    providerInfo.apiKey = apiKey;

    // Get current USD to INR exchange rate from settings
    let usdRate = 88.0;
    if (usdToInrRate && !isNaN(parseFloat(usdToInrRate))) {
      usdRate = parseFloat(usdToInrRate);
    } else {
      const settingRes = await db.query("SELECT value FROM system_settings WHERE key = 'usd_to_inr_rate'");
      if (settingRes.rowCount && settingRes.rowCount > 0) {
        usdRate = parseFloat(settingRes.rows[0].value) || 88.0;
      }
    }

    console.log(`[SERVICE SYNC] Starting full catalog sync for provider "${providerInfo.name}" (${providerInfo.apiUrl}) with USD/INR rate = ₹${usdRate}...`);
    const providerResult = await providerInfo.adapter.getServices(providerInfo.apiUrl, providerInfo.apiKey);

    if (!providerResult.success || !providerResult.services || providerResult.services.length === 0) {
      res.status(400).json({
        success: false,
        error: providerResult.error || 'Failed to fetch services from provider (empty or invalid response)'
      });
      return;
    }

    const fetchedServices = providerResult.services;
    const markupPct = Math.max(0, parseFloat(defaultMarkupPct) || 35);

    const ingestResult = await ingestProviderServicesToDatabase(providerInfo, fetchedServices, markupPct, usdRate);
    res.status(ingestResult.success ? 200 : 500).json(ingestResult);
  } catch (err: any) {
    console.error('[SERVICE SYNC ERROR]:', err);
    res.status(500).json({ success: false, error: `Sync failed: ${err.message}` });
  } finally {
    releaseSyncLock();
  }
});

/**
 * Universal Service Ingestion Engine
 * Ingests, normalizes, maps, and persists 100% of upstream provider services to database.
 * Optimized for zero downtime, sub-second execution, and zero interference with user ordering.
 */
export async function ingestProviderServicesToDatabase(
  providerInfo: { id: number; name: string; apiUrl?: string; apiKey?: string; adapter?: any; adapter_type?: string },
  fetchedServices: any[],
  defaultMarkupPct: number = 30,
  usdRate: number = 88.0
) {
  const memBefore = logMemoryUsage(`SYNC_START_${providerInfo.name || 'PROVIDER'}`);
  const markupPct = Math.max(0, parseFloat(String(defaultMarkupPct)) || 30);
  const skippedItems: { serviceId?: string; name?: string; reason: string }[] = [];
  const validProviderMap = new Map<string, any>();
  const providerDuplicateIds: string[] = [];

  for (const item of fetchedServices) {
    if (!item || (!item.service && item.service !== 0)) {
      skippedItems.push({ reason: 'Missing or empty service ID', name: item?.name });
      continue;
    }
    const pId = String(item.service).trim();
    if (!pId) {
      skippedItems.push({ reason: 'Blank service ID', name: item?.name });
      continue;
    }
    if (validProviderMap.has(pId)) {
      providerDuplicateIds.push(pId);
    } else {
      validProviderMap.set(pId, item);
    }
  }

  const totalValidProviderCount = validProviderMap.size;
  const providerIdSet = new Set<string>(validProviderMap.keys());
  const isFirestorePrimary = getActiveDataBackend() === 'firestore' || !process.env.DATABASE_URL;

  if (isFirestorePrimary) {
    const store = getDataStore();
    const targetProvId = Number(providerInfo.id) || 1;
    let addedCount = 0;
    let updatedCount = 0;
    let reactivatedCount = 0;
    let deactivatedCount = 0;
    let unchangedCount = 0;
    const dirtyServiceDocs: any[] = [];
    const dirtyCategoryDocs: any[] = [];

    // Pre-clean historical duplicates in store.services to guarantee 1:1 catalog mapping
    const seenServiceKeys = new Set<string>();
    const uniqueServices: any[] = [];
    for (const s of store.services) {
      if (s.provider_service_id) {
        const key = `${Number(s.provider_id) || targetProvId}_${String(s.provider_service_id).trim()}`;
        if (!seenServiceKeys.has(key)) {
          seenServiceKeys.add(key);
          uniqueServices.push(s);
        }
      } else {
        uniqueServices.push(s);
      }
    }
    store.services = uniqueServices;
    seenServiceKeys.clear();

    // Pre-index existing services for this provider in O(N) once for O(1) constant time lookups
    const existingServiceMap = new Map<string, any>();
    for (const s of store.services) {
      if (s.provider_service_id && (!s.provider_id || Number(s.provider_id) === targetProvId)) {
        existingServiceMap.set(String(s.provider_service_id).trim(), s);
      }
    }

    const existingCategorySet = new Set<string>();
    for (const c of store.service_categories) {
      if (c.name) {
        existingCategorySet.add(c.name.toLowerCase().trim());
      }
    }

    // 1. Process all valid provider services in memory in O(1) per service
    for (const [provServiceId, item] of validProviderMap.entries()) {
      const provRateUsd = parseFloat(String(item.rate)) || 0;
      const provRateInr = Number((provRateUsd * usdRate).toFixed(4));
      const categoryName = item.category || 'General Services';

      const isUpstreamActive = (item as any).status !== 'inactive' && 
                               (item as any).status !== 'disabled' && 
                               (item as any).status !== 0 && 
                               (item as any).active !== false;

      // Exhaustive platform detection
      const lowerName = `${item.name} ${categoryName}`.toLowerCase();
      let platform = 'other';
      if (lowerName.includes('instagram') || lowerName.includes('ig ') || lowerName.includes('ig_') || lowerName.includes('insta') || lowerName.includes('threads')) platform = 'instagram';
      else if (lowerName.includes('youtube') || lowerName.includes('yt ') || lowerName.includes('yt_') || lowerName.includes('shorts')) platform = 'youtube';
      else if (lowerName.includes('facebook') || lowerName.includes('fb ') || lowerName.includes('fb_')) platform = 'facebook';
      else if (lowerName.includes('telegram') || lowerName.includes('tg ') || lowerName.includes('tg_')) platform = 'telegram';
      else if (lowerName.includes('tiktok') || lowerName.includes('tik tok') || lowerName.includes('tt ')) platform = 'tiktok';
      else if (lowerName.includes('twitter') || lowerName.includes('tweet') || lowerName.includes('x.com') || lowerName.includes(' x ') || lowerName.includes('x post') || lowerName.includes('x follower')) platform = 'twitter';
      else if (lowerName.includes('snapchat') || lowerName.includes('snap ') || lowerName.includes('snap score') || lowerName.includes('spotlight')) platform = 'snapchat';
      else if (lowerName.includes('spotify') || lowerName.includes('podcast')) platform = 'spotify';
      else if (lowerName.includes('discord')) platform = 'discord';
      else if (lowerName.includes('linkedin')) platform = 'linkedin';
      else if (lowerName.includes('pinterest')) platform = 'pinterest';
      else if (lowerName.includes('twitch')) platform = 'twitch';
      else if (lowerName.includes('traffic') || lowerName.includes('website visitor')) platform = 'traffic';
      else if (lowerName.includes('google') || lowerName.includes('review') || lowerName.includes('play store')) platform = 'google';

      const minQty = parseInt(String(item.min), 10) || 10;
      const maxQty = parseInt(String(item.max), 10) || 100000;
      const refill = Boolean(item.refill);
      const cancel = Boolean(item.cancel);
      const targetStatus = isUpstreamActive ? 'active' : 'inactive';

      const existing = existingServiceMap.get(provServiceId);

      if (existing) {
        const wasInactive = existing.status === 'inactive';
        if (wasInactive && isUpstreamActive) {
          reactivatedCount++;
        }

        const existingMarkup = Number.isFinite(parseFloat(existing.markup_percentage)) ? parseFloat(existing.markup_percentage) : markupPct;
        const sellingPrice = provRateInr > 0 ? Number((provRateInr * (1 + existingMarkup / 100)).toFixed(4)) : (parseFloat(existing.rate_per_1000) || 10);
        const nextName = item.name || existing.name;

        const hasChanged = 
          Number(existing.provider_id || 0) !== targetProvId ||
          existing.name !== nextName ||
          existing.category_name !== categoryName ||
          existing.platform !== platform ||
          Number(existing.provider_rate) !== provRateInr ||
          Number(existing.provider_rate_usd) !== provRateUsd ||
          Number(existing.rate_per_1000) !== sellingPrice ||
          Number(existing.markup_percentage) !== existingMarkup ||
          Number(existing.min_quantity) !== minQty ||
          Number(existing.max_quantity) !== maxQty ||
          existing.status !== targetStatus ||
          Boolean(existing.refill_available) !== refill ||
          Boolean(existing.cancel_available) !== cancel;

        if (hasChanged) {
          existing.provider_id = targetProvId;
          existing.name = nextName;
          existing.category_name = categoryName;
          existing.platform = platform;
          existing.description = item.description || (item as any).desc || existing.description;
          existing.type = item.type || existing.type || 'Default';
          existing.min_quantity = minQty;
          existing.max_quantity = maxQty;
          existing.provider_rate = provRateInr;
          existing.provider_rate_usd = provRateUsd;
          existing.rate_per_1000 = sellingPrice;
          existing.markup_percentage = existingMarkup;
          existing.refill_available = refill;
          existing.cancel_available = cancel;
          existing.status = targetStatus;
          existing.updated_at = new Date().toISOString();

          dirtyServiceDocs.push(existing);
          updatedCount++;
        } else {
          unchangedCount++;
        }
      } else {
        // New service from provider
        const nextId = allocateId('services');
        const sellingPrice = provRateInr > 0 ? Number((provRateInr * (1 + markupPct / 100)).toFixed(4)) : 10;
        const newDoc = {
          id: nextId,
          name: item.name || '',
          category_name: categoryName,
          platform,
          description: item.description || (item as any).desc || '',
          type: item.type || 'Default',
          min_quantity: minQty,
          max_quantity: maxQty,
          provider_rate: provRateInr,
          provider_rate_usd: provRateUsd,
          rate_per_1000: sellingPrice,
          markup_percentage: markupPct,
          refill_available: refill,
          cancel_available: cancel,
          average_time: 'Instant - 1 Hour',
          status: targetStatus,
          provider_id: targetProvId,
          provider_service_id: provServiceId,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        store.services.push(newDoc);
        existingServiceMap.set(provServiceId, newDoc);
        dirtyServiceDocs.push(newDoc);
        addedCount++;
      }

      // Ensure category is in store
      const normCat = categoryName.toLowerCase().trim();
      if (!existingCategorySet.has(normCat)) {
        const catId = allocateId('service_categories');
        const newCat = {
          id: catId,
          name: categoryName,
          platform,
          status: 'active',
          display_order: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        store.service_categories.push(newCat);
        existingCategorySet.add(normCat);
        dirtyCategoryDocs.push(newCat);
      }
    }

    existingServiceMap.clear();
    existingCategorySet.clear();

    // 2. Mark discontinued services inactive (never delete so user order history is 100% preserved)
    for (const s of store.services) {
      if ((Number(s.provider_id) === targetProvId || !s.provider_id) && s.provider_service_id) {
        const wasMissingProvId = !s.provider_id;
        s.provider_id = targetProvId;
        const sId = String(s.provider_service_id).trim();
        if (!providerIdSet.has(sId)) {
          if (s.status !== 'inactive') {
            s.status = 'inactive';
            s.updated_at = new Date().toISOString();
            dirtyServiceDocs.push(s);
            deactivatedCount++;
          } else if (wasMissingProvId) {
            dirtyServiceDocs.push(s);
          }
        }
      }
    }

    // Commit ONLY dirty/changed docs to Cloud Firestore and await completion
    let firestoreError: string | null = null;
    if (dirtyCategoryDocs.length > 0) {
      const catBatch = dirtyCategoryDocs.map(c => ({ id: String(c.id), data: c }));
      const catRes = await syncBatchToFirestore('service_categories', catBatch);
      if (!catRes.success) {
        firestoreError = catRes.error || 'Failed to persist updated service categories to Cloud Firestore';
      }
    }

    if (!firestoreError && dirtyServiceDocs.length > 0) {
      const seenDirtyIds = new Set<string>();
      const svcBatch: { id: string; data: any }[] = [];
      for (const s of dirtyServiceDocs) {
        const idKey = String(s.id);
        if (!seenDirtyIds.has(idKey)) {
          seenDirtyIds.add(idKey);
          svcBatch.push({ id: idKey, data: s });
        }
      }
      const svcRes = await syncBatchToFirestore('services', svcBatch);
      if (!svcRes.success) {
        firestoreError = svcRes.error || 'Failed to persist synced services to Cloud Firestore';
      } else {
        console.log(`[SERVICE SYNC DURABILITY] Committed ${svcRes.written} changed services to Cloud Firestore cleanly.`);
      }
    }

    // Update provider metadata in store + Firestore
    const prov = store.api_providers.find(p => Number(p.id) === targetProvId);
    if (prov) {
      prov.last_checked_at = new Date().toISOString();
      prov.last_error = firestoreError;
      await syncDocToFirestore('api_providers', String(prov.id), prov).catch(() => {});
    }

    // Atomic disk persistence and cache invalidation
    saveSnapshotToDiskImmediate();
    invalidatePublicServicesCache();

    // 3. Post-write INDEPENDENT READ-BACK VERIFICATION
    const localProviderServices = store.services.filter(s => (Number(s.provider_id) === targetProvId || !s.provider_id) && s.provider_service_id);
    const finalLocalCount = localProviderServices.length;
    const finalActiveCount = localProviderServices.filter(s => s.status === 'active').length;
    const finalInactiveCount = localProviderServices.filter(s => s.status === 'inactive').length;

    const localOccurrences = new Map<string, number>();
    for (const s of localProviderServices) {
      const id = String(s.provider_service_id).trim();
      localOccurrences.set(id, (localOccurrences.get(id) || 0) + 1);
    }
    const duplicateProviderIds = Array.from(localOccurrences.entries())
      .filter(([_, count]) => count > 1)
      .map(([id]) => id);

    const localIdSet = new Set<string>(localProviderServices.map(s => String(s.provider_service_id).trim()));
    const missingProviderIds = Array.from(providerIdSet).filter(id => !localIdSet.has(id));

    // Release large temporary map references immediately to assist V8 garbage collection
    validProviderMap.clear();
    providerIdSet.clear();
    localOccurrences.clear();
    localIdSet.clear();

    const parityAchieved = missingProviderIds.length === 0;
    const overallSuccess = parityAchieved && !firestoreError;
    const responseMessage = firestoreError
      ? `Sync fetched ${totalValidProviderCount} services, but Cloud Firestore persistence failed: ${firestoreError}`
      : parityAchieved
        ? `Sync successful: 100% provider catalog parity achieved. All ${totalValidProviderCount} provider services verified in database.`
        : `Sync incomplete: Missing ${missingProviderIds.length} provider IDs in database.`;

    const memAfter = logMemoryUsage(`SYNC_END_${providerInfo.name || 'PROVIDER'}`);
    console.log(`[SERVICE SYNC VERIFICATION]: ${responseMessage} (DirtyWritten: ${dirtyServiceDocs.length}, HeapUsed: ${memBefore.heapUsedMb}MB -> ${memAfter.heapUsedMb}MB [Δ ${memAfter.heapUsedMb - memBefore.heapUsedMb}MB], RSS: ${memBefore.rssMb}MB -> ${memAfter.rssMb}MB)`);

    return {
      success: overallSuccess,
      error: overallSuccess ? undefined : responseMessage,
      message: responseMessage,
      parityAchieved,
      stats: {
        totalFetched: fetchedServices.length,
        totalValidProviderServices: totalValidProviderCount,
        added: addedCount,
        updated: updatedCount,
        reactivated: reactivatedCount,
        deactivated: deactivatedCount,
        unchanged: unchangedCount,
        skipped: skippedItems.length,
        skippedReasons: skippedItems,
        finalLocalCount,
        activeCount: finalActiveCount,
        inactiveCount: finalInactiveCount,
        missingProviderIds,
        duplicateProviderIds,
        allBatchesProcessed: !firestoreError,
        parityAchieved,
        usdToInrRate: usdRate,
        markupPct,
        providerName: providerInfo.name
      }
    };
  }

  // PostgreSQL path with identical read-back verification
  const db = getDbPool();
  if (!db) {
    throw new Error('Database pool unavailable');
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    await client.query(`
      CREATE TEMP TABLE tmp_services (
        provider_service_id text,
        name text,
        category_name text,
        platform text,
        description text,
        type text,
        min_quantity int,
        max_quantity int,
        provider_rate numeric,
        provider_rate_usd numeric,
        rate_per_1000 numeric,
        markup_percentage numeric,
        refill_available boolean,
        cancel_available boolean,
        status text
      ) ON COMMIT DROP;
    `);

    const provServiceIds: string[] = [];
    const names: string[] = [];
    const categories: string[] = [];
    const platforms: string[] = [];
    const descriptions: string[] = [];
    const types: string[] = [];
    const mins: number[] = [];
    const maxs: number[] = [];
    const provRates: number[] = [];
    const provRatesUsd: number[] = [];
    const sellingPrices: number[] = [];
    const markupPcts: number[] = [];
    const refills: boolean[] = [];
    const cancels: boolean[] = [];
    const statuses: string[] = [];

    for (const [provServiceId, item] of validProviderMap.entries()) {
      const provRateUsd = parseFloat(String(item.rate)) || 0;
      const provRateInr = Number((provRateUsd * usdRate).toFixed(4));
      const sellingPrice = provRateInr > 0 ? Number((provRateInr * (1 + markupPct / 100)).toFixed(4)) : 10;
      const categoryName = item.category || 'General Services';

      const isUpstreamActive = (item as any).status !== 'inactive' && 
                               (item as any).status !== 'disabled' && 
                               (item as any).status !== 0 && 
                               (item as any).active !== false;

      const lowerName = `${item.name} ${categoryName}`.toLowerCase();
      let platform = 'other';
      if (lowerName.includes('instagram') || lowerName.includes('ig ') || lowerName.includes('ig_') || lowerName.includes('insta') || lowerName.includes('threads')) platform = 'instagram';
      else if (lowerName.includes('youtube') || lowerName.includes('yt ') || lowerName.includes('yt_') || lowerName.includes('shorts')) platform = 'youtube';
      else if (lowerName.includes('facebook') || lowerName.includes('fb ') || lowerName.includes('fb_')) platform = 'facebook';
      else if (lowerName.includes('telegram') || lowerName.includes('tg ') || lowerName.includes('tg_')) platform = 'telegram';
      else if (lowerName.includes('tiktok') || lowerName.includes('tik tok') || lowerName.includes('tt ')) platform = 'tiktok';
      else if (lowerName.includes('twitter') || lowerName.includes('tweet') || lowerName.includes('x.com') || lowerName.includes(' x ') || lowerName.includes('x post') || lowerName.includes('x follower')) platform = 'twitter';
      else if (lowerName.includes('snapchat') || lowerName.includes('snap ') || lowerName.includes('snap score') || lowerName.includes('spotlight')) platform = 'snapchat';
      else if (lowerName.includes('spotify') || lowerName.includes('podcast')) platform = 'spotify';
      else if (lowerName.includes('discord')) platform = 'discord';
      else if (lowerName.includes('linkedin')) platform = 'linkedin';
      else if (lowerName.includes('pinterest')) platform = 'pinterest';
      else if (lowerName.includes('twitch')) platform = 'twitch';
      else if (lowerName.includes('traffic') || lowerName.includes('website visitor')) platform = 'traffic';
      else if (lowerName.includes('google') || lowerName.includes('review') || lowerName.includes('play store')) platform = 'google';

      provServiceIds.push(provServiceId);
      names.push(item.name || '');
      categories.push(categoryName);
      platforms.push(platform);
      descriptions.push(item.description || (item as any).desc || '');
      types.push(item.type || 'Default');
      mins.push(parseInt(String(item.min), 10) || 10);
      maxs.push(parseInt(String(item.max), 10) || 100000);
      provRates.push(provRateInr);
      provRatesUsd.push(provRateUsd);
      sellingPrices.push(sellingPrice);
      markupPcts.push(markupPct);
      refills.push(Boolean(item.refill));
      cancels.push(Boolean(item.cancel));
      statuses.push(isUpstreamActive ? 'active' : 'inactive');
    }

    await client.query(`
      INSERT INTO tmp_services (
        provider_service_id, name, category_name, platform, description,
        type, min_quantity, max_quantity, provider_rate, provider_rate_usd,
        rate_per_1000, markup_percentage, refill_available, cancel_available, status
      )
      SELECT * FROM UNNEST(
        $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
        $6::text[], $7::int[], $8::int[], $9::numeric[], $10::numeric[],
        $11::numeric[], $12::numeric[], $13::boolean[], $14::boolean[], $15::text[]
      );
    `, [
      provServiceIds, names, categories, platforms, descriptions,
      types, mins, maxs, provRates, provRatesUsd,
      sellingPrices, markupPcts, refills, cancels, statuses
    ]);

    const reactivatedRes = await client.query(`
      SELECT count(*)::int as count FROM services s
      JOIN tmp_services t ON s.provider_id = $1 AND s.provider_service_id = t.provider_service_id
      WHERE s.status = 'inactive' AND t.status = 'active';
    `, [providerInfo.id]);
    const reactivatedCount = reactivatedRes.rows[0]?.count || 0;

    const insRes = await client.query(`
      INSERT INTO services (
        provider_id, provider_service_id, name, category_name, platform, description,
        type, min_quantity, max_quantity, provider_rate, provider_rate_usd,
        rate_per_1000, markup_percentage, refill_available, cancel_available, average_time, status
      )
      SELECT 
        $1, t.provider_service_id, t.name, t.category_name, t.platform, t.description,
        t.type, t.min_quantity, t.max_quantity, t.provider_rate, t.provider_rate_usd,
        t.rate_per_1000, t.markup_percentage, t.refill_available, t.cancel_available, 'Instant - 1 Hour', t.status
      FROM tmp_services t
      WHERE NOT EXISTS (
        SELECT 1 FROM services s 
        WHERE s.provider_id = $1 AND s.provider_service_id = t.provider_service_id
      );
    `, [providerInfo.id]);

    const updRes = await client.query(`
      UPDATE services s
      SET 
        name = t.name,
        category_name = t.category_name,
        platform = t.platform,
        description = t.description,
        type = t.type,
        min_quantity = t.min_quantity,
        max_quantity = t.max_quantity,
        provider_rate = t.provider_rate,
        provider_rate_usd = t.provider_rate_usd,
        refill_available = t.refill_available,
        cancel_available = t.cancel_available,
        status = t.status,
        updated_at = CURRENT_TIMESTAMP
      FROM tmp_services t
      WHERE s.provider_id = $1 AND s.provider_service_id = t.provider_service_id;
    `, [providerInfo.id]);

    const deactRes = await client.query(`
      UPDATE services s
      SET status = 'inactive', updated_at = CURRENT_TIMESTAMP
      WHERE s.provider_id = $1
        AND s.status != 'inactive'
        AND NOT EXISTS (SELECT 1 FROM tmp_services t WHERE t.provider_service_id = s.provider_service_id);
    `, [providerInfo.id]);

    await client.query('UPDATE api_providers SET last_checked_at = CURRENT_TIMESTAMP, last_error = NULL WHERE id = $1', [providerInfo.id]);
    await client.query('COMMIT');
    invalidatePublicServicesCache();

    const readBackRes = await client.query(`
      SELECT 
        COUNT(*)::int as total_count,
        COUNT(*) FILTER (WHERE status = 'active')::int as active_count,
        COUNT(*) FILTER (WHERE status = 'inactive')::int as inactive_count
      FROM services
      WHERE provider_id = $1;
    `, [providerInfo.id]);

    const dupCheckRes = await client.query(`
      SELECT provider_service_id
      FROM services
      WHERE provider_id = $1
      GROUP BY provider_service_id
      HAVING count(*) > 1;
    `, [providerInfo.id]);

    const missingCheckRes = await client.query(`
      SELECT id FROM unnest($1::text[]) AS id
      WHERE id NOT IN (SELECT provider_service_id FROM services WHERE provider_id = $2);
    `, [provServiceIds, providerInfo.id]);

    const finalLocalCount = readBackRes.rows[0]?.total_count || 0;
    const activeCount = readBackRes.rows[0]?.active_count || 0;
    const inactiveCount = readBackRes.rows[0]?.inactive_count || 0;
    const duplicateProviderIds = dupCheckRes.rows.map(r => r.provider_service_id);
    const missingProviderIds = missingCheckRes.rows.map(r => r.id);

    const parityAchieved = missingProviderIds.length === 0 && duplicateProviderIds.length === 0;

    return {
      success: parityAchieved,
      message: parityAchieved 
        ? `Sync successful: 100% provider catalog parity achieved. All ${totalValidProviderCount} provider services verified in database.` 
        : `Sync incomplete/failed: Parity mismatch with ${missingProviderIds.length} missing IDs.`,
      parityAchieved,
      stats: {
        totalFetched: fetchedServices.length,
        totalValidProviderServices: totalValidProviderCount,
        added: insRes.rowCount || 0,
        updated: updRes.rowCount || 0,
        reactivated: reactivatedCount,
        deactivated: deactRes.rowCount || 0,
        unchanged: Math.max(0, (updRes.rowCount || 0) - reactivatedCount),
        skipped: skippedItems.length,
        skippedReasons: skippedItems,
        finalLocalCount,
        activeCount,
        inactiveCount,
        missingProviderIds,
        duplicateProviderIds,
        allBatchesProcessed: true,
        parityAchieved,
        usdToInrRate: usdRate,
        markupPct,
        providerName: providerInfo.name
      }
    };
  } catch (dbErr: any) {
    await client.query('ROLLBACK');
    throw dbErr;
  } finally {
    client.release();
  }
}

