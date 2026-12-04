/**
 * CorpSec Guard Mobile Portal Dedicated Service Worker
 *
 * - Scoped strictly to /portal (never conflicts with Admin ERP SW at /).
 * - Pre-caches ONLY Guard Portal shell, versioned assets, and splash/app icons.
 * - Static assets: Cache-First for versioned (?v=...) assets.
 * - Shell navigation (/portal): Stale-While-Revalidate + offline fallback page.
 * - API security: Strict bypass for /api/* (never caches auth/OTP/payroll/personal data).
 */

try {
  importScripts('/static/js/dexie.min.js', '/static/js/error-reporter.js', '/static/js/guard-db.js', '/static/js/msgpack-trajectory.js', '/static/js/sync-engine.js');
} catch (e) {}

const GUARD_SW_VERSION = '20261203_v4';
const GUARD_SHELL_CACHE = `corpsec-guard-shell-${GUARD_SW_VERSION}`;
const GUARD_OFFLINE_DB_NAME = 'corpsec_guard_offline_v1';
const GUARD_SYNC_TAG = 'corpsec-guard-sync';
const GUARD_LOCATIONS_SYNC_TAG = 'sync-locations';

const GUARD_APP_SHELL = [
  '/portal',
  '/portal-manifest.json',
  '/static/css/portal.css?v=20261129_v1',
  `/static/js/native-config.js?v=${GUARD_SW_VERSION}`,
  `/static/js/dexie.min.js?v=${GUARD_SW_VERSION}`,
  `/static/js/error-reporter.js?v=${GUARD_SW_VERSION}`,
  `/static/js/guard-db.js?v=${GUARD_SW_VERSION}`,
  `/static/js/msgpack-trajectory.js?v=${GUARD_SW_VERSION}`,
  `/static/js/sync-engine.js?v=${GUARD_SW_VERSION}`,
  `/static/js/location-service.js?v=${GUARD_SW_VERSION}`,
  `/static/js/guard-terms.js?v=${GUARD_SW_VERSION}`,
  `/static/js/portal.js?v=${GUARD_SW_VERSION}`,
  '/static/images/guard_pwa_192.png?v=20261129_v6',
  `/static/images/guard_apple_touch_icon.png?v=${GUARD_SW_VERSION}`,
];

const GUARD_STATIC_ASSETS = [
  '/static/css/portal.css',
  '/static/js/native-config.js',
  '/static/js/dexie.min.js',
  '/static/js/error-reporter.js',
  '/static/js/guard-db.js',
  '/static/js/msgpack-trajectory.js',
  '/static/js/sync-engine.js',
  '/static/js/location-service.js',
  '/static/js/guard-terms.js',
  '/static/js/portal.js',
  '/portal-manifest.json',
  '/static/images/guard_pwa_192.png',
  '/static/images/guard_pwa_512.png',
  '/static/images/guard_pwa_192_maskable.png',
  '/static/images/guard_pwa_512_maskable.png',
  '/static/images/guard_apple_touch_icon.png',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(GUARD_SHELL_CACHE).then(async (cache) => {
      await Promise.allSettled(
        GUARD_APP_SHELL.map((url) =>
          fetch(url, { cache: 'reload' }).then((res) => {
            if (res && res.ok) {
              return cache.put(url, res);
            }
          }).catch(() => {})
        )
      );
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('corpsec-guard-') && key !== GUARD_SHELL_CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
      const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
      clients.forEach((client) => {
        client.postMessage({ type: 'GUARD_SW_UPDATED', version: GUARD_SW_VERSION });
      });
    })()
  );
});

let swSyncInFlight = null;

function openOfflineDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(GUARD_OFFLINE_DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('clock_queue')) db.createObjectStore('clock_queue', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('location_queue')) db.createObjectStore('location_queue', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('requests_queue')) db.createObjectStore('requests_queue', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

async function idbGetMeta(key) {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('meta', 'readonly');
      const req = tx.objectStore('meta').get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
    });
  } catch (e) {
    return null;
  }
}

async function idbGetAll(storeName) {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
      tx.oncomplete = () => db.close();
    });
  } catch (e) {
    return [];
  }
}

async function idbDeleteIds(storeName, ids) {
  if (!ids || !ids.length) return;
  try {
    const db = await openOfflineDb();
    await new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      ids.forEach((id) => store.delete(id));
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    });
  } catch (e) {}
}

async function idbMarkRecentlySynced(ids) {
  if (!ids || !ids.length) return;
  try {
    const prev = (await idbGetMeta('recently_synced')) || { key: 'recently_synced', ids: [] };
    const merged = Array.from(new Set([...(prev.ids || []), ...ids])).slice(-500);
    const db = await openOfflineDb();
    await new Promise((resolve) => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put({ key: 'recently_synced', ids: merged });
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    });
  } catch (e) {}
}

async function flushOfflineQueuesInSW() {
  if (swSyncInFlight) return swSyncInFlight;
  swSyncInFlight = (async () => {
    const auth = await idbGetMeta('auth');
    if (!auth || !auth.token) return { syncedClockIds: [], syncedLocationIds: [], syncedRequestIds: [] };

    const apiBase = auth.apiBase || '/api/v1';
    const userId = auth.user_id || null;
    const authHeaders = {
      Authorization: `Bearer ${auth.token}`,
    };

    const rawClock = (await idbGetAll('clock_queue'))
      .filter((x) => !userId || !x.user_id || x.user_id === userId)
      .sort((a, b) => String(a.captured_at_iso || '').localeCompare(String(b.captured_at_iso || '')));
    const rawLocations = (await idbGetAll('location_queue'))
      .filter((x) => !userId || !x.user_id || x.user_id === userId)
      .sort((a, b) => String(a.recorded_at || '').localeCompare(String(b.recorded_at || '')));
    const rawRequests = (await idbGetAll('requests_queue'))
      .filter((x) => !userId || !x.user_id || x.user_id === userId)
      .sort((a, b) => String(a.created_at_iso || '').localeCompare(String(b.created_at_iso || '')));

    const syncedClockIds = [];
    const syncedLocationIds = [];
    const syncedRequestIds = [];

    const uploadClockItem = async (item) => {
      const endpointBase = item.action === 'clock_in' ? '/attendance/clock-in' : '/attendance/clock-out';
      const params = new URLSearchParams();
      if (item.latitude != null && item.longitude != null) {
        params.set('latitude', String(item.latitude));
        params.set('longitude', String(item.longitude));
      }
      if (item.accuracy != null) params.set('accuracy', String(item.accuracy));
      if (item.shift_id) params.set('shift_id', String(item.shift_id));
      if (item.captured_at_iso) params.set('recorded_at', item.captured_at_iso);
      params.set('offline_queued', 'true');

      const res = await fetch(`${apiBase}${endpointBase}?${params.toString()}`, {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.ok || res.status === 400 || res.status === 409 || res.status === 422) {
        syncedClockIds.push(item.id);
        await idbDeleteIds('clock_queue', [item.id]);
        await idbMarkRecentlySynced([item.id]);
        return true;
      }
      throw new Error(`Clock sync deferred (${res.status})`);
    };

    // 1. Upload queued clock_in actions before GPS trail so shift is open
    for (const item of rawClock.filter((c) => c.action === 'clock_in')) {
      try {
        await uploadClockItem(item);
      } catch (e) {
        break;
      }
    }

    // 2. Upload offline 30-minute GPS pings from GuardTrackingDB via syncEngine.syncPending()
    if (typeof syncEngine !== 'undefined' && typeof syncEngine.syncPending === 'function') {
      try {
        const targetGuardId = auth.guard_id || userId || null;
        const engineRes = await syncEngine.syncPending({ token: auth.token, guardId: targetGuardId, manual: true });
        if (engineRes && Array.isArray(engineRes.syncedIds)) {
          syncedLocationIds.push(...engineRes.syncedIds);
        }
      } catch (e) {}
    }

    // 2b. Upload any legacy offline location_queue pings in chronological batches
    for (let i = 0; i < rawLocations.length; i += 50) {
      const batch = rawLocations.slice(i, i + 50);
      const cleanPings = batch.map((p) => ({
        latitude: p.latitude,
        longitude: p.longitude,
        accuracy: p.accuracy,
        recorded_at: p.recorded_at,
        offline_queued: true,
        source: p.source || 'AUTO_30MIN',
      }));
      try {
        const res = await fetch(`${apiBase}/attendance/location-ping`, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ pings: cleanPings }),
        });
        if (res.ok) {
          const doneIds = batch.map((b) => b.id);
          syncedLocationIds.push(...doneIds);
          await idbDeleteIds('location_queue', doneIds);
          await idbMarkRecentlySynced(doneIds);
        } else {
          break;
        }
      } catch (e) {
        break;
      }
    }

    // 3. Upload queued clock_out actions after location trail is stored
    for (const item of rawClock.filter((c) => c.action !== 'clock_in')) {
      try {
        await uploadClockItem(item);
      } catch (e) {
        break;
      }
    }

    // 4. Upload queued leave, off-day, and incident submissions
    for (const reqItem of rawRequests) {
      if (!reqItem || !reqItem.endpoint || !reqItem.payload) continue;
      try {
        const res = await fetch(`${apiBase}${reqItem.endpoint}`, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify(reqItem.payload),
        });
        if (res.ok || res.status === 400 || res.status === 409 || res.status === 422) {
          syncedRequestIds.push(reqItem.id);
          await idbDeleteIds('requests_queue', [reqItem.id]);
          await idbMarkRecentlySynced([reqItem.id]);
        } else {
          break;
        }
      } catch (e) {
        break;
      }
    }

    if (syncedClockIds.length || syncedLocationIds.length || syncedRequestIds.length) {
      const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
      clients.forEach((client) => {
        client.postMessage({
          type: 'GUARD_OFFLINE_SYNCED',
          syncedClockIds,
          syncedLocationIds,
          syncedRequestIds,
          syncedClock: syncedClockIds.length,
          syncedLocations: syncedLocationIds.length,
          syncedRequests: syncedRequestIds.length,
        });
      });
    }

    return { syncedClockIds, syncedLocationIds, syncedRequestIds };
  })().finally(() => {
    swSyncInFlight = null;
  });

  return swSyncInFlight;
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.action === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (event.data && event.data.action === 'FLUSH_OFFLINE_SYNC') {
    event.waitUntil(flushOfflineQueuesInSW());
  }
});

self.addEventListener('sync', (event) => {
  if (event.tag === GUARD_LOCATIONS_SYNC_TAG || event.tag === GUARD_SYNC_TAG) {
    event.waitUntil(flushOfflineQueuesInSW());
  }
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'guard-30min-gps') {
    event.waitUntil((async () => {
      await flushOfflineQueuesInSW();
      const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
      clients.forEach((client) => {
        client.postMessage({ type: 'GUARD_PERIODIC_GPS_TICK' });
      });
    })());
  }
});

async function cacheFirstStaticAsset(request) {
  const cache = await caches.open(GUARD_SHELL_CACHE);
  const cached = (await cache.match(request)) || (await cache.match(request, { ignoreSearch: true }));
  if (cached) {
    return cached;
  }
  const networkResp = await fetch(request);
  if (networkResp && networkResp.ok && networkResp.type === 'basic') {
    await cache.put(request, networkResp.clone());
  }
  return networkResp;
}

async function staleWhileRevalidateShell(request) {
  const cache = await caches.open(GUARD_SHELL_CACHE);
  const url = new URL(request.url);
  const cacheKey = (url.pathname === '/portal.html' || url.pathname === '/portal/') ? '/portal' : url.pathname;
  const cached = (await cache.match(cacheKey)) || (await cache.match(cacheKey, { ignoreSearch: true }));

  const networkFetch = fetch(request)
    .then((networkResp) => {
      if (networkResp && networkResp.ok && networkResp.type === 'basic') {
        cache.put(cacheKey, networkResp.clone()).catch(() => {});
      }
      return networkResp;
    })
    .catch(() => null);

  if (cached) {
    return cached;
  }

  const networkResp = await networkFetch;
  if (networkResp) {
    return networkResp;
  }

  return new Response(
    '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#000000"><title>Guard Portal Offline</title><style>body{font-family:system-ui,sans-serif;background:#000000;color:#F8FAFC;display:flex;align-items:center;justify-content:center;min-height:100dvh;margin:0;padding:16px}.card{background:#0F172A;border:1px solid #1E293B;border-radius:18px;padding:24px;max-width:360px;text-align:center}button{margin-top:14px;background:#F67426;color:#fff;border:0;border-radius:9999px;padding:12px 20px;min-height:44px;font-weight:700;font-size:16px;width:100%}</style></head><body><div class="card"><h2>You Are Offline</h2><p>Unable to reach CorpSec servers. Check your mobile data or Wi-Fi connection and retry.</p><button onclick="location.reload()">Retry Connection</button></div></body></html>',
    {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    }
  );
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // SECURITY: Never cache auth, OTP, payroll, attendance, or personal API data
  if (url.pathname.startsWith('/api/')) return;

  if (GUARD_STATIC_ASSETS.includes(url.pathname)) {
    event.respondWith(cacheFirstStaticAsset(event.request));
    return;
  }

  if (url.pathname === '/portal' || url.pathname === '/portal/' || url.pathname === '/portal.html') {
    event.respondWith(staleWhileRevalidateShell(event.request));
  }
});
