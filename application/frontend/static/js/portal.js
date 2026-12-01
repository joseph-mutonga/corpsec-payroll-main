/* CorpSec Guard Mobile Portal JavaScript Module */

const API_BASE = '/api/v1';
const INSTALL_DISMISSED_KEY = 'corpsec_guard_install_dismissed_v2';
let deferredInstallPrompt = null;
let installPromptWaiters = [];
let dashboardInFlight = null;

// Token & Session Storage Helpers
function getToken() {
  return sessionStorage.getItem('guard_auth_token') || localStorage.getItem('guard_auth_token');
}

function setToken(token, userDetails) {
  sessionStorage.setItem('guard_auth_token', token);
  localStorage.setItem('guard_auth_token', token);
  if (userDetails) {
    sessionStorage.setItem('guard_user', JSON.stringify(userDetails));
    localStorage.setItem('guard_user', JSON.stringify(userDetails));
  }
  syncAuthSnapshotToIdb();
}

function dismissGuardSplash() {
  if (window.__guardSplashSafetyTimer) {
    clearTimeout(window.__guardSplashSafetyTimer);
    window.__guardSplashSafetyTimer = null;
  }
  try {
    sessionStorage.setItem('guard_splash_seen', '1');
  } catch (e) {}
  const splash = document.getElementById('guard-launch-splash');
  if (!splash || splash.classList.contains('is-hidden')) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    splash.classList.add('is-hidden');
    return;
  }
  splash.classList.add('is-fading');
  setTimeout(() => {
    splash.classList.add('is-hidden');
  }, 240);
}

function getCachedShiftSnapshot(userId) {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(`guard_home_shift_v1_${userId}`);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

const LOCATION_PING_INTERVAL_MS = 1800000; // 30 minutes
const LOCATION_WATCHDOG_CHECK_MS = 15000; // 15s drift-tolerant check against sleep/throttling
const GUARD_OFFLINE_DB_NAME = 'corpsec_guard_offline_v1';
const GUARD_SYNC_TAG = 'corpsec-guard-sync';
let clockSyncInFlight = null;
let locationSyncInFlight = null;
let requestsSyncInFlight = null;
let fullOfflineSyncInFlight = null;
let locationTrackingTimer = null;
let locationWatchId = null;
let pingCaptureInFlight = null;
let latestWatchGps = null;
let reconnectSyncTimers = [];
let lastServerClockedInState = false;

function openOfflineIdb() {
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
    req.onerror = () => reject(req.error || new Error('IndexedDB error'));
  });
}

async function idbReadMeta(key) {
  try {
    const db = await openOfflineIdb();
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

async function idbReadAll(storeName) {
  try {
    const db = await openOfflineIdb();
    return await new Promise((resolve) => {
      if (!db.objectStoreNames.contains(storeName)) {
        db.close();
        resolve([]);
        return;
      }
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

async function idbClearSyncedMetaIds(idsToRemove) {
  if (!idsToRemove || !idsToRemove.length) return;
  try {
    const prev = (await idbReadMeta('recently_synced')) || { key: 'recently_synced', ids: [] };
    const removeSet = new Set(idsToRemove);
    const remaining = (prev.ids || []).filter((id) => !removeSet.has(id));
    const db = await openOfflineIdb();
    await new Promise((resolve) => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put({ key: 'recently_synced', ids: remaining });
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    });
  } catch (e) {}
}

async function syncAuthSnapshotToIdb() {
  const token = getToken();
  const user = getStoredUser();
  try {
    const db = await openOfflineIdb();
    await new Promise((resolve) => {
      const tx = db.transaction('meta', 'readwrite');
      const store = tx.objectStore('meta');
      if (token) {
        store.put({
          key: 'auth',
          token,
          apiBase: API_BASE,
          user_id: user && user.user_id ? user.user_id : null,
        });
      } else {
        store.delete('auth');
      }
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    });
  } catch (e) {}
}

async function replaceStoreItemsForUserInIdb(storeName, userId, items) {
  try {
    const db = await openOfflineIdb();
    await new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const existing = Array.isArray(getAllReq.result) ? getAllReq.result : [];
        existing.forEach((row) => {
          if (!userId || !row.user_id || row.user_id === userId) {
            store.delete(row.id);
          }
        });
        (items || []).forEach((item) => {
          if (item && item.id) {
            store.put({ ...item, user_id: userId || item.user_id || null });
          }
        });
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    });
  } catch (e) {}
}

async function clearAllOfflineIdbForLogout() {
  try {
    const db = await openOfflineIdb();
    await new Promise((resolve) => {
      const tx = db.transaction(['meta'], 'readwrite');
      tx.objectStore('meta').delete('auth');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    });
  } catch (e) {}
}

function requestGuardBackgroundSync() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((reg) => {
      if (reg && reg.sync && typeof reg.sync.register === 'function') {
        return reg.sync.register(GUARD_SYNC_TAG).catch(() => {});
      }
    })
    .catch(() => {});
}

function toKenyaISOString(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(dateObj);
  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  const hh = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hh}:${map.minute}:${map.second}+03:00`;
}

function formatKenyaTimeLabel(dateObj = new Date()) {
  return dateObj.toLocaleTimeString('en-KE', {
    timeZone: 'Africa/Nairobi',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getOfflineQueueKey() {
  const user = getStoredUser();
  if (!user || !user.user_id) return null;
  return `guard_offline_clock_queue_v1_${user.user_id}`;
}

function getOfflineClockQueue() {
  const key = getOfflineQueueKey();
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function saveOfflineClockQueue(items) {
  const key = getOfflineQueueKey();
  const user = getStoredUser();
  if (!key) return;
  const normalized = (items || []).map((item) => (
    item && item.id
      ? item
      : { ...item, id: `clk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }
  ));
  try {
    if (normalized.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(normalized));
    }
  } catch (e) {}
  replaceStoreItemsForUserInIdb('clock_queue', user ? user.user_id : null, normalized);
  if (normalized.length > 0) {
    syncAuthSnapshotToIdb();
    requestGuardBackgroundSync();
  }
}

function enqueueOfflineClockAction(item) {
  const queue = getOfflineClockQueue();
  const stamped = item && item.id
    ? item
    : { ...item, id: `clk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` };
  queue.push(stamped);
  saveOfflineClockQueue(queue);
  renderOfflineClockQueueBanner();
}

function renderOfflineClockQueueBanner(syncNote = null, tone = 'warning') {
  const el = document.getElementById('dash-offline-sync-banner');
  if (!el) return;
  const queue = getOfflineClockQueue();
  const locQueue = getOfflineLocationQueue();
  const reqQueue = getOfflineRequestsQueue();
  if (syncNote) {
    el.style.display = 'block';
    if (tone === 'success') {
      el.style.background = '#ECFDF5';
      el.style.borderColor = '#A7F3D0';
      el.style.color = '#065F46';
    } else if (tone === 'danger') {
      el.style.background = '#FEF2F2';
      el.style.borderColor = '#FECACA';
      el.style.color = '#991B1B';
    } else {
      el.style.background = '#FFFBEB';
      el.style.borderColor = '#FDE68A';
      el.style.color = '#92400E';
    }
    el.textContent = syncNote;
    return;
  }
  const reqNote = reqQueue.length > 0 ? ` + ${reqQueue.length} pending form submission(s)` : '';
  if (queue.length > 0) {
    const latest = queue[queue.length - 1];
    const label = latest.action === 'clock_in' ? 'Clock-In' : 'Clock-Out';
    const gpsInfo = (latest.latitude != null && latest.longitude != null)
      ? `GPS ±${latest.accuracy || 0}m`
      : 'No GPS';
    const pingNote = locQueue.length > 0 ? ` + ${locQueue.length} 30-min GPS ping(s)` : '';
    el.style.display = 'block';
    el.style.background = '#FFFBEB';
    el.style.borderColor = '#FDE68A';
    el.style.color = '#92400E';
    el.textContent = `📡 ${queue.length} offline record(s)${pingNote}${reqNote} queued (${label} at ${latest.captured_display}, ${gpsInfo}). Auto-syncs and merges when loaded online.`;
    return;
  }
  if (locQueue.length > 0 || reqQueue.length > 0) {
    const parts = [];
    if (locQueue.length > 0) parts.push(`${locQueue.length} 30-min GPS trail point(s)`);
    if (reqQueue.length > 0) parts.push(`${reqQueue.length} leave/incident/off-day submission(s)`);
    el.style.display = 'block';
    el.style.background = '#FFFBEB';
    el.style.borderColor = '#FDE68A';
    el.style.color = '#92400E';
    el.textContent = `📡 ${parts.join(' and ')} saved offline on device. Auto-syncs and merges as soon as internet reconnects or page loads online.`;
    return;
  }
  el.style.display = 'none';
  el.textContent = '';
}

function applyOfflineQueueUiState() {
  const queue = getOfflineClockQueue();
  const clockStatus = document.getElementById('dash-clock-status');
  const clockBtn = document.getElementById('btn-clock-action');
  renderOfflineClockQueueBanner();
  if (!queue.length) return false;

  const latest = queue[queue.length - 1];
  if (latest.action === 'clock_in') {
    if (clockStatus) {
      clockStatus.className = 'status-badge active';
      clockStatus.innerText = `🟡 Clocked In Offline (${latest.captured_display})`;
    }
    if (clockBtn) {
      clockBtn.disabled = false;
      clockBtn.className = 'btn-clock clock-out';
      clockBtn.innerHTML = '🛑 Clock Out Now';
      clockBtn.onclick = handleClockOut;
    }
    return true;
  }
  if (latest.action === 'clock_out') {
    if (clockStatus) {
      clockStatus.className = 'status-badge warning';
      clockStatus.innerText = `🟡 Clocked Out Offline (${latest.captured_display})`;
    }
    if (clockBtn) {
      clockBtn.disabled = false;
      clockBtn.className = 'btn-clock clock-in';
      clockBtn.innerHTML = '▶ Clock In Now';
      clockBtn.onclick = () => handleClockIn(currentShiftId);
    }
    return true;
  }
  return false;
}

async function uploadClockActionList(actionsToRun) {
  let syncedCount = 0;
  let lastError = null;
  for (const item of actionsToRun) {
    if (!navigator.onLine) break;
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

    try {
      const res = await apiFetch(`${endpointBase}?${params.toString()}`, { method: 'POST' });
      if (res.ok) {
        const cur = getOfflineClockQueue().filter((q) => q.id !== item.id);
        saveOfflineClockQueue(cur);
        syncedCount += 1;
        continue;
      }
      const errData = await res.json().catch(() => ({}));
      lastError = errData.detail || `Server rejected queued ${item.action}`;
      // Drop malformed/duplicate validation rejections, but preserve on 401/403/408/429/5xx
      if (res.status === 400 || res.status === 409 || res.status === 422) {
        const cur = getOfflineClockQueue().filter((q) => q.id !== item.id);
        saveOfflineClockQueue(cur);
      } else {
        break;
      }
    } catch (e) {
      break;
    }
  }
  return { synced: syncedCount, error: lastError };
}

async function syncOfflineClockQueue({ skipLocationFollowup = false } = {}) {
  if (clockSyncInFlight) return clockSyncInFlight;
  const token = getToken();
  const queue = getOfflineClockQueue();
  if (!token || !navigator.onLine || queue.length === 0) return { synced: 0 };

  clockSyncInFlight = (async () => {
    const ordered = [...getOfflineClockQueue()].sort((a, b) =>
      String(a.captured_at_iso || '').localeCompare(String(b.captured_at_iso || ''))
    );
    const clockIns = ordered.filter((x) => x.action === 'clock_in');
    const clockOuts = ordered.filter((x) => x.action !== 'clock_in');

    // 1. Sync clock_in entries first so backend opens shift
    const inRes = await uploadClockActionList(clockIns);

    // 2. Upload queued 2-min GPS pings BEFORE closing shift with queued clock_out
    if (!skipLocationFollowup && getOfflineLocationQueue().length > 0 && navigator.onLine) {
      await syncOfflineLocationQueue({ skipClockPrecheck: true });
    }

    // 3. Sync clock_out entries after GPS trail is safely stored
    const outRes = await uploadClockActionList(clockOuts);

    const syncedCount = inRes.synced + outRes.synced;
    const lastError = inRes.error || outRes.error || null;

    if (syncedCount > 0) {
      renderOfflineClockQueueBanner(`✅ Synced ${syncedCount} offline clock record(s) with captured GPS location and time.`, 'success');
      updateOfflineBanner();
      if (!dashboardInFlight) {
        loadDashboard();
      }
    } else if (lastError) {
      renderOfflineClockQueueBanner(`❌ Offline sync rejected: ${lastError}`, 'danger');
    } else {
      renderOfflineClockQueueBanner();
    }
    return { synced: syncedCount, error: lastError };
  })().finally(() => {
    clockSyncInFlight = null;
  });

  return clockSyncInFlight;
}

// -------------------------------------------------------------
// 30-MINUTE WALL-CLOCK (:00 / :30) GPS LOCATION TRACKING + OFFLINE QUEUE
// -------------------------------------------------------------
function getKenyaWallClockSlotInfo(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(dateObj);
  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  const hh = parseInt(map.hour || '0', 10);
  const mm = parseInt(map.minute || '0', 10);
  const slotMm = mm >= 30 ? '30' : '00';
  const slotHh = String(hh).padStart(2, '0');
  const dateKey = `${map.year}-${map.month}-${map.day}`;
  return {
    dateKey,
    slotLabel: `${slotHh}:${slotMm}`,
    slotKey: `${dateKey}@${slotHh}:${slotMm}`,
  };
}

function getLastPingRecordedSlotStorageKey() {
  const user = getStoredUser();
  if (!user || !user.user_id) return null;
  return `guard_last_gps_ping_slot_v1_${user.user_id}`;
}

function getLastPingRecordedSlot() {
  const key = getLastPingRecordedSlotStorageKey();
  if (!key) return '';
  try {
    return localStorage.getItem(key) || '';
  } catch (e) {
    return '';
  }
}

function markLastPingRecordedSlot(slotKey) {
  const key = getLastPingRecordedSlotStorageKey();
  if (!key || !slotKey) return;
  try {
    localStorage.setItem(key, String(slotKey));
  } catch (e) {}
}

function getLastPingRecordedMsKey() {
  const user = getStoredUser();
  if (!user || !user.user_id) return null;
  return `guard_last_gps_ping_ms_v1_${user.user_id}`;
}

function getLastPingRecordedMs() {
  const key = getLastPingRecordedMsKey();
  if (!key) return 0;
  try {
    const val = Number(localStorage.getItem(key) || '0');
    return Number.isFinite(val) ? val : 0;
  } catch (e) {
    return 0;
  }
}

function markLastPingRecordedMs(tsMs = Date.now()) {
  const key = getLastPingRecordedMsKey();
  if (!key) return;
  try {
    localStorage.setItem(key, String(tsMs));
  } catch (e) {}
}

function getOfflineLocationQueueKey() {
  const user = getStoredUser();
  if (!user || !user.user_id) return null;
  return `guard_offline_location_queue_v1_${user.user_id}`;
}

function getOfflineLocationQueue() {
  const key = getOfflineLocationQueueKey();
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function saveOfflineLocationQueue(items) {
  const key = getOfflineLocationQueueKey();
  const user = getStoredUser();
  if (!key) return;
  const normalized = (items || []).map((p) => (
    p && p.id
      ? p
      : { ...p, id: `ping_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }
  ));
  const trimmed = normalized.length > 1000 ? normalized.slice(-1000) : normalized;
  try {
    if (trimmed.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(trimmed));
    }
  } catch (e) {}
  replaceStoreItemsForUserInIdb('location_queue', user ? user.user_id : null, trimmed);
  if (trimmed.length > 0) {
    syncAuthSnapshotToIdb();
    requestGuardBackgroundSync();
  }
}

function enqueueOfflineLocationPing(pingItem) {
  const queue = getOfflineLocationQueue();
  const stamped = pingItem && pingItem.id
    ? pingItem
    : { ...pingItem, id: `ping_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` };
  queue.push(stamped);
  saveOfflineLocationQueue(queue);
  updateOfflineBanner();
  renderOfflineClockQueueBanner();
}

function isGuardCurrentlyClockedIn() {
  const clockQueue = getOfflineClockQueue();
  if (clockQueue.length > 0) {
    const latest = clockQueue[clockQueue.length - 1];
    return latest.action === 'clock_in';
  }
  if (lastServerClockedInState) return true;
  const user = getStoredUser();
  const snap = user && user.user_id ? getCachedShiftSnapshot(user.user_id) : null;
  if (!snap || !snap.today_shift || !snap.today_shift.is_clocked_in) return false;
  if (snap.saved_at_ms && (Date.now() - Number(snap.saved_at_ms)) > (13 * 3600 * 1000)) {
    return false;
  }
  return true;
}

function readCurrentSatellitePosition(timeoutMs = 12000) {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const fix = {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy || 0),
          recorded_at: toKenyaISOString(new Date()),
        };
        latestWatchGps = {
          latitude: fix.latitude,
          longitude: fix.longitude,
          accuracy: fix.accuracy,
          capturedAtMs: Date.now(),
        };
        resolve(fix);
      },
      () => {
        if (latestWatchGps && (Date.now() - latestWatchGps.capturedAtMs) <= 95000) {
          resolve({
            latitude: latestWatchGps.latitude,
            longitude: latestWatchGps.longitude,
            accuracy: latestWatchGps.accuracy,
            recorded_at: toKenyaISOString(new Date()),
          });
        } else {
          resolve(null);
        }
      },
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 15000 }
    );
  });
}

async function captureAndSendLocationPing() {
  if (!getToken() || !isGuardCurrentlyClockedIn()) {
    return { captured: false, reason: 'not_clocked_in' };
  }
  const gps = await readCurrentSatellitePosition(12000);
  if (!gps) return { captured: false, reason: 'gps_unavailable' };

  const nowMs = Date.now();
  markLastPingRecordedMs(nowMs);
  markLastPingRecordedSlot(getKenyaWallClockSlotInfo(new Date(nowMs)).slotKey);
  const pingItem = {
    id: `ping_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    latitude: gps.latitude,
    longitude: gps.longitude,
    accuracy: gps.accuracy,
    recorded_at: gps.recorded_at,
    offline_queued: !navigator.onLine || getOfflineClockQueue().length > 0,
    source: 'AUTO_30MIN',
  };

  if (!navigator.onLine || getOfflineClockQueue().length > 0) {
    enqueueOfflineLocationPing(pingItem);
    return { captured: true, queued: true, ping: pingItem };
  }

  try {
    const res = await apiFetch('/attendance/location-ping', {
      method: 'POST',
      body: JSON.stringify({
        latitude: pingItem.latitude,
        longitude: pingItem.longitude,
        accuracy: pingItem.accuracy,
        recorded_at: pingItem.recorded_at,
        offline_queued: false,
        source: pingItem.source,
      }),
    });
    if (res.ok) {
      return { captured: true, queued: false, ping: pingItem };
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      pingItem.offline_queued = true;
      enqueueOfflineLocationPing(pingItem);
      return { captured: true, queued: true, ping: pingItem };
    }
    return { captured: true, queued: false, rejected: true };
  } catch (err) {
    pingItem.offline_queued = true;
    enqueueOfflineLocationPing(pingItem);
    return { captured: true, queued: true, ping: pingItem };
  }
}

async function maybeRecordScheduledLocationPing({ force = false } = {}) {
  if (!getToken() || !isGuardCurrentlyClockedIn()) {
    stopLocationTrackingLoop();
    return { captured: false, reason: 'not_clocked_in' };
  }
  if (pingCaptureInFlight) return pingCaptureInFlight;

  const curSlotKey = getKenyaWallClockSlotInfo(new Date()).slotKey;
  const lastSlotKey = getLastPingRecordedSlot();
  const elapsed = Date.now() - getLastPingRecordedMs();
  const crossedHalfHourSlot = Boolean(curSlotKey && curSlotKey !== lastSlotKey);
  if (!force && !crossedHalfHourSlot && elapsed < (LOCATION_PING_INTERVAL_MS - 2000)) {
    return { captured: false, reason: 'interval_not_elapsed' };
  }

  pingCaptureInFlight = captureAndSendLocationPing().finally(() => {
    pingCaptureInFlight = null;
  });
  return pingCaptureInFlight;
}

async function syncOfflineLocationQueue({ skipClockPrecheck = false } = {}) {
  if (locationSyncInFlight) return locationSyncInFlight;
  const token = getToken();
  const initialQueue = getOfflineLocationQueue();
  if (!token || !navigator.onLine || initialQueue.length === 0) return { synced: 0 };

  if (!skipClockPrecheck && getOfflineClockQueue().some((c) => c.action === 'clock_in')) {
    await syncOfflineClockQueue({ skipLocationFollowup: true });
  }

  locationSyncInFlight = (async () => {
    let syncedCount = 0;
    let outOfSiteSynced = 0;
    let lastThresholdMeters = 500;
    while (navigator.onLine) {
      const currentQueue = getOfflineLocationQueue();
      if (!currentQueue.length) break;

      const batch = currentQueue.slice(0, 50);
      const cleanBatch = batch.map((p) => ({
        latitude: p.latitude,
        longitude: p.longitude,
        accuracy: p.accuracy,
        recorded_at: p.recorded_at,
        offline_queued: true,
        source: p.source || 'AUTO_30MIN',
      }));
      try {
        const res = await apiFetch('/attendance/location-ping', {
          method: 'POST',
          body: JSON.stringify({ pings: cleanBatch }),
        });
        if (res.ok) {
          const syncData = await res.json().catch(() => ({}));
          outOfSiteSynced += Number(syncData.out_of_site_count || 0);
          if (syncData.threshold_meters) lastThresholdMeters = Math.round(Number(syncData.threshold_meters));
          const doneIds = new Set(batch.map((b) => b.id));
          const latestQueue = getOfflineLocationQueue().filter((item) => !doneIds.has(item.id));
          saveOfflineLocationQueue(latestQueue);
          syncedCount += batch.length;
          continue;
        }
        // Only drop permanently malformed payload batches (400/422); preserve on auth/rate/server errors
        if (res.status === 400 || res.status === 422) {
          const doneIds = new Set(batch.map((b) => b.id));
          const latestQueue = getOfflineLocationQueue().filter((item) => !doneIds.has(item.id));
          saveOfflineLocationQueue(latestQueue);
        }
        break;
      } catch (err) {
        break;
      }
    }

    if (syncedCount > 0) {
      updateOfflineBanner();
      if (getOfflineClockQueue().length === 0) {
        const alertNote = outOfSiteSynced > 0
          ? `📍 Uploaded ${syncedCount} offline GPS ping(s) (${outOfSiteSynced} outside ${lastThresholdMeters}m site perimeter logged for review).`
          : `📍 Uploaded ${syncedCount} offline GPS location ping(s) chronologically.`;
        renderOfflineClockQueueBanner(alertNote, outOfSiteSynced > 0 ? 'warning' : 'success');
      }
      if (!dashboardInFlight) {
        loadDashboard();
      }
    }
    return { synced: syncedCount, out_of_site_count: outOfSiteSynced };
  })().finally(() => {
    locationSyncInFlight = null;
  });

  return locationSyncInFlight;
}

function getOfflineCacheKey(kind) {
  const user = getStoredUser();
  if (!user || !user.user_id) return null;
  return `guard_offline_cache_${kind}_v1_${user.user_id}`;
}

function saveOfflineCache(kind, payload) {
  const key = getOfflineCacheKey(kind);
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify({ saved_at_ms: Date.now(), payload }));
  } catch (e) {}
}

function getOfflineCache(kind) {
  const key = getOfflineCacheKey(kind);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && parsed.payload !== undefined ? parsed.payload : null;
  } catch (e) {
    return null;
  }
}

function getOfflineRequestsQueueKey() {
  const user = getStoredUser();
  if (!user || !user.user_id) return null;
  return `guard_offline_requests_queue_v1_${user.user_id}`;
}

function getOfflineRequestsQueue() {
  const key = getOfflineRequestsQueueKey();
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function saveOfflineRequestsQueue(items) {
  const key = getOfflineRequestsQueueKey();
  const user = getStoredUser();
  if (!key) return;
  const normalized = (items || []).map((r) => (
    r && r.id ? r : { ...r, id: `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }
  ));
  try {
    if (normalized.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(normalized));
  } catch (e) {}
  replaceStoreItemsForUserInIdb('requests_queue', user ? user.user_id : null, normalized);
  if (normalized.length > 0) {
    syncAuthSnapshotToIdb();
    requestGuardBackgroundSync();
  }
}

function enqueueOfflineRequest(item) {
  const queue = getOfflineRequestsQueue();
  const stamped = {
    id: (item && item.id) || `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    created_at_iso: toKenyaISOString(new Date()),
    created_display: formatKenyaTimeLabel(new Date()),
    ...item,
  };
  queue.push(stamped);
  saveOfflineRequestsQueue(queue);
  updateOfflineBanner();
  renderOfflineClockQueueBanner();
  return stamped;
}

async function reconcileOfflineQueuesWithIdb() {
  const user = getStoredUser();
  const uid = user && user.user_id ? user.user_id : null;
  if (!uid) return;
  try {
    const [syncedMeta, idbClock, idbLoc, idbReqs] = await Promise.all([
      idbReadMeta('recently_synced'),
      idbReadAll('clock_queue'),
      idbReadAll('location_queue'),
      idbReadAll('requests_queue'),
    ]);
    const syncedSet = new Set((syncedMeta && Array.isArray(syncedMeta.ids)) ? syncedMeta.ids : []);

    const mergeQueue = (lsItems, idbItems, sortKey) => {
      const byId = new Map();
      (lsItems || []).forEach((item) => {
        if (item && item.id && !syncedSet.has(item.id)) byId.set(item.id, item);
      });
      (idbItems || []).forEach((item) => {
        if (!item || !item.id || syncedSet.has(item.id)) return;
        if (item.user_id && item.user_id !== uid) return;
        if (!byId.has(item.id)) byId.set(item.id, item);
      });
      return Array.from(byId.values()).sort((a, b) =>
        String(a[sortKey] || '').localeCompare(String(b[sortKey] || ''))
      );
    };

    const mergedClock = mergeQueue(getOfflineClockQueue(), idbClock, 'captured_at_iso');
    const mergedLoc = mergeQueue(getOfflineLocationQueue(), idbLoc, 'recorded_at');
    const mergedReqs = mergeQueue(getOfflineRequestsQueue(), idbReqs, 'created_at_iso');

    saveOfflineClockQueue(mergedClock);
    saveOfflineLocationQueue(mergedLoc);
    saveOfflineRequestsQueue(mergedReqs);
    if (syncedSet.size > 0) {
      await idbClearSyncedMetaIds(Array.from(syncedSet));
    }
  } catch (e) {}
}

async function syncOfflineRequestsQueue() {
  if (requestsSyncInFlight) return requestsSyncInFlight;
  const token = getToken();
  const queue = getOfflineRequestsQueue();
  if (!token || !navigator.onLine || queue.length === 0) return { synced: 0 };

  requestsSyncInFlight = (async () => {
    let syncedCount = 0;
    const ordered = [...queue].sort((a, b) =>
      String(a.created_at_iso || '').localeCompare(String(b.created_at_iso || ''))
    );
    for (const item of ordered) {
      if (!navigator.onLine) break;
      try {
        const res = await apiFetch(item.endpoint, {
          method: 'POST',
          body: JSON.stringify(item.payload),
        });
        if (res.ok || res.status === 400 || res.status === 409 || res.status === 422) {
          saveOfflineRequestsQueue(getOfflineRequestsQueue().filter((q) => q.id !== item.id));
          if (res.ok) syncedCount += 1;
        } else {
          break;
        }
      } catch (e) {
        break;
      }
    }
    return { synced: syncedCount };
  })().finally(() => {
    requestsSyncInFlight = null;
  });

  return requestsSyncInFlight;
}

async function syncAllOfflineQueues({ refreshUiAfter = true } = {}) {
  if (fullOfflineSyncInFlight) return fullOfflineSyncInFlight;
  if (!getToken() || !navigator.onLine) {
    return { clock: { synced: 0 }, locations: { synced: 0 }, requests: { synced: 0 }, totalSynced: 0 };
  }
  await reconcileOfflineQueuesWithIdb();
  if (
    getOfflineClockQueue().length === 0 &&
    getOfflineLocationQueue().length === 0 &&
    getOfflineRequestsQueue().length === 0
  ) {
    return { clock: { synced: 0 }, locations: { synced: 0 }, requests: { synced: 0 }, totalSynced: 0 };
  }

  fullOfflineSyncInFlight = (async () => {
    let clockRes = { synced: 0 };
    let locRes = { synced: 0 };
    let reqRes = { synced: 0 };
    if (getOfflineClockQueue().length > 0) {
      clockRes = await syncOfflineClockQueue();
    }
    if (getOfflineLocationQueue().length > 0 && navigator.onLine) {
      locRes = await syncOfflineLocationQueue({ skipClockPrecheck: true });
    }
    if (getOfflineRequestsQueue().length > 0 && navigator.onLine) {
      reqRes = await syncOfflineRequestsQueue();
    }
    const totalSynced = (clockRes.synced || 0) + (locRes.synced || 0) + (reqRes.synced || 0);
    if (totalSynced > 0) {
      updateOfflineBanner();
      renderOfflineClockQueueBanner(
        `✅ Auto-synced & merged ${totalSynced} offline record(s) with server.`,
        'success'
      );
      if (refreshUiAfter) {
        if (!dashboardInFlight) loadDashboard();
        loadGuardSelfOverview().catch(() => {});
        const leaveSec = document.getElementById('section-leave');
        const incSec = document.getElementById('section-incidents');
        if (leaveSec && leaveSec.style.display !== 'none') {
          loadLeaveRequests();
          loadMyOffDayRequests();
        }
        if (incSec && incSec.style.display !== 'none') {
          loadIncidents();
        }
      }
    }
    return { clock: clockRes, locations: locRes, requests: reqRes, totalSynced };
  })().finally(() => {
    fullOfflineSyncInFlight = null;
  });

  return fullOfflineSyncInFlight;
}

function scheduleReconnectSync() {
  reconnectSyncTimers.forEach((t) => clearTimeout(t));
  reconnectSyncTimers = [];
  if (!getToken()) return;
  syncAllOfflineQueues();
  [1500, 5000, 12000].forEach((delayMs) => {
    const tid = setTimeout(() => {
      if (navigator.onLine && getToken()) {
        syncAllOfflineQueues();
      }
    }, delayMs);
    reconnectSyncTimers.push(tid);
  });
}

function startLocationTrackingLoop({ captureImmediately = false } = {}) {
  if (!getToken() || !isGuardCurrentlyClockedIn()) return;

  if (navigator.geolocation && locationWatchId === null) {
    try {
      locationWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          latestWatchGps = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: Math.round(pos.coords.accuracy || 0),
            capturedAtMs: Date.now(),
          };
          maybeRecordScheduledLocationPing();
        },
        () => {},
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 }
      );
    } catch (e) {}
  }

  if (!locationTrackingTimer) {
    locationTrackingTimer = setInterval(() => {
      if (!getToken() || !isGuardCurrentlyClockedIn()) {
        stopLocationTrackingLoop();
        return;
      }
      maybeRecordScheduledLocationPing();
    }, LOCATION_WATCHDOG_CHECK_MS);
  }

  // Register 30-min PWA periodic background sync where browser supports it
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready.then((reg) => {
      if (reg && 'periodicSync' in reg && typeof reg.periodicSync.register === 'function') {
        reg.periodicSync.register('guard-30min-gps', { minInterval: LOCATION_PING_INTERVAL_MS }).catch(() => {});
      }
    }).catch(() => {});
  }

  // Request screen wake lock while portal stays open so 30-min GPS timer stays responsive
  if (typeof navigator !== 'undefined' && navigator.wakeLock && document.visibilityState === 'visible') {
    navigator.wakeLock.request('screen').catch(() => {});
  }

  if (captureImmediately) {
    maybeRecordScheduledLocationPing({ force: true });
  } else {
    maybeRecordScheduledLocationPing({ force: false });
  }
}

function stopLocationTrackingLoop() {
  if (locationTrackingTimer) {
    clearInterval(locationTrackingTimer);
    locationTrackingTimer = null;
  }
  if (locationWatchId !== null && navigator.geolocation) {
    try {
      navigator.geolocation.clearWatch(locationWatchId);
    } catch (e) {}
    locationWatchId = null;
  }
}

window.__corpsecLocationTracker = {
  intervalMs: LOCATION_PING_INTERVAL_MS,
  captureAndSendLocationPing,
  maybeRecordScheduledLocationPing,
  syncOfflineLocationQueue,
  syncAllOfflineQueues,
  getOfflineLocationQueue,
  startLocationTrackingLoop,
  stopLocationTrackingLoop,
};

function saveCachedShiftSnapshot(userId, data) {
  if (!userId || !data || !data.today_shift) return;
  try {
    // Cache ONLY non-sensitive shift schedule display (never payslip amounts or credentials)
    const minimal = {
      saved_at_ms: Date.now(),
      employee_number: data.employee_number || '--',
      full_name: data.full_name || '',
      is_today_off: !!data.is_today_off,
      today_shift: {
        shift_id: data.today_shift.shift_id || null,
        site_id: data.today_shift.site_id || null,
        site_name: data.today_shift.site_name || '',
        shift_name: data.today_shift.shift_name || '',
        start_time: data.today_shift.start_time || '',
        end_time: data.today_shift.end_time || '',
        is_scheduled: data.today_shift.is_scheduled,
        is_clocked_in: !!data.today_shift.is_clocked_in,
      },
    };
    localStorage.setItem(`guard_home_shift_v1_${userId}`, JSON.stringify(minimal));
  } catch (e) {}
}

function clearToken() {
  stopLocationTrackingLoop();
  lastServerClockedInState = false;
  clearAllOfflineIdbForLogout();
  sessionStorage.removeItem('guard_auth_token');
  sessionStorage.removeItem('guard_user');
  localStorage.removeItem('guard_auth_token');
  localStorage.removeItem('guard_user');
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith('guard_home_shift_v1_'))
      .forEach((k) => localStorage.removeItem(k));
  } catch (e) {}
}

function getStoredUser() {
  const data = sessionStorage.getItem('guard_user') || localStorage.getItem('guard_user');
  if (!data) return null;
  try {
    return JSON.parse(data);
  } catch (e) {
    clearToken();
    return null;
  }
}

function updateOfflineBanner(customText = null) {
  const banner = document.getElementById('portal-offline-banner');
  if (!banner) return;
  const queued = getOfflineClockQueue();
  const locQueued = getOfflineLocationQueue();
  const reqQueued = getOfflineRequestsQueue();
  if (!navigator.onLine) {
    const notes = [];
    if (queued.length > 0) notes.push(`${queued.length} clock action(s)`);
    if (locQueued.length > 0) notes.push(`${locQueued.length} GPS ping(s)`);
    if (reqQueued.length > 0) notes.push(`${reqQueued.length} form submission(s)`);
    const queueNote = notes.length > 0 ? ` (${notes.join(', ')} queued for auto-sync)` : '';
    banner.textContent = customText || `You are offline. Activity is saved on your device and will auto-sync & merge automatically when loaded online.${queueNote}`;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

// REST API Fetch Wrapper
async function apiFetch(endpoint, options = {}) {
  options.headers = options.headers || {};
  options.cache = options.cache || 'no-store';
  const token = getToken();
  if (token) {
    options.headers['Authorization'] = `Bearer ${token}`;
  }
  if (!options.headers['Content-Type'] && options.body && typeof options.body === 'string') {
    options.headers['Content-Type'] = 'application/json';
  }

  let res;
  const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = abortCtrl ? setTimeout(() => abortCtrl.abort(), 8000) : null;
  if (abortCtrl && !options.signal) {
    options.signal = abortCtrl.signal;
  }
  try {
    res = await fetch(`${API_BASE}${endpoint}`, options);
  } catch (networkErr) {
    updateOfflineBanner('Connection error: Unable to reach CorpSec server. Check your internet and try again.');
    const banner = document.getElementById('portal-offline-banner');
    if (banner) banner.hidden = false;
    throw new Error('Network error: Unable to connect to server.');
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }

  if (navigator.onLine) {
    updateOfflineBanner();
  }

  if (res.status === 401) {
    clearToken();
    resetPortalDomState();
    showLoginView('Session expired. Please sign in again.');
    throw new Error('Unauthorized');
  }

  if (res.status === 403 && res.headers.get('X-Password-Change-Required') === 'true') {
    const user = getStoredUser() || {};
    user.must_change_password = true;
    const tok = getToken();
    if (tok) setToken(tok, user);
    showForcePasswordView('Please set a personal password before using the Guard Portal.');
    throw new Error('Password change required');
  }

  return res;
}

function registerPortalServiceWorker() {
  if (!('serviceWorker' in navigator)) return;

  // Register/refresh Guard SW immediately so Chromium beforeinstallprompt is active
  navigator.serviceWorker.register('/guard-sw.js', { scope: '/portal', updateViaCache: 'none' })
    .then((reg) => {
      if (reg && reg.update) {
        setTimeout(() => reg.update().catch(() => {}), 3000);
      }
    })
    .catch((err) => {
      console.warn('Guard SW registration note:', err);
    });
}

function getCapturedInstallPrompt() {
  if (!deferredInstallPrompt && window.__deferredInstallPrompt) {
    deferredInstallPrompt = window.__deferredInstallPrompt;
  }
  return deferredInstallPrompt;
}

function isPortalStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches
    || window.matchMedia('(display-mode: fullscreen)').matches
    || window.matchMedia('(display-mode: minimal-ui)').matches
    || window.navigator.standalone === true
    || window.__portalAppInstalled === true;
}

function isIosDevice() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isAndroidDevice() {
  return /android/i.test(navigator.userAgent || '');
}

function isChromeAndroidBrowser() {
  const ua = navigator.userAgent || '';
  return isAndroidDevice() && /Chrome\//i.test(ua) && !/EdgA|OPR|SamsungBrowser|DuckDuckGo|Firefox/i.test(ua);
}

function hideInstallBanner(rememberChoice = false) {
  const banner = document.getElementById('install-app-banner');
  if (banner) banner.hidden = true;
  if (rememberChoice) {
    try { localStorage.setItem(INSTALL_DISMISSED_KEY, 'true'); } catch (e) {}
  }
}

function setPortalInstallStatus(message, tone = 'info', allowHtml = false) {
  ['portal-install-status', 'profile-install-status'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'portal-install-status';
      return;
    }
    el.hidden = false;
    if (allowHtml) {
      el.innerHTML = message;
    } else {
      el.textContent = message;
    }
    el.className = `portal-install-status ${tone === 'success' ? 'is-success' : ''}`;
  });
}

function syncInstallUiState(installedNow = false) {
  const standalone = isPortalStandalone();
  const hideDownloadAction = standalone || installedNow;
  const loginWrap = document.getElementById('portal-login-install-wrap');
  const loginBtn = document.getElementById('btn-download-guard-app');
  const profileBtn = document.getElementById('btn-profile-install-app');

  if (loginWrap) {
    loginWrap.style.display = standalone ? 'none' : 'flex';
  }
  if (loginBtn) {
    loginBtn.style.display = hideDownloadAction ? 'none' : '';
    loginBtn.disabled = hideDownloadAction;
  }
  if (profileBtn) {
    profileBtn.disabled = hideDownloadAction;
    profileBtn.textContent = hideDownloadAction ? 'Guard App Installed on Phone' : 'Download App to Phone';
  }
}

function waitForInstallPrompt(timeoutMs = 4000) {
  const existing = getCapturedInstallPrompt();
  if (existing) return Promise.resolve(existing);
  if (isIosDevice() || isPortalStandalone()) return Promise.resolve(null);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready.catch(() => {});
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ev) => {
      if (settled) return;
      settled = true;
      resolve(ev || getCapturedInstallPrompt() || null);
    };
    installPromptWaiters.push(finish);
    setTimeout(() => finish(null), timeoutMs);
  });
}

function showManualInstallHint() {
  if (isIosDevice()) {
    setPortalInstallStatus('On iPhone Safari: tap the Share button, then "Add to Home Screen".');
    return;
  }
  if (isAndroidDevice() && !isChromeAndroidBrowser()) {
    const hostPath = `${window.location.host}${window.location.pathname || '/portal'}`;
    const chromeIntent = `intent://${hostPath}#Intent;scheme=https;package=com.android.chrome;end`;
    setPortalInstallStatus(
      `This browser does not allow 1-tap direct install. <a href="${chromeIntent}" style="color:#1D4ED8; font-weight:700; text-decoration:underline;">Open in Chrome to Install Directly</a> or tap menu (⋮) → "Install app".`,
      'info',
      true
    );
    return;
  }
  setPortalInstallStatus('Tap browser menu (⋮) → "Install app" or "Add to Home screen" (or open from your Home Screen if already installed).');
}

window.triggerPortalPwaInstall = async function () {
  if (isPortalStandalone()) {
    syncInstallUiState(true);
    setPortalInstallStatus('Guard App is already installed on this phone.', 'success');
    return;
  }

  const loginBtn = document.getElementById('btn-download-guard-app');
  const profileBtn = document.getElementById('btn-profile-install-app');
  const setBusy = (busy) => {
    [loginBtn, profileBtn].forEach((b) => {
      if (!b) return;
      b.disabled = busy;
      b.textContent = busy ? 'Installing to Phone...' : 'Download App to Phone';
    });
  };

  let promptEvent = getCapturedInstallPrompt();
  if (!promptEvent) {
    setBusy(true);
    promptEvent = await waitForInstallPrompt(4000);
    setBusy(false);
  }

  if (promptEvent) {
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      deferredInstallPrompt = null;
      window.__deferredInstallPrompt = null;
      hideInstallBanner(true);
      if (choice && choice.outcome === 'accepted') {
        window.__portalAppInstalled = true;
        syncInstallUiState(true);
        setPortalInstallStatus('✅ Guard App is installing directly to your phone Home Screen!', 'success');
        return;
      }
      setPortalInstallStatus('Install prompt cancelled. Tap "Download App to Phone" anytime to install.');
      return;
    } catch (e) {
      deferredInstallPrompt = null;
      window.__deferredInstallPrompt = null;
    }
  }

  showManualInstallHint();
};

function setupInstallPrompt() {
  hideInstallBanner(false);
  getCapturedInstallPrompt();
  syncInstallUiState(window.__portalAppInstalled);

  window.__onPortalInstallPromptCaptured = (event) => {
    deferredInstallPrompt = event;
    const waiters = installPromptWaiters.splice(0, installPromptWaiters.length);
    waiters.forEach((fn) => fn(event));
    syncInstallUiState(false);
  };

  window.__onPortalAppInstalled = () => {
    deferredInstallPrompt = null;
    window.__deferredInstallPrompt = null;
    window.__portalAppInstalled = true;
    hideInstallBanner(true);
    syncInstallUiState(true);
    setPortalInstallStatus('✅ Guard App installed directly to your phone Home Screen!', 'success');
  };

  const installButton = document.getElementById('install-app-button');
  const dismissButton = document.getElementById('dismiss-install-button');
  installButton?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    window.triggerPortalPwaInstall();
  });
  dismissButton?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    hideInstallBanner(true);
  });
}

// App Initialization
document.addEventListener('DOMContentLoaded', async () => {
  updateOfflineBanner();
  syncAuthSnapshotToIdb();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const msg = event && event.data;
      if (msg && msg.type === 'GUARD_PERIODIC_GPS_TICK') {
        if (getToken() && isGuardCurrentlyClockedIn()) {
          maybeRecordScheduledLocationPing();
        }
        return;
      }
      if (!msg || msg.type !== 'GUARD_OFFLINE_SYNCED') return;
      const doneClockIds = new Set(msg.syncedClockIds || []);
      const doneLocIds = new Set(msg.syncedLocationIds || []);
      const doneReqIds = new Set(msg.syncedRequestIds || []);
      if (doneClockIds.size > 0) {
        saveOfflineClockQueue(getOfflineClockQueue().filter((c) => !doneClockIds.has(c.id)));
      }
      if (doneLocIds.size > 0) {
        saveOfflineLocationQueue(getOfflineLocationQueue().filter((l) => !doneLocIds.has(l.id)));
      }
      if (doneReqIds.size > 0) {
        saveOfflineRequestsQueue(getOfflineRequestsQueue().filter((r) => !doneReqIds.has(r.id)));
      }
      updateOfflineBanner();
      const total = Number(msg.syncedCount || (doneClockIds.size + doneLocIds.size + doneReqIds.size));
      if (total > 0) {
        renderOfflineClockQueueBanner(`✅ Automatically synced & merged ${total} offline record(s) on reconnect.`, 'success');
        if (getToken() && !dashboardInFlight) {
          loadDashboard();
          loadGuardSelfOverview().catch(() => {});
        }
      }
    });
  }

  window.addEventListener('online', () => {
    updateOfflineBanner();
    scheduleReconnectSync();
    if (getToken() && isGuardCurrentlyClockedIn()) {
      maybeRecordScheduledLocationPing();
    }
  });
  window.addEventListener('offline', () => {
    updateOfflineBanner();
    renderOfflineClockQueueBanner();
  });

  const netConn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (netConn && typeof netConn.addEventListener === 'function') {
    netConn.addEventListener('change', () => {
      updateOfflineBanner();
      if (navigator.onLine && getToken()) {
        scheduleReconnectSync();
        if (isGuardCurrentlyClockedIn()) maybeRecordScheduledLocationPing();
      }
    });
  }

  const handlePortalWake = () => {
    if (!getToken()) return;
    if (isGuardCurrentlyClockedIn()) {
      startLocationTrackingLoop();
      maybeRecordScheduledLocationPing();
    }
    if (navigator.onLine) {
      syncAllOfflineQueues();
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      handlePortalWake();
    }
  });
  window.addEventListener('focus', handlePortalWake);
  window.addEventListener('pageshow', handlePortalWake);

  setInterval(() => {
    if (navigator.onLine && getToken()) {
      if (
        getOfflineClockQueue().length > 0 ||
        getOfflineLocationQueue().length > 0 ||
        getOfflineRequestsQueue().length > 0
      ) {
        syncAllOfflineQueues();
      }
    }
  }, 10000);

  registerPortalServiceWorker();
  setupInstallPrompt();

  const token = getToken();
  const user = getStoredUser();
  if (token) {
    if (user && user.must_change_password) {
      showForcePasswordView();
    } else {
      showPortalView();
      await reconcileOfflineQueuesWithIdb();
      // Paint local state / cached shift + merged offline actions immediately
      applyOfflineQueueUiState();
      if (isGuardCurrentlyClockedIn()) {
        startLocationTrackingLoop();
      }
      // Sync & merge offline queues FIRST before loading dashboard when online
      if (navigator.onLine) {
        await syncAllOfflineQueues({ refreshUiAfter: false });
      }
      switchPortalTab('home');
    }
  } else {
    showLoginView();
  }
});

function setLoginAlert(message, type = 'danger') {
  const alertEl = document.getElementById('portal-login-alert');
  if (!alertEl) return;
  if (!message) {
    alertEl.style.display = 'none';
    alertEl.textContent = '';
    return;
  }
  alertEl.className = `alert-banner ${type === 'success' ? 'alert-success' : 'alert-danger'}`;
  alertEl.textContent = message;
  alertEl.style.display = 'flex';
}

function setForcePwdAlert(message, type = 'danger') {
  const alertEl = document.getElementById('portal-force-pwd-alert');
  if (!alertEl) return;
  if (!message) {
    alertEl.style.display = 'none';
    alertEl.textContent = '';
    return;
  }
  alertEl.className = `alert-banner ${type === 'success' ? 'alert-success' : 'alert-danger'}`;
  alertEl.textContent = message;
  alertEl.style.display = 'flex';
}

function resetPortalDomState() {
  currentShiftId = null;
  currentShiftSite = null;
  isCurrentSuperGuard = false;
  superGuardSiteId = null;
  superGuardSiteName = null;
  dashboardInFlight = null;

  const textResets = {
    'header-guard-name': 'GUARD PORTAL',
    'dash-emp-num': '--',
    'dash-site-name': 'Loading...',
    'dash-shift-name': '--',
    'dash-clock-status': 'Loading...',
    'dash-pay-amount': '--',
    'dash-pay-period': '',
  };
  Object.entries(textResets).forEach(([id, val]) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  });

  ['leave-history-list', 'incidents-history-list', 'payslips-list-container', 'offday-history-list'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '';
  });
}

// View Toggle Helpers
function showLoginView(alertMessage = null, alertType = 'danger') {
  document.body.classList.remove('portal-logged-in');
  const header = document.getElementById('portal-header');
  const nav = document.getElementById('portal-bottom-nav');
  const main = document.getElementById('portal-main');
  const loginSec = document.getElementById('portal-login-section');
  const forceSec = document.getElementById('portal-force-password-section');

  if (header) header.style.display = 'none';
  if (nav) nav.style.display = 'none';
  if (main) main.style.display = 'none';
  if (forceSec) forceSec.style.display = 'none';
  if (loginSec) loginSec.style.display = 'flex';

  const pwInput = document.getElementById('login-password');
  if (pwInput) pwInput.value = '';
  setLoginAlert(alertMessage, alertType);
  dismissGuardSplash();
}

function showForcePasswordView(alertMessage = null) {
  document.body.classList.remove('portal-logged-in');
  const header = document.getElementById('portal-header');
  const nav = document.getElementById('portal-bottom-nav');
  const main = document.getElementById('portal-main');
  const loginSec = document.getElementById('portal-login-section');
  const forceSec = document.getElementById('portal-force-password-section');

  if (header) header.style.display = 'none';
  if (nav) nav.style.display = 'none';
  if (main) main.style.display = 'none';
  if (loginSec) loginSec.style.display = 'none';
  if (forceSec) forceSec.style.display = 'flex';

  ['force-current-password', 'force-new-password', 'force-confirm-password'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  setForcePwdAlert(alertMessage, 'danger');
  dismissGuardSplash();
}

function showPortalView() {
  const loginSec = document.getElementById('portal-login-section');
  const forceSec = document.getElementById('portal-force-password-section');
  if (loginSec) loginSec.style.display = 'none';
  if (forceSec) forceSec.style.display = 'none';

  document.body.classList.add('portal-logged-in');
  document.getElementById('portal-header').style.display = 'flex';
  document.getElementById('portal-bottom-nav').style.display = 'flex';
  document.getElementById('portal-main').style.display = 'block';

  const user = getStoredUser();
  if (user) {
    const displayName = user.full_name || (user.email ? user.email.split('@')[0].replace('.', ' ') : 'GUARD PORTAL');
    document.getElementById('header-guard-name').innerText = displayName.toUpperCase();
  }
}

window.togglePortalPassword = function (inputId, btnEl) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const hidden = input.type === 'password';
  input.type = hidden ? 'text' : 'password';
  if (btnEl) {
    btnEl.setAttribute('aria-label', hidden ? 'Hide password' : 'Show password');
    if (btnEl.querySelector('svg')) {
      btnEl.style.color = hidden ? '#2563EB' : '#64748B';
    } else {
      btnEl.textContent = hidden ? 'Hide' : 'Show';
    }
  }
};

window.handlePortalLogin = async function (event) {
  if (event) event.preventDefault();
  setLoginAlert(null);

  const phoneInput = document.getElementById('login-phone');
  const pwInput = document.getElementById('login-password');
  const btn = document.getElementById('btn-portal-login');

  const ident = (phoneInput ? phoneInput.value : '').trim();
  const password = pwInput ? pwInput.value : '';

  if (!ident || !password) {
    setLoginAlert('Please enter your phone number and password.', 'danger');
    return;
  }

  if (!navigator.onLine) {
    setLoginAlert('You are currently offline. Connect to mobile data or Wi-Fi to sign in.', 'danger');
    updateOfflineBanner();
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Signing in...';
  }

  try {
    const res = await fetch(`${API_BASE}/auth/login/guard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guard_id: ident,
        phone: ident,
        password: password,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setLoginAlert(data.detail || 'Incorrect phone number or password.', 'danger');
      return;
    }

    if (!data.access_token) {
      setLoginAlert(data.message || 'Unable to complete sign-in.', 'danger');
      return;
    }

    clearToken();
    resetPortalDomState();
    setToken(data.access_token, data);

    if (data.must_change_password) {
      showForcePasswordView();
    } else {
      showPortalView();
      await reconcileOfflineQueuesWithIdb();
      if (navigator.onLine) {
        await syncAllOfflineQueues({ refreshUiAfter: false });
      }
      switchPortalTab('home');
    }
  } catch (err) {
    setLoginAlert('Unable to connect to CorpSec server. Check your internet connection and retry.', 'danger');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Sign in';
    }
  }
};

window.handleForcePasswordChange = async function (event) {
  if (event) event.preventDefault();
  setForcePwdAlert(null);

  const curInput = document.getElementById('force-current-password');
  const newInput = document.getElementById('force-new-password');
  const confInput = document.getElementById('force-confirm-password');
  const btn = document.getElementById('btn-force-pwd-submit');

  const currentPassword = curInput ? curInput.value : '';
  const newPassword = newInput ? newInput.value : '';
  const confirmPassword = confInput ? confInput.value : '';

  if (newPassword.length < 6) {
    setForcePwdAlert('New password must be at least 6 characters long.', 'danger');
    return;
  }
  if (newPassword !== confirmPassword) {
    setForcePwdAlert('New password and confirmation do not match.', 'danger');
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Saving new password...';
  }

  try {
    const res = await apiFetch('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
        confirm_password: confirmPassword,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setForcePwdAlert(data.detail || 'Could not update password. Please verify your current password.', 'danger');
      return;
    }

    const user = getStoredUser() || {};
    user.must_change_password = false;
    const tok = getToken();
    if (tok) setToken(tok, user);

    showPortalView();
    switchPortalTab('home');
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      setForcePwdAlert(err.message || 'Network error updating password. Please try again.', 'danger');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Save New Password & Continue';
    }
  }
};

function logoutGuard() {
  const token = getToken();
  if (token) {
    fetch(`${API_BASE}/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      keepalive: true,
    }).catch(() => {});
  }
  clearToken();
  resetPortalDomState();
  showLoginView('Signed out successfully.', 'success');
}

window.addEventListener('popstate', () => {
  if (!getToken()) {
    showLoginView('Logged out successfully.', 'success');
  }
});

/// Tab Switching Handler
function switchPortalTab(tabName) {
  if (!getToken()) {
    showLoginView('Session expired. Please log in again.');
    return;
  }
  const storedUser = getStoredUser();
  if (storedUser && storedUser.must_change_password) {
    showForcePasswordView();
    return;
  }
  const tabs = ['home', 'leave', 'incidents', 'super-guard', 'profile', 'anonymous'];
  tabs.forEach(tab => {
    const sec = document.getElementById(`section-${tab}`);
    const nav = document.getElementById(`nav-tab-${tab}`);
    if (sec) sec.style.display = tab === tabName ? 'block' : 'none';
    if (nav) {
      if (tab === tabName) nav.classList.add('active');
      else nav.classList.remove('active');
    }
  });

  if (tabName === 'home') loadDashboard();
  else if (tabName === 'leave') {
    loadLeaveRequests();
    loadOffDayAllowance();
    loadMyOffDayRequests();
  }
  else if (tabName === 'incidents') loadIncidents();
  else if (tabName === 'super-guard') loadSuperGuardPortal();
  else if (tabName === 'profile') loadProfile();
}

// -------------------------------------------------------------
// 1. HOME SCREEN & DASHBOARD
// -------------------------------------------------------------
let currentShiftId = null;
let currentShiftSite = null;
let isCurrentSuperGuard = false;
let superGuardSiteId = null;
let superGuardSiteName = null;

async function loadDashboard() {
  if (dashboardInFlight) {
    return dashboardInFlight;
  }

  const clockStatus = document.getElementById('dash-clock-status');
  const clockBtn = document.getElementById('btn-clock-action');
  const storedUser = getStoredUser();
  const cachedSnap = storedUser ? getCachedShiftSnapshot(storedUser.user_id) : null;
  if (cachedSnap) {
    const empEl = document.getElementById('dash-emp-num');
    const siteEl = document.getElementById('dash-site-name');
    const shiftEl = document.getElementById('dash-shift-name');
    if (empEl && empEl.innerText === '--') empEl.innerText = cachedSnap.employee_number || '--';
    if (siteEl && cachedSnap.today_shift && siteEl.innerText === 'Loading...') {
      siteEl.innerText = cachedSnap.today_shift.site_name || 'Assigned Site';
    }
    if (shiftEl && cachedSnap.today_shift && shiftEl.innerText === '--') {
      const sh = cachedSnap.today_shift;
      const tr = (sh.start_time && sh.end_time && sh.start_time !== '--:--') ? ` (${sh.start_time} - ${sh.end_time})` : '';
      shiftEl.innerText = `${sh.shift_name || 'Shift'}${tr}`;
    }
    dismissGuardSplash();
  }
  if (clockStatus && clockStatus.innerText === 'Loading...') {
    clockStatus.innerText = '⏳ Refreshing shift...';
  }
  if (clockBtn && !currentShiftId) {
    clockBtn.disabled = true;
  }

  dashboardInFlight = (async () => {
  try {
    const res = await apiFetch('/guard-portal/dashboard');
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      if (clockStatus) {
        clockStatus.className = 'status-badge danger';
        clockStatus.innerText = '⚠️ Error Loading Dashboard';
      }
      console.error('Dashboard load failed:', errData);
      dismissGuardSplash();
      return;
    }

    const data = await res.json();
    if (storedUser && storedUser.user_id) {
      saveCachedShiftSnapshot(storedUser.user_id, data);
    }
    dismissGuardSplash();
    
    // Header & User badge
    if (data.full_name) {
      document.getElementById('header-guard-name').innerText = data.full_name.toUpperCase();
    }
    document.getElementById('dash-emp-num').innerText = data.employee_number || '--';
    
    const shift = data.today_shift || {};
    lastServerClockedInState = Boolean(shift.is_clocked_in);
    if (isGuardCurrentlyClockedIn()) {
      startLocationTrackingLoop();
    } else {
      stopLocationTrackingLoop();
    }
    
    // Store shift ID for clock in
    currentShiftId = shift.shift_id || null;
    latestPayrollRecordId = data.latest_payroll_record_id || null;

    // Clock In/Out button state
    const clockBtn = document.getElementById('btn-clock-action');
    const clockStatus = document.getElementById('dash-clock-status');

    if (clockBtn) {
      clockBtn.disabled = false;
      clockBtn.style.background = '';
      clockBtn.style.color = '';
    }
    if (clockStatus) {
      clockStatus.style.background = '';
      clockStatus.style.color = '';
      clockStatus.style.border = '';
    }

    if (shift.is_scheduled === false) {
      document.getElementById('dash-site-name').innerText = shift.site_name || 'No shift scheduled today';
      document.getElementById('dash-shift-name').innerText = data.is_on_leave_today
        ? (shift.shift_name || 'Approved Leave')
        : 'Day Off';

      if (shift.is_clocked_in) {
        clockStatus.className = 'status-badge active';
        clockStatus.innerText = '🟢 Clocked In (Unrostered)';
        clockBtn.className = 'btn-clock clock-out';
        clockBtn.innerHTML = '🛑 Clock Out Now';
        clockBtn.onclick = handleClockOut;
      } else if (data.is_on_leave_today) {
        clockStatus.className = 'status-badge inactive';
        clockStatus.style.background = '#EFF6FF';
        clockStatus.style.color = '#1E40AF';
        clockStatus.style.border = '1px solid #BFDBFE';
        clockStatus.innerText = `🏖️ ON APPROVED LEAVE (${data.active_leave_type || 'Leave'} until ${data.active_leave_end_date || '—'})`;
        clockBtn.className = 'btn-clock';
        clockBtn.style.background = '#64748B';
        clockBtn.style.color = '#FFFFFF';
        clockBtn.disabled = true;
        clockBtn.innerHTML = '🔒 Approved Leave Active (Cancel Leave to Clock In)';
        clockBtn.onclick = () => {
          alert(`🏖️ You are on approved ${data.active_leave_type || 'leave'} until ${data.active_leave_end_date || ''}.\n\nAdmin/HR or your Supervisor must cancel the approved leave before you can clock in.`);
        };
      } else {
        clockStatus.className = 'status-badge inactive';
        if (data.is_today_off) {
          clockStatus.style.background = '#ECFDF5';
          clockStatus.style.color = '#065F46';
          clockStatus.style.border = '1px solid #A7F3D0';
          clockStatus.innerText = '🏖️ TODAY IS YOUR SCHEDULED / APPROVED OFF DAY';
          clockBtn.className = 'btn-clock';
          clockBtn.style.background = '#059669';
          clockBtn.style.color = '#FFFFFF';
          clockBtn.disabled = true;
          clockBtn.innerHTML = '🔒 Off Day Active (Cancel Off-Day to Clock In)';
          clockBtn.onclick = () => {
            alert('🏖️ You have an approved/scheduled off-day today.\n\nManagement or your Supervisor must cancel the off-day before you can clock in.');
          };
        } else {
          clockStatus.innerText = '⚪ Day Off (No Shift Scheduled)';
          clockBtn.className = 'btn-clock clock-in';
          clockBtn.innerHTML = '▶ Clock In (Unrostered)';
          clockBtn.onclick = () => handleClockIn(null);
        }
      }
    } else {
      document.getElementById('dash-site-name').innerText = shift.site_name || 'Assigned Site';
      const timeRange = (shift.start_time && shift.end_time && shift.start_time !== '--:--')
        ? ` (${shift.start_time} - ${shift.end_time})`
        : '';
      document.getElementById('dash-shift-name').innerText = `${shift.shift_name || 'No Shift Assigned'}${timeRange}`;

      if (shift.is_clocked_in) {
        clockStatus.className = 'status-badge active';
        clockStatus.innerText = '🟢 Clocked In (On Duty)';
        clockBtn.className = 'btn-clock clock-out';
        clockBtn.innerHTML = '🛑 Clock Out Now';
        clockBtn.onclick = handleClockOut;
      } else if (shift.shift_completed) {
        clockStatus.className = 'status-badge inactive';
        clockStatus.innerText = '✅ Shift Ended (Off Until Evening)';
        clockBtn.className = 'btn-clock';
        clockBtn.disabled = true;
        clockBtn.innerHTML = '🌙 Shift Ended — Evening Clock-In Opens Later';
        clockBtn.onclick = null;
      } else {
        clockStatus.className = 'status-badge warning';
        clockStatus.innerText = '🟡 Not Clocked In';
        clockBtn.className = 'btn-clock clock-in';
        clockBtn.innerHTML = '▶ Clock In Now';
        clockBtn.onclick = () => handleClockIn(currentShiftId);
      }
    }

    // Super Guard & Geofence Details
    isCurrentSuperGuard = !!data.is_super_guard;
    superGuardSiteId = data.super_guard_site_id || (shift.site_id || null);
    superGuardSiteName = data.super_guard_site_name || (shift.site_name || 'Assigned Site');

    // Store site geofence info
    currentShiftSite = {
      site_id: shift.site_id,
      site_name: shift.site_name,
      latitude: shift.site_latitude,
      longitude: shift.site_longitude,
      radius: shift.geofence_radius || 200
    };

    // Update Geofence status banner
    const geoStatusEl = document.getElementById('geo-perimeter-status');
    const geoHeadEl = document.getElementById('geo-perimeter-heading');
    if (geoStatusEl) {
      if (shift.site_name) {
        if (geoHeadEl) geoHeadEl.innerText = `Site Geofence: ${shift.site_name} (200m Radius)`;
        geoStatusEl.innerHTML = `GPS coordinates required on clock-in. You must be physically within 200m of <strong>${shift.site_name}</strong> to sign in.`;
      } else {
        if (geoHeadEl) geoHeadEl.innerText = 'Site Geofence Radius Verification';
        geoStatusEl.innerText = 'Guards must be within 200m of the site coordinates to clock in. GPS location is acquired automatically on tap.';
      }
    }

    // Toggle Super Guard bottom nav and home banner
    const sgNavTab = document.getElementById('nav-tab-super-guard');
    const sgNoticeCard = document.getElementById('super-guard-notice-card');
    const sgQaTile = document.getElementById('qa-super-guard-tile');
    const sgBannerSite = document.getElementById('sg-dash-banner-site');

    if (isCurrentSuperGuard) {
      if (sgNavTab) sgNavTab.style.display = 'flex';
      if (sgNoticeCard) {
        sgNoticeCard.style.display = 'block';
        if (sgBannerSite) sgBannerSite.innerText = `🛡️ Stationed at: ${superGuardSiteName}`;
      }
      if (sgQaTile) sgQaTile.style.display = 'flex';
    } else {
      if (sgNavTab) sgNavTab.style.display = 'none';
      if (sgNoticeCard) sgNoticeCard.style.display = 'none';
      if (sgQaTile) sgQaTile.style.display = 'none';
    }

    // Render Scheduled Off Days in Dashboard
    renderScheduledOffDays(data);
    if (getOfflineClockQueue().length > 0 || getOfflineLocationQueue().length > 0) {
      applyOfflineQueueUiState();
    }

  } catch (err) {
    if (err.message === 'Unauthorized' || err.message === 'Password change required') return;
    console.error('Dashboard load error:', err);
    dismissGuardSplash();
    if (cachedSnap && cachedSnap.today_shift && !currentShiftId) {
      currentShiftId = cachedSnap.today_shift.shift_id || null;
    }
    if (isGuardCurrentlyClockedIn()) {
      startLocationTrackingLoop();
    }
    const handledByQueue = applyOfflineQueueUiState();
    const clockStatus = document.getElementById('dash-clock-status');
    const clockBtn = document.getElementById('btn-clock-action');
    if (!handledByQueue) {
      if (clockStatus) {
        clockStatus.className = 'status-badge danger';
        clockStatus.innerText = navigator.onLine ? '⚠️ Unable to load shift details' : '⚠️ Offline Mode (GPS Ready)';
      }
      if (clockBtn) {
        clockBtn.disabled = false;
        const isIn = Boolean(cachedSnap && cachedSnap.today_shift && cachedSnap.today_shift.is_clocked_in);
        if (isIn) {
          clockBtn.className = 'btn-clock clock-out';
          clockBtn.innerHTML = '🛑 Clock Out Now';
          clockBtn.onclick = handleClockOut;
        } else {
          clockBtn.className = 'btn-clock clock-in';
          clockBtn.innerHTML = '▶ Clock In Now';
          clockBtn.onclick = () => handleClockIn(currentShiftId);
        }
      }
    }
  } finally {
    dashboardInFlight = null;
  }
  })();

  if (navigator.onLine && (getOfflineClockQueue().length > 0 || getOfflineLocationQueue().length > 0)) {
    syncAllOfflineQueues();
  }
  if (navigator.onLine) {
    loadGuardSelfOverview().catch(() => {});
  }

  return dashboardInFlight;
}

async function handleClockIn(shiftId) {
  const clockBtn = document.getElementById('btn-clock-action');
  const originalText = clockBtn ? clockBtn.innerHTML : 'Clock In';
  const tappedAt = new Date();
  const tappedAtIso = toKenyaISOString(tappedAt);
  const tappedDisplay = formatKenyaTimeLabel(tappedAt);

  if (!navigator.geolocation) {
    alert('📍 Geolocation is not supported by your device browser.\n\nGuards without GPS-capable smartphones must be signed in by the Site Super Guard.');
    return;
  }

  if (clockBtn) {
    clockBtn.disabled = true;
    clockBtn.innerHTML = '📡 Reading GPS Satellites...';
  }

  const geoOptions = {
    enableHighAccuracy: true,
    timeout: 15000,
    maximumAge: 0
  };

  navigator.geolocation.getCurrentPosition(
    async (position) => {
      const lat = position.coords.latitude;
      const lng = position.coords.longitude;
      const accuracy = Math.round(position.coords.accuracy || 0);

      const queueCurrentClockIn = () => {
        enqueueOfflineClockAction({
          id: `clk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          action: 'clock_in',
          shift_id: shiftId || currentShiftId || null,
          latitude: lat,
          longitude: lng,
          accuracy: accuracy,
          captured_at_iso: tappedAtIso,
          captured_display: tappedDisplay,
        });
        applyOfflineQueueUiState();
        updateOfflineBanner();
        markLastPingRecordedMs(tappedAt.getTime());
        markLastPingRecordedSlot(getKenyaWallClockSlotInfo(tappedAt).slotKey);
        startLocationTrackingLoop({ captureImmediately: false });
      };

      if (!navigator.onLine) {
        queueCurrentClockIn();
        alert(`✅ Offline Clock-In Saved!\n\nTime: ${tappedDisplay}\nGPS captured (±${accuracy}m) at your current position.\nIt will automatically sync when your internet returns.`);
        return;
      }

      try {
        if (clockBtn) clockBtn.innerHTML = '⏳ Verifying Site Geofence...';

        const params = new URLSearchParams({
          latitude: String(lat),
          longitude: String(lng),
          accuracy: String(accuracy),
          recorded_at: tappedAtIso,
        });
        if (shiftId) params.set('shift_id', String(shiftId));

        const res = await apiFetch(`/attendance/clock-in?${params.toString()}`, { method: 'POST' });
        const data = await res.json();

        if (!res.ok) {
          const errMsg = data.detail || 'Clock-in rejected';
          const isGeofenceErr = errMsg.toLowerCase().includes('metres away') || errMsg.toLowerCase().includes('radius') || errMsg.toLowerCase().includes('geofence');
          if (isGeofenceErr) {
            alert(`❌ Clock-In Failed (Geofence Check):\n\n${errMsg}\n\nNote: If you do not have a smartphone or device GPS is inaccurate, please request your Site Super Guard to clock you in.`);
          } else {
            alert(`❌ Clock-In Failed:\n\n${errMsg}`);
          }
          if (clockBtn) {
            clockBtn.disabled = false;
            clockBtn.innerHTML = originalText;
          }
          return;
        }

        lastServerClockedInState = true;
        markLastPingRecordedMs(tappedAt.getTime());
        markLastPingRecordedSlot(getKenyaWallClockSlotInfo(tappedAt).slotKey);
        startLocationTrackingLoop({ captureImmediately: false });
        alert(`✅ Clocked In Successfully!\n\nDevice GPS verified within site perimeter (Accuracy: ±${accuracy}m). Have a safe shift!`);
        loadDashboard();
      } catch (err) {
        if (err.message && (err.message.includes('Network error') || err.message.includes('Failed to fetch'))) {
          queueCurrentClockIn();
          alert(`✅ Offline Clock-In Saved!\n\nTime: ${tappedDisplay}\nGPS captured (±${accuracy}m) at your current position.\nIt will automatically sync when your connection returns.`);
        } else {
          alert('Clock-in error: ' + err.message);
          if (clockBtn) {
            clockBtn.disabled = false;
            clockBtn.innerHTML = originalText;
          }
        }
      }
    },
    (err) => {
      if (clockBtn) {
        clockBtn.disabled = false;
        clockBtn.innerHTML = originalText;
      }
      let explanation = 'Could not acquire GPS position.';
      if (err.code === 1) explanation = 'GPS location permission was denied. Please allow location access in your browser settings to verify you are within 200m of the site.';
      else if (err.code === 2) explanation = 'GPS satellite fix unavailable. Ensure device Location/GPS is ON and step outdoors if indoors.';
      else if (err.code === 3) explanation = 'GPS satellite request timed out. Ensure device Location/GPS is switched ON and retry.';

      alert(`📍 GPS Verification Required:\n\n${explanation}\n\nGuards stationed at this site without a smartphone can be clocked in directly by their Site Super Guard.`);
    },
    geoOptions
  );
}

async function handleClockOut() {
  const tappedAt = new Date();
  const tappedAtIso = toKenyaISOString(tappedAt);
  const tappedDisplay = formatKenyaTimeLabel(tappedAt);

  const readOptionalGps = () => new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: Math.round(pos.coords.accuracy || 0),
      }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 0 }
    );
  });

  const gps = await readOptionalGps();
  const queueCurrentClockOut = () => {
    enqueueOfflineClockAction({
      id: `clk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      action: 'clock_out',
      shift_id: currentShiftId || null,
      latitude: gps ? gps.latitude : null,
      longitude: gps ? gps.longitude : null,
      accuracy: gps ? gps.accuracy : null,
      captured_at_iso: tappedAtIso,
      captured_display: tappedDisplay,
    });
    applyOfflineQueueUiState();
    updateOfflineBanner();
    stopLocationTrackingLoop();
  };

  if (!navigator.onLine) {
    queueCurrentClockOut();
    alert(`✅ Offline Clock-Out Saved!\n\nTime: ${tappedDisplay}\nIt will automatically sync once internet connection returns.`);
    return;
  }

  try {
    const params = new URLSearchParams({ recorded_at: tappedAtIso });
    if (gps) {
      params.set('latitude', String(gps.latitude));
      params.set('longitude', String(gps.longitude));
      params.set('accuracy', String(gps.accuracy));
    }
    const res = await apiFetch(`/attendance/clock-out?${params.toString()}`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Clock-out failed');
      return;
    }
    lastServerClockedInState = false;
    stopLocationTrackingLoop();
    alert(`✅ Clocked out successfully! (Hours: ${data.regular_hours} hrs, OT: ${data.overtime_hours} hrs)`);
    loadDashboard();
  } catch (err) {
    if (err.message && (err.message.includes('Network error') || err.message.includes('Failed to fetch'))) {
      queueCurrentClockOut();
      alert(`✅ Offline Clock-Out Saved!\n\nTime: ${tappedDisplay}\nIt will automatically sync once internet connection returns.`);
    } else {
      alert('Clock-out error: ' + err.message);
    }
  }
}

// -------------------------------------------------------------
// 2. LEAVE REQUESTS SCREEN
// -------------------------------------------------------------
async function handleLeaveSubmit(event) {
  event.preventDefault();
  const alertEl = document.getElementById('leave-alert-banner');
  const successEl = document.getElementById('leave-success-banner');
  if (alertEl) alertEl.style.display = 'none';
  if (successEl) successEl.style.display = 'none';

  const leaveType = document.getElementById('leave-type').value;
  const startDate = document.getElementById('leave-start-date').value;
  const endDate = document.getElementById('leave-end-date').value;
  const reason = document.getElementById('leave-reason').value.trim();

  // Validation: Missing fields
  if (!startDate || !endDate) {
    showLeaveError('Please select both start and end dates.');
    return;
  }

  // Validation: End date before start date
  if (new Date(endDate) < new Date(startDate)) {
    showLeaveError('End date cannot be before start date.');
    return;
  }

  // Validation: Missing or too short reason
  if (!reason || reason.length < 3) {
    showLeaveError('Please provide a reason for your leave request (at least 3 characters).');
    return;
  }

  const reqPayload = {
    leave_type: leaveType,
    start_date: startDate,
    end_date: endDate,
    reason: reason
  };
  const queueOfflineLeave = () => {
    enqueueOfflineRequest({
      kind: 'leave',
      endpoint: '/guard-portal/leave',
      payload: reqPayload,
    });
    if (successEl) {
      successEl.innerHTML = `📡 <strong>Saved Offline:</strong> Leave request (${leaveType}, ${startDate} to ${endDate}) queued and will auto-sync & merge once online.`;
      successEl.style.display = 'block';
    }
    document.getElementById('leave-form').reset();
    loadLeaveRequests();
  };

  if (!navigator.onLine) {
    queueOfflineLeave();
    return;
  }

  try {
    const res = await apiFetch('/guard-portal/leave', {
      method: 'POST',
      body: JSON.stringify(reqPayload)
    });

    const data = await res.json();
    if (!res.ok) {
      const msg = typeof data.detail === 'string' ? data.detail : (Array.isArray(data.detail) ? data.detail[0].msg : 'Failed to submit leave request.');
      showLeaveError(msg);
      return;
    }

    if (successEl) {
      successEl.innerHTML = `✅ <strong>Leave request submitted!</strong> Status is <strong>PENDING</strong> manager approval.`;
      successEl.style.display = 'block';
    }
    document.getElementById('leave-form').reset();
    loadLeaveRequests();

  } catch (err) {
    if (err.message && (err.message.includes('Network error') || err.message.includes('Failed to fetch'))) {
      queueOfflineLeave();
    } else {
      showLeaveError('Network error or server unreachable.');
    }
  }
}

function showLeaveError(msg) {
  const alertEl = document.getElementById('leave-alert-banner');
  if (alertEl) {
    alertEl.innerHTML = `⚠️ <strong>Validation Error:</strong> ${msg}`;
    alertEl.style.display = 'block';
  } else {
    alert(msg);
  }
}

function renderMergedLeaveRequests(serverRequests) {
  const container = document.getElementById('leave-history-list');
  if (!container) return;
  const pendingOffline = getOfflineRequestsQueue()
    .filter((r) => r.kind === 'leave' && r.payload)
    .map((r) => ({
      leave_type: r.payload.leave_type,
      start_date: r.payload.start_date,
      end_date: r.payload.end_date,
      reason: r.payload.reason,
      duration_days: Math.max(1, Math.round((new Date(r.payload.end_date) - new Date(r.payload.start_date)) / 86400000) + 1),
      status: 'PENDING_OFFLINE_SYNC',
    }));
  const combined = [...pendingOffline, ...(Array.isArray(serverRequests) ? serverRequests : [])];

  if (combined.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🏖️</div>
        <div style="font-weight:700; color:#1E293B; margin-bottom:4px;">No leave requests yet</div>
        <div style="font-size:12px; color:#64748B;">You have not submitted any leave applications. Use the form above to apply for leave.</div>
      </div>
    `;
    return;
  }

  container.innerHTML = combined.map(item => {
    const isQueued = item.status === 'PENDING_OFFLINE_SYNC';
    const badgeHtml = isQueued
      ? '<span class="status-badge" style="background:#FEF3C7; color:#92400E;">🟡 Pending Offline Sync</span>'
      : `<span class="status-badge ${item.status ? item.status.toLowerCase() : 'pending'}">${_portalEsc(item.status || 'PENDING')}</span>`;
    return `
      <div class="history-item">
        <div class="history-header">
          <span class="history-title">${_portalEsc(item.leave_type)} Leave (${item.duration_days || 1} day${(item.duration_days || 1) > 1 ? 's' : ''})</span>
          ${badgeHtml}
        </div>
        <div class="history-date">📅 ${_portalEsc(item.start_date)} to ${_portalEsc(item.end_date)}</div>
        <div class="history-desc">${_portalEsc(item.reason || 'No reason provided')}</div>
      </div>
    `;
  }).join('');
}

async function loadLeaveRequests() {
  const container = document.getElementById('leave-history-list');
  const cached = getOfflineCache('leave');
  if (cached) {
    renderMergedLeaveRequests(cached);
  } else if (container) {
    container.innerHTML = '<div style="text-align:center; padding:16px; color:#64748B;">Loading leave history...</div>';
  }

  if (!navigator.onLine) {
    renderMergedLeaveRequests(cached || []);
    return;
  }

  try {
    const res = await apiFetch('/guard-portal/leave');
    if (!res.ok) return;

    const requests = await res.json();
    saveOfflineCache('leave', requests || []);
    renderMergedLeaveRequests(requests || []);

  } catch (err) {
    renderMergedLeaveRequests(cached || []);
  }
}

// -------------------------------------------------------------
// 3. INCIDENT REPORTING SCREEN
// -------------------------------------------------------------
async function handleIncidentSubmit(event) {
  event.preventDefault();
  const alertEl = document.getElementById('incident-alert-banner');
  const successEl = document.getElementById('incident-success-banner');
  if (alertEl) alertEl.style.display = 'none';
  if (successEl) successEl.style.display = 'none';

  const incidentType = document.getElementById('incident-type').value;
  const description = document.getElementById('incident-desc').value.trim();

  // Validation: Short description check
  if (!description || description.length < 5) {
    showIncidentError('Incident description must be at least 5 characters long.');
    return;
  }

  const incPayload = {
    incident_type: incidentType,
    description: description
  };
  const queueOfflineIncident = () => {
    const queued = enqueueOfflineRequest({
      kind: 'incident',
      endpoint: '/guard-portal/incidents',
      payload: incPayload,
    });
    if (successEl) {
      successEl.style.display = 'block';
      successEl.innerHTML = `📡 <strong>Incident Saved Offline (${queued.created_display}):</strong> It will automatically sync and merge once your connection returns.`;
    }
    document.getElementById('incident-form').reset();
    loadIncidents();
  };

  if (!navigator.onLine) {
    queueOfflineIncident();
    return;
  }

  try {
    const res = await apiFetch('/guard-portal/incidents', {
      method: 'POST',
      body: JSON.stringify(incPayload)
    });

    const data = await res.json();
    if (!res.ok) {
      const msg = typeof data.detail === 'string' ? data.detail : (Array.isArray(data.detail) ? data.detail[0].msg : 'Failed to submit incident report.');
      showIncidentError(msg);
      return;
    }

    if (successEl) {
      successEl.style.display = 'block';
      successEl.innerHTML = `✅ <strong>Incident Reported Successfully!</strong><br>Reference Number: <span style="font-family:monospace; font-size:16px; font-weight:800;">${data.reference_number || 'INC-0001'}</span>`;
    }

    document.getElementById('incident-form').reset();
    loadIncidents();

  } catch (err) {
    if (err.message && (err.message.includes('Network error') || err.message.includes('Failed to fetch'))) {
      queueOfflineIncident();
    } else {
      showIncidentError('Network error or server unreachable.');
    }
  }
}

function showIncidentError(msg) {
  const alertEl = document.getElementById('incident-alert-banner');
  if (alertEl) {
    alertEl.innerHTML = `⚠️ <strong>Validation Error:</strong> ${msg}`;
    alertEl.style.display = 'block';
  } else {
    alert(msg);
  }
}

function renderMergedIncidents(serverIncidents) {
  const container = document.getElementById('incident-history-list');
  if (!container) return;
  const pendingOffline = getOfflineRequestsQueue()
    .filter((r) => r.kind === 'incident' && r.payload)
    .map((r) => ({
      reference_number: 'OFFLINE-QUEUED',
      incident_type: r.payload.incident_type,
      description: r.payload.description,
      incident_date: (r.created_at_iso || '').slice(0, 10),
      incident_time: r.created_display || '',
      status: 'PENDING_OFFLINE_SYNC',
    }));
  const list = [...pendingOffline, ...(Array.isArray(serverIncidents) ? serverIncidents : [])];

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📋</div>
        <div style="font-weight:700; color:#1E293B; margin-bottom:4px;">No incident reports submitted yet</div>
        <div style="font-size:12px; color:#64748B;">Use the form above to log any security breaches, damage, or site incidents.</div>
      </div>
    `;
    return;
  }

  container.innerHTML = list.map(item => {
    const isQueued = item.status === 'PENDING_OFFLINE_SYNC';
    const badgeHtml = isQueued
      ? '<span class="status-badge" style="background:#FEF3C7; color:#92400E;">🟡 Pending Sync</span>'
      : `<span class="status-badge ${item.status === 'RESOLVED' ? 'approved' : 'open'}">${_portalEsc(item.status || 'OPEN')}</span>`;
    return `
      <div class="history-item">
        <div class="history-header">
          <span class="history-title">${_portalEsc(item.reference_number || 'INC-0000')} — ${_portalEsc(item.incident_type)}</span>
          ${badgeHtml}
        </div>
        <div class="history-date">🕒 Reported: ${_portalEsc(item.incident_date || '')} ${_portalEsc(item.incident_time || '')}</div>
        <div class="history-desc">${_portalEsc(item.description)}</div>
      </div>
    `;
  }).join('');
}

async function loadIncidents() {
  const container = document.getElementById('incident-history-list');
  const cached = getOfflineCache('incidents');
  if (cached) {
    renderMergedIncidents(cached);
  } else if (container) {
    container.innerHTML = '<div style="text-align:center; padding:16px; color:#64748B;">Loading reported incidents...</div>';
  }

  if (!navigator.onLine) {
    renderMergedIncidents(cached || []);
    return;
  }

  try {
    const res = await apiFetch('/guard-portal/incidents');
    if (!res.ok) {
      renderMergedIncidents(cached || []);
      return;
    }

    let incidents = await res.json();
    if (!Array.isArray(incidents)) incidents = [incidents];
    saveOfflineCache('incidents', incidents);
    renderMergedIncidents(incidents);

  } catch (err) {
    renderMergedIncidents(cached || []);
  }
}

// -------------------------------------------------------------
// 4. SUPER GUARD SITE ATTENDANCE REGISTER
// -------------------------------------------------------------
async function loadSuperGuardPortal() {
  const container = document.getElementById('sg-guards-list');
  const countLabel = document.getElementById('sg-guards-count-label');
  const siteTitle = document.getElementById('sg-portal-site-name');

  if (siteTitle) {
    siteTitle.innerText = superGuardSiteName || 'Assigned Site';
  }

  if (container) {
    container.innerHTML = '<div style="text-align:center; padding:18px; color:#64748B;">Fetching stationed guards duty register...</div>';
  }

  try {
    const res = await apiFetch('/attendance/super-guard/guards');
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (container) {
        container.innerHTML = `<div style="padding:16px; color:#EF4444; background:#FEF2F2; border-radius:8px;">⚠️ ${err.detail || 'Failed to load guards register. You must be an authorized Super Guard for this site.'}</div>`;
      }
      return;
    }

    const data = await res.json();
    const guards = data.stationed_guards || data.guards || [];

    if (siteTitle && data.site_name) {
      siteTitle.innerText = data.site_name;
    }

    if (countLabel) {
      const onDuty = guards.filter(g => g.is_clocked_in).length;
      countLabel.innerText = `${guards.length} Stationed Guards (${onDuty} currently on duty)`;
    }

    if (!guards || guards.length === 0) {
      if (container) {
        container.innerHTML = `
          <div class="empty-state">
            <div class="empty-icon">🛡️</div>
            <div style="font-weight:700; color:#1E293B; margin-bottom:4px;">No other guards stationed here today</div>
            <div style="font-size:12px; color:#64748B;">All guards rostered to ${data.site_name || 'this site'} will appear here.</div>
          </div>
        `;
      }
      return;
    }

    if (container) {
      container.innerHTML = guards.map(g => {
        const statusBadge = g.is_clocked_in
          ? `<span class="status-badge active" style="font-size:11px;">🟢 ON DUTY (${g.clock_in_time ? g.clock_in_time.substring(11, 16) : ''})</span>`
          : `<span class="status-badge warning" style="font-size:11px;">🟡 NOT CLOCKED IN</span>`;

        const actionButton = g.is_clocked_in
          ? `<button class="btn-submit" style="width:auto; padding:6px 12px; font-size:12px; background:#DC2626;" onclick="superGuardClockOut(${g.guard_id}, '${escapeQuote(g.full_name)}')">🛑 Sign Out</button>`
          : `<button class="btn-submit" style="width:auto; padding:6px 12px; font-size:12px; background:#059669;" onclick="superGuardClockIn(${g.guard_id}, '${escapeQuote(g.full_name)}')">⏱️ Sign In (No Phone)</button>`;

        return `
          <div class="history-item" style="padding:14px; background:#FFFFFF; border:1px solid #E2E8F0; border-radius:10px; margin-bottom:10px;">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
              <div>
                <div style="font-weight:700; font-size:14px; color:#0F172A;">${g.full_name}</div>
                <div style="font-size:12px; color:#64748B;">Emp ID: <span style="font-family:monospace; font-weight:700; color:#3B5EDB;">${g.employee_number}</span> | 📞 ${g.phone_number || 'No Phone'}</div>
              </div>
              ${statusBadge}
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px solid #F1F5F9; padding-top:8px; margin-top:6px;">
              <div style="font-size:11px; color:#64748B;">Shift: <strong>${g.shift_name || 'Unassigned'}</strong></div>
              <div>${actionButton}</div>
            </div>
          </div>
        `;
      }).join('');
    }
  } catch (err) {
    if (container) {
      container.innerHTML = `<div style="padding:16px; color:#EF4444;">Network error: ${err.message}</div>`;
    }
  }
}

function escapeQuote(str) {
  if (!str) return '';
  return str.replace(/'/g, "\\'");
}

async function superGuardClockIn(guardId, guardName) {
  const confirmMsg = `Authorize on-site duty clock-in for guard:

${guardName}

This confirms the guard is physically present on-site without a smartphone. Proceed?`;
  if (!confirm(confirmMsg)) return;

  try {
    const res = await apiFetch(`/attendance/super-guard/guards/${guardId}/clock-in`, {
      method: 'POST'
    });
    const data = await res.json();
    if (!res.ok) {
      alert(`⚠️ Could not clock in guard: ${data.detail || 'Request failed'}`);
      return;
    }
    alert(`✅ Guard ${guardName} successfully signed in on duty at ${data.clock_in_time || 'now'}!`);
    loadSuperGuardPortal();
  } catch (err) {
    alert('Clock-in error: ' + err.message);
  }
}

async function superGuardClockOut(guardId, guardName) {
  const confirmMsg = `Sign out guard ${guardName} from site duty?`;
  if (!confirm(confirmMsg)) return;

  try {
    const res = await apiFetch(`/attendance/super-guard/guards/${guardId}/clock-out`, {
      method: 'POST'
    });
    const data = await res.json();
    if (!res.ok) {
      alert(`⚠️ Could not clock out guard: ${data.detail || 'Request failed'}`);
      return;
    }
    alert(`✅ Guard ${guardName} signed out successfully! (Hours: ${data.regular_hours || 0} hrs, OT: ${data.overtime_hours || 0} hrs)`);
    loadSuperGuardPortal();
  } catch (err) {
    alert('Clock-out error: ' + err.message);
  }
}

// -------------------------------------------------------------
// 5. PROFILE SCREEN
// -------------------------------------------------------------
async function loadProfile() {
  try {
    const res = await apiFetch('/guard-portal/dashboard');
    if (!res.ok) return;

    const data = await res.json();
    document.getElementById('prof-full-name').innerText = data.full_name || '—';
    document.getElementById('prof-emp-num').innerText = data.employee_number || '—';
    document.getElementById('prof-site').innerText = data.today_shift ? (data.today_shift.site_name || 'Unassigned') : 'Unassigned';
    document.getElementById('prof-shift').innerText = data.today_shift ? (data.today_shift.shift_name || 'Unassigned') : 'Unassigned';

    // Also get current user info for email
    const meRes = await apiFetch('/auth/me');
    if (meRes.ok) {
      const me = await meRes.json();
      document.getElementById('prof-email').innerText = me.email || '—';
      document.getElementById('prof-phone').innerText = me.phone || '—';
    }
    loadGuardSelfOverview();

  } catch (err) {
    console.error('Profile load error:', err);
  }
}

// -------------------------------------------------------------
// 6. OFF DAYS MANAGEMENT FOR GUARDS
// -------------------------------------------------------------
function renderScheduledOffDays(data) {
  const listEl = document.getElementById('dash-off-days-list');
  const countBadge = document.getElementById('dash-off-days-count-badge');
  const monthText = document.getElementById('dash-off-days-month-text');
  const footerEl = document.getElementById('dash-off-days-footer');
  const supNameEl = document.getElementById('dash-off-days-sup-name');
  const notesEl = document.getElementById('dash-off-days-notes-text');
  const leaveListEl = document.getElementById('leave-scheduled-off-days-list');
  const leaveCountBadge = document.getElementById('leave-off-days-count-badge');

  if (!listEl) return;

  const count = data.off_days_count || 0;
  const monthName = data.off_days_month_name || new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  if (monthText) monthText.innerText = monthName;

  if (countBadge) {
    countBadge.innerText = `${count} of 4 Days Scheduled`;
    if (count >= 4) {
      countBadge.style.background = '#ECFDF5';
      countBadge.style.color = '#065F46';
      countBadge.style.border = '1px solid #A7F3D0';
    } else if (count > 0) {
      countBadge.style.background = '#EEF2FF';
      countBadge.style.color = '#4338CA';
      countBadge.style.border = '1px solid #C7D2FE';
    } else {
      countBadge.style.background = '#FFFBEB';
      countBadge.style.color = '#B45309';
      countBadge.style.border = '1px solid #FDE68A';
    }
  }

  if (leaveCountBadge) {
    leaveCountBadge.innerText = `${count} of 4 Days Scheduled (${monthName})`;
  }

  const details = data.scheduled_off_days_details || [];
  if (!details || details.length === 0) {
    const emptyHtml = `
      <div style="background:#F8FAFC; border:1px dashed #CBD5E1; border-radius:10px; padding:16px; text-align:center;">
        <div style="font-size:24px; margin-bottom:4px;">🏖️</div>
        <div style="font-weight:600; font-size:13px; color:#475569;">No Off Days Scheduled Yet</div>
        <div style="font-size:11px; color:#94A3B8; margin-top:4px;">
          Your Field Supervisor will assign your 4 required monthly off days for ${monthName}.
        </div>
      </div>
    `;
    listEl.innerHTML = emptyHtml;
    if (leaveListEl) leaveListEl.innerHTML = emptyHtml;
    if (footerEl) footerEl.style.display = 'none';
    return;
  }

  const renderPills = () => details.map((item, idx) => {
    let badgeHtml = '';
    let cardBorder = 'border:1px solid #E2E8F0;';
    let cardBg = 'background:#FFFFFF;';

    if (item.status === 'TODAY') {
      badgeHtml = `<span class="status-badge" style="background:#10B981; color:#FFFFFF; font-weight:700; font-size:11px; padding:4px 8px; border-radius:6px; box-shadow:0 1px 3px rgba(16,185,129,0.3);">🏖️ TODAY • Off Duty</span>`;
      cardBorder = 'border:2px solid #10B981;';
      cardBg = 'background:#F0FDF4;';
    } else if (item.status === 'COMPLETED') {
      badgeHtml = `<span class="status-badge" style="background:#F1F5F9; color:#64748B; font-weight:600; font-size:11px; padding:4px 8px; border-radius:6px;">✓ Completed</span>`;
      cardBg = 'background:#F8FAFC;';
    } else {
      badgeHtml = `<span class="status-badge" style="background:#EEF2FF; color:#4338CA; font-weight:700; font-size:11px; padding:4px 8px; border-radius:6px; border:1px solid #C7D2FE;">⏳ Upcoming</span>`;
      cardBg = 'background:#FFFFFF;';
    }

    return `
      <div style="${cardBg} ${cardBorder} border-radius:10px; padding:10px 14px; display:flex; justify-content:space-between; align-items:center; transition: all 0.2s ease;">
        <div style="display:flex; align-items:center; gap:10px;">
          <div style="width:28px; height:28px; border-radius:50%; background:#EEF2FF; color:#4338CA; font-weight:700; font-size:12px; display:flex; align-items:center; justify-content:center;">
            ${idx + 1}
          </div>
          <div>
            <div style="font-weight:700; font-size:13px; color:#1E293B;">
              ${item.formatted_date || item.off_date}
            </div>
            <div style="font-size:11px; color:#64748B;">
              ${item.notes || 'Mandatory Scheduled Rest Day'}
            </div>
          </div>
        </div>
        <div>
          ${badgeHtml}
        </div>
      </div>
    `;
  }).join('');

  listEl.innerHTML = renderPills();
  if (leaveListEl) leaveListEl.innerHTML = renderPills();

  if (data.off_days_supervisor_name || data.off_days_notes) {
    if (footerEl) {
      footerEl.style.display = 'block';
      if (supNameEl) {
        supNameEl.innerText = data.off_days_supervisor_name ? `Assigned by Field Supervisor: ${data.off_days_supervisor_name}` : 'Field Supervisor Assigned';
      }
      if (notesEl) {
        notesEl.innerText = data.off_days_notes ? `Note: "${data.off_days_notes}"` : '';
        notesEl.style.display = data.off_days_notes ? 'block' : 'none';
      }
    }
  } else if (footerEl) {
    footerEl.style.display = 'none';
  }
}

async function loadOffDayAllowance() {
  const labelEl = document.getElementById('off-day-allowance-label');
  const badgeEl = document.getElementById('off-day-remaining-badge');
  if (!labelEl) return;

  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;

  try {
    // 1. Fetch supervisor-scheduled off days for the leave tab
    try {
      const schedRes = await apiFetch(`/guard-portal/off-days?year=${year}&month=${month}`);
      if (schedRes.ok) {
        const schedData = await schedRes.json();
        const leaveListEl = document.getElementById('leave-scheduled-off-days-list');
        const leaveBadge = document.getElementById('leave-off-days-count-badge');
        if (leaveBadge) {
          leaveBadge.innerText = `${schedData.total_off_days || 0} of 4 Days Scheduled`;
        }
        if (leaveListEl) {
          const offDates = schedData.off_dates || [];
          if (offDates.length === 0) {
            leaveListEl.innerHTML = `
              <div style="background:#F8FAFC; border:1px dashed #CBD5E1; border-radius:10px; padding:16px; text-align:center;">
                <div style="font-size:24px; margin-bottom:4px;">🏖️</div>
                <div style="font-weight:600; font-size:13px; color:#475569;">No Off Days Scheduled Yet</div>
                <div style="font-size:11px; color:#94A3B8; margin-top:4px;">
                  Your Field Supervisor has not yet assigned your 4 required monthly off days for this month.
                </div>
              </div>
            `;
          } else {
            const todayStr = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
            leaveListEl.innerHTML = offDates.map((dStr, idx) => {
              const dObj = new Date(dStr + 'T00:00:00');
              const fmt = dObj.toLocaleDateString('en-US', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
              let bHtml = '';
              let cBorder = 'border:1px solid #E2E8F0;';
              let cBg = 'background:#FFFFFF;';
              if (dStr === todayStr) {
                bHtml = '<span class="status-badge" style="background:#10B981; color:#fff; font-weight:700;">🏖️ TODAY • Off Duty</span>';
                cBorder = 'border:2px solid #10B981;';
                cBg = 'background:#F0FDF4;';
              } else if (dStr < todayStr) {
                bHtml = '<span class="status-badge" style="background:#F1F5F9; color:#64748B;">✓ Completed</span>';
                cBg = 'background:#F8FAFC;';
              } else {
                bHtml = '<span class="status-badge" style="background:#EEF2FF; color:#4338CA; font-weight:700; border:1px solid #C7D2FE;">⏳ Upcoming</span>';
              }
              return `
                <div style="${cBg} ${cBorder} border-radius:10px; padding:10px 14px; display:flex; justify-content:space-between; align-items:center;">
                  <div style="display:flex; align-items:center; gap:10px;">
                    <div style="width:28px; height:28px; border-radius:50%; background:#EEF2FF; color:#4338CA; font-weight:700; font-size:12px; display:flex; align-items:center; justify-content:center;">
                      ${idx + 1}
                    </div>
                    <div>
                      <div style="font-weight:700; font-size:13px; color:#1E293B;">${fmt}</div>
                      <div style="font-size:11px; color:#64748B;">${schedData.notes || 'Mandatory Scheduled Rest Day'}</div>
                    </div>
                  </div>
                  <div>${bHtml}</div>
                </div>
              `;
            }).join('');
          }
        }
      }
    } catch (e) {
      console.warn('Could not load supervisor off-days for leave tab:', e);
    }

    const res = await apiFetch(`/off-days/allowances?year=${year}&month=${month}`);
    if (!res.ok) return;
    const allowances = await res.json();
    const myAllow = allowances.length > 0 ? allowances[0] : null;

    const totalAllowed = myAllow ? myAllow.days_allowed : 0;

    const reqRes = await apiFetch('/off-days/requests');
    let usedCount = 0;
    if (reqRes.ok) {
      const myReqs = await reqRes.json();
      myReqs.forEach(r => {
        if (r.status !== 'REJECTED') {
          usedCount += r.days_count;
        }
      });
    }

    const remaining = Math.max(0, totalAllowed - usedCount);
    const monthName = now.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    labelEl.innerText = `${totalAllowed} Days Allowed (${monthName})`;
    if (badgeEl) {
      badgeEl.innerText = `Remaining: ${remaining} of ${totalAllowed} days`;
    }
  } catch (err) {
    console.error('loadOffDayAllowance error:', err);
  }
}

async function handleOffDaySubmit(event) {
  event.preventDefault();
  const alertEl = document.getElementById('off-day-alert-banner');
  const successEl = document.getElementById('off-day-success-banner');
  if (alertEl) alertEl.style.display = 'none';
  if (successEl) successEl.style.display = 'none';

  const startDate = document.getElementById('off-day-start-date').value;
  const endDate = document.getElementById('off-day-end-date').value;

  if (!startDate || !endDate) {
    if (alertEl) {
      alertEl.innerText = '⚠️ Please select start and end dates.';
      alertEl.style.display = 'block';
    }
    return;
  }

  if (new Date(endDate) < new Date(startDate)) {
    if (alertEl) {
      alertEl.innerText = '⚠️ End date cannot be before start date.';
      alertEl.style.display = 'block';
    }
    return;
  }

  const offPayload = { start_date: startDate, end_date: endDate };
  const queueOfflineOffDay = () => {
    enqueueOfflineRequest({
      kind: 'off_day',
      endpoint: '/off-days/requests',
      payload: offPayload,
    });
    if (successEl) {
      successEl.innerHTML = `📡 <strong>Saved Offline:</strong> Off-day request (${startDate} to ${endDate}) will auto-sync & merge when online.`;
      successEl.style.display = 'block';
    }
    document.getElementById('off-day-form').reset();
    loadMyOffDayRequests();
  };

  if (!navigator.onLine) {
    queueOfflineOffDay();
    return;
  }

  try {
    const res = await apiFetch('/off-days/requests', {
      method: 'POST',
      body: JSON.stringify(offPayload)
    });

    const data = await res.json();
    if (!res.ok) {
      if (alertEl) {
        alertEl.innerText = `⚠️ ${data.detail || 'Failed to submit off-day request'}`;
        alertEl.style.display = 'block';
      }
      return;
    }

    if (successEl) {
      successEl.innerHTML = `✅ <strong>Off-day request submitted!</strong> Status: <strong>PENDING_REVIEW</strong>.`;
      successEl.style.display = 'block';
    }
    document.getElementById('off-day-form').reset();
    loadOffDayAllowance();
    loadMyOffDayRequests();
  } catch (err) {
    if (err.message && (err.message.includes('Network error') || err.message.includes('Failed to fetch'))) {
      queueOfflineOffDay();
    } else if (alertEl) {
      alertEl.innerText = '⚠️ Network error or server unreachable.';
      alertEl.style.display = 'block';
    }
  }
}

function renderMergedOffDayRequests(serverReqs) {
  const container = document.getElementById('off-day-history-list');
  if (!container) return;
  const pendingOffline = getOfflineRequestsQueue()
    .filter((r) => r.kind === 'off_day' && r.payload)
    .map((r) => ({
      start_date: r.payload.start_date,
      end_date: r.payload.end_date,
      days_count: Math.max(1, Math.round((new Date(r.payload.end_date) - new Date(r.payload.start_date)) / 86400000) + 1),
      status: 'PENDING_OFFLINE_SYNC',
    }));
  const reqs = [...pendingOffline, ...(Array.isArray(serverReqs) ? serverReqs : [])];

  if (reqs.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🗓️</div>
        <div style="font-weight:700; color:#1E293B; margin-bottom:4px;">No off-day requests</div>
        <div style="font-size:12px; color:#64748B;">Use the form above to select your off days.</div>
      </div>
    `;
    return;
  }

  container.innerHTML = reqs.map(item => {
    const isQueued = item.status === 'PENDING_OFFLINE_SYNC';
    const badgeHtml = isQueued
      ? '<span class="status-badge" style="background:#FEF3C7; color:#92400E;">🟡 Pending Sync</span>'
      : `<span class="status-badge ${item.status ? item.status.toLowerCase() : 'pending'}">${_portalEsc(item.status)}</span>`;
    return `
      <div class="history-item">
        <div class="history-header">
          <span class="history-title">Off Days (${item.days_count} day${item.days_count > 1 ? 's' : ''})</span>
          ${badgeHtml}
        </div>
        <div class="history-date">📅 ${_portalEsc(item.start_date)} to ${_portalEsc(item.end_date)}</div>
        ${item.rejection_reason ? `<div class="history-desc" style="color:#EF4444;">Reason: ${_portalEsc(item.rejection_reason)}</div>` : ''}
      </div>
    `;
  }).join('');
}

async function loadMyOffDayRequests() {
  const container = document.getElementById('off-day-history-list');
  const cached = getOfflineCache('off_days');
  if (cached) {
    renderMergedOffDayRequests(cached);
  } else if (container) {
    container.innerHTML = '<div style="text-align:center; padding:12px; color:#64748B;">Loading off-day requests...</div>';
  }

  if (!navigator.onLine) {
    renderMergedOffDayRequests(cached || []);
    return;
  }

  try {
    const res = await apiFetch('/off-days/requests');
    if (!res.ok) return;

    const reqs = await res.json();
    saveOfflineCache('off_days', reqs || []);
    renderMergedOffDayRequests(reqs || []);
  } catch (err) {
    renderMergedOffDayRequests(cached || []);
  }
}

window.loadOffDayAllowance = loadOffDayAllowance;
window.handleOffDaySubmit = handleOffDaySubmit;
window.loadMyOffDayRequests = loadMyOffDayRequests;




// -------------------------------------------------------------
// ANONYMOUS GUARD REPORTING PIPELINE
// -------------------------------------------------------------
function updateAnonCharCounter(textarea) {
  const counter = document.getElementById('anon-char-count');
  if (counter) {
    const len = (textarea.value || '').length;
    counter.innerText = `${len} / 5000`;
  }
}

async function submitAnonymousTip(e) {
  if (e) e.preventDefault();
  const msgInput = document.getElementById('anon-tip-message');
  const alertEl = document.getElementById('anon-tip-alert');
  const btn = document.getElementById('btn-submit-anon-tip');
  const btnText = document.getElementById('btn-anon-text');
  const btnSpinner = document.getElementById('btn-anon-spinner');

  if (!msgInput) return;
  const rawMsg = (msgInput.value || '').trim();
  if (rawMsg.length < 5) {
    if (alertEl) {
      alertEl.style.display = 'block';
      alertEl.style.background = '#FEE2E2';
      alertEl.style.color = '#991B1B';
      alertEl.innerText = '⚠️ Please enter at least 5 characters for your report.';
    }
    return;
  }

  if (btn) btn.disabled = true;
  if (btnText) btnText.style.display = 'none';
  if (btnSpinner) btnSpinner.style.display = 'inline';
  if (alertEl) alertEl.style.display = 'none';

  try {
    const res = await apiFetch('/anonymous-reporting/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: rawMsg })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to submit report.');
    }
    msgInput.value = '';
    const counter = document.getElementById('anon-char-count');
    if (counter) counter.innerText = '0 / 5000';

    if (alertEl) {
      alertEl.style.display = 'block';
      alertEl.style.background = '#DEF7EC';
      alertEl.style.color = '#03543F';
      alertEl.innerHTML = '✅ <strong>Report Transmitted:</strong> ' + (data.message || 'Your anonymous report has been securely delivered to System Administration with zero identifying logs.');
    }
  } catch (err) {
    if (alertEl) {
      alertEl.style.display = 'block';
      alertEl.style.background = '#FEE2E2';
      alertEl.style.color = '#991B1B';
      alertEl.innerText = '❌ Error: ' + (err.message || 'Transmission failed.');
    }
  } finally {
    if (btn) btn.disabled = false;
    if (btnText) btnText.style.display = 'inline';
    if (btnSpinner) btnSpinner.style.display = 'none';
  }
}

window.updateAnonCharCounter = updateAnonCharCounter;
window.submitAnonymousTip = submitAnonymousTip;

function _portalEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderGuardSelfOverview(data) {
  if (!data) return;
  const annEl = document.getElementById('dash-announcements-list');
  if (annEl) {
    const anns = data.announcements || [];
    annEl.innerHTML = anns.length
      ? anns.slice(0, 5).map(a => `
          <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:8px 10px;">
            <div style="font-weight:700; color:#0F172A;">${_portalEsc(a.title)}</div>
            <div style="color:#475569; margin-top:2px;">${_portalEsc(a.message)}</div>
          </div>
        `).join('')
      : '<div style="color:#64748B;">No new operational notices for your profile.</div>';
  }

  const upEl = document.getElementById('dash-upcoming-shifts-list');
  if (upEl) {
    const shifts = data.upcoming_shifts || [];
    upEl.innerHTML = shifts.length
      ? shifts.map(s => {
          const isOff = s.status === 'OFF_DAY';
          const badgeStyle = isOff ? 'background:#ECFDF5;color:#065F46;' : 'background:#EFF6FF;color:#1D4ED8;';
          return `<div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #F1F5F9; padding:6px 0;">
            <div><strong style="color:#0F172A;">${_portalEsc(s.day_label)}</strong><br><span style="color:#64748B;">${_portalEsc(s.site_name)}</span></div>
            <div style="text-align:right;"><span class="status-badge" style="${badgeStyle} font-size:10.5px;">${_portalEsc(s.shift_name)}</span><div style="font-size:11px; color:#475569; margin-top:2px;">${_portalEsc(s.time_window)}</div></div>
          </div>`;
        }).join('')
      : '<div style="color:#64748B;">No upcoming roster data available yet.</div>';
  }

  const attEl = document.getElementById('dash-attendance-history-list');
  if (attEl) {
    const serverRecs = Array.isArray(data.attendance_records) ? data.attendance_records : [];
    const offlineClock = getOfflineClockQueue().map(q => ({
      shift_date: (q.captured_at_iso || '').slice(0, 10) || 'Today',
      site_name: (data.guard && data.guard.site_name) || 'Assigned Site',
      clock_in: q.action === 'clock_in' ? (q.captured_display || 'Offline') : '—',
      clock_out: q.action === 'clock_out' ? (q.captured_display || 'Offline') : 'Queued',
      status: 'OFFLINE_SYNC_PENDING',
    }));
    const recs = [...offlineClock, ...serverRecs];
    attEl.innerHTML = recs.length
      ? recs.slice(0, 7).map(r => {
          const badgeCss = r.status === 'OFFLINE_SYNC_PENDING'
            ? 'background:#FEF3C7;color:#92400E;'
            : (r.status === 'LATE' ? 'background:#FEF2F2;color:#B91C1C;' : 'background:#ECFDF5;color:#065F46;');
          const statusLbl = r.status === 'OFFLINE_SYNC_PENDING' ? 'PENDING SYNC' : r.status;
          return `
          <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #F1F5F9; padding:6px 0;">
            <div><strong style="color:#0F172A;">${_portalEsc(r.shift_date)}</strong> • ${_portalEsc(r.site_name)}<br><span style="color:#64748B;">In: ${_portalEsc(r.clock_in || '—')} | Out: ${_portalEsc(r.clock_out || 'Active')}</span></div>
            <span class="status-badge" style="font-size:10.5px; ${badgeCss}">${_portalEsc(statusLbl)}</span>
          </div>
        `;
        }).join('')
      : '<div style="color:#64748B;">No recent attendance records found.</div>';
  }

  const docsEl = document.getElementById('prof-documents-list');
  if (docsEl) {
    const docs = data.documents || [];
    const missing = data.missing_documents || [];
    let html = '';
    if (docs.length) {
      html += docs.map(d => `
        <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #F1F5F9; padding:6px 0;">
          <div><strong style="color:#0F172A;">${_portalEsc(d.document_type_label || d.document_type)}</strong><div style="color:#64748B;">${_portalEsc(d.title)}${d.expiry_date ? ' • Exp ' + _portalEsc(d.expiry_date) : ''}</div></div>
          <span class="status-badge" style="font-size:10.5px; background:${d.is_expired ? '#FEE2E2;color:#991B1B;' : (d.verification_status === 'VERIFIED' ? '#ECFDF5;color:#065F46;' : '#EFF6FF;color:#1D4ED8;')}">${d.is_expired ? 'EXPIRED' : _portalEsc(d.verification_status)}</span>
        </div>
      `).join('');
    } else {
      html += '<div style="color:#64748B; margin-bottom:6px;">No compliance documents uploaded yet.</div>';
    }
    if (missing.length) {
      html += `<div style="margin-top:8px; padding:8px; border-radius:8px; background:#FFFBEB; color:#92400E; font-size:11px;">Pending documents: ${_portalEsc(missing.map(m => m.label).join(', '))}</div>`;
    }
    docsEl.innerHTML = html;
  }
}

async function loadGuardSelfOverview() {
  const cached = getOfflineCache('self_overview');
  if (cached) {
    renderGuardSelfOverview(cached);
  }
  if (!navigator.onLine) return;
  try {
    const res = await apiFetch('/guard-portal/self-overview');
    if (!res.ok) return;
    const data = await res.json();
    saveOfflineCache('self_overview', data);
    renderGuardSelfOverview(data);
  } catch (e) {}
}
window.loadGuardSelfOverview = loadGuardSelfOverview;
