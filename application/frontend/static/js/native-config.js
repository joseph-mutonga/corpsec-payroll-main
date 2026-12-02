/**
 * Native Capacitor Runtime Configuration
 *
 * Detects whether the Guard Portal is running inside a native Capacitor WebView shell.
 * - When native: rewrites relative `/api/...` endpoints to https://guard.corpsec.store
 *   and disables browser Service Worker registration (all web assets are bundled locally in the APK).
 * - When running in a mobile/desktop web browser: preserves relative paths and PWA Service Worker.
 */
(function (rootScope) {
  'use strict';

  var PRODUCTION_API_ORIGIN = 'https://guard.corpsec.store';

  function isNative() {
    try {
      if (rootScope.Capacitor && typeof rootScope.Capacitor.isNativePlatform === 'function') {
        return Boolean(rootScope.Capacitor.isNativePlatform());
      }
      if (typeof window !== 'undefined' && window.location && window.location.protocol === 'capacitor:') {
        return true;
      }
    } catch (e) {}
    return false;
  }

  function getApiOrigin() {
    return isNative() ? PRODUCTION_API_ORIGIN : '';
  }

  function resolveApiUrl(pathOrUrl) {
    var val = String(pathOrUrl || '');
    if (/^https?:\/\//i.test(val)) return val;
    var origin = getApiOrigin();
    if (!origin) return val;
    if (val.charAt(0) === '/') return origin + val;
    return origin + '/' + val;
  }

  function getApiV1Base() {
    return resolveApiUrl('/api/v1');
  }

  function shouldRegisterServiceWorker() {
    return !isNative();
  }

  rootScope.nativeConfig = {
    PRODUCTION_API_ORIGIN: PRODUCTION_API_ORIGIN,
    isNative: isNative,
    getApiOrigin: getApiOrigin,
    resolveApiUrl: resolveApiUrl,
    getApiV1Base: getApiV1Base,
    shouldRegisterServiceWorker: shouldRegisterServiceWorker,
  };
})(typeof window !== 'undefined' ? window : self);
