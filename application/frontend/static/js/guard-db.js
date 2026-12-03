/**
 * Offline-First Guard Location Storage Layer (Dexie.js over IndexedDB)
 *
 * Provides GuardTrackingDB with a `locations` table, local-first writes via
 * saveLocation(), sync queue helpers (getPendingLocations, markSynced,
 * incrementSyncAttempt), 7-day synced retention & 500-pending cap enforcement,
 * and automatic in-memory fallback + user warning banner when IndexedDB is
 * unavailable (e.g., private browsing).
 */
(function (rootScope) {
  'use strict';

  var DB_NAME = 'GuardTrackingDB';
  var MAX_PENDING_LOCATIONS = 500;
  var MAX_CAPTURE_ERRORS = 200;
  var SYNCED_RETENTION_MS = 3 * 24 * 60 * 60 * 1000; // Purge verified synced records after 3 days
  var DEFAULT_WARNING_MSG =
    'Private browsing or restricted storage detected: GPS tracking is running in temporary memory and unsynced fixes will be lost if you close this tab.';

  var usingMemoryFallback = false;
  var storageWarningMessage = null;
  var memoryLocations = [];
  var memoryNextId = 1;
  var memoryCaptureErrors = [];
  var memoryNextErrorId = 1;
  var initPromise = null;
  var GuardTrackingDB = null;

  function toNumberOrNull(val) {
    if (val === null || val === undefined || val === '') return null;
    var num = Number(val);
    return Number.isFinite(num) ? num : null;
  }

  function parseTimestampMs(val) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (!val) return NaN;
    var ms = Date.parse(String(val));
    return Number.isFinite(ms) ? ms : NaN;
  }

  function defaultDeviceTimestamp() {
    try {
      var parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Nairobi',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).formatToParts(new Date());
      var map = {};
      parts.forEach(function (p) {
        map[p.type] = p.value;
      });
      var hh = map.hour === '24' ? '00' : map.hour;
      return map.year + '-' + map.month + '-' + map.day + 'T' + hh + ':' + map.minute + ':' + map.second + '+03:00';
    } catch (e) {
      return new Date().toISOString();
    }
  }

  async function readDeviceBatteryLevel() {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function') {
        var battery = await Promise.race([
          navigator.getBattery(),
          new Promise(function (resolve) {
            setTimeout(function () { resolve(null); }, 400);
          }),
        ]);
        if (battery && typeof battery.level === 'number' && Number.isFinite(battery.level)) {
          return Math.round(battery.level * 100);
        }
      }
    } catch (e) {}
    return null;
  }

  function showIndexedDbWarningBanner(message) {
    var msg = message || storageWarningMessage || DEFAULT_WARNING_MSG;
    storageWarningMessage = msg;
    if (typeof document === 'undefined') return;
    var applyBanner = function () {
      var banner = document.getElementById('portal-idb-warning-banner');
      if (banner) {
        banner.textContent = '⚠️ ' + msg;
        banner.hidden = false;
        banner.style.display = 'block';
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', applyBanner, { once: true });
    } else {
      applyBanner();
    }
  }

  function activateMemoryFallback(reasonErr) {
    if (!usingMemoryFallback) {
      console.warn('[GuardTrackingDB] IndexedDB unavailable; switching to in-memory fallback:', reasonErr);
    }
    usingMemoryFallback = true;
    showIndexedDbWarningBanner(DEFAULT_WARNING_MSG);
  }

  function buildDexieInstance() {
    if (typeof Dexie === 'undefined' || typeof indexedDB === 'undefined') {
      return null;
    }
    var db = new Dexie(DB_NAME);
    db.version(1).stores({
      // Schema properties: auto-incrementing id + queryable indexes; synced stored as boolean on every record
      locations: '++id, guardId, capturedAt, createdAt, syncAttempts',
    });
    db.version(2).stores({
      locations: '++id, guardId, capturedAt, createdAt, syncAttempts',
      captureErrors: '++id, guardId, reason, code, stage, capturedAt, createdAt',
    });
    db.version(3).stores({
      locations: '++id, clientUuid, guardId, capturedAt, createdAt, syncAttempts',
      captureErrors: '++id, guardId, reason, code, stage, capturedAt, createdAt',
    });
    return db;
  }

  function generateLocationUuid() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  async function ensureDbReady() {
    if (usingMemoryFallback) return false;
    if (initPromise) return initPromise;

    initPromise = (async function () {
      try {
        if (typeof indexedDB === 'undefined' || typeof Dexie === 'undefined') {
          activateMemoryFallback(new Error('IndexedDB or Dexie unavailable'));
          return false;
        }
        if (!GuardTrackingDB) {
          GuardTrackingDB = buildDexieInstance();
        }
        if (!GuardTrackingDB) {
          activateMemoryFallback(new Error('Failed to construct GuardTrackingDB'));
          return false;
        }
        await GuardTrackingDB.open();
        // Verify transaction execution (catches browsers where IDB opens then rejects in Private Mode)
        await GuardTrackingDB.locations.count();
        return true;
      } catch (err) {
        activateMemoryFallback(err);
        return false;
      }
    })();

    return initPromise;
  }

  async function purgeExpiredSyncedLocations(retentionMs) {
    var maxAgeMs = Number.isFinite(retentionMs) ? retentionMs : SYNCED_RETENTION_MS;
    var cutoffMs = Date.now() - maxAgeMs;

    if (usingMemoryFallback || !(await ensureDbReady())) {
      var beforeLen = memoryLocations.length;
      memoryLocations = memoryLocations.filter(function (row) {
        if (row.synced !== true) return true;
        var ts = parseTimestampMs(row.createdAt || row.capturedAt);
        return !Number.isFinite(ts) || ts >= cutoffMs;
      });
      return beforeLen - memoryLocations.length;
    }

    try {
      var syncedRows = await GuardTrackingDB.locations
        .filter(function (row) { return row.synced === true; })
        .toArray();
      var expiredIds = syncedRows
        .filter(function (row) {
          var ts = parseTimestampMs(row.createdAt || row.capturedAt);
          return Number.isFinite(ts) && ts < cutoffMs;
        })
        .map(function (row) { return row.id; });
      if (expiredIds.length > 0) {
        await GuardTrackingDB.locations.bulkDelete(expiredIds);
      }
      return expiredIds.length;
    } catch (err) {
      activateMemoryFallback(err);
      return 0;
    }
  }

  async function enforcePendingQueueCap(maxPending) {
    var cap = Number.isFinite(maxPending) ? maxPending : MAX_PENDING_LOCATIONS;

    if (usingMemoryFallback || !(await ensureDbReady())) {
      var pendingMem = memoryLocations
        .filter(function (row) { return row.synced !== true; })
        .sort(function (a, b) { return (a.id || 0) - (b.id || 0); });
      if (pendingMem.length > cap) {
        var overflowMem = pendingMem.length - cap;
        var dropIdsMem = new Set(
          pendingMem.slice(0, overflowMem).map(function (r) { return r.id; })
        );
        memoryLocations = memoryLocations.filter(function (r) { return !dropIdsMem.has(r.id); });
        console.warn('[GuardTrackingDB] Pending queue exceeded ' + cap + ' records; dropped ' + overflowMem + ' oldest record(s).');
        return overflowMem;
      }
      return 0;
    }

    try {
      var pending = await GuardTrackingDB.locations
        .filter(function (row) { return row.synced !== true; })
        .sortBy('id');
      if (pending.length > cap) {
        var overflow = pending.length - cap;
        var dropIds = pending.slice(0, overflow).map(function (r) { return r.id; });
        await GuardTrackingDB.locations.bulkDelete(dropIds);
        console.warn('[GuardTrackingDB] Pending queue exceeded ' + cap + ' records; dropped ' + overflow + ' oldest record(s).');
        return overflow;
      }
      return 0;
    } catch (err) {
      activateMemoryFallback(err);
      return 0;
    }
  }

  /**
   * Persist a GPS fix locally FIRST before any network attempt.
   * Always resolves cleanly (never rejects), falling back to memory in private mode.
   */
  async function saveLocation(locationData) {
    var data = locationData || {};
    var battery = data.batteryLevel !== undefined && data.batteryLevel !== null
      ? toNumberOrNull(data.batteryLevel)
      : await readDeviceBatteryLevel();

    var record = {
      clientUuid: String(data.clientUuid || data.client_uuid || generateLocationUuid()),
      guardId: data.guardId !== undefined ? data.guardId : null,
      lat: toNumberOrNull(data.lat !== undefined ? data.lat : data.latitude),
      lng: toNumberOrNull(data.lng !== undefined ? data.lng : data.longitude),
      accuracy: toNumberOrNull(data.accuracy),
      speed: toNumberOrNull(data.speed),
      heading: toNumberOrNull(data.heading),
      batteryLevel: battery,
      capturedAt: String(data.capturedAt || data.recorded_at || defaultDeviceTimestamp()),
      eventType: data.eventType ? String(data.eventType) : null,
      synced: data.synced === true,
      syncAttempts: 0,
      lastAttemptAt: null,
      lastError: null,
      failedReported: false,
      createdAt: String(data.createdAt || new Date().toISOString()),
      source: String(data.source || 'AUTO_30MIN'),
    };
    if (data.isGap) {
      record.isGap = true;
      if (data.gapStartAt) record.gapStartAt = String(data.gapStartAt);
      if (data.gapEndAt) record.gapEndAt = String(data.gapEndAt);
      if (data.gapDurationMinutes !== undefined && data.gapDurationMinutes !== null) {
        record.gapDurationMinutes = Number(data.gapDurationMinutes);
      }
      if (data.gapNote) record.gapNote = String(data.gapNote);
    }

    var writeToMemory = function () {
      var memRecord = Object.assign({ id: memoryNextId++ }, record);
      memoryLocations.push(memRecord);
      var pendingMem = memoryLocations
        .filter(function (row) { return row.synced !== true; })
        .sort(function (a, b) { return (a.id || 0) - (b.id || 0); });
      if (pendingMem.length > MAX_PENDING_LOCATIONS) {
        var dropCount = pendingMem.length - MAX_PENDING_LOCATIONS;
        var dropSet = new Set(pendingMem.slice(0, dropCount).map(function (r) { return r.id; }));
        memoryLocations = memoryLocations.filter(function (r) { return !dropSet.has(r.id); });
        console.warn('[GuardTrackingDB] Pending queue exceeded ' + MAX_PENDING_LOCATIONS + ' records; dropped ' + dropCount + ' oldest record(s).');
      }
      var cutoffMs = Date.now() - SYNCED_RETENTION_MS;
      memoryLocations = memoryLocations.filter(function (row) {
        if (row.synced !== true) return true;
        var ts = parseTimestampMs(row.createdAt || row.capturedAt);
        return !Number.isFinite(ts) || ts >= cutoffMs;
      });
      return { saved: true, id: memRecord.id, record: memRecord, storage: 'memory' };
    };

    var ready = await ensureDbReady();
    if (!ready || usingMemoryFallback) {
      return writeToMemory();
    }

    try {
      await enforcePendingQueueCap(MAX_PENDING_LOCATIONS - 1);
      var insertedId = await GuardTrackingDB.locations.add(record);
      var stored = Object.assign({ id: insertedId }, record);
      await purgeExpiredSyncedLocations(SYNCED_RETENTION_MS);
      return { saved: true, id: insertedId, record: stored, storage: 'indexeddb' };
    } catch (err) {
      activateMemoryFallback(err);
      return writeToMemory();
    }
  }

  /**
   * Return all unsynced (pending) location records sorted oldest-first.
   */
  async function getPendingLocations(guardId) {
    var ready = await ensureDbReady();
    if (!ready || usingMemoryFallback) {
      return memoryLocations
        .filter(function (row) {
          if (row.synced === true) return false;
          if (guardId !== undefined && guardId !== null && row.guardId !== guardId) return false;
          return true;
        })
        .sort(function (a, b) { return (a.id || 0) - (b.id || 0); })
        .map(function (row) { return Object.assign({}, row); });
    }

    try {
      var rows = await GuardTrackingDB.locations
        .filter(function (row) {
          if (row.synced === true) return false;
          if (guardId !== undefined && guardId !== null && row.guardId !== guardId) return false;
          return true;
        })
        .sortBy('id');
      return rows;
    } catch (err) {
      activateMemoryFallback(err);
      return memoryLocations
        .filter(function (row) {
          if (row.synced === true) return false;
          if (guardId !== undefined && guardId !== null && row.guardId !== guardId) return false;
          return true;
        })
        .sort(function (a, b) { return (a.id || 0) - (b.id || 0); });
    }
  }

  /**
   * Mark an array of server-verified location record IDs as synced=true and purge synced records older than 3 days.
   */
  async function markSynced(ids) {
    var idList = Array.isArray(ids) ? ids : (ids !== undefined && ids !== null ? [ids] : []);
    if (idList.length === 0) return 0;

    var idSet = new Set(idList);
    if (usingMemoryFallback || !(await ensureDbReady())) {
      var updatedMem = 0;
      memoryLocations.forEach(function (row) {
        if (idSet.has(row.id) && row.synced !== true) {
          row.synced = true;
          updatedMem += 1;
        }
      });
      await purgeExpiredSyncedLocations(SYNCED_RETENTION_MS);
      return updatedMem;
    }

    try {
      var updated = await GuardTrackingDB.locations
        .where('id')
        .anyOf(idList)
        .modify({ synced: true });
      await purgeExpiredSyncedLocations(SYNCED_RETENTION_MS);
      return updated;
    } catch (err) {
      activateMemoryFallback(err);
      return 0;
    }
  }

  /**
   * Increment syncAttempts counter and track lastAttemptAt / lastError on failure.
   */
  async function incrementSyncAttempt(id, lastError) {
    if (id === undefined || id === null) return 0;
    var attemptTs = Date.now();
    var errMsg = lastError ? String(lastError).slice(0, 300) : null;

    if (usingMemoryFallback || !(await ensureDbReady())) {
      var target = memoryLocations.find(function (row) { return row.id === id; });
      if (!target) return 0;
      target.syncAttempts = Number(target.syncAttempts || 0) + 1;
      target.lastAttemptAt = attemptTs;
      if (errMsg) target.lastError = errMsg;
      return target.syncAttempts;
    }

    try {
      var nextVal = 0;
      await GuardTrackingDB.locations
        .where('id')
        .equals(id)
        .modify(function (row) {
          row.syncAttempts = Number(row.syncAttempts || 0) + 1;
          row.lastAttemptAt = attemptTs;
          if (errMsg) row.lastError = errMsg;
          nextVal = row.syncAttempts;
        });
      return nextVal;
    } catch (err) {
      activateMemoryFallback(err);
      return 0;
    }
  }

  async function getFailedSyncLocations(guardId) {
    var ready = await ensureDbReady();
    if (!ready || usingMemoryFallback) {
      return memoryLocations
        .filter(function (row) {
          if (row.synced === true) return false;
          if (Number(row.syncAttempts || 0) <= 5) return false;
          if (guardId !== undefined && guardId !== null && row.guardId !== guardId) return false;
          return true;
        })
        .sort(function (a, b) { return (a.id || 0) - (b.id || 0); })
        .map(function (r) { return Object.assign({}, r); });
    }
    try {
      return await GuardTrackingDB.locations
        .filter(function (row) {
          if (row.synced === true) return false;
          if (Number(row.syncAttempts || 0) <= 5) return false;
          if (guardId !== undefined && guardId !== null && row.guardId !== guardId) return false;
          return true;
        })
        .sortBy('id');
    } catch (err) {
      activateMemoryFallback(err);
      return [];
    }
  }

  async function markFailedSyncReported(ids) {
    var idList = Array.isArray(ids) ? ids : (ids !== undefined && ids !== null ? [ids] : []);
    if (!idList.length) return 0;
    var idSet = new Set(idList);
    if (usingMemoryFallback || !(await ensureDbReady())) {
      var count = 0;
      memoryLocations.forEach(function (row) {
        if (idSet.has(row.id)) {
          row.failedReported = true;
          count += 1;
        }
      });
      return count;
    }
    try {
      return await GuardTrackingDB.locations.where('id').anyOf(idList).modify({ failedReported: true });
    } catch (err) {
      return 0;
    }
  }

  function normalizeCaptureErrorReason(errOrCode) {
    if (typeof errOrCode === 'string') {
      var low = errOrCode.toLowerCase();
      if (low.indexOf('permission') >= 0 || low.indexOf('denied') >= 0) return 'permission_denied';
      if (low.indexOf('timeout') >= 0) return 'timeout';
      if (low.indexOf('no_fix') >= 0 || low.indexOf('unavailable') >= 0) return 'no_fix';
      return errOrCode;
    }
    var code = errOrCode && typeof errOrCode.code === 'number' ? errOrCode.code : null;
    if (code === 1) return 'permission_denied';
    if (code === 3) return 'timeout';
    if (code === 2) return 'no_fix';
    return 'no_fix';
  }

  /**
   * Persist GPS capture errors (permission denied, timeout, no fix) into captureErrors table.
   */
  async function logCaptureError(errorData) {
    var d = errorData || {};
    var reason = normalizeCaptureErrorReason(d.reason || d);
    var entry = {
      guardId: d.guardId !== undefined ? d.guardId : null,
      reason: reason,
      code: d.code !== undefined && d.code !== null ? Number(d.code) : null,
      message: String(d.message || ''),
      stage: String(d.stage || 'capture'),
      capturedAt: String(d.capturedAt || defaultDeviceTimestamp()),
      createdAt: String(d.createdAt || new Date().toISOString()),
    };

    var writeMemErr = function () {
      var memErr = Object.assign({ id: memoryNextErrorId++ }, entry);
      memoryCaptureErrors.push(memErr);
      if (memoryCaptureErrors.length > MAX_CAPTURE_ERRORS) {
        memoryCaptureErrors = memoryCaptureErrors.slice(-MAX_CAPTURE_ERRORS);
      }
      return { logged: true, id: memErr.id, error: memErr, storage: 'memory' };
    };

    var ready = await ensureDbReady();
    if (!ready || usingMemoryFallback || !GuardTrackingDB || !GuardTrackingDB.captureErrors) {
      return writeMemErr();
    }

    try {
      var insertedId = await GuardTrackingDB.captureErrors.add(entry);
      if (rootScope.guardErrorReporter && typeof rootScope.guardErrorReporter.reportError === 'function') {
        rootScope.guardErrorReporter.reportError('capture_error', {
          severity: reason === 'permission_denied' ? 'WARN' : 'ERROR',
          message: 'GPS capture failure (' + reason + '): ' + (entry.message || reason),
          guardId: entry.guardId,
          context: { reason: reason, code: entry.code, stage: entry.stage, capturedAt: entry.capturedAt },
        });
      }
      var total = await GuardTrackingDB.captureErrors.count();
      if (total > MAX_CAPTURE_ERRORS) {
        var overflow = total - MAX_CAPTURE_ERRORS;
        var oldest = await GuardTrackingDB.captureErrors.orderBy('id').limit(overflow).toArray();
        if (oldest.length > 0) {
          await GuardTrackingDB.captureErrors.bulkDelete(oldest.map(function (r) { return r.id; }));
        }
      }
      return { logged: true, id: insertedId, error: Object.assign({ id: insertedId }, entry), storage: 'indexeddb' };
    } catch (err) {
      activateMemoryFallback(err);
      return writeMemErr();
    }
  }

  async function getCaptureErrors(guardId, limit) {
    var maxRows = Number.isFinite(limit) && limit > 0 ? limit : 50;
    var ready = await ensureDbReady();
    if (!ready || usingMemoryFallback || !GuardTrackingDB || !GuardTrackingDB.captureErrors) {
      return memoryCaptureErrors
        .filter(function (row) {
          return guardId === undefined || guardId === null || row.guardId === guardId;
        })
        .slice(-maxRows)
        .reverse()
        .map(function (r) { return Object.assign({}, r); });
    }
    try {
      var rows = await GuardTrackingDB.captureErrors
        .filter(function (row) {
          return guardId === undefined || guardId === null || row.guardId === guardId;
        })
        .sortBy('id');
      return rows.slice(-maxRows).reverse();
    } catch (err) {
      activateMemoryFallback(err);
      return memoryCaptureErrors.slice(-maxRows).reverse();
    }
  }

  function isLegacyLocationStorageKey(key) {
    if (!key) return false;
    var k = String(key);
    return (
      k.indexOf('guard_offline_location_queue_v1') === 0 ||
      k === 'guard_offline_locations' ||
      k === 'guard_location_queue' ||
      k === 'offline_locations' ||
      k === 'pending_locations'
    );
  }

  /**
   * One-time / idempotent migration path:
   * Scans legacy localStorage location queues on first load after deploy and imports
   * any unsynced coordinates into GuardTrackingDB.locations without duplicates.
   */
  async function migrateLocalStorageLocationsToIdb(defaultGuardId) {
    if (typeof localStorage === 'undefined') {
      return { migrated: 0, skippedDuplicates: 0, keysMigrated: [] };
    }
    var ready = await ensureDbReady();
    if (!ready || usingMemoryFallback) {
      return { migrated: 0, skippedDuplicates: 0, keysMigrated: [], deferred: true };
    }

    var keysToScan = [];
    try {
      for (var i = 0; i < localStorage.length; i += 1) {
        var key = localStorage.key(i);
        if (isLegacyLocationStorageKey(key)) keysToScan.push(key);
      }
    } catch (e) {
      return { migrated: 0, skippedDuplicates: 0, keysMigrated: [] };
    }
    if (!keysToScan.length) {
      return { migrated: 0, skippedDuplicates: 0, keysMigrated: [] };
    }

    var existingRows = [];
    try {
      existingRows = await GuardTrackingDB.locations.toArray();
    } catch (e) {
      existingRows = [];
    }
    var seenUuids = new Set(existingRows.map(function (r) { return String(r.clientUuid || ''); }).filter(Boolean));
    var seenTimestamps = new Set(existingRows.map(function (r) {
      return String(r.guardId || '') + '|' + String(r.capturedAt || '') + '|' + String(r.lat || '') + '|' + String(r.lng || '');
    }));

    var imported = 0;
    var skippedDuplicates = 0;
    var migratedKeys = [];

    for (var k = 0; k < keysToScan.length; k += 1) {
      var storageKey = keysToScan[k];
      var parsedList = [];
      try {
        var raw = localStorage.getItem(storageKey);
        var parsed = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) parsedList = parsed;
      } catch (e) {
        parsedList = [];
      }

      var keyGuardMatch = storageKey.match(/^guard_offline_location_queue_v1_(.+)$/);
      var fallbackGuardId = defaultGuardId !== undefined && defaultGuardId !== null
        ? defaultGuardId
        : (keyGuardMatch ? keyGuardMatch[1] : null);

      for (var j = 0; j < parsedList.length; j += 1) {
        var item = parsedList[j];
        if (!item || typeof item !== 'object') continue;
        var latVal = toNumberOrNull(item.lat !== undefined ? item.lat : item.latitude);
        var lngVal = toNumberOrNull(item.lng !== undefined ? item.lng : item.longitude);
        if (latVal === null || lngVal === null) continue;

        var cuuid = String(item.clientUuid || item.client_uuid || item.id || generateLocationUuid());
        var capAt = String(item.capturedAt || item.recorded_at || item.createdAt || defaultDeviceTimestamp());
        var gid = item.guardId !== undefined && item.guardId !== null ? item.guardId : fallbackGuardId;
        var tsSig = String(gid || '') + '|' + capAt + '|' + String(latVal) + '|' + String(lngVal);

        if (seenUuids.has(cuuid) || seenTimestamps.has(tsSig)) {
          skippedDuplicates += 1;
          continue;
        }
        seenUuids.add(cuuid);
        seenTimestamps.add(tsSig);

        await saveLocation({
          clientUuid: cuuid,
          guardId: gid,
          lat: latVal,
          lng: lngVal,
          accuracy: item.accuracy !== undefined ? item.accuracy : null,
          speed: item.speed !== undefined ? item.speed : null,
          heading: item.heading !== undefined ? item.heading : null,
          batteryLevel: item.batteryLevel !== undefined ? item.batteryLevel : null,
          capturedAt: capAt,
          createdAt: item.createdAt || new Date().toISOString(),
          source: item.source || 'MIGRATED_LOCALSTORAGE',
          eventType: item.eventType || item.event_type || null,
        });
        imported += 1;
      }

      try {
        localStorage.removeItem(storageKey);
        migratedKeys.push(storageKey);
      } catch (e) {}
    }

    try {
      localStorage.setItem('guard_idb_migration_v1', JSON.stringify({
        migratedAt: new Date().toISOString(),
        importedCount: imported,
        skippedDuplicates: skippedDuplicates,
        keysMigrated: migratedKeys,
      }));
    } catch (e) {}

    return { migrated: imported, skippedDuplicates: skippedDuplicates, keysMigrated: migratedKeys };
  }

  function getGuardTrackingStorageStatus() {
    return {
      mode: usingMemoryFallback ? 'memory' : 'indexeddb',
      available: !usingMemoryFallback,
      warning: storageWarningMessage,
      maxPendingCap: MAX_PENDING_LOCATIONS,
      syncedRetentionDays: 7,
    };
  }

  if (typeof indexedDB !== 'undefined' && typeof Dexie !== 'undefined') {
    GuardTrackingDB = buildDexieInstance();
  }

  rootScope.GuardTrackingDB = GuardTrackingDB || { name: DB_NAME, isFallback: true };
  rootScope.saveLocation = saveLocation;
  rootScope.getPendingLocations = getPendingLocations;
  rootScope.markSynced = markSynced;
  rootScope.incrementSyncAttempt = incrementSyncAttempt;
  rootScope.getFailedSyncLocations = getFailedSyncLocations;
  rootScope.markFailedSyncReported = markFailedSyncReported;
  rootScope.generateLocationUuid = generateLocationUuid;
  rootScope.logCaptureError = logCaptureError;
  rootScope.getCaptureErrors = getCaptureErrors;
  rootScope.normalizeCaptureErrorReason = normalizeCaptureErrorReason;
  rootScope.purgeExpiredSyncedLocations = purgeExpiredSyncedLocations;
  rootScope.enforcePendingQueueCap = enforcePendingQueueCap;
  rootScope.getGuardTrackingStorageStatus = getGuardTrackingStorageStatus;
  rootScope.showIndexedDbWarningBanner = showIndexedDbWarningBanner;
  rootScope.ensureGuardTrackingDbReady = ensureDbReady;
  rootScope.migrateLocalStorageLocationsToIdb = migrateLocalStorageLocationsToIdb;
  rootScope.__guardTrackingDbInternals = {
    resetForTests: function () {
      usingMemoryFallback = false;
      storageWarningMessage = null;
      memoryLocations = [];
      memoryNextId = 1;
      memoryCaptureErrors = [];
      memoryNextErrorId = 1;
      initPromise = null;
      if (typeof indexedDB !== 'undefined' && typeof Dexie !== 'undefined') {
        GuardTrackingDB = buildDexieInstance();
        rootScope.GuardTrackingDB = GuardTrackingDB;
      }
    },
    forceMemoryFallback: function (reason) {
      activateMemoryFallback(reason || new Error('Forced memory fallback'));
    },
    getMemoryRecords: function () {
      return memoryLocations.map(function (r) { return Object.assign({}, r); });
    },
    getMemoryErrors: function () {
      return memoryCaptureErrors.map(function (r) { return Object.assign({}, r); });
    },
  };
})(typeof window !== 'undefined' ? window : self);
