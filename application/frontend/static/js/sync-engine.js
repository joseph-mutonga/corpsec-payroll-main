/**
 * Offline Location Sync Engine
 *
 * Reads buffered unsynced records from GuardTrackingDB (IndexedDB via Dexie),
 * compresses batches (max 100/request, gzip via CompressionStream when available),
 * POSTs to /api/locations/batch with idempotent clientUuid per record,
 * marks synced ONLY on 2xx, enforces exponential backoff, skips >5-attempt records,
 * and surfaces permanently failing records to /api/locations/failed-sync for Admin visibility.
 */
(function (rootScope) {
  'use strict';

  var SYNC_BATCH_ENDPOINT = '/api/locations/batch';
  var FAILED_SYNC_ENDPOINT = '/api/locations/failed-sync';

  function resolveEndpointUrl(path) {
    if (rootScope.nativeConfig && typeof rootScope.nativeConfig.resolveApiUrl === 'function') {
      return rootScope.nativeConfig.resolveApiUrl(path);
    }
    return path;
  }
  var SYNC_TAG = 'sync-locations';
  var MAX_BATCH_SIZE = 100;
  var MAX_RETRY_ATTEMPTS = 5;
  var syncInFlight = null;
  var authPausedToken = null;

  function computeBackoffDelayMs(syncAttempts, baseMs) {
    var attempts = Number(syncAttempts || 0);
    if (attempts <= 0) return 0;
    var base = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : 1000;
    return Math.min(300000, Math.pow(2, Math.min(attempts, 9)) * base);
  }

  function isEligibleForRetry(record, nowMs, bypassBackoff) {
    if (!record || record.synced === true) return false;
    var attempts = Number(record.syncAttempts || 0);
    if (bypassBackoff || attempts === 0 || !record.lastAttemptAt) return true;
    var backoffMs = computeBackoffDelayMs(attempts);
    return (nowMs - Number(record.lastAttemptAt)) >= backoffMs;
  }

  async function compressBytesGzip(bytes, contentType) {
    try {
      if (typeof CompressionStream === 'function' && typeof Blob !== 'undefined') {
        var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
        var buf = await new Response(stream).arrayBuffer();
        return {
          body: new Uint8Array(buf),
          compressed: true,
          headers: {
            'Content-Type': contentType,
            'Content-Encoding': 'gzip',
          },
        };
      }
    } catch (e) {}
    return {
      body: bytes,
      compressed: false,
      headers: {
        'Content-Type': contentType,
      },
    };
  }

  async function compressLocationBatchPayload(batch) {
    var codec = (typeof trajectoryCodec !== 'undefined' && trajectoryCodec) || null;
    if (codec && typeof codec.compressTrajectoryWithStationary === 'function') {
      var simplified = codec.compressTrajectoryWithStationary(batch, 10);
      var coveredIdSet = new Set();
      simplified.forEach(function (item) {
        if (Array.isArray(item.coveredIds)) {
          item.coveredIds.forEach(function (cid) { coveredIdSet.add(cid); });
        }
      });
      if (coveredIdSet.size === 0) {
        batch.forEach(function (b) { if (b && b.id !== undefined) coveredIdSet.add(b.id); });
      }
      var deltaObj = codec.deltaEncodeRecords(simplified);
      var msgpackBytes = codec.encodeMsgPack(deltaObj);
      var encodedRes = await compressBytesGzip(msgpackBytes, 'application/msgpack');
      encodedRes.coveredIds = Array.from(coveredIdSet);
      encodedRes.simplifiedCount = simplified.length;
      encodedRes.msgpackBytes = msgpackBytes.length;
      return encodedRes;
    }

    var jsonWire = {
      locations: batch.map(function (rec) {
        return {
          clientUuid: rec.clientUuid || ('loc_' + rec.id),
          lat: rec.lat,
          lng: rec.lng,
          accuracy: rec.accuracy,
          speed: rec.speed,
          heading: rec.heading,
          batteryLevel: rec.batteryLevel,
          capturedAt: rec.capturedAt,
          offline_queued: true,
          source: rec.source || 'AUTO_30MIN',
        };
      }),
    };
    var fallbackRes = await compressBytesGzip(JSON.stringify(jsonWire), 'application/json');
    fallbackRes.coveredIds = batch.map(function (b) { return b.id; });
    fallbackRes.simplifiedCount = batch.length;
    return fallbackRes;
  }

  async function compressJsonPayload(payloadObj) {
    return compressBytesGzip(JSON.stringify(payloadObj), 'application/json');
  }

  function resolveAuthToken(explicitToken) {
    if (explicitToken) return explicitToken;
    try {
      if (typeof getToken === 'function') {
        var tok = getToken();
        if (tok) return tok;
      }
    } catch (e) {}
    try {
      if (typeof sessionStorage !== 'undefined') {
        var sTok = sessionStorage.getItem('guard_auth_token');
        if (sTok) return sTok;
      }
      if (typeof localStorage !== 'undefined') {
        var lTok = localStorage.getItem('guard_auth_token');
        if (lTok) return lTok;
      }
    } catch (e) {}
    return null;
  }

  async function resolveAuthTokenAsync(explicitToken) {
    var syncTok = resolveAuthToken(explicitToken);
    if (syncTok) return syncTok;
    try {
      if (typeof idbReadMeta === 'function') {
        var meta = await idbReadMeta('auth');
        if (meta && meta.token) return meta.token;
      } else if (typeof idbGetMeta === 'function') {
        var swMeta = await idbGetMeta('auth');
        if (swMeta && swMeta.token) return swMeta.token;
      }
    } catch (e) {}
    return null;
  }

  async function reportExceededFailedSyncs(token, guardId) {
    if (!token || typeof getFailedSyncLocations !== 'function') return 0;
    try {
      var failedRows = await getFailedSyncLocations(guardId);
      var unreported = failedRows.filter(function (r) { return r && !r.failedReported; });
      if (!unreported.length) return 0;

      var res = await fetch(resolveEndpointUrl(FAILED_SYNC_ENDPOINT), {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          failed_records: unreported.map(function (r) {
            return {
              clientUuid: r.clientUuid || r.id,
              lat: r.lat,
              lng: r.lng,
              accuracy: r.accuracy,
              capturedAt: r.capturedAt,
              syncAttempts: r.syncAttempts,
              lastError: r.lastError || 'Exceeded 5 failed sync attempts',
              source: r.source || 'AUTO_30MIN',
            };
          }),
        }),
      });
      if (res && res.ok && typeof markFailedSyncReported === 'function') {
        await markFailedSyncReported(unreported.map(function (r) { return r.id; }));
        return unreported.length;
      }
    } catch (e) {}
    return 0;
  }

  async function registerBackgroundLocationSync() {
    if (rootScope.nativeConfig && typeof rootScope.nativeConfig.isNative === 'function' && rootScope.nativeConfig.isNative()) {
      return { registered: false, fallback: 'native_shell' };
    }
    try {
      if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
        return { registered: false, fallback: 'online_event' };
      }
      var reg = await navigator.serviceWorker.ready;
      if (reg && reg.sync && typeof reg.sync.register === 'function') {
        await reg.sync.register(SYNC_TAG);
        return { registered: true, tag: SYNC_TAG };
      }
    } catch (e) {}
    return { registered: false, fallback: 'online_event' };
  }

  /**
   * Read pending IndexedDB records, batch (<=100), compress payload, POST to /api/locations/batch
   * with idempotent clientUuid, markSynced only on 2xx, and incrementSyncAttempt on failure.
   */
  async function syncPending(options) {
    var opts = options || {};
    if (syncInFlight) return syncInFlight;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { ok: false, offline: true, synced: 0, failed: 0, skippedFailed: 0 };
    }

    syncInFlight = (async function () {
      var token = await resolveAuthTokenAsync(opts.token);
      if (!token) {
        return { ok: false, unauthenticated: true, pausedAuth: true, synced: 0, failed: 0, skippedFailed: 0 };
      }
      if (authPausedToken && authPausedToken === token && !opts.manual) {
        var pausedPending = typeof getPendingLocations === 'function' ? await getPendingLocations(opts.guardId) : [];
        return {
          ok: false,
          unauthenticated: true,
          pausedAuth: true,
          synced: 0,
          failed: 0,
          skippedFailed: pausedPending.filter(function (r) { return Number(r.syncAttempts || 0) > MAX_RETRY_ATTEMPTS; }).length,
          remainingPending: pausedPending.length,
          error: 'Session expired (HTTP 401). Waiting for re-login.',
        };
      }
      if (authPausedToken && authPausedToken !== token) {
        authPausedToken = null;
      }
      if (typeof getPendingLocations !== 'function') {
        return { ok: false, error: 'GuardTrackingDB unavailable', synced: 0, failed: 0, skippedFailed: 0 };
      }

      var guardId = opts.guardId !== undefined ? opts.guardId : null;
      var nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
      var bypassBackoff = Boolean(opts.manual || opts.force);

      var allUnsynced = await getPendingLocations(guardId);
      var permanentlyFailed = allUnsynced.filter(function (r) {
        return Number(r.syncAttempts || 0) > MAX_RETRY_ATTEMPTS;
      });
      if (permanentlyFailed.length > 0) {
        await reportExceededFailedSyncs(token, guardId);
      }
      var uploadable = allUnsynced.filter(function (r) {
        return r.lat !== null && r.lat !== undefined && r.lng !== null && r.lng !== undefined
          && isEligibleForRetry(r, nowMs, bypassBackoff);
      });

      var totalSynced = 0;
      var totalFailed = 0;
      var lastError = null;
      var syncedIdsAll = [];
      var outOfSiteCount = 0;
      var pausedAuth = false;

      for (var i = 0; i < uploadable.length; i += MAX_BATCH_SIZE) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) break;

        var batch = uploadable.slice(i, i + MAX_BATCH_SIZE);
        var encoded = null;
        try {
          encoded = await compressLocationBatchPayload(batch);
          var reqHeaders = Object.assign({ 'Authorization': 'Bearer ' + token }, encoded.headers);
          var res = await fetch(resolveEndpointUrl(SYNC_BATCH_ENDPOINT), {
            method: 'POST',
            headers: reqHeaders,
            body: encoded.body,
          });

          if (res && res.status >= 200 && res.status < 300) {
            authPausedToken = null;
            var data = await res.json().catch(function () { return {}; });
            var confirmedUuids = Array.isArray(data.synced_uuids) ? new Set(data.synced_uuids.map(String)) : null;
            var batchIds;
            if (confirmedUuids && confirmedUuids.size > 0) {
              // Only mark records confirmed persisted/deduplicated by main system DB
              var idByUuid = {};
              batch.forEach(function (b) {
                var u = String(b.clientUuid || ('loc_' + b.id));
                idByUuid[u] = b.id;
              });
              batchIds = Array.from(confirmedUuids).map(function (u) { return idByUuid[u]; }).filter(function (v) { return v !== undefined; });
              if (batchIds.length === 0 && Array.isArray(encoded.coveredIds) && encoded.coveredIds.length > 0 && Number(data.saved || 0) + Number(data.duplicates_skipped || 0) >= encoded.simplifiedCount) {
                batchIds = encoded.coveredIds;
              }
            } else if (data && data.status === 'ok' && (Number(data.saved || 0) + Number(data.duplicates_skipped || 0)) > 0) {
              batchIds = Array.isArray(encoded.coveredIds) && encoded.coveredIds.length > 0
                ? encoded.coveredIds
                : batch.map(function (b) { return b.id; });
            } else {
              batchIds = (Array.isArray(encoded.coveredIds) && encoded.coveredIds.length > 0 && !data.status)
                ? encoded.coveredIds
                : (data.status === 'ok' ? batch.map(function (b) { return b.id; }) : []);
            }
            if (batchIds.length > 0 && typeof markSynced === 'function') {
              await markSynced(batchIds);
            }
            totalSynced += batchIds.length;
            outOfSiteCount += Number(data.out_of_site_count || 0);
            syncedIdsAll = syncedIdsAll.concat(batchIds);
            continue;
          }

          if (res && res.status === 401) {
            pausedAuth = true;
            authPausedToken = token;
            lastError = 'Session expired (HTTP 401). Please sign in again to resume sync.';
            break;
          }

          var errDetail = 'HTTP ' + (res ? res.status : 'error');
          try {
            if (res) {
              var errJson = await res.json();
              if (errJson && errJson.detail) errDetail = String(errJson.detail);
            }
          } catch (e) {}
          lastError = errDetail;

          if (typeof incrementSyncAttempt === 'function') {
            await Promise.all(batch.map(function (b) { return incrementSyncAttempt(b.id, errDetail); }));
          }
          if (rootScope.guardErrorReporter && typeof rootScope.guardErrorReporter.reportError === 'function') {
            rootScope.guardErrorReporter.reportError('sync_failure', {
              severity: 'ERROR',
              message: 'Location batch sync rejected: ' + errDetail,
              guardId: guardId,
              token: token,
              context: { httpStatus: res ? res.status : null, batchSize: batch.length, endpoint: SYNC_BATCH_ENDPOINT },
            });
          }
          totalFailed += batch.length;
          break;
        } catch (err) {
          lastError = (err && err.message) ? err.message : 'Network error';
          if (typeof incrementSyncAttempt === 'function') {
            await Promise.all(batch.map(function (b) { return incrementSyncAttempt(b.id, lastError); }));
          }
          if (rootScope.guardErrorReporter && typeof rootScope.guardErrorReporter.reportError === 'function') {
            rootScope.guardErrorReporter.reportError('sync_failure', {
              severity: 'ERROR',
              message: 'Location batch sync network error: ' + lastError,
              stack: err && err.stack ? err.stack : null,
              guardId: guardId,
              token: token,
              context: { batchSize: batch.length, endpoint: SYNC_BATCH_ENDPOINT },
            });
          }
          totalFailed += batch.length;
          break;
        }
      }

      if (!pausedAuth && (permanentlyFailed.length > 0 || totalFailed > 0)) {
        await reportExceededFailedSyncs(token, guardId);
      }

      var remainingPending = await getPendingLocations(guardId);
      var remainingSkipped = 0;
      var remainingActive = remainingPending.length;

      try {
        var nativeSync = (rootScope.Capacitor && rootScope.Capacitor.Plugins && rootScope.Capacitor.Plugins.NativeSync)
          ? rootScope.Capacitor.Plugins.NativeSync
          : null;
        if (nativeSync && typeof nativeSync.flushNow === 'function') {
          nativeSync.flushNow().catch(function () {});
        }
      } catch (e) {}

      if (!pausedAuth && (totalFailed > 0 || permanentlyFailed.length > 0)) {
        await registerBackgroundLocationSync();
      }

      if (!pausedAuth && totalFailed === 0 && typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem('guard_last_sync_iso_v1', new Date().toISOString());
        } catch (e) {}
      }

      return {
        ok: !pausedAuth && totalFailed === 0,
        unauthenticated: pausedAuth,
        pausedAuth: pausedAuth,
        synced: totalSynced,
        syncedIds: syncedIdsAll,
        failed: totalFailed,
        skippedFailed: remainingSkipped,
        remainingPending: remainingActive,
        outOfSiteCount: outOfSiteCount,
        error: lastError,
      };
    })().finally(function () {
      syncInFlight = null;
    });

    return syncInFlight;
  }

  rootScope.syncEngine = {
    SYNC_BATCH_ENDPOINT: SYNC_BATCH_ENDPOINT,
    FAILED_SYNC_ENDPOINT: FAILED_SYNC_ENDPOINT,
    SYNC_TAG: SYNC_TAG,
    MAX_BATCH_SIZE: MAX_BATCH_SIZE,
    MAX_RETRY_ATTEMPTS: MAX_RETRY_ATTEMPTS,
    syncPending: syncPending,
    resetAuthPause: function () { authPausedToken = null; },
    isAuthPaused: function () { return Boolean(authPausedToken); },
    registerBackgroundLocationSync: registerBackgroundLocationSync,
    computeBackoffDelayMs: computeBackoffDelayMs,
    isEligibleForRetry: isEligibleForRetry,
    compressJsonPayload: compressJsonPayload,
    compressLocationBatchPayload: compressLocationBatchPayload,
    reportExceededFailedSyncs: reportExceededFailedSyncs,
  };
})(typeof window !== 'undefined' ? window : self);
