/**
 * Lightweight Guard PWA Client Error Reporter
 *
 * Captures sync failures, GPS capture errors, unhandled JS exceptions, and
 * unhandled promise rejections alongside device/browser diagnostics.
 * Buffers events in localStorage when offline and flushes automatically on reconnect.
 */
(function (rootScope) {
  'use strict';

  var CLIENT_ERRORS_ENDPOINT = '/api/locations/client-errors';
  var QUEUE_STORAGE_KEY = 'guard_pending_client_errors_v1';
  var MAX_QUEUED_ERRORS = 50;
  var globalHandlersInstalled = false;
  var flushInFlight = null;

  function collectDeviceBrowserInfo() {
    var nav = typeof navigator !== 'undefined' ? navigator : {};
    var scr = typeof screen !== 'undefined' ? screen : {};
    var conn = nav.connection || nav.mozConnection || nav.webkitConnection || null;
    var standalone = false;
    try {
      standalone = Boolean(
        (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
        nav.standalone === true
      );
    } catch (e) {}

    var appVersion = null;
    try {
      var scripts = typeof document !== 'undefined' ? document.querySelectorAll('script[src*="portal.js"]') : [];
      if (scripts && scripts.length > 0) {
        var src = scripts[0].getAttribute('src') || '';
        var m = src.match(/v=([^&]+)/);
        if (m) appVersion = m[1];
      }
    } catch (e) {}

    var nativeMeta = {};
    try {
      if (rootScope.__corpsecNativeDeviceInfo && typeof rootScope.__corpsecNativeDeviceInfo === 'object') {
        nativeMeta = rootScope.__corpsecNativeDeviceInfo;
      } else if (typeof localStorage !== 'undefined') {
        var rawNat = localStorage.getItem('guard_native_device_info_v1');
        if (rawNat) nativeMeta = JSON.parse(rawNat) || {};
      }
    } catch (e) {}

    return {
      userAgent: nav.userAgent || null,
      platform: nav.platform || null,
      language: nav.language || null,
      onLine: typeof nav.onLine === 'boolean' ? nav.onLine : null,
      standalone: standalone,
      nativePlatform: Boolean(rootScope.Capacitor && typeof rootScope.Capacitor.isNativePlatform === 'function' && rootScope.Capacitor.isNativePlatform()),
      deviceModel: nativeMeta.model || null,
      manufacturer: nativeMeta.manufacturer || null,
      androidSdk: nativeMeta.androidSdk || nativeMeta.sdkInt || null,
      androidRelease: nativeMeta.androidRelease || null,
      hardwareConcurrency: nav.hardwareConcurrency || null,
      deviceMemory: nav.deviceMemory || null,
      screen: scr.width && scr.height ? (scr.width + 'x' + scr.height) : null,
      connection: conn ? {
        effectiveType: conn.effectiveType || null,
        downlink: conn.downlink !== undefined ? conn.downlink : null,
        rtt: conn.rtt !== undefined ? conn.rtt : null,
      } : null,
      swControlled: Boolean(nav.serviceWorker && nav.serviceWorker.controller),
      appVersion: appVersion,
    };
  }

  function readQueuedErrors() {
    if (typeof localStorage === 'undefined') return [];
    try {
      var raw = localStorage.getItem(QUEUE_STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function writeQueuedErrors(events) {
    if (typeof localStorage === 'undefined') return;
    try {
      var trimmed = Array.isArray(events) ? events.slice(-MAX_QUEUED_ERRORS) : [];
      if (trimmed.length === 0) localStorage.removeItem(QUEUE_STORAGE_KEY);
      else localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(trimmed));
    } catch (e) {}
  }

  function resolveAuthToken(explicitToken) {
    if (explicitToken) return explicitToken;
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

  function resolveGuardId(explicitGuardId) {
    if (explicitGuardId !== undefined && explicitGuardId !== null) return explicitGuardId;
    try {
      var rawUser = (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('guard_user')) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('guard_user'));
      if (rawUser) {
        var u = JSON.parse(rawUser);
        if (u && (u.guard_id || u.user_id)) return u.guard_id || u.user_id;
      }
    } catch (e) {}
    return null;
  }

  function resolveTelemetryEndpoint() {
    if (rootScope.nativeConfig && typeof rootScope.nativeConfig.resolveApiUrl === 'function') {
      return rootScope.nativeConfig.resolveApiUrl(CLIENT_ERRORS_ENDPOINT);
    }
    return CLIENT_ERRORS_ENDPOINT;
  }

  async function postTelemetryBatch(events, token) {
    if (typeof fetch !== 'function' || !events || events.length === 0) return false;
    var headers = { 'Content-Type': 'application/json' };
    var tok = resolveAuthToken(token);
    if (tok) headers['Authorization'] = 'Bearer ' + tok;
    try {
      var res = await fetch(resolveTelemetryEndpoint(), {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({ events: events }),
      });
      return Boolean(res && res.ok);
    } catch (e) {
      return false;
    }
  }

  async function flushQueue(token) {
    if (flushInFlight) return flushInFlight;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { flushed: 0, remaining: readQueuedErrors().length };
    }
    var queued = readQueuedErrors();
    if (!queued.length) return { flushed: 0, remaining: 0 };

    flushInFlight = (async function () {
      var ok = await postTelemetryBatch(queued, token);
      if (ok) {
        writeQueuedErrors([]);
        return { flushed: queued.length, remaining: 0 };
      }
      return { flushed: 0, remaining: queued.length };
    })().finally(function () {
      flushInFlight = null;
    });
    return flushInFlight;
  }

  async function reportError(errorType, details) {
    var d = details || {};
    var eventPayload = {
      errorType: String(errorType || 'client_error'),
      severity: String(d.severity || 'ERROR').toUpperCase(),
      message: String(d.message || (d.error && d.error.message) || 'Unknown client error'),
      stack: d.stack ? String(d.stack) : (d.error && d.error.stack ? String(d.error.stack) : null),
      guardId: resolveGuardId(d.guardId),
      context: d.context || null,
      deviceInfo: collectDeviceBrowserInfo(),
      pageUrl: typeof location !== 'undefined' ? location.href : null,
      occurredAt: d.occurredAt || new Date().toISOString(),
    };

    var queued = readQueuedErrors();
    queued.push(eventPayload);
    writeQueuedErrors(queued);

    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      await flushQueue(d.token);
    }
    return eventPayload;
  }

  function installGlobalHandlers() {
    if (globalHandlersInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    globalHandlersInstalled = true;

    window.addEventListener('error', function (evt) {
      try {
        var msg = (evt && evt.message) || 'Unhandled script error';
        var stack = evt && evt.error && evt.error.stack ? evt.error.stack : null;
        reportError('unhandled_exception', {
          severity: 'ERROR',
          message: msg,
          stack: stack,
          context: {
            filename: evt && evt.filename ? evt.filename : null,
            lineno: evt && evt.lineno ? evt.lineno : null,
            colno: evt && evt.colno ? evt.colno : null,
          },
        });
      } catch (e) {}
    });

    window.addEventListener('unhandledrejection', function (evt) {
      try {
        var reason = evt ? evt.reason : null;
        var msg = reason && reason.message ? reason.message : String(reason || 'Unhandled Promise Rejection');
        var stack = reason && reason.stack ? reason.stack : null;
        reportError('unhandled_rejection', {
          severity: 'ERROR',
          message: msg,
          stack: stack,
          context: { type: 'promise_rejection' },
        });
      } catch (e) {}
    });

    window.addEventListener('online', function () {
      flushQueue().catch(function () {});
    });
  }

  if (typeof window !== 'undefined') {
    installGlobalHandlers();
  }

  rootScope.guardErrorReporter = {
    CLIENT_ERRORS_ENDPOINT: CLIENT_ERRORS_ENDPOINT,
    collectDeviceBrowserInfo: collectDeviceBrowserInfo,
    reportError: reportError,
    flushQueue: flushQueue,
    readQueuedErrors: readQueuedErrors,
    installGlobalHandlers: installGlobalHandlers,
  };
})(typeof window !== 'undefined' ? window : self);
