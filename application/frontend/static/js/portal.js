/* CorpSec Guard Mobile Portal JavaScript Module */

const API_BASE = (typeof window !== 'undefined' && window.nativeConfig && typeof window.nativeConfig.getApiV1Base === 'function')
  ? window.nativeConfig.getApiV1Base()
  : '/api/v1';
const INSTALL_DISMISSED_KEY = 'corpsec_guard_install_dismissed_v2';
let deferredInstallPrompt = null;
let installPromptWaiters = [];
let dashboardInFlight = null;
let dashboardFetchEpoch = 0;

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
  if (typeof syncEngine !== 'undefined' && typeof syncEngine.resetAuthPause === 'function') {
    syncEngine.resetAuthPause();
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

const LOCATION_PING_INTERVAL_MS = 1800000; // 30 minutes (stationary cadence)
const ADAPTIVE_MOVING_INTERVAL_MS = 300000; // 5 minutes (moving cadence)
const STILLNESS_THRESHOLD_MS = 600000; // 10 minutes stillness before sudden movement trigger
const LOCATION_WATCHDOG_CHECK_MS = 5000; // 5s drift-tolerant check against sleep/throttling
const GUARD_PORTAL_REFRESH_INTERVAL_MS = 5000; // 5s live portal refresh & offline sync check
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
let dexiePendingLocationCount = 0;
let activeWakeLockSentinel = null;
let portalRefreshTimer = null;
let lastCaptureErrorSummary = null;
let toastDismissTimer = null;
let movementState = 'STATIONARY'; // 'MOVING' | 'STATIONARY'
let movementAnchorFix = null;
let stillSinceMs = Date.now();
let lastMotionDetectedMs = 0;
let wasInsideSiteGeofence = null;
let lastEventTriggerMs = {};
let motionListenerAttached = false;

function showPortalToast(message, tone = 'success') {
  const toastEl = document.getElementById('portal-toast');
  if (!toastEl) return;
  const palettes = {
    success: { bg: '#065F46', color: '#ECFDF5', border: '1px solid #10B981' },
    warning: { bg: '#92400E', color: '#FFFBEB', border: '1px solid #F59E0B' },
    error: { bg: '#991B1B', color: '#FEF2F2', border: '1px solid #EF4444' },
  };
  const pal = palettes[tone] || palettes.success;
  toastEl.style.background = pal.bg;
  toastEl.style.color = pal.color;
  toastEl.style.border = pal.border;
  toastEl.textContent = message;
  toastEl.style.display = 'block';
  if (toastDismissTimer) clearTimeout(toastDismissTimer);
  toastDismissTimer = setTimeout(() => {
    toastEl.style.display = 'none';
  }, 4200);
}

async function handleManualSyncNow() {
  const btn = document.getElementById('btn-sync-now');
  const iconEl = document.getElementById('btn-sync-now-icon');
  const labelEl = document.getElementById('btn-sync-now-label');
  if (btn) btn.disabled = true;
  if (iconEl) iconEl.textContent = '⏳';
  if (labelEl) labelEl.textContent = 'Syncing...';

  try {
    if (!navigator.onLine) {
      await refreshPendingLocationCount();
      showPortalToast(`⚠️ Offline: ${dexiePendingLocationCount} location(s) buffered on device.`, 'warning');
      return { ok: false, offline: true };
    }
    const clockRes = getOfflineClockQueue().length > 0 ? await syncOfflineClockQueue({ skipLocationFollowup: true }) : { synced: 0 };
    const locRes = await syncOfflineLocationQueue({ skipClockPrecheck: true, manual: true });
    if (getOfflineRequestsQueue().length > 0) await syncOfflineRequestsQueue();
    await refreshPendingLocationCount();
    const totalUploaded = (clockRes.synced || 0) + (locRes.synced || 0);
    if (locRes && (locRes.unauthenticated || locRes.pausedAuth)) {
      showPortalToast('🔒 Session expired — sign in again to sync buffered locations.', 'warning');
    } else if (locRes.failed > 0 || (locRes.error && locRes.synced === 0)) {
      showPortalToast(`❌ Sync failed (${locRes.error || 'Network error'}). Retry later.`, 'error');
    } else if (totalUploaded > 0) {
      showPortalToast(`✅ Synced ${totalUploaded} buffered record(s) to server.`, 'success');
    } else if (dexiePendingLocationCount > 0) {
      showPortalToast(`ℹ️ ${dexiePendingLocationCount} failed record(s) exceeded retry limit and were flagged for Admin.`, 'warning');
    } else {
      showPortalToast('✅ All locations are up to date.', 'success');
    }
    return locRes;
  } catch (err) {
    showPortalToast('❌ Sync error: ' + ((err && err.message) || 'Unable to sync right now'), 'error');
    return { ok: false };
  } finally {
    if (btn) btn.disabled = false;
    if (iconEl) iconEl.textContent = '🔄';
    if (labelEl) labelEl.textContent = 'Sync Now';
    updateOfflineBanner();
    updateTrackingStatusBanner();
  }
}
window.handleManualSyncNow = handleManualSyncNow;

async function refreshPendingLocationCount() {
  try {
    if (typeof getPendingLocations === 'function') {
      const pending = await getPendingLocations();
      dexiePendingLocationCount = Array.isArray(pending) ? pending.length : 0;
      updateTrackingStatusBanner();
      return dexiePendingLocationCount;
    }
  } catch (e) {}
  dexiePendingLocationCount = getOfflineLocationQueue().length;
  updateTrackingStatusBanner();
  return dexiePendingLocationCount;
}

function updateTrackingStatusBanner() {
  const banner = document.getElementById('tracking-active-banner');
  const pendingCount = Math.max(getOfflineLocationQueue().length, dexiePendingLocationCount);
  if (!banner) return;
  const active = Boolean(getToken() && isGuardCurrentlyClockedIn());
  if (!active) {
    banner.style.display = 'none';
    return;
  }
  banner.style.display = 'block';
  const wakeBadge = document.getElementById('tracking-wake-badge');
  const wakeHeld = Boolean(activeWakeLockSentinel && !activeWakeLockSentinel.released);
  if (wakeBadge) {
    wakeBadge.textContent = wakeHeld ? 'Screen Awake' : 'Keep Screen Open';
    wakeBadge.style.background = wakeHeld ? '#D1FAE5' : '#FEF3C7';
    wakeBadge.style.color = wakeHeld ? '#065F46' : '#92400E';
  }
  const metaEl = document.getElementById('tracking-active-meta');
  if (metaEl) {
    const lastMs = getLastPingRecordedMs();
    const lastLabel = lastMs > 0 ? formatKenyaTimeLabel(new Date(lastMs)) : 'Waiting for first fix';
    const cadenceLabel = movementState === 'MOVING' ? 'Moving • 5m cadence' : 'Stationary • 30m cadence';
    const errPart = lastCaptureErrorSummary ? ` • GPS notice: ${lastCaptureErrorSummary}` : '';
    metaEl.textContent = `Last capture: ${lastLabel} • Pending sync: ${pendingCount} • ${cadenceLabel}${errPart}`;
  }
}

async function acquireShiftWakeLock() {
  if (!getToken() || !isGuardCurrentlyClockedIn()) return false;
  if (typeof navigator === 'undefined' || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
    updateTrackingStatusBanner();
    return false;
  }
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    return false;
  }
  if (activeWakeLockSentinel && !activeWakeLockSentinel.released) {
    updateTrackingStatusBanner();
    return true;
  }
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    activeWakeLockSentinel = sentinel;
    if (sentinel && typeof sentinel.addEventListener === 'function') {
      sentinel.addEventListener('release', () => {
        if (activeWakeLockSentinel === sentinel) {
          activeWakeLockSentinel = null;
        }
        updateTrackingStatusBanner();
      });
    }
    updateTrackingStatusBanner();
    return true;
  } catch (e) {
    updateTrackingStatusBanner();
    return false;
  }
}

async function releaseShiftWakeLock() {
  const sentinel = activeWakeLockSentinel;
  activeWakeLockSentinel = null;
  if (sentinel && typeof sentinel.release === 'function') {
    try {
      await sentinel.release();
    } catch (e) {}
  }
  updateTrackingStatusBanner();
}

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
          guard_id: (user && user.guard_id) ? user.guard_id : (user && user.user_id ? user.user_id : null),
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
  if (typeof syncEngine !== 'undefined' && typeof syncEngine.registerBackgroundLocationSync === 'function') {
    syncEngine.registerBackgroundLocationSync();
  }
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((reg) => {
      if (reg && reg.sync && typeof reg.sync.register === 'function') {
        reg.sync.register('sync-locations').catch(() => {});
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
  const pendingLocCount = Math.max(locQueue.length, dexiePendingLocationCount);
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
    const pingNote = pendingLocCount > 0 ? ` + ${pendingLocCount} 30-min GPS ping(s)` : '';
    el.style.display = 'block';
    el.style.background = '#FFFBEB';
    el.style.borderColor = '#FDE68A';
    el.style.color = '#92400E';
    el.textContent = `📡 ${queue.length} offline record(s)${pingNote}${reqNote} queued (${label} at ${latest.captured_display}, ${gpsInfo}). Auto-syncs and merges when loaded online.`;
    return;
  }
  if (pendingLocCount > 0 || reqQueue.length > 0) {
    const parts = [];
    if (pendingLocCount > 0) parts.push(`${pendingLocCount} 30-min GPS trail point(s)`);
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

function setShiftButtonsState({
  canStart = false,
  canEnd = false,
  startText = 'Start shift',
  endText = 'End shift',
  helperText = '',
  onStart = null,
  onEnd = null,
} = {}) {
  const startBtn = document.getElementById('btn-start-shift');
  const endBtn = document.getElementById('btn-end-shift');
  const helperEl = document.getElementById('shift-action-helper');
  if (startBtn) {
    startBtn.disabled = !canStart;
    startBtn.textContent = startText;
    startBtn.onclick = canStart ? (onStart || (() => handleClockIn(currentShiftId))) : null;
  }
  if (endBtn) {
    endBtn.disabled = !canEnd;
    endBtn.textContent = endText;
    endBtn.onclick = canEnd ? (onEnd || handleClockOut) : null;
  }
  if (helperEl) {
    helperEl.textContent = helperText || '';
    helperEl.style.display = helperText ? 'block' : 'none';
  }
}

function isPlaceholderDashText(val) {
  const txt = String(val || '').trim();
  return !txt || txt === '--' || txt.startsWith('Loading');
}

function hydrateDashFromCachedSnapshot(cachedSnap = null) {
  const user = getStoredUser();
  const snap = cachedSnap || (user && user.user_id ? getCachedShiftSnapshot(user.user_id) : null);
  const empEl = document.getElementById('dash-emp-num');
  const siteEl = document.getElementById('dash-site-name');
  const shiftEl = document.getElementById('dash-shift-name');
  if (empEl && isPlaceholderDashText(empEl.innerText)) {
    const empVal = (snap && snap.employee_number) || (user && user.employee_number);
    if (empVal) empEl.innerText = empVal;
  }
  const sh = snap && snap.today_shift;
  if (sh) {
    if (!currentShiftId && sh.shift_id) currentShiftId = sh.shift_id;
    if (!currentShiftSite && sh.site_name) currentShiftSite = sh.site_name;
    if (siteEl && isPlaceholderDashText(siteEl.innerText)) {
      siteEl.innerText = sh.site_name || 'Assigned Site';
    }
    if (shiftEl && isPlaceholderDashText(shiftEl.innerText)) {
      const tr = (sh.start_time && sh.end_time && sh.start_time !== '--:--') ? ` (${sh.start_time} - ${sh.end_time})` : '';
      shiftEl.innerText = `${sh.shift_name || 'Shift'}${tr}`;
    }
  }
  return snap;
}

function applyCachedOfflineShiftUiState(cachedSnap = null, { networkFailed = false } = {}) {
  const snap = hydrateDashFromCachedSnapshot(cachedSnap);
  const clockStatus = document.getElementById('dash-clock-status');
  const isIn = isGuardCurrentlyClockedIn();
  if (clockStatus) {
    if (!navigator.onLine) {
      clockStatus.className = isIn ? 'status-badge active' : 'status-badge warning';
      clockStatus.innerText = isIn ? '🟢 Shift Active Offline' : '🟡 Offline Mode (GPS Ready)';
    } else if (networkFailed) {
      clockStatus.className = isIn ? 'status-badge active' : 'status-badge warning';
      clockStatus.innerText = isIn ? '🟢 Shift Active (Reconnecting...)' : '⚠️ Reconnecting... (Ready)';
    } else {
      clockStatus.className = isIn ? 'status-badge active' : 'status-badge warning';
      clockStatus.innerText = isIn ? '🟢 Shift Active (Cached)' : '🟡 Ready to Start Shift';
    }
  }
  setShiftButtonsState({
    canStart: !isIn,
    canEnd: isIn,
    onStart: () => handleClockIn(currentShiftId),
    onEnd: handleClockOut,
  });
  updateTrackingStatusBanner();
  return snap;
}

function applyOfflineQueueUiState() {
  const queue = getOfflineClockQueue();
  const clockStatus = document.getElementById('dash-clock-status');
  hydrateDashFromCachedSnapshot();
  renderOfflineClockQueueBanner();
  updateTrackingStatusBanner();
  if (!queue.length) return false;

  const latest = queue[queue.length - 1];
  if (latest.action === 'clock_in') {
    if (clockStatus) {
      clockStatus.className = 'status-badge active';
      clockStatus.innerText = `🟢 Shift Active Offline (${latest.captured_display})`;
    }
    setShiftButtonsState({
      canStart: false,
      canEnd: true,
      onEnd: handleClockOut,
    });
    return true;
  }
  if (latest.action === 'clock_out') {
    if (clockStatus) {
      clockStatus.className = 'status-badge warning';
      clockStatus.innerText = `🟡 Shift Ended Offline (${latest.captured_display})`;
    }
    setShiftButtonsState({
      canStart: true,
      canEnd: false,
      onStart: () => handleClockIn(currentShiftId),
    });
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

    // 2. Upload queued 30-min GPS pings (Dexie + legacy) BEFORE closing shift with queued clock_out
    const pendingLocBeforeOut = await refreshPendingLocationCount();
    if (!skipLocationFollowup && (pendingLocBeforeOut > 0 || getOfflineLocationQueue().length > 0) && navigator.onLine) {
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

function getLastKnownGpsFixKey() {
  const user = getStoredUser();
  if (!user || !user.user_id) return null;
  return `guard_last_gps_fix_v1_${user.user_id}`;
}

function saveLastKnownGpsFix(fix) {
  if (!fix || fix.latitude == null || fix.longitude == null) return;
  const lat = Number(fix.latitude);
  const lng = Number(fix.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const payload = {
    latitude: lat,
    longitude: lng,
    accuracy: Math.round(Number(fix.accuracy || 0)),
    speed: fix.speed !== undefined && fix.speed !== null && Number.isFinite(Number(fix.speed)) ? Number(fix.speed) : null,
    heading: fix.heading !== undefined && fix.heading !== null && Number.isFinite(Number(fix.heading)) ? Number(fix.heading) : null,
    capturedAtMs: Number(fix.capturedAtMs || Date.now()),
  };
  latestWatchGps = payload;
  const key = getLastKnownGpsFixKey();
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(payload));
  } catch (e) {}
}

function getLastKnownGpsFix(maxAgeMs = 14 * 3600 * 1000) {
  const key = getLastKnownGpsFixKey();
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || parsed.latitude == null || parsed.longitude == null) return null;
    if (parsed.capturedAtMs && (Date.now() - Number(parsed.capturedAtMs)) > maxAgeMs) {
      return null;
    }
    return parsed;
  } catch (e) {
    return null;
  }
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
  if (snap.saved_at_ms && (Date.now() - Number(snap.saved_at_ms)) > (15 * 3600 * 1000)) {
    return false;
  }
  return true;
}

function readCurrentSatellitePosition(timeoutMs = 15000) {
  const user = getStoredUser();
  const guardId = user ? (user.guard_id || user.user_id || null) : null;

  const recordGpsError = (errObj, stage) => {
    const reason = typeof normalizeCaptureErrorReason === 'function'
      ? normalizeCaptureErrorReason(errObj)
      : (errObj && errObj.code === 1 ? 'permission_denied' : (errObj && errObj.code === 3 ? 'timeout' : 'no_fix'));
    lastCaptureErrorSummary = reason.replace('_', ' ');
    if (typeof logCaptureError === 'function') {
      logCaptureError({
        guardId,
        code: errObj && typeof errObj.code === 'number' ? errObj.code : null,
        reason,
        message: (errObj && errObj.message) || reason,
        stage,
        capturedAt: toKenyaISOString(new Date()),
      }).catch(() => {});
    }
  };

  const buildFixFromPos = (pos) => {
    lastCaptureErrorSummary = null;
    const fix = {
      latitude: pos.coords.latitude,
      longitude: pos.coords.longitude,
      accuracy: Math.round(pos.coords.accuracy || 0),
      speed: pos.coords.speed !== undefined && pos.coords.speed !== null ? pos.coords.speed : null,
      heading: pos.coords.heading !== undefined && pos.coords.heading !== null ? pos.coords.heading : null,
      recorded_at: toKenyaISOString(new Date()),
    };
    saveLastKnownGpsFix({
      latitude: fix.latitude,
      longitude: fix.longitude,
      accuracy: fix.accuracy,
      speed: fix.speed,
      heading: fix.heading,
      capturedAtMs: Date.now(),
    });
    return fix;
  };

  const resolveFromPersistedFallback = () => {
    if (latestWatchGps && (Date.now() - latestWatchGps.capturedAtMs) <= 95000) {
      return {
        latitude: latestWatchGps.latitude,
        longitude: latestWatchGps.longitude,
        accuracy: latestWatchGps.accuracy,
        speed: latestWatchGps.speed ?? null,
        heading: latestWatchGps.heading ?? null,
        recorded_at: toKenyaISOString(new Date()),
      };
    }
    if (isGuardCurrentlyClockedIn()) {
      const persisted = getLastKnownGpsFix(14 * 3600 * 1000);
      if (persisted) {
        return {
          latitude: persisted.latitude,
          longitude: persisted.longitude,
          accuracy: persisted.accuracy,
          speed: persisted.speed ?? null,
          heading: persisted.heading ?? null,
          recorded_at: toKenyaISOString(new Date()),
        };
      }
    }
    return null;
  };

  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      recordGpsError({ code: 2, message: 'Geolocation API unsupported' }, 'geolocation_unsupported');
      return resolve(resolveFromPersistedFallback());
    }
    // Primary high-accuracy read: 15s timeout, 60s maximumAge
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(buildFixFromPos(pos)),
      (highErr) => {
        recordGpsError(highErr, 'high_accuracy_fallback');
        // Retry once with low accuracy rather than capturing nothing
        navigator.geolocation.getCurrentPosition(
          (fallbackPos) => resolve(buildFixFromPos(fallbackPos)),
          (lowErr) => {
            recordGpsError(lowErr, 'low_accuracy_failed');
            resolve(resolveFromPersistedFallback());
          },
          { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 60000 }
        );
      },
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 60000 }
    );
  });
}

async function triggerEventLocationCapture(eventType, explicitGps = null, { directBrowser = false } = {}) {
  if (!eventType || !getToken()) return null;
  const nowMs = Date.now();
  const lastFired = Number(lastEventTriggerMs[eventType] || 0);
  if (eventType !== 'SHIFT_CLOCK_IN' && eventType !== 'SHIFT_CLOCK_OUT' && (nowMs - lastFired) < 60000) {
    return { skipped: 'debounced', eventType };
  }
  lastEventTriggerMs[eventType] = nowMs;

  const user = getStoredUser();
  const guardId = user ? (user.guard_id || user.user_id || null) : null;
  if (!directBrowser && typeof locationService !== 'undefined' && locationService.getTrackingMode() === 'native') {
    return locationService.captureImmediateEvent({ guardId, eventType, explicitGps });
  }

  const gps = explicitGps || (await readCurrentSatellitePosition(15000));
  if (!gps) return { captured: false, eventType };

  const captureSrc = (typeof locationService !== 'undefined' && typeof locationService.getLocationSourceTag === 'function')
    ? locationService.getLocationSourceTag()
    : 'pwa';
  const savedResult = typeof saveLocation === 'function'
    ? await saveLocation({
        guardId,
        lat: gps.latitude,
        lng: gps.longitude,
        accuracy: gps.accuracy ?? null,
        speed: gps.speed ?? null,
        heading: gps.heading ?? null,
        capturedAt: gps.recorded_at || toKenyaISOString(new Date()),
        source: captureSrc,
        eventType,
      })
    : null;

  await refreshPendingLocationCount();
  updateOfflineBanner();
  updateTrackingStatusBanner();
  if (navigator.onLine && typeof syncEngine !== 'undefined' && typeof syncEngine.syncPending === 'function') {
    setTimeout(() => { syncEngine.syncPending().then(() => refreshPendingLocationCount()).catch(() => {}); }, 0);
  }
  return { captured: true, eventType, result: savedResult };
}

function getActiveSiteGeofenceConfig() {
  if (currentShiftSite && currentShiftSite.latitude != null && currentShiftSite.longitude != null) {
    return {
      latitude: Number(currentShiftSite.latitude),
      longitude: Number(currentShiftSite.longitude),
      radius: Number(currentShiftSite.radius || 200),
    };
  }
  const user = getStoredUser();
  const snap = user && user.user_id ? getCachedShiftSnapshot(user.user_id) : null;
  const ts = snap && snap.today_shift;
  if (ts && ts.site_latitude != null && ts.site_longitude != null) {
    return {
      latitude: Number(ts.site_latitude),
      longitude: Number(ts.site_longitude),
      radius: Number(ts.geofence_radius || 200),
    };
  }
  return null;
}

function evaluateMovementAndGeofenceEvents(fix) {
  if (!fix || fix.latitude == null || fix.longitude == null) return;
  const nowMs = Date.now();
  const haversineFn = (typeof trajectoryCodec !== 'undefined' && trajectoryCodec.haversineMeters)
    ? trajectoryCodec.haversineMeters
    : ((aLat, aLng, bLat, bLng) => {
        const R = 6371000;
        const rad = Math.PI / 180;
        const dLa = (bLat - aLat) * rad;
        const dLo = (bLng - aLng) * rad;
        const a = Math.sin(dLa / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLo / 2) ** 2;
        return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      });

  // 1. Adaptive movement detection via distance-from-anchor (>15m) + accelerometer recency
  if (!movementAnchorFix) {
    movementAnchorFix = { latitude: fix.latitude, longitude: fix.longitude, ts: nowMs };
    stillSinceMs = nowMs;
  } else {
    const movedMeters = haversineFn(movementAnchorFix.latitude, movementAnchorFix.longitude, fix.latitude, fix.longitude);
    if (movedMeters > 15) {
      const wasStillLongEnough = stillSinceMs > 0 && (nowMs - stillSinceMs) >= STILLNESS_THRESHOLD_MS;
      movementAnchorFix = { latitude: fix.latitude, longitude: fix.longitude, ts: nowMs };
      movementState = 'MOVING';
      stillSinceMs = 0;
      lastMotionDetectedMs = nowMs;
      if (wasStillLongEnough && isGuardCurrentlyClockedIn()) {
        triggerEventLocationCapture('SUDDEN_MOVEMENT', fix);
      }
      scheduleNextLocationCapture();
    } else if ((nowMs - movementAnchorFix.ts) >= STILLNESS_THRESHOLD_MS && (nowMs - lastMotionDetectedMs) >= STILLNESS_THRESHOLD_MS) {
      if (movementState !== 'STATIONARY') {
        movementState = 'STATIONARY';
        stillSinceMs = stillSinceMs || nowMs;
        scheduleNextLocationCapture();
      }
    }
  }

  // 2. Geofence Entry / Exit event capture
  const siteCfg = getActiveSiteGeofenceConfig();
  if (siteCfg && isGuardCurrentlyClockedIn()) {
    const siteDist = haversineFn(fix.latitude, fix.longitude, siteCfg.latitude, siteCfg.longitude);
    const isInsideNow = siteDist <= siteCfg.radius;
    if (wasInsideSiteGeofence !== null && isInsideNow !== wasInsideSiteGeofence) {
      triggerEventLocationCapture(isInsideNow ? 'GEOFENCE_ENTRY' : 'GEOFENCE_EXIT', fix);
    }
    wasInsideSiteGeofence = isInsideNow;
  }
  updateTrackingStatusBanner();
}

function handleDeviceMotionEvent(event) {
  if (!isGuardCurrentlyClockedIn() || !event) return;
  const acc = event.acceleration || event.accelerationIncludingGravity;
  if (!acc) return;
  const ax = Number(acc.x || 0);
  const ay = Number(acc.y || 0);
  const az = Number(acc.z || 0);
  const mag = Math.sqrt(ax * ax + ay * ay + az * az);
  // If using accelerationIncludingGravity, stationary gravity ~9.81; linear acceleration surge > 2.2 m/s^2
  const deltaMag = event.acceleration && event.acceleration.x !== null ? mag : Math.abs(mag - 9.81);
  if (deltaMag > 2.2) {
    const nowMs = Date.now();
    const wasStillLongEnough = movementState === 'STATIONARY' && stillSinceMs > 0 && (nowMs - stillSinceMs) >= STILLNESS_THRESHOLD_MS;
    lastMotionDetectedMs = nowMs;
    if (movementState !== 'MOVING') {
      movementState = 'MOVING';
      scheduleNextLocationCapture();
      updateTrackingStatusBanner();
    }
    if (wasStillLongEnough) {
      stillSinceMs = 0;
      triggerEventLocationCapture('SUDDEN_MOVEMENT');
    }
  }
}

async function captureAndSendLocationPing({ resumeGapFromMs = 0, resumeGapToMs = 0, eventType = null } = {}) {
  if (!getToken() || !isGuardCurrentlyClockedIn()) {
    return { captured: false, reason: 'not_clocked_in' };
  }
  const user = getStoredUser();
  const guardId = user ? (user.guard_id || user.user_id || null) : null;
  const gps = await readCurrentSatellitePosition(15000);

  if (resumeGapFromMs > 0 && resumeGapToMs > resumeGapFromMs && typeof saveLocation === 'function') {
    const gapMins = Math.max(1, Math.round((resumeGapToMs - resumeGapFromMs) / 60000));
    const gapStartAt = toKenyaISOString(new Date(resumeGapFromMs));
    const gapEndAt = toKenyaISOString(new Date(resumeGapToMs));
    const persistedCoords = gps || getLastKnownGpsFix(14 * 3600 * 1000);
    await saveLocation({
      guardId,
      lat: persistedCoords ? (persistedCoords.latitude ?? persistedCoords.lat) : null,
      lng: persistedCoords ? (persistedCoords.longitude ?? persistedCoords.lng) : null,
      accuracy: persistedCoords ? persistedCoords.accuracy : null,
      speed: null,
      heading: null,
      capturedAt: gapEndAt,
      source: 'GAP_BACKFILL',
      isGap: true,
      gapStartAt,
      gapEndAt,
      gapDurationMinutes: gapMins,
      gapNote: `Offline / backgrounded gap (${gapMins} min) backfilled on app resume`,
      synced: !(persistedCoords && (persistedCoords.latitude != null || persistedCoords.lat != null)),
    });
  }

  if (!gps) {
    if (typeof logCaptureError === 'function') {
      await logCaptureError({
        guardId,
        code: 2,
        reason: 'no_fix',
        message: 'No GPS coordinates acquired on capture cycle',
        stage: 'capture_no_fix',
        capturedAt: toKenyaISOString(new Date()),
      });
    }
    updateTrackingStatusBanner();
    scheduleNextLocationCapture();
    return { captured: false, reason: 'gps_unavailable' };
  }

  const nowMs = Date.now();
  markLastPingRecordedMs(nowMs);
  markLastPingRecordedSlot(getKenyaWallClockSlotInfo(new Date(nowMs)).slotKey);

  let savedResult = null;
  if (typeof saveLocation === 'function') {
    const captureSrc = (typeof locationService !== 'undefined' && typeof locationService.getLocationSourceTag === 'function')
      ? locationService.getLocationSourceTag()
      : 'pwa';
    // Store every GPS fix locally FIRST in GuardTrackingDB before any network attempt
    savedResult = await saveLocation({
      guardId,
      lat: gps.latitude,
      lng: gps.longitude,
      accuracy: gps.accuracy,
      speed: gps.speed ?? null,
      heading: gps.heading ?? null,
      capturedAt: gps.recorded_at,
      source: captureSrc,
      eventType: eventType || null,
    });
  } else {
    const legacyItem = {
      id: `ping_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      latitude: gps.latitude,
      longitude: gps.longitude,
      accuracy: gps.accuracy,
      recorded_at: gps.recorded_at,
      offline_queued: true,
      source: 'AUTO_30MIN',
    };
    enqueueOfflineLocationPing(legacyItem);
    savedResult = { saved: true, id: legacyItem.id, record: legacyItem };
  }

  syncAuthSnapshotToIdb();
  requestGuardBackgroundSync();
  await refreshPendingLocationCount();
  updateOfflineBanner();
  renderOfflineClockQueueBanner();
  updateTrackingStatusBanner();
  // Re-arm resilient scheduler after each successful capture
  scheduleNextLocationCapture();

  if (navigator.onLine && getOfflineClockQueue().length === 0) {
    setTimeout(() => {
      syncOfflineLocationQueue({ skipClockPrecheck: true });
    }, 0);
  }

  return {
    captured: true,
    queued: true,
    savedLocally: true,
    id: savedResult ? savedResult.id : null,
    record: savedResult ? savedResult.record : null,
  };
}

async function maybeRecordScheduledLocationPing({ force = false, resumeGapFromMs = 0, resumeGapToMs = 0, eventType = null } = {}) {
  if (!getToken() || !isGuardCurrentlyClockedIn()) {
    stopLocationTrackingLoop();
    return { captured: false, reason: 'not_clocked_in' };
  }
  if (pingCaptureInFlight) return pingCaptureInFlight;

  const activeIntervalMs = LOCATION_PING_INTERVAL_MS;
  const curSlotKey = getKenyaWallClockSlotInfo(new Date()).slotKey;
  const lastSlotKey = getLastPingRecordedSlot();
  const elapsed = Date.now() - getLastPingRecordedMs();
  const crossedHalfHourSlot = Boolean(curSlotKey && curSlotKey !== lastSlotKey);
  if (!force && !crossedHalfHourSlot && elapsed < (activeIntervalMs - 2000)) {
    scheduleNextLocationCapture();
    return { captured: false, reason: 'interval_not_elapsed' };
  }

  pingCaptureInFlight = captureAndSendLocationPing({ resumeGapFromMs, resumeGapToMs, eventType }).finally(() => {
    pingCaptureInFlight = null;
  });
  return pingCaptureInFlight;
}

async function migrateLegacyLocationQueueToDexie() {
  const user = getStoredUser();
  const guardId = user ? (user.guard_id || user.user_id || null) : null;
  if (typeof migrateLocalStorageLocationsToIdb === 'function') {
    const res = await migrateLocalStorageLocationsToIdb(guardId);
    if (res && res.migrated > 0) {
      saveOfflineLocationQueue([]);
    }
    return res;
  }
  const legacyQueue = getOfflineLocationQueue();
  if (!legacyQueue.length || typeof saveLocation !== 'function') return;
  for (const item of legacyQueue) {
    if (!item || item.latitude == null || item.longitude == null) continue;
    await saveLocation({
      guardId,
      lat: item.latitude,
      lng: item.longitude,
      accuracy: item.accuracy ?? null,
      speed: item.speed ?? null,
      heading: item.heading ?? null,
      capturedAt: item.recorded_at,
      source: item.source || 'AUTO_30MIN',
    });
  }
  saveOfflineLocationQueue([]);
}

async function syncOfflineLocationQueue({ skipClockPrecheck = false, manual = false } = {}) {
  if (locationSyncInFlight) return locationSyncInFlight;
  const token = getToken();
  if (!token || !navigator.onLine) return { synced: 0 };

  await migrateLegacyLocationQueueToDexie();
  const initialPending = typeof getPendingLocations === 'function'
    ? await getPendingLocations()
    : getOfflineLocationQueue();
  if (initialPending.length === 0) return { synced: 0, remainingPending: 0 };

  if (!skipClockPrecheck && getOfflineClockQueue().some((c) => c.action === 'clock_in')) {
    await syncOfflineClockQueue({ skipLocationFollowup: true });
  }

  locationSyncInFlight = (async () => {
    let syncedCount = 0;
    let outOfSiteSynced = 0;
    let failedCount = 0;
    let skippedFailed = 0;
    let lastError = null;
    const user = getStoredUser();
    const guardId = user ? (user.guard_id || user.user_id || null) : null;

    if (typeof syncEngine !== 'undefined' && typeof syncEngine.syncPending === 'function') {
      const res = await syncEngine.syncPending({
        token,
        guardId,
        manual,
      });
      syncedCount = Number((res && res.synced) || 0);
      outOfSiteSynced = Number((res && res.outOfSiteCount) || 0);
      failedCount = Number((res && res.failed) || 0);
      skippedFailed = Number((res && res.skippedFailed) || 0);
      lastError = (res && res.error) || null;
    }

    await refreshPendingLocationCount();
    if (syncedCount > 0) {
      updateOfflineBanner();
      if (getOfflineClockQueue().length === 0) {
        const alertNote = outOfSiteSynced > 0
          ? `📍 Uploaded ${syncedCount} offline GPS ping(s) (${outOfSiteSynced} outside configured perimeter logged for review).`
          : `📍 Uploaded ${syncedCount} offline GPS location ping(s) chronologically.`;
        renderOfflineClockQueueBanner(alertNote, outOfSiteSynced > 0 ? 'warning' : 'success');
      }
      if (!dashboardInFlight) {
        loadDashboard();
      }
    }
    return {
      synced: syncedCount,
      out_of_site_count: outOfSiteSynced,
      failed: failedCount,
      skippedFailed,
      error: lastError,
      unauthenticated: typeof syncEngine !== 'undefined' && typeof syncEngine.isAuthPaused === 'function' ? syncEngine.isAuthPaused() : false,
    };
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
    const [syncedMeta, idbClock, idbLoc, idbReqs, nativeStatus] = await Promise.all([
      idbReadMeta('recently_synced'),
      idbReadAll('clock_queue'),
      idbReadAll('location_queue'),
      idbReadAll('requests_queue'),
      (typeof locationService !== 'undefined' && typeof locationService.getNativePendingStatus === 'function')
        ? locationService.getNativePendingStatus().catch(() => null)
        : Promise.resolve(null),
    ]);
    const syncedSet = new Set([
      ...((syncedMeta && Array.isArray(syncedMeta.ids)) ? syncedMeta.ids : []),
      ...((nativeStatus && Array.isArray(nativeStatus.syncedClockActionIds)) ? nativeStatus.syncedClockActionIds : []),
    ]);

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
  await migrateLegacyLocationQueueToDexie();
  const pendingLocCount = await refreshPendingLocationCount();
  if (
    getOfflineClockQueue().length === 0 &&
    pendingLocCount === 0 &&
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
    const remainingLocs = await refreshPendingLocationCount();
    if (remainingLocs > 0 && navigator.onLine) {
      locRes = await syncOfflineLocationQueue({ skipClockPrecheck: true, manual: true });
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

function computeNextCaptureDelayMs() {
  const intervalMs = LOCATION_PING_INTERVAL_MS;
  const remainderMs = Date.now() % intervalMs;
  const msToNextSlot = (intervalMs - remainderMs) + 1500;
  return Math.max(LOCATION_WATCHDOG_CHECK_MS, msToNextSlot);
}

function scheduleNextLocationCapture(customDelayMs = null) {
  if (locationTrackingTimer) {
    clearTimeout(locationTrackingTimer);
    locationTrackingTimer = null;
  }
  if (!getToken() || !isGuardCurrentlyClockedIn()) return;
  const delayMs = Number.isFinite(customDelayMs) ? customDelayMs : computeNextCaptureDelayMs();
  locationTrackingTimer = setTimeout(async () => {
    locationTrackingTimer = null;
    if (!getToken() || !isGuardCurrentlyClockedIn()) {
      stopLocationTrackingLoop();
      return;
    }
    try {
      await maybeRecordScheduledLocationPing();
    } finally {
      scheduleNextLocationCapture();
    }
  }, delayMs);
}

function startLocationTrackingLoop({ captureImmediately = false, fromService = false } = {}) {
  if (!getToken() || !isGuardCurrentlyClockedIn()) {
    updateTrackingStatusBanner();
    return;
  }

  if (!fromService && typeof locationService !== 'undefined' && locationService.getTrackingMode() === 'native') {
    const user = getStoredUser();
    const guardId = user ? (user.guard_id || user.user_id || null) : null;
    locationService.startShiftTracking({ guardId }).catch(() => {});
    acquireShiftWakeLock();
    updateTrackingStatusBanner();
    return;
  }

  if (navigator.geolocation && locationWatchId === null) {
    try {
      locationWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          const watchFix = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: Math.round(pos.coords.accuracy || 0),
            speed: pos.coords.speed ?? null,
            heading: pos.coords.heading ?? null,
            recorded_at: toKenyaISOString(new Date()),
            capturedAtMs: Date.now(),
          };
          saveLastKnownGpsFix(watchFix);
          evaluateMovementAndGeofenceEvents(watchFix);
          maybeRecordScheduledLocationPing();
        },
        () => {},
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 }
      );
    } catch (e) {}
  }

  if (!motionListenerAttached && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('devicemotion', handleDeviceMotionEvent);
    motionListenerAttached = true;
  }

  // Register 30-min PWA periodic background sync where browser supports it
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready.then((reg) => {
      if (reg && 'periodicSync' in reg && typeof reg.periodicSync.register === 'function') {
        reg.periodicSync.register('guard-30min-gps', { minInterval: LOCATION_PING_INTERVAL_MS }).catch(() => {});
      }
    }).catch(() => {});
  }

  // Acquire screen wake lock while guard is on an active shift
  acquireShiftWakeLock();
  updateTrackingStatusBanner();
  scheduleNextLocationCapture();

  if (captureImmediately) {
    maybeRecordScheduledLocationPing({ force: true });
  } else {
    maybeRecordScheduledLocationPing({ force: false });
  }
}

function stopLocationTrackingLoop({ fromService = false } = {}) {
  if (!fromService && typeof locationService !== 'undefined' && locationService.getTrackingMode() === 'native') {
    locationService.stopShiftTracking().catch(() => {});
  }
  if (locationTrackingTimer) {
    clearTimeout(locationTrackingTimer);
    locationTrackingTimer = null;
  }
  if (locationWatchId !== null && navigator.geolocation) {
    try {
      navigator.geolocation.clearWatch(locationWatchId);
    } catch (e) {}
    locationWatchId = null;
  }
  if (motionListenerAttached && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('devicemotion', handleDeviceMotionEvent);
    motionListenerAttached = false;
  }
  releaseShiftWakeLock();
  updateTrackingStatusBanner();
}

let activePortalTab = 'home';
let portalRefreshInFlight = null;

function isPortalInputFocused() {
  const el = document.activeElement;
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

async function refreshGuardPortalTick() {
  if (document.hidden) return { skipped: 'hidden' };
  const token = getToken();
  const user = getStoredUser();
  if (!token) {
    return { skipped: 'unauthenticated' };
  }

  updateOfflineBanner();
  updateTrackingStatusBanner();
  if (isGuardCurrentlyClockedIn()) {
    if (typeof locationService !== 'undefined' && locationService.getTrackingMode() === 'native') {
      locationService.checkMidShiftPermissions(user ? (user.guard_id || user.user_id || null) : null).catch(() => {});
    } else {
      maybeRecordScheduledLocationPing({ force: false });
    }
  }

  if (!navigator.onLine) {
    await refreshPendingLocationCount();
    if (!applyOfflineQueueUiState()) {
      applyCachedOfflineShiftUiState();
    }
    renderOfflineClockQueueBanner();
    return { refreshed: true, offline: true };
  }

  if (portalRefreshInFlight) return portalRefreshInFlight;
  portalRefreshInFlight = (async () => {
    try {
      const pendingLocCount = await refreshPendingLocationCount();
      if (
        getOfflineClockQueue().length > 0 ||
        pendingLocCount > 0 ||
        getOfflineRequestsQueue().length > 0
      ) {
        await syncAllOfflineQueues({ refreshUiAfter: true });
      }
      if (!dashboardInFlight) {
        await loadDashboard();
      }
      if (!isPortalInputFocused()) {
        if (activePortalTab === 'super-guard') {
          await loadSuperGuardPortal();
        } else if (activePortalTab === 'leave') {
          await Promise.allSettled([loadLeaveRequests(), loadOffDayAllowance(), loadMyOffDayRequests()]);
        } else if (activePortalTab === 'incidents') {
          await loadIncidents();
        }
      }
      return { refreshed: true, tab: activePortalTab };
    } catch (e) {
      return { refreshed: false };
    }
  })().finally(() => {
    portalRefreshInFlight = null;
  });

  return portalRefreshInFlight;
}

window.__corpsecLocationTracker = {
  intervalMs: LOCATION_PING_INTERVAL_MS,
  refreshIntervalMs: GUARD_PORTAL_REFRESH_INTERVAL_MS,
  captureAndSendLocationPing,
  maybeRecordScheduledLocationPing,
  scheduleNextLocationCapture,
  syncOfflineLocationQueue,
  syncAllOfflineQueues,
  getOfflineLocationQueue,
  saveLastKnownGpsFix,
  getLastKnownGpsFix,
  refreshGuardPortalTick,
  startLocationTrackingLoop,
  stopLocationTrackingLoop,
  acquireShiftWakeLock,
  releaseShiftWakeLock,
  updateTrackingStatusBanner,
  syncEngine: typeof syncEngine !== 'undefined' ? syncEngine : null,
  handleManualSyncNow,
  db: typeof GuardTrackingDB !== 'undefined' ? GuardTrackingDB : null,
  saveLocation: typeof saveLocation === 'function' ? saveLocation : null,
  getPendingLocations: typeof getPendingLocations === 'function' ? getPendingLocations : null,
  markSynced: typeof markSynced === 'function' ? markSynced : null,
  incrementSyncAttempt: typeof incrementSyncAttempt === 'function' ? incrementSyncAttempt : null,
  logCaptureError: typeof logCaptureError === 'function' ? logCaptureError : null,
  getCaptureErrors: typeof getCaptureErrors === 'function' ? getCaptureErrors : null,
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
        site_latitude: data.today_shift.site_latitude ?? null,
        site_longitude: data.today_shift.site_longitude ?? null,
        geofence_radius: data.today_shift.geofence_radius || 200,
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
  const locQueuedCount = Math.max(getOfflineLocationQueue().length, dexiePendingLocationCount);
  const reqQueued = getOfflineRequestsQueue();
  if (!navigator.onLine) {
    const notes = [];
    if (queued.length > 0) notes.push(`${queued.length} clock action(s)`);
    if (locQueuedCount > 0) notes.push(`${locQueuedCount} GPS ping(s)`);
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
    user.must_change_password = false;
    const tok = getToken();
    if (tok) setToken(tok, user);
  }

  return res;
}

function registerPortalServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (typeof window !== 'undefined' && window.nativeConfig && typeof window.nativeConfig.shouldRegisterServiceWorker === 'function' && !window.nativeConfig.shouldRegisterServiceWorker()) {
    // Native Capacitor shell bundles local assets directly inside the APK; ensure SW is disabled/unregistered.
    navigator.serviceWorker.getRegistrations().then((regs) => {
      regs.forEach((r) => r.unregister().catch(() => {}));
    }).catch(() => {});
    return;
  }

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

function isSafariBrowser() {
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  return (/safari/i.test(ua) && !/chrome|crios|android|fxios|edg/i.test(ua)) || isIosDevice();
}

let persistentStorageGranted = null;

async function requestPersistentStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    persistentStorageGranted = null;
    return false;
  }
  try {
    if (typeof navigator.storage.persisted === 'function') {
      const already = await navigator.storage.persisted();
      if (already) {
        persistentStorageGranted = true;
        return true;
      }
    }
    if (typeof navigator.storage.persist === 'function') {
      const granted = await navigator.storage.persist();
      persistentStorageGranted = Boolean(granted);
      return persistentStorageGranted;
    }
  } catch (e) {}
  persistentStorageGranted = false;
  return false;
}

function recordNetworkEvent(state) {
  try {
    const key = 'guard_network_history_v1';
    const raw = localStorage.getItem(key);
    const list = raw ? JSON.parse(raw) : [];
    const entry = {
      state: String(state || (navigator.onLine ? 'online' : 'offline')),
      atIso: toKenyaISOString(new Date()),
      atLabel: formatKenyaTimeLabel(new Date()),
    };
    list.push(entry);
    localStorage.setItem(key, JSON.stringify(list.slice(-30)));
  } catch (e) {}
}

function getNetworkHistory() {
  try {
    const raw = localStorage.getItem('guard_network_history_v1');
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function applyIosSafariSafeguards() {
  if (!isSafariBrowser()) return;
  const banner = document.getElementById('portal-ios-warning-banner');
  if (banner) {
    banner.textContent =
      '🍎 Safari / iPhone Notice: Open the Guard App at least once every 7 days (or add to Home Screen) so iOS preserves offline GPS storage and syncs automatically on launch.';
    banner.hidden = false;
  }
}

async function openPwaDiagnosticsModal() {
  const modal = document.getElementById('modal-pwa-diagnostics');
  const body = document.getElementById('pwa-diagnostics-body');
  if (!modal || !body) return;
  modal.style.display = 'flex';

  let quotaTxt = 'Unavailable';
  try {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      const usedMb = ((est.usage || 0) / (1024 * 1024)).toFixed(2);
      const quotaMb = ((est.quota || 0) / (1024 * 1024)).toFixed(1);
      quotaTxt = `${usedMb} MB used of ${quotaMb} MB`;
    }
  } catch (e) {}

  let persistedTxt = persistentStorageGranted === true ? 'Granted (Persistent)' : (persistentStorageGranted === false ? 'Best-Effort' : 'Unknown');
  try {
    if (navigator.storage && typeof navigator.storage.persisted === 'function') {
      persistedTxt = (await navigator.storage.persisted()) ? 'Granted (Persistent)' : 'Best-Effort';
    }
  } catch (e) {}

  let permTxt = 'Unknown';
  try {
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      const pStatus = await navigator.permissions.query({ name: 'geolocation' });
      permTxt = pStatus.state;
    }
  } catch (e) {}

  const pendingList = typeof getPendingLocations === 'function' ? await getPendingLocations() : getOfflineLocationQueue();
  const failedList = typeof getFailedSyncLocations === 'function' ? await getFailedSyncLocations() : [];
  const lastSyncIso = localStorage.getItem('guard_last_sync_iso_v1') || 'Never synced yet';
  const wakeTxt = (activeWakeLockSentinel && !activeWakeLockSentinel.released) ? 'Active (Screen Awake)' : 'Inactive / Released';
  const userObj = getStoredUser();
  const diagGuardId = userObj ? (userObj.guard_id || userObj.user_id || null) : null;
  const nativeDiag = (typeof locationService !== 'undefined' && typeof locationService.getNativeDiagnosticsSnapshot === 'function')
    ? await locationService.getNativeDiagnosticsSnapshot(diagGuardId).catch(() => null)
    : null;
  const trackingModeLabel = nativeDiag ? `${nativeDiag.mode.toUpperCase()} (${nativeDiag.mode === 'native' ? 'Android Foreground Service' : 'Browser PWA'})` : 'PWA';
  const nativePermLabel = nativeDiag
    ? (nativeDiag.mode === 'native'
        ? `${nativeDiag.permissionMode} (BG: ${nativeDiag.permissionStatus && nativeDiag.permissionStatus.locationBackground ? 'All the time' : 'Limited/No'})`
        : permTxt)
    : permTxt;
  const batteryOptLabel = nativeDiag && nativeDiag.batteryOptimization && nativeDiag.batteryOptimization.mode === 'native'
    ? (nativeDiag.batteryOptimization.ignoring
        ? `Exempted / Unrestricted (${nativeDiag.batteryOptimization.manufacturer || 'Android'})`
        : `At Risk — Optimized (${nativeDiag.batteryOptimization.manufacturer || 'Android'})`)
    : 'N/A (Web Browser)';
  const pluginQueueCount = nativeDiag ? Number(nativeDiag.pluginQueueCount || 0) : 0;
  const lastNativeCapture = nativeDiag && nativeDiag.lastNativeCaptureAt ? nativeDiag.lastNativeCaptureAt : 'None yet';

  const netHist = getNetworkHistory().slice(-8).reverse();
  const histHtml = netHist.length
    ? netHist.map((h) => `<li><code>${_portalEsc(h.atIso)}</code> — <strong>${_portalEsc(h.state.toUpperCase())}</strong></li>`).join('')
    : '<li>No transitions recorded yet.</li>';

  body.innerHTML = `
    <div style="display:grid; gap:8px; background:#F8FAFC; border:1px solid #E2E8F0; border-radius:10px; padding:10px 12px; margin-bottom:10px;">
      <div><strong>Tracking Mode:</strong> ${_portalEsc(trackingModeLabel)}</div>
      <div><strong>Native Permission Status:</strong> ${_portalEsc(nativePermLabel)}</div>
      <div><strong>Battery Optimization Exemption:</strong> ${_portalEsc(batteryOptLabel)}</div>
      <div><strong>Native Plugin Queue Count:</strong> ${pluginQueueCount}</div>
      <div><strong>Last Native Capture Time:</strong> ${_portalEsc(lastNativeCapture)}</div>
      <div><strong>Storage Usage:</strong> ${_portalEsc(quotaTxt)}</div>
      <div><strong>Storage Persistence:</strong> ${_portalEsc(persistedTxt)}</div>
      <div><strong>Pending Location Queue:</strong> ${pendingList.length} (Skipped &gt;5 retries: ${failedList.length})</div>
      <div><strong>Last Sync Time:</strong> ${_portalEsc(lastSyncIso)}</div>
      <div><strong>GPS Permission Status:</strong> ${_portalEsc(permTxt)}</div>
      <div><strong>Wake Lock Status:</strong> ${_portalEsc(wakeTxt)}</div>
      <div><strong>Adaptive Cadence:</strong> ${_portalEsc(movementState)} (${movementState === 'MOVING' ? '5 min' : '30 min'})</div>
      <div><strong>iOS/Safari Eviction Risk:</strong> ${isSafariBrowser() ? 'Detected (open weekly)' : 'Low (Chromium/Standard)'}</div>
    </div>
    <div><strong>Recent Online / Offline History:</strong></div>
    <ul style="margin:6px 0 0 18px; padding:0; font-size:11px;">${histHtml}</ul>
  `;
}

function closePwaDiagnosticsModal() {
  const modal = document.getElementById('modal-pwa-diagnostics');
  if (modal) modal.style.display = 'none';
}
window.openPwaDiagnosticsModal = openPwaDiagnosticsModal;
window.closePwaDiagnosticsModal = closePwaDiagnosticsModal;

function setupHiddenDiagnosticsMenu() {
  let tapCount = 0;
  let tapTimer = null;
  const brandEl = document.getElementById('portal-brand-tap');
  if (brandEl) {
    brandEl.addEventListener('click', () => {
      tapCount += 1;
      if (tapTimer) clearTimeout(tapTimer);
      tapTimer = setTimeout(() => { tapCount = 0; }, 1800);
      if (tapCount >= 5) {
        tapCount = 0;
        openPwaDiagnosticsModal();
      }
    });
  }
  if (window.location && window.location.hash === '#diagnostics') {
    openPwaDiagnosticsModal();
  }
  window.addEventListener('hashchange', () => {
    if (window.location && window.location.hash === '#diagnostics') {
      openPwaDiagnosticsModal();
    }
  });
}

function setupInstallPrompt() {
  const showInstallBannerIfEligible = () => {
    if (isPortalStandalone()) return;
    try {
      if (localStorage.getItem(INSTALL_DISMISSED_KEY) === 'true') return;
    } catch (e) {}
    const banner = document.getElementById('install-app-banner');
    if (banner) banner.hidden = false;
  };

  hideInstallBanner(false);
  if (getCapturedInstallPrompt()) {
    showInstallBannerIfEligible();
  }
  syncInstallUiState(window.__portalAppInstalled);

  window.__onPortalInstallPromptCaptured = (event) => {
    deferredInstallPrompt = event;
    const waiters = installPromptWaiters.splice(0, installPromptWaiters.length);
    waiters.forEach((fn) => fn(event));
    syncInstallUiState(false);
    showInstallBannerIfEligible();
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

function showBgPermissionExplainModal() {
  return new Promise((resolve) => {
    const modal = document.getElementById('modal-bg-permission-explain');
    const contBtn = document.getElementById('btn-bg-perm-continue');
    const skipBtn = document.getElementById('btn-bg-perm-skip');
    if (!modal || !contBtn || !skipBtn) {
      resolve(true);
      return;
    }
    const finish = (choice) => {
      modal.style.display = 'none';
      contBtn.removeEventListener('click', onCont);
      skipBtn.removeEventListener('click', onSkip);
      resolve(choice);
    };
    const onCont = () => finish(true);
    const onSkip = () => finish(false);
    contBtn.addEventListener('click', onCont);
    skipBtn.addEventListener('click', onSkip);
    modal.style.display = 'flex';
  });
}

async function maybeShowOemBatteryOnboarding(forceOpen = false) {
  if (typeof locationService === 'undefined' || !locationService.isNativePlatform()) return;
  const user = getStoredUser();
  const uid = user ? (user.guard_id || user.user_id || 'default') : 'default';
  const doneKey = `guard_oem_battery_onboarded_v1_${uid}`;
  const status = await locationService.inspectBatteryOptimizationState(uid, { forceReport: false });
  if (!forceOpen && (status.ignoring || localStorage.getItem(doneKey) === 'true')) {
    return;
  }
  const modal = document.getElementById('modal-oem-battery-onboarding');
  const pill = document.getElementById('oem-battery-status-pill');
  const summaryEl = document.getElementById('oem-battery-summary');
  const stepsEl = document.getElementById('oem-battery-steps');
  const disableBtn = document.getElementById('btn-oem-disable-battery-opt');
  if (!modal || !pill || !summaryEl || !stepsEl) return;

  const guide = locationService.getOemBatteryInstructions(status.manufacturer);
  pill.textContent = status.ignoring
    ? `✅ Exempted on ${guide.oemLabel}`
    : `⚠️ Action Recommended (${guide.oemLabel})`;
  pill.style.background = status.ignoring ? '#D1FAE5' : '#FEF3C7';
  pill.style.color = status.ignoring ? '#065F46' : '#92400E';
  summaryEl.textContent = guide.summary;
  stepsEl.innerHTML = guide.steps.map((s) => `<div style="margin-bottom:4px;">${_portalEsc(s)}</div>`).join('');
  if (disableBtn) {
    disableBtn.style.display = status.ignoring ? 'none' : 'block';
  }
  modal.style.display = 'flex';
}

window.closeOemBatteryOnboarding = function () {
  const modal = document.getElementById('modal-oem-battery-onboarding');
  if (modal) modal.style.display = 'none';
};

window.completeOemBatteryOnboarding = function () {
  const user = getStoredUser();
  const uid = user ? (user.guard_id || user.user_id || 'default') : 'default';
  try { localStorage.setItem(`guard_oem_battery_onboarded_v1_${uid}`, 'true'); } catch (e) {}
  window.closeOemBatteryOnboarding();
};

window.handleRequestBatteryExemption = async function () {
  if (typeof locationService === 'undefined') return;
  const user = getStoredUser();
  const uid = user ? (user.guard_id || user.user_id || 'default') : 'default';
  await locationService.requestBatteryOptimizationExemption(uid);
  await maybeShowOemBatteryOnboarding(true);
};

window.handleOpenOemAutostart = async function () {
  if (typeof locationService !== 'undefined') {
    await locationService.openOemAutostartSettings();
  }
};

function configureLocationServiceBridge() {
  if (typeof locationService === 'undefined' || typeof locationService.configure !== 'function') return;
  locationService.configure({
    startBrowserTracking: (opts) => startLocationTrackingLoop({ ...(opts || {}), fromService: true }),
    stopBrowserTracking: () => stopLocationTrackingLoop({ fromService: true }),
    captureBrowserEvent: (evType, fix) => triggerEventLocationCapture(evType, fix, { directBrowser: true }),
    getIntervalMs: () => LOCATION_PING_INTERVAL_MS,
    onRawFix: (fix) => {
      saveLastKnownGpsFix({ ...fix, capturedAtMs: Date.now() });
      evaluateMovementAndGeofenceEvents(fix);
    },
    onLocationSaved: async () => {
      await refreshPendingLocationCount();
      updateOfflineBanner();
      updateTrackingStatusBanner();
    },
    onPermissionRevoked: () => {
      showPortalToast('⚠️ Location permission revoked! Re-enable GPS permissions in Android Settings immediately.', 'error');
      updateTrackingStatusBanner();
    },
    onPermissionLimited: () => {
      showPortalToast('ℹ️ Background location set to "While using". Lock-screen pings may pause.', 'warning');
      updateTrackingStatusBanner();
    },
    explainBackgroundPermission: () => showBgPermissionExplainModal(),
    getGuardId: () => {
      const u = getStoredUser();
      return u ? (u.guard_id || u.user_id || null) : null;
    },
  });
}

// App Initialization
document.addEventListener('DOMContentLoaded', async () => {
  configureLocationServiceBridge();
  if (typeof locationService !== 'undefined' && locationService.isNativePlatform()) {
    locationService.scheduleDailyPilotReminder({ hour: 10, minute: 0 }).catch(() => {});
  }
  requestPersistentStorage();
  applyIosSafariSafeguards();
  recordNetworkEvent(navigator.onLine ? 'open_online' : 'open_offline');
  if (typeof ensureGuardTrackingDbReady === 'function') {
    await ensureGuardTrackingDbReady().catch(() => {});
    if (typeof migrateLocalStorageLocationsToIdb === 'function') {
      const storedU = getStoredUser();
      await migrateLocalStorageLocationsToIdb(storedU ? (storedU.guard_id || storedU.user_id || null) : null).catch(() => {});
    }
    await refreshPendingLocationCount();
  }
  if (typeof guardErrorReporter !== 'undefined' && typeof guardErrorReporter.flushQueue === 'function' && navigator.onLine) {
    guardErrorReporter.flushQueue(getToken()).catch(() => {});
  }
  updateOfflineBanner();
  syncAuthSnapshotToIdb();
  setupHiddenDiagnosticsMenu();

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
    recordNetworkEvent('online');
    updateOfflineBanner();
    scheduleReconnectSync();
    if (typeof syncEngine !== 'undefined' && typeof syncEngine.syncPending === 'function' && getToken()) {
      syncEngine.syncPending({ manual: true }).then(() => refreshPendingLocationCount()).catch(() => {});
    }
    if (getToken() && isGuardCurrentlyClockedIn()) {
      maybeRecordScheduledLocationPing();
    }
  });
  window.addEventListener('offline', () => {
    recordNetworkEvent('offline');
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
      acquireShiftWakeLock();
      if (typeof locationService !== 'undefined' && locationService.getTrackingMode() === 'native') {
        const user = getStoredUser();
        const guardId = user ? (user.guard_id || user.user_id || null) : null;
        startLocationTrackingLoop({ captureImmediately: false });
        locationService.checkMidShiftPermissions(guardId).catch(() => {});
      } else {
        const lastCaptureMs = getLastPingRecordedMs();
        const nowMs = Date.now();
        const elapsedMs = lastCaptureMs > 0 ? (nowMs - lastCaptureMs) : 0;
        startLocationTrackingLoop({ captureImmediately: false });
        if (lastCaptureMs > 0 && elapsedMs > LOCATION_PING_INTERVAL_MS) {
          // Missed >= 30m in background/offline: capture immediately & backfill explicit gap record
          maybeRecordScheduledLocationPing({
            force: true,
            resumeGapFromMs: lastCaptureMs,
            resumeGapToMs: nowMs,
          });
        } else {
          maybeRecordScheduledLocationPing();
        }
        scheduleNextLocationCapture();
      }
    } else {
      updateTrackingStatusBanner();
    }
    if (navigator.onLine) {
      syncAllOfflineQueues();
      if (typeof syncEngine !== 'undefined' && typeof syncEngine.syncPending === 'function') {
        syncEngine.syncPending({ manual: true }).then(() => refreshPendingLocationCount()).catch(() => {});
      }
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      handlePortalWake();
    }
  });
  window.addEventListener('focus', handlePortalWake);
  window.addEventListener('pageshow', handlePortalWake);

  const scheduleNextPortalRefresh = () => {
    if (portalRefreshTimer) clearTimeout(portalRefreshTimer);
    portalRefreshTimer = setTimeout(async () => {
      try {
        await refreshGuardPortalTick();
      } finally {
        scheduleNextPortalRefresh();
      }
    }, GUARD_PORTAL_REFRESH_INTERVAL_MS);
  };
  scheduleNextPortalRefresh();

  registerPortalServiceWorker();
  setupInstallPrompt();

  const token = getToken();
  const user = getStoredUser();
  if (token) {
    if (user && user.must_change_password) {
      user.must_change_password = false;
      setToken(token, user);
    }
    if (user && user.terms_accepted === false) {
      showPortalTermsView();
      return;
    }
    showPortalView();
    await reconcileOfflineQueuesWithIdb();
    // Paint local state / cached shift + merged offline actions immediately
    if (!applyOfflineQueueUiState()) {
      applyCachedOfflineShiftUiState();
    }
    if (isGuardCurrentlyClockedIn()) {
      startLocationTrackingLoop();
    }
    // Sync & merge offline queues FIRST before loading dashboard when online
    if (navigator.onLine) {
      await syncAllOfflineQueues({ refreshUiAfter: false });
    }
    switchPortalTab('home');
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
  dashboardFetchEpoch += 1;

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
  const termsSec = document.getElementById('portal-terms-section');

  if (header) header.style.display = 'none';
  if (nav) nav.style.display = 'none';
  if (main) main.style.display = 'none';
  if (forceSec) forceSec.style.display = 'none';
  if (termsSec) termsSec.style.display = 'none';
  if (loginSec) loginSec.style.display = 'flex';

  const pwInput = document.getElementById('login-password');
  if (pwInput) pwInput.value = '';
  setLoginAlert(alertMessage, alertType);
  dismissGuardSplash();
}

function showPortalTermsView() {
  document.body.classList.remove('portal-logged-in');
  const header = document.getElementById('portal-header');
  const nav = document.getElementById('portal-bottom-nav');
  const main = document.getElementById('portal-main');
  const loginSec = document.getElementById('portal-login-section');
  const forceSec = document.getElementById('portal-force-password-section');
  const termsSec = document.getElementById('portal-terms-section');
  const scrollBox = document.getElementById('portal-terms-scroll-box');
  const promptEl = document.getElementById('portal-terms-prompt');
  const alertEl = document.getElementById('portal-terms-alert');
  const btnAccept = document.getElementById('btn-portal-terms-accept');
  const btnDecline = document.getElementById('btn-portal-terms-decline');

  if (header) header.style.display = 'none';
  if (nav) nav.style.display = 'none';
  if (main) main.style.display = 'none';
  if (loginSec) loginSec.style.display = 'none';
  if (forceSec) forceSec.style.display = 'none';
  if (termsSec) termsSec.style.display = 'flex';
  if (alertEl) alertEl.style.display = 'none';
  dismissGuardSplash();

  if (scrollBox && window.CORPSEC_GUARD_TERMS && typeof window.CORPSEC_GUARD_TERMS.renderHtml === 'function') {
    scrollBox.innerHTML = window.CORPSEC_GUARD_TERMS.renderHtml();
  }
  if (btnAccept) btnAccept.disabled = false;
  if (promptEl) {
    promptEl.textContent = 'You may now accept or decline.';
    promptEl.style.color = '#CBD5E1';
  }
  if (btnDecline) {
    btnDecline.onclick = () => {
      if (alertEl) {
        alertEl.textContent = 'You declined the Terms and Conditions. You cannot enter the Guard Portal without accepting.';
        alertEl.style.display = 'block';
      }
    };
  }
  if (btnAccept) {
    btnAccept.onclick = async () => {
      btnAccept.disabled = true;
      btnAccept.textContent = 'Opening Portal...';
      try {
        const res = await apiFetch('/auth/accept-terms', { method: 'POST' });
        if (!res.ok) throw new Error('Failed to record acceptance');
        const user = getStoredUser() || {};
        user.terms_accepted = true;
        const tok = getToken();
        if (tok) setToken(tok, user);
        showPortalView();
        await reconcileOfflineQueuesWithIdb();
        if (navigator.onLine) await syncAllOfflineQueues({ refreshUiAfter: false });
        switchPortalTab('home');
      } catch (e) {
        btnAccept.disabled = false;
        btnAccept.textContent = 'I Accept';
        if (alertEl) {
          alertEl.textContent = 'Connection error recording acceptance. Please retry.';
          alertEl.style.display = 'block';
        }
      }
    };
  }
}

function showForcePasswordView(alertMessage = null) {
  document.body.classList.remove('portal-logged-in');
  const header = document.getElementById('portal-header');
  const nav = document.getElementById('portal-bottom-nav');
  const main = document.getElementById('portal-main');
  const loginSec = document.getElementById('portal-login-section');
  const forceSec = document.getElementById('portal-force-password-section');
  const termsSec = document.getElementById('portal-terms-section');

  if (header) header.style.display = 'none';
  if (nav) nav.style.display = 'none';
  if (main) main.style.display = 'none';
  if (loginSec) loginSec.style.display = 'none';
  if (termsSec) termsSec.style.display = 'none';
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
  const termsSec = document.getElementById('portal-terms-section');
  if (loginSec) loginSec.style.display = 'none';
  if (forceSec) forceSec.style.display = 'none';
  if (termsSec) termsSec.style.display = 'none';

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
    data.must_change_password = false;
    setToken(data.access_token, data);

    if (data.terms_accepted === false) {
      showPortalTermsView();
      return;
    }

    showPortalView();
    await reconcileOfflineQueuesWithIdb();
    if (navigator.onLine) {
      await syncAllOfflineQueues({ refreshUiAfter: false });
    }
    await maybeShowOemBatteryOnboarding(false);
    if (typeof locationService !== 'undefined' && locationService.isNativePlatform()) {
      locationService.scheduleDailyPilotReminder({ hour: 10, minute: 0 }).catch(() => {});
    }
    switchPortalTab('home');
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
    storedUser.must_change_password = false;
    setToken(getToken(), storedUser);
  }
  activePortalTab = tabName;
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

function updateCachedClockedInState(isClockedIn) {
  try {
    const u = getStoredUser();
    if (!u || !u.user_id) return;
    const snap = getCachedShiftSnapshot(u.user_id);
    if (snap && snap.today_shift) {
      snap.today_shift.is_clocked_in = Boolean(isClockedIn);
      snap.saved_at_ms = Date.now();
      localStorage.setItem(`guard_home_shift_v1_${u.user_id}`, JSON.stringify(snap));
    }
  } catch (e) {}
}

function applyClockActionButtonState(isClockedIn, { unrostered = false } = {}) {
  const clockStatus = document.getElementById('dash-clock-status');
  if (clockStatus) {
    clockStatus.style.background = '';
    clockStatus.style.color = '';
    clockStatus.style.border = '';
  }
  if (isClockedIn) {
    if (clockStatus) {
      clockStatus.className = 'status-badge active';
      clockStatus.innerText = unrostered ? '🟢 Shift Active (Unrostered)' : '🟢 Shift Active (On Duty)';
    }
    setShiftButtonsState({
      canStart: false,
      canEnd: true,
      onEnd: handleClockOut,
    });
  } else {
    if (clockStatus) {
      clockStatus.className = 'status-badge warning';
      clockStatus.innerText = '🟡 Shift Not Started';
    }
    setShiftButtonsState({
      canStart: true,
      canEnd: false,
      onStart: () => handleClockIn(currentShiftId),
    });
  }
  updateCachedClockedInState(isClockedIn);
  updateTrackingStatusBanner();
}

async function loadDashboard({ force = false } = {}) {
  if (!force && dashboardInFlight) {
    return dashboardInFlight;
  }
  if (force) {
    dashboardFetchEpoch += 1;
    dashboardInFlight = null;
  }
  const myEpoch = ++dashboardFetchEpoch;

  const clockStatus = document.getElementById('dash-clock-status');
  const storedUser = getStoredUser();
  const cachedSnap = hydrateDashFromCachedSnapshot();
  if (cachedSnap) {
    dismissGuardSplash();
  }
  if (!applyOfflineQueueUiState()) {
    if (!navigator.onLine) {
      applyCachedOfflineShiftUiState(cachedSnap);
    } else if (cachedSnap) {
      const cachedIn = isGuardCurrentlyClockedIn();
      setShiftButtonsState({
        canStart: !cachedIn,
        canEnd: cachedIn,
        onStart: () => handleClockIn(currentShiftId),
        onEnd: handleClockOut,
      });
    } else {
      // Fresh offline/cold session with no cache still allows attempting Start shift offline
      setShiftButtonsState({
        canStart: true,
        canEnd: false,
        onStart: () => handleClockIn(currentShiftId),
      });
    }
  }
  if (clockStatus && clockStatus.innerText === 'Loading...') {
    clockStatus.innerText = navigator.onLine ? '⏳ Refreshing shift...' : '🟡 Offline Mode (GPS Ready)';
  }

  const runPromise = (async () => {
  try {
    const res = await apiFetch('/guard-portal/dashboard');
    if (myEpoch !== dashboardFetchEpoch) {
      return;
    }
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
    if (myEpoch !== dashboardFetchEpoch) {
      return;
    }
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

    // Shift button state
    const clockStatus = document.getElementById('dash-clock-status');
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
        clockStatus.innerText = '🟢 Shift Active (Unrostered)';
        setShiftButtonsState({ canStart: false, canEnd: true, onEnd: handleClockOut });
      } else if (data.is_on_leave_today) {
        clockStatus.className = 'status-badge inactive';
        clockStatus.style.background = '#EFF6FF';
        clockStatus.style.color = '#1E40AF';
        clockStatus.style.border = '1px solid #BFDBFE';
        clockStatus.innerText = `🏖️ ON APPROVED LEAVE (${data.active_leave_type || 'Leave'} until ${data.active_leave_end_date || '—'})`;
        setShiftButtonsState({
          canStart: false,
          canEnd: false,
          helperText: `Approved ${data.active_leave_type || 'leave'} until ${data.active_leave_end_date || ''}. Contact Admin/HR or Supervisor to cancel before starting shift.`,
        });
      } else {
        clockStatus.className = 'status-badge inactive';
        if (data.is_today_off) {
          clockStatus.style.background = '#ECFDF5';
          clockStatus.style.color = '#065F46';
          clockStatus.style.border = '1px solid #A7F3D0';
          clockStatus.innerText = '🏖️ TODAY IS YOUR SCHEDULED / APPROVED OFF DAY';
          setShiftButtonsState({
            canStart: false,
            canEnd: false,
            helperText: 'You have an approved off-day today. Management or your Supervisor must cancel the off-day before starting shift.',
          });
        } else {
          clockStatus.innerText = '⚪ Day Off (No Shift Scheduled)';
          setShiftButtonsState({
            canStart: true,
            canEnd: false,
            onStart: () => handleClockIn(null),
            helperText: 'Unrostered shift start available if deployed on relief duty.',
          });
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
        clockStatus.innerText = '🟢 Shift Active (On Duty)';
        setShiftButtonsState({ canStart: false, canEnd: true, onEnd: handleClockOut });
      } else if (shift.shift_completed) {
        clockStatus.className = 'status-badge inactive';
        clockStatus.innerText = '✅ Shift Ended (Off Until Evening)';
        setShiftButtonsState({
          canStart: false,
          canEnd: false,
          helperText: 'Shift Ended — next shift window opens later.',
        });
      } else {
        clockStatus.className = 'status-badge warning';
        clockStatus.innerText = '🟡 Shift Not Started';
        setShiftButtonsState({ canStart: true, canEnd: false, onStart: () => handleClockIn(currentShiftId) });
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
    if (!handledByQueue) {
      applyCachedOfflineShiftUiState(cachedSnap, { networkFailed: true });
    }
  } finally {
    if (dashboardInFlight === runPromise) {
      dashboardInFlight = null;
    }
  }
  })();
  dashboardInFlight = runPromise;

  if (navigator.onLine && (getOfflineClockQueue().length > 0 || getOfflineLocationQueue().length > 0)) {
    syncAllOfflineQueues();
  }
  if (navigator.onLine) {
    loadGuardSelfOverview().catch(() => {});
  }

  return runPromise;
}

async function acquireShiftTapPosition({ highTimeoutMs = 12000, lowTimeoutMs = 10000 } = {}) {
  const getSingleFix = (opts) => new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: Math.round(pos.coords.accuracy || 0),
        speed: pos.coords.speed ?? null,
        heading: pos.coords.heading ?? null,
      }),
      (err) => reject(err),
      opts
    );
  });

  if (navigator.geolocation) {
    try {
      const fix = await getSingleFix({ enableHighAccuracy: true, timeout: highTimeoutMs, maximumAge: 15000 });
      saveLastKnownGpsFix({ ...fix, capturedAtMs: Date.now() });
      return { fix, error: null };
    } catch (highErr) {
      try {
        const lowFix = await getSingleFix({ enableHighAccuracy: false, timeout: lowTimeoutMs, maximumAge: 120000 });
        saveLastKnownGpsFix({ ...lowFix, capturedAtMs: Date.now() });
        return { fix: lowFix, error: null };
      } catch (lowErr) {
        if (!navigator.onLine) {
          const cached = (latestWatchGps && (Date.now() - latestWatchGps.capturedAtMs) <= 600000)
            ? latestWatchGps
            : getLastKnownGpsFix(14 * 3600 * 1000);
          if (cached) {
            return {
              fix: {
                latitude: cached.latitude,
                longitude: cached.longitude,
                accuracy: Math.round(cached.accuracy || 0),
                speed: cached.speed ?? null,
                heading: cached.heading ?? null,
              },
              error: null,
              fromCache: true,
            };
          }
          return { fix: null, error: lowErr || highErr, offlineFallback: true };
        }
        return { fix: null, error: highErr || lowErr };
      }
    }
  }
  const persisted = getLastKnownGpsFix(14 * 3600 * 1000);
  if (persisted) {
    return {
      fix: {
        latitude: persisted.latitude,
        longitude: persisted.longitude,
        accuracy: Math.round(persisted.accuracy || 0),
        speed: persisted.speed ?? null,
        heading: persisted.heading ?? null,
      },
      error: null,
      fromCache: true,
    };
  }
  return { fix: null, error: { code: 2, message: 'Geolocation unavailable' }, offlineFallback: !navigator.onLine };
}

async function handleClockIn(shiftId) {
  const startBtn = document.getElementById('btn-start-shift');
  const tappedAt = new Date();
  const tappedAtIso = toKenyaISOString(tappedAt);
  const tappedDisplay = formatKenyaTimeLabel(tappedAt);

  if (navigator.onLine && !navigator.geolocation && (typeof locationService === 'undefined' || locationService.getTrackingMode() !== 'native')) {
    alert('📍 Geolocation is not supported by your device browser.\n\nGuards without GPS-capable smartphones must be signed in by the Site Super Guard.');
    return;
  }

  if (typeof locationService !== 'undefined' && locationService.isNativePlatform()) {
    const user = getStoredUser();
    const guardId = user ? (user.guard_id || user.user_id || null) : null;
    const permFlow = await locationService.runShiftClockInPermissionFlow(guardId);
    if (!permFlow.ok) {
      alert('📍 Foreground location permission is required to start your shift.');
      return;
    }
  }

  setShiftButtonsState({ canStart: false, canEnd: false, startText: '📡 Reading GPS...' });

  const gpsResult = await acquireShiftTapPosition({
    highTimeoutMs: navigator.onLine ? 12000 : 7000,
    lowTimeoutMs: navigator.onLine ? 10000 : 5000,
  });

  if (!gpsResult.fix && navigator.onLine) {
    const err = gpsResult.error || { code: 2, message: 'Clock-in GPS acquisition failed' };
    const u = getStoredUser();
    const gid = u ? (u.guard_id || u.user_id || null) : null;
    if (typeof logCaptureError === 'function') {
      logCaptureError({
        guardId: gid,
        code: err && typeof err.code === 'number' ? err.code : null,
        reason: err,
        message: (err && err.message) || 'Clock-in GPS acquisition failed',
        stage: 'clock_in_gps',
        capturedAt: toKenyaISOString(new Date()),
      }).catch(() => {});
    }
    setShiftButtonsState({ canStart: true, canEnd: false, onStart: () => handleClockIn(shiftId) });
    let explanation = 'Could not acquire GPS position.';
    if (err.code === 1) explanation = 'GPS location permission was denied. Please allow location access in your browser settings to verify you are within 200m of the site.';
    else if (err.code === 2) explanation = 'GPS satellite fix unavailable. Ensure device Location/GPS is ON and step outdoors if indoors.';
    else if (err.code === 3) explanation = 'GPS satellite request timed out. Ensure device Location/GPS is switched ON and retry.';

    alert(`📍 GPS Verification Required:\n\n${explanation}\n\nGuards stationed at this site without a smartphone can be clocked in directly by their Site Super Guard.`);
    return;
  }

  const lat = gpsResult.fix ? gpsResult.fix.latitude : null;
  const lng = gpsResult.fix ? gpsResult.fix.longitude : null;
  const accuracy = gpsResult.fix ? gpsResult.fix.accuracy : null;
  wasInsideSiteGeofence = true;

  if (gpsResult.fix) {
    triggerEventLocationCapture('SHIFT_CLOCK_IN', {
      latitude: lat,
      longitude: lng,
      accuracy: accuracy,
      speed: gpsResult.fix.speed ?? null,
      heading: gpsResult.fix.heading ?? null,
      recorded_at: tappedAtIso,
    });
  }

  const queueCurrentClockIn = () => {
    const actionId = `clk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const resolvedShiftId = shiftId || currentShiftId || null;
    enqueueOfflineClockAction({
      id: actionId,
      action: 'clock_in',
      shift_id: resolvedShiftId,
      latitude: lat,
      longitude: lng,
      accuracy: accuracy,
      captured_at_iso: tappedAtIso,
      captured_display: tappedDisplay,
    });
    if (typeof locationService !== 'undefined' && typeof locationService.enqueueNativeClockAction === 'function') {
      locationService.enqueueNativeClockAction({
        actionUuid: actionId,
        action: 'clock_in',
        shiftId: resolvedShiftId,
        latitude: lat,
        longitude: lng,
        accuracy: accuracy,
        recordedAt: tappedAtIso,
      }).catch(() => {});
    }
    updateCachedClockedInState(true);
    applyOfflineQueueUiState();
    updateOfflineBanner();
    markLastPingRecordedMs(tappedAt.getTime());
    markLastPingRecordedSlot(getKenyaWallClockSlotInfo(tappedAt).slotKey);
    startLocationTrackingLoop({ captureImmediately: false });
  };

  if (!navigator.onLine) {
    queueCurrentClockIn();
    const gpsNote = gpsResult.fix ? `GPS captured (±${accuracy}m).` : 'GPS tracking started in background.';
    alert(`✅ Offline Shift Start Saved!\n\nTime: ${tappedDisplay}\n${gpsNote}\nYour shift and 30-min locations will sync automatically in the background when internet connects.`);
    return;
  }

  try {
    if (startBtn) startBtn.textContent = '⏳ Verifying Site...';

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
        alert(`❌ Start Shift Failed (Geofence Check):\n\n${errMsg}\n\nNote: If you do not have a smartphone or device GPS is inaccurate, please request your Site Super Guard to clock you in.`);
      } else {
        alert(`❌ Start Shift Failed:\n\n${errMsg}`);
      }
      setShiftButtonsState({ canStart: true, canEnd: false, onStart: () => handleClockIn(shiftId) });
      return;
    }

    dashboardFetchEpoch += 1;
    lastServerClockedInState = true;
    markLastPingRecordedMs(tappedAt.getTime());
    markLastPingRecordedSlot(getKenyaWallClockSlotInfo(tappedAt).slotKey);
    applyClockActionButtonState(true);
    startLocationTrackingLoop({ captureImmediately: false });
    alert(`✅ Shift Started Successfully!\n\nDevice GPS verified within site perimeter (Accuracy: ±${accuracy}m). Have a safe shift!`);
    await loadDashboard({ force: true });
  } catch (err) {
    if (err.message && (err.message.includes('Network error') || err.message.includes('Failed to fetch'))) {
      queueCurrentClockIn();
      alert(`✅ Offline Shift Start Saved!\n\nTime: ${tappedDisplay}\nGPS captured (±${accuracy}m) at your current position.\nIt will automatically sync when your connection returns.`);
    } else {
      alert('Start shift error: ' + err.message);
      setShiftButtonsState({ canStart: true, canEnd: false, onStart: () => handleClockIn(shiftId) });
    }
  }
}

async function handleClockOut() {
  setShiftButtonsState({ canStart: false, canEnd: false, endText: '⏳ Ending shift...' });
  const tappedAt = new Date();
  const tappedAtIso = toKenyaISOString(tappedAt);
  const tappedDisplay = formatKenyaTimeLabel(tappedAt);

  const readOptionalGps = () => new Promise((resolve) => {
    const fallbackOutFix = () => {
      const cached = (latestWatchGps && (Date.now() - latestWatchGps.capturedAtMs) <= 300000)
        ? latestWatchGps
        : getLastKnownGpsFix(14 * 3600 * 1000);
      return cached ? { latitude: cached.latitude, longitude: cached.longitude, accuracy: cached.accuracy } : null;
    };
    if (!navigator.geolocation) return resolve(fallbackOutFix());
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const outFix = {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy || 0),
        };
        saveLastKnownGpsFix({ ...outFix, capturedAtMs: Date.now() });
        resolve(outFix);
      },
      () => resolve(fallbackOutFix()),
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 }
    );
  });

  const gps = await readOptionalGps();
  if (gps) {
    triggerEventLocationCapture('SHIFT_CLOCK_OUT', {
      latitude: gps.latitude,
      longitude: gps.longitude,
      accuracy: gps.accuracy,
      recorded_at: tappedAtIso,
    });
  }
  const queueCurrentClockOut = () => {
    const actionId = `clk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    enqueueOfflineClockAction({
      id: actionId,
      action: 'clock_out',
      shift_id: currentShiftId || null,
      latitude: gps ? gps.latitude : null,
      longitude: gps ? gps.longitude : null,
      accuracy: gps ? gps.accuracy : null,
      captured_at_iso: tappedAtIso,
      captured_display: tappedDisplay,
    });
    if (typeof locationService !== 'undefined' && typeof locationService.enqueueNativeClockAction === 'function') {
      locationService.enqueueNativeClockAction({
        actionUuid: actionId,
        action: 'clock_out',
        shiftId: currentShiftId || null,
        latitude: gps ? gps.latitude : null,
        longitude: gps ? gps.longitude : null,
        accuracy: gps ? gps.accuracy : null,
        recordedAt: tappedAtIso,
      }).catch(() => {});
    }
    updateCachedClockedInState(false);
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
      setShiftButtonsState({ canStart: false, canEnd: true, onEnd: handleClockOut });
      alert(data.detail || 'End shift failed');
      return;
    }
    dashboardFetchEpoch += 1;
    lastServerClockedInState = false;
    stopLocationTrackingLoop();
    applyClockActionButtonState(false);
    alert(`✅ Shift ended successfully! (Hours: ${data.regular_hours} hrs, OT: ${data.overtime_hours} hrs)`);
    await loadDashboard({ force: true });
  } catch (err) {
    if (err.message && (err.message.includes('Network error') || err.message.includes('Failed to fetch'))) {
      queueCurrentClockOut();
      alert(`✅ Offline End Shift Saved!\n\nTime: ${tappedDisplay}\nIt will automatically sync once internet connection returns.`);
    } else {
      setShiftButtonsState({ canStart: false, canEnd: true, onEnd: handleClockOut });
      alert('End shift error: ' + err.message);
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
