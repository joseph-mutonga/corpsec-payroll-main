/**
 * Unified Location Service Abstraction Layer (Capacitor Native vs. Browser PWA)
 *
 * - Native mode (Capacitor.isNativePlatform()): uses @capacitor-community/background-geolocation
 *   with an Android Foreground Service ("Guard tracking active"), 30-min shift cadence
 *   (or 5-min adaptive cadence while moving), Android 10+ two-step location permission flow,
 *   mid-shift revocation detection, and OEM battery-optimization onboarding via DeviceCompliance.
 * - Browser PWA mode: falls back transparently to portal.js's self-rearming setTimeout
 *   scheduler (scheduleNextLocationCapture) + readCurrentSatellitePosition.
 *
 * BOTH paths persist into the exact same GuardTrackingDB.locations schema via saveLocation()
 * and upload through syncEngine.syncPending().
 */
(function (rootScope) {
  'use strict';

  var DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
  var activeWatcherId = null;
  var lastNativeCaptureMs = 0;
  var lastNativeCaptureIso = null;
  var lastRawNativeFix = null;
  var nativePermissionMode = 'unknown'; // granted_all_time | foreground_only | revoked | unknown
  var batteryTelemetrySentForSession = false;
  var revokedAlertSent = false;
  var limitedAlertSent = false;
  var cachedBatteryStatus = null;
  var cachedPermStatus = null;

  var hooks = {
    startBrowserTracking: null,
    stopBrowserTracking: null,
    captureBrowserEvent: null,
    getIntervalMs: null,
    onRawFix: null,
    onLocationSaved: null,
    onPermissionRevoked: null,
    onPermissionLimited: null,
    explainBackgroundPermission: null,
    getGuardId: null,
  };

  function configure(customHooks) {
    if (customHooks && typeof customHooks === 'object') {
      Object.keys(customHooks).forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(hooks, k)) {
          hooks[k] = customHooks[k];
        }
      });
    }
  }

  function getCapacitorPlugins() {
    return (rootScope.Capacitor && rootScope.Capacitor.Plugins) ? rootScope.Capacitor.Plugins : {};
  }

  function isNativePlatform() {
    try {
      if (rootScope.nativeConfig && typeof rootScope.nativeConfig.isNative === 'function') {
        return Boolean(rootScope.nativeConfig.isNative());
      }
      if (rootScope.Capacitor && typeof rootScope.Capacitor.isNativePlatform === 'function') {
        return Boolean(rootScope.Capacitor.isNativePlatform());
      }
    } catch (e) {}
    return false;
  }

  function getBgGeolocationPlugin() {
    var plugins = getCapacitorPlugins();
    return plugins.BackgroundGeolocation || null;
  }

  function getCompliancePlugin() {
    var plugins = getCapacitorPlugins();
    return plugins.DeviceCompliance || null;
  }

  function getNativeSyncPlugin() {
    var plugins = getCapacitorPlugins();
    return plugins.NativeSync || null;
  }

  function syncNativeSessionConfig(shiftActive, intervalMs) {
    var nativeSync = getNativeSyncPlugin();
    if (!nativeSync || typeof nativeSync.setSessionConfig !== 'function') return;
    try {
      var token = '';
      var guardId = null;
      if (typeof sessionStorage !== 'undefined') {
        token = sessionStorage.getItem('guard_auth_token') || '';
      }
      if (!token && typeof localStorage !== 'undefined') {
        token = localStorage.getItem('guard_auth_token') || '';
      }
      if (typeof hooks.getGuardId === 'function') {
        guardId = hooks.getGuardId();
      }
      if (!guardId && typeof localStorage !== 'undefined') {
        var rawUser = localStorage.getItem('guard_user') || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('guard_user') : '');
        if (rawUser) {
          var parsedUser = JSON.parse(rawUser);
          guardId = (parsedUser && (parsedUser.guard_id || parsedUser.user_id)) || null;
        }
      }
      var apiOrigin = (rootScope.nativeConfig && typeof rootScope.nativeConfig.getApiOrigin === 'function')
        ? (rootScope.nativeConfig.getApiOrigin() || 'https://corpsec.store')
        : 'https://corpsec.store';
      nativeSync.setSessionConfig({
        authToken: token || '',
        apiOrigin: apiOrigin,
        guardId: guardId != null ? Number(guardId) : 0,
        shiftActive: Boolean(shiftActive),
        intervalMs: Number(intervalMs || DEFAULT_INTERVAL_MS),
      }).catch(function () {});
    } catch (e) {}
  }

  function getTrackingMode() {
    return isNativePlatform() && getBgGeolocationPlugin() ? 'native' : 'pwa';
  }

  function getLocationSourceTag() {
    return isNativePlatform() ? 'native' : 'pwa';
  }

  function cacheNativeDeviceInfo(info) {
    if (!info || typeof info !== 'object') return;
    try {
      var prev = rootScope.__corpsecNativeDeviceInfo || {};
      var merged = Object.assign({}, prev, {
        manufacturer: info.manufacturer || prev.manufacturer || null,
        model: info.model || prev.model || null,
        androidSdk: info.androidSdk || info.sdkInt || prev.androidSdk || null,
        androidRelease: info.androidRelease || prev.androidRelease || null,
      });
      rootScope.__corpsecNativeDeviceInfo = merged;
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('guard_native_device_info_v1', JSON.stringify(merged));
      }
    } catch (e) {}
  }

  function reportTelemetry(eventType, message, severity, context) {
    try {
      if (rootScope.guardErrorReporter && typeof rootScope.guardErrorReporter.reportError === 'function') {
        return rootScope.guardErrorReporter.reportError(eventType, {
          severity: severity || 'INFO',
          message: message,
          guardId: typeof hooks.getGuardId === 'function' ? hooks.getGuardId() : null,
          context: context || null,
        });
      }
    } catch (e) {}
    return Promise.resolve(null);
  }

  function getOemBatteryInstructions(manufacturerRaw) {
    var mfr = String(manufacturerRaw || '').toLowerCase();
    if (mfr.indexOf('xiaomi') >= 0 || mfr.indexOf('redmi') >= 0 || mfr.indexOf('poco') >= 0) {
      return {
        oemKey: 'xiaomi',
        oemLabel: 'Xiaomi / Redmi / POCO (MIUI / HyperOS)',
        summary: 'MIUI aggressively stops background tracking unless Autostart is enabled and Battery Saver is set to No restrictions.',
        steps: [
          '1. Tap "Disable Battery Optimization Now" below and choose Allow.',
          '2. Open Security app -> Permissions -> Autostart (or Background autostart) -> Enable Guard Portal.',
          '3. Open Settings -> Apps -> Manage apps -> Guard Portal -> Battery saver -> select "No restrictions".',
          '4. Optional: Lock Guard Portal in Recents (long-press app card -> tap Padlock icon).'
        ],
      };
    }
    if (mfr.indexOf('huawei') >= 0 || mfr.indexOf('honor') >= 0) {
      return {
        oemKey: 'huawei',
        oemLabel: 'Huawei / Honor (EMUI / MagicOS)',
        summary: 'EMUI kills background services after screen lock unless App Launch is set to Manual.',
        steps: [
          '1. Tap "Disable Battery Optimization Now" below and choose Allow.',
          '2. Open Settings -> Battery -> App launch -> find Guard Portal.',
          '3. Turn OFF "Manage automatically" and turn ON all three switches: Auto-launch, Secondary launch, and Run in background.',
          '4. In Settings -> Apps -> Guard Portal -> Battery -> disable Power consumption alert throttling.'
        ],
      };
    }
    if (mfr.indexOf('samsung') >= 0) {
      return {
        oemKey: 'samsung',
        oemLabel: 'Samsung Galaxy (One UI)',
        summary: 'Samsung Put Unused Apps to Sleep can pause shift tracking when the screen stays off.',
        steps: [
          '1. Tap "Disable Battery Optimization Now" below and choose Allow.',
          '2. Open Settings -> Apps -> Guard Portal -> Battery -> select "Unrestricted".',
          '3. Open Settings -> Device care -> Battery -> Background usage limits -> Never sleeping apps -> tap "+" and add Guard Portal.'
        ],
      };
    }
    return {
      oemKey: 'generic',
      oemLabel: manufacturerRaw ? String(manufacturerRaw) + ' Android Device' : 'Android Device',
      summary: 'Allow unrestricted background battery usage so GPS checkpoints keep firing when the screen is locked.',
      steps: [
        '1. Tap "Disable Battery Optimization Now" below and choose Allow.',
        '2. Open Settings -> Apps -> Guard Portal -> App battery usage (or Battery) -> select "Unrestricted" / "Allow background activity".',
        '3. If your device has an Auto-start or Power Master app (Tecno/Infinix/Oppo/Vivo), whitelist Guard Portal.'
      ],
    };
  }

  async function inspectBatteryOptimizationState(guardId, options) {
    var opts = options || {};
    if (!isNativePlatform()) {
      return { supported: false, ignoring: true, manufacturer: 'WebBrowser', mode: 'pwa' };
    }
    var compliance = getCompliancePlugin();
    if (!compliance || typeof compliance.checkBatteryOptimization !== 'function') {
      return { supported: false, ignoring: false, manufacturer: 'Unknown', mode: 'native' };
    }
    try {
      var info = await compliance.checkBatteryOptimization();
      cacheNativeDeviceInfo(info);
      cachedBatteryStatus = Object.assign({ supported: true, mode: 'native' }, info || {});
      if (opts.forceReport || !batteryTelemetrySentForSession) {
        batteryTelemetrySentForSession = true;
        await reportTelemetry(
          'BATTERY_OPTIMIZATION_STATE',
          cachedBatteryStatus.ignoring
            ? 'Battery optimization exemption active on ' + cachedBatteryStatus.manufacturer + ' ' + cachedBatteryStatus.model
            : 'Battery optimization NOT exempted on ' + cachedBatteryStatus.manufacturer + ' ' + cachedBatteryStatus.model,
          cachedBatteryStatus.ignoring ? 'INFO' : 'WARN',
          {
            guardId: guardId || null,
            ignoring: Boolean(cachedBatteryStatus.ignoring),
            manufacturer: cachedBatteryStatus.manufacturer,
            model: cachedBatteryStatus.model,
            sdkInt: cachedBatteryStatus.sdkInt,
          }
        );
      }
      return cachedBatteryStatus;
    } catch (e) {
      return { supported: false, ignoring: false, error: e && e.message };
    }
  }

  async function requestBatteryOptimizationExemption(guardId) {
    var compliance = getCompliancePlugin();
    if (!compliance || typeof compliance.requestIgnoreBatteryOptimizations !== 'function') {
      return { ignoring: false, supported: false };
    }
    var res = await compliance.requestIgnoreBatteryOptimizations();
    var latest = await inspectBatteryOptimizationState(guardId, { forceReport: true });
    return Object.assign({}, res || {}, latest || {});
  }

  async function openOemAutostartSettings() {
    var compliance = getCompliancePlugin();
    if (compliance && typeof compliance.openOemAutostartSettings === 'function') {
      return compliance.openOemAutostartSettings();
    }
    if (compliance && typeof compliance.openAppSettings === 'function') {
      return compliance.openAppSettings();
    }
    var bgGeo = getBgGeolocationPlugin();
    if (bgGeo && typeof bgGeo.openSettings === 'function') {
      return bgGeo.openSettings();
    }
    return null;
  }

  async function getPermissionStatus() {
    if (!isNativePlatform()) {
      return { mode: 'pwa', locationFine: true, locationBackground: true, postNotifications: true };
    }
    var compliance = getCompliancePlugin();
    if (compliance && typeof compliance.getPermissionStatus === 'function') {
      try {
        cachedPermStatus = await compliance.getPermissionStatus();
        cacheNativeDeviceInfo(cachedPermStatus);
        if (!cachedPermStatus.locationFine) nativePermissionMode = 'revoked';
        else if (cachedPermStatus.locationBackground) nativePermissionMode = 'granted_all_time';
        else nativePermissionMode = 'foreground_only';
        return Object.assign({ mode: 'native', permissionMode: nativePermissionMode }, cachedPermStatus);
      } catch (e) {}
    }
    return { mode: 'native', permissionMode: nativePermissionMode };
  }

  async function runShiftClockInPermissionFlow(guardId) {
    if (!isNativePlatform()) {
      return { ok: true, mode: 'pwa', limited: false };
    }
    var compliance = getCompliancePlugin();
    if (!compliance) {
      return { ok: true, mode: 'native', limited: false };
    }

    // Step 1: Request "While using the app" (ACCESS_FINE_LOCATION + POST_NOTIFICATIONS on Android 13+)
    var fgRes = await compliance.requestForegroundLocation();
    cachedPermStatus = fgRes;
    if (!fgRes || !fgRes.locationFine) {
      nativePermissionMode = 'revoked';
      if (!revokedAlertSent) {
        revokedAlertSent = true;
        await reportTelemetry(
          'PERMISSION_REVOKED',
          'Guard denied foreground location permission at shift clock-in',
          'ERROR',
          { guardId: guardId || null, stage: 'clock_in_foreground', status: fgRes }
        );
      }
      return { ok: false, denied: true, mode: 'native', status: fgRes };
    }

    // Step 2: Android 10+ (SDK >= 29) explanation followed by "Allow all the time" background permission
    if (Number(fgRes.androidSdk || 0) >= 29 && !fgRes.locationBackground) {
      var proceedBg = true;
      if (typeof hooks.explainBackgroundPermission === 'function') {
        proceedBg = await hooks.explainBackgroundPermission(fgRes);
      }
      if (proceedBg) {
        var bgRes = await compliance.requestBackgroundLocation();
        cachedPermStatus = bgRes;
        if (bgRes && bgRes.locationBackground) {
          nativePermissionMode = 'granted_all_time';
          return { ok: true, mode: 'native', limited: false, status: bgRes };
        }
      }
      // Graceful fallback to foreground-only tracking
      nativePermissionMode = 'foreground_only';
      if (!limitedAlertSent) {
        limitedAlertSent = true;
        await reportTelemetry(
          'PERMISSION_LIMITED',
          'Background location ("Allow all the time") declined; falling back to foreground-only native tracking',
          'WARN',
          { guardId: guardId || null, stage: 'clock_in_background', status: cachedPermStatus }
        );
      }
      if (typeof hooks.onPermissionLimited === 'function') {
        hooks.onPermissionLimited(cachedPermStatus);
      }
      return { ok: true, mode: 'native', limited: true, status: cachedPermStatus };
    }

    nativePermissionMode = fgRes.locationBackground ? 'granted_all_time' : 'foreground_only';
    return { ok: true, mode: 'native', limited: nativePermissionMode !== 'granted_all_time', status: fgRes };
  }

  async function checkMidShiftPermissions(guardId) {
    if (!isNativePlatform()) return null;
    var st = await getPermissionStatus();
    if (st && st.locationFine === false) {
      nativePermissionMode = 'revoked';
      if (!revokedAlertSent) {
        revokedAlertSent = true;
        await reportTelemetry(
          'PERMISSION_REVOKED',
          'Location permission was revoked mid-shift on Android device',
          'ERROR',
          { guardId: guardId || null, stage: 'mid_shift_watchdog', status: st }
        );
      }
      if (typeof hooks.onPermissionRevoked === 'function') {
        hooks.onPermissionRevoked(st);
      }
    } else if (st && st.locationFine === true) {
      revokedAlertSent = false;
      if (Number(st.androidSdk || 0) >= 29 && st.locationBackground === false) {
        nativePermissionMode = 'foreground_only';
        if (!limitedAlertSent) {
          limitedAlertSent = true;
          await reportTelemetry(
            'PERMISSION_LIMITED',
            'Background location reverted to while-in-use mid-shift',
            'WARN',
            { guardId: guardId || null, stage: 'mid_shift_watchdog', status: st }
          );
        }
      }
    }
    return st;
  }

  async function persistCapturedFix(fix, eventType, guardId) {
    if (!fix || fix.latitude == null || fix.longitude == null) return null;
    if (typeof rootScope.saveLocation !== 'function') return null;
    var srcTag = getLocationSourceTag();
    var capturedAt = fix.capturedAt || fix.recorded_at || (
      typeof fix.time === 'number' && Number.isFinite(fix.time)
        ? new Date(fix.time).toISOString()
        : new Date().toISOString()
    );
    var res = await rootScope.saveLocation({
      guardId: guardId !== undefined && guardId !== null
        ? guardId
        : (typeof hooks.getGuardId === 'function' ? hooks.getGuardId() : null),
      lat: Number(fix.latitude),
      lng: Number(fix.longitude),
      accuracy: fix.accuracy !== undefined && fix.accuracy !== null ? Math.round(Number(fix.accuracy)) : null,
      speed: fix.speed !== undefined && fix.speed !== null && Number.isFinite(Number(fix.speed)) ? Number(fix.speed) : null,
      heading: fix.heading !== undefined && fix.heading !== null && Number.isFinite(Number(fix.heading))
        ? Number(fix.heading)
        : (fix.bearing !== undefined && fix.bearing !== null && Number.isFinite(Number(fix.bearing)) ? Number(fix.bearing) : null),
      capturedAt: capturedAt,
      source: srcTag,
      eventType: eventType || null,
    });
    var savedRecord = res && res.record ? res.record : null;
    try {
      var nativeSync = getNativeSyncPlugin();
      if (nativeSync && typeof nativeSync.enqueueLocation === 'function') {
        syncNativeSessionConfig(true, typeof hooks.getIntervalMs === 'function' ? hooks.getIntervalMs() : DEFAULT_INTERVAL_MS);
        nativeSync.enqueueLocation({
          clientUuid: (savedRecord && savedRecord.clientUuid) || fix.clientUuid || '',
          lat: Number(fix.latitude),
          lng: Number(fix.longitude),
          accuracy: fix.accuracy !== undefined && fix.accuracy !== null ? Math.round(Number(fix.accuracy)) : 0,
          speed: fix.speed !== undefined && fix.speed !== null && Number.isFinite(Number(fix.speed)) ? Number(fix.speed) : -1,
          heading: fix.heading !== undefined && fix.heading !== null && Number.isFinite(Number(fix.heading)) ? Number(fix.heading) : -1,
          batteryLevel: (savedRecord && savedRecord.batteryLevel != null) ? Number(savedRecord.batteryLevel) : -1,
          recordedAt: String(capturedAt || ''),
          source: srcTag,
          eventType: eventType || '',
        }).catch(function () {});
      }
    } catch (e) {}
    if (srcTag === 'native') {
      lastNativeCaptureMs = Date.now();
      lastNativeCaptureIso = capturedAt;
    }
    if (typeof hooks.onLocationSaved === 'function') {
      await hooks.onLocationSaved(res);
    }
    if ((typeof navigator === 'undefined' || navigator.onLine !== false) &&
        rootScope.syncEngine && typeof rootScope.syncEngine.syncPending === 'function') {
      rootScope.syncEngine.syncPending({ guardId: guardId }).catch(function () {});
    }
    return res;
  }

  async function startShiftTracking(options) {
    var opts = options || {};
    var mode = getTrackingMode();
    if (mode !== 'native') {
      if (typeof hooks.startBrowserTracking === 'function') {
        hooks.startBrowserTracking(opts);
      }
      return { mode: 'pwa', started: true };
    }

    var bgGeo = getBgGeolocationPlugin();
    if (!bgGeo) {
      if (typeof hooks.startBrowserTracking === 'function') {
        hooks.startBrowserTracking(opts);
      }
      return { mode: 'pwa', started: true };
    }

    var intervalMs = typeof hooks.getIntervalMs === 'function' ? hooks.getIntervalMs() : DEFAULT_INTERVAL_MS;
    syncNativeSessionConfig(true, intervalMs);

    if (activeWatcherId) {
      return { mode: 'native', started: true, watcherId: activeWatcherId };
    }

    var guardId = opts.guardId !== undefined ? opts.guardId : (typeof hooks.getGuardId === 'function' ? hooks.getGuardId() : null);

    var watcherId = await bgGeo.addWatcher(
      {
        backgroundTitle: 'Guard tracking active',
        backgroundMessage: 'Shift GPS monitoring running (30-min cadence). Tap to return to Guard Portal.',
        requestPermissions: false,
        stale: false,
        distanceFilter: 0,
      },
      function (location, error) {
        if (error) {
          if (error.code === 'NOT_AUTHORIZED') {
            nativePermissionMode = 'revoked';
            if (!revokedAlertSent) {
              revokedAlertSent = true;
              reportTelemetry(
                'PERMISSION_REVOKED',
                'Native background geolocation revoked: ' + (error.message || error.code),
                'ERROR',
                { guardId: guardId, code: error.code }
              );
            }
            if (typeof hooks.onPermissionRevoked === 'function') {
              hooks.onPermissionRevoked({ code: error.code, message: error.message });
            }
          } else {
            reportTelemetry(
              'native_plugin_error',
              'Native geolocation watcher error: ' + (error.message || error.code || 'unknown'),
              'ERROR',
              { guardId: guardId, code: error.code || null }
            );
          }
          return;
        }
        if (!location || location.latitude == null || location.longitude == null) return;

        lastRawNativeFix = {
          latitude: Number(location.latitude),
          longitude: Number(location.longitude),
          accuracy: location.accuracy != null ? Math.round(Number(location.accuracy)) : null,
          speed: location.speed != null ? Number(location.speed) : null,
          heading: location.bearing != null ? Number(location.bearing) : null,
          time: location.time || Date.now(),
        };

        if (typeof hooks.onRawFix === 'function') {
          hooks.onRawFix(lastRawNativeFix);
        }

        var intervalMs = typeof hooks.getIntervalMs === 'function'
          ? hooks.getIntervalMs()
          : DEFAULT_INTERVAL_MS;
        var nowMs = Date.now();
        if (lastNativeCaptureMs === 0 || (nowMs - lastNativeCaptureMs) >= (intervalMs - 2000)) {
          lastNativeCaptureMs = nowMs;
          persistCapturedFix(lastRawNativeFix, opts.eventType || null, guardId).catch(function () {});
        }
      }
    );

    activeWatcherId = watcherId;
    return { mode: 'native', started: true, watcherId: watcherId };
  }

  async function stopShiftTracking() {
    syncNativeSessionConfig(false, DEFAULT_INTERVAL_MS);
    if (activeWatcherId) {
      var bgGeo = getBgGeolocationPlugin();
      var wid = activeWatcherId;
      activeWatcherId = null;
      if (bgGeo && typeof bgGeo.removeWatcher === 'function') {
        try {
          await bgGeo.removeWatcher({ id: wid });
        } catch (e) {}
      }
    }
    if (typeof hooks.stopBrowserTracking === 'function') {
      hooks.stopBrowserTracking();
    }
    return { stopped: true };
  }

  async function captureImmediateEvent(params) {
    var p = params || {};
    var eventType = p.eventType || null;
    var guardId = p.guardId !== undefined ? p.guardId : (typeof hooks.getGuardId === 'function' ? hooks.getGuardId() : null);

    if (getTrackingMode() !== 'native') {
      if (typeof hooks.captureBrowserEvent === 'function') {
        return hooks.captureBrowserEvent(eventType, p.explicitGps || null);
      }
      if (p.explicitGps) {
        return persistCapturedFix(p.explicitGps, eventType, guardId);
      }
      return null;
    }

    var fix = p.explicitGps || lastRawNativeFix;
    if (!fix && typeof navigator !== 'undefined' && navigator.geolocation) {
      fix = await new Promise(function (resolve) {
        navigator.geolocation.getCurrentPosition(
          function (pos) {
            resolve({
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracy: Math.round(pos.coords.accuracy || 0),
              speed: pos.coords.speed ?? null,
              heading: pos.coords.heading ?? null,
              time: Date.now(),
            });
          },
          function () { resolve(lastRawNativeFix || null); },
          { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
        );
      });
    }
    if (!fix) return { captured: false, eventType: eventType };
    var saved = await persistCapturedFix(fix, eventType, guardId);
    return { captured: true, source: 'native', eventType: eventType, result: saved };
  }

  async function getNativeDiagnosticsSnapshot(guardId) {
    var mode = getTrackingMode();
    var perm = await getPermissionStatus();
    var battery = cachedBatteryStatus || (mode === 'native' ? await inspectBatteryOptimizationState(guardId, { forceReport: false }) : { ignoring: true, manufacturer: 'WebBrowser' });
    var pluginQueueCount = 0;
    try {
      if (typeof rootScope.getPendingLocations === 'function') {
        var pending = await rootScope.getPendingLocations(guardId);
        pluginQueueCount = pending.filter(function (r) { return String(r.source || '').toLowerCase() === 'native'; }).length;
      }
    } catch (e) {}

    return {
      mode: mode,
      activeWatcherId: activeWatcherId,
      permissionMode: perm.permissionMode || nativePermissionMode,
      permissionStatus: perm,
      batteryOptimization: battery,
      pluginQueueCount: pluginQueueCount,
      lastNativeCaptureAt: lastNativeCaptureIso || null,
    };
  }

  async function enqueueNativeClockAction(params) {
    var nativeSync = getNativeSyncPlugin();
    if (!nativeSync || typeof nativeSync.enqueueClockAction !== 'function') return null;
    var p = params || {};
    try {
      var intervalMs = typeof hooks.getIntervalMs === 'function' ? hooks.getIntervalMs() : DEFAULT_INTERVAL_MS;
      syncNativeSessionConfig(p.action === 'clock_in', intervalMs);
      var payload = {
        actionUuid: String(p.actionUuid || p.id || ''),
        action: String(p.action || ''),
        recordedAt: String(p.recordedAt || p.captured_at_iso || ''),
      };
      if (p.shiftId != null) payload.shiftId = Number(p.shiftId);
      if (p.latitude != null && p.longitude != null) {
        payload.lat = Number(p.latitude);
        payload.lng = Number(p.longitude);
      }
      if (p.accuracy != null) payload.accuracy = Number(p.accuracy);
      return await nativeSync.enqueueClockAction(payload);
    } catch (e) {
      return null;
    }
  }

  async function getNativePendingStatus() {
    var nativeSync = getNativeSyncPlugin();
    if (!nativeSync || typeof nativeSync.getPendingStatus !== 'function') return null;
    try {
      return await nativeSync.getPendingStatus();
    } catch (e) {
      return null;
    }
  }

  async function scheduleDailyPilotReminder(options) {
    if (!isNativePlatform()) {
      return { scheduled: false, mode: 'pwa' };
    }
    var opts = options || {};
    var compliance = getCompliancePlugin();
    if (!compliance || typeof compliance.scheduleDailyPilotReminder !== 'function') {
      return { scheduled: false, supported: false };
    }
    try {
      return await compliance.scheduleDailyPilotReminder({
        hour: Number.isFinite(opts.hour) ? opts.hour : 10,
        minute: Number.isFinite(opts.minute) ? opts.minute : 0,
      });
    } catch (e) {
      return { scheduled: false, error: e && e.message };
    }
  }

  async function cancelDailyPilotReminder() {
    var compliance = getCompliancePlugin();
    if (!compliance || typeof compliance.cancelDailyPilotReminder !== 'function') {
      return { cancelled: false };
    }
    try {
      return await compliance.cancelDailyPilotReminder();
    } catch (e) {
      return { cancelled: false };
    }
  }

  rootScope.locationService = {
    DEFAULT_INTERVAL_MS: DEFAULT_INTERVAL_MS,
    configure: configure,
    isNativePlatform: isNativePlatform,
    getTrackingMode: getTrackingMode,
    getLocationSourceTag: getLocationSourceTag,
    getOemBatteryInstructions: getOemBatteryInstructions,
    inspectBatteryOptimizationState: inspectBatteryOptimizationState,
    requestBatteryOptimizationExemption: requestBatteryOptimizationExemption,
    openOemAutostartSettings: openOemAutostartSettings,
    getPermissionStatus: getPermissionStatus,
    runShiftClockInPermissionFlow: runShiftClockInPermissionFlow,
    checkMidShiftPermissions: checkMidShiftPermissions,
    startShiftTracking: startShiftTracking,
    stopShiftTracking: stopShiftTracking,
    captureImmediateEvent: captureImmediateEvent,
    persistCapturedFix: persistCapturedFix,
    getNativeDiagnosticsSnapshot: getNativeDiagnosticsSnapshot,
    enqueueNativeClockAction: enqueueNativeClockAction,
    getNativePendingStatus: getNativePendingStatus,
    syncNativeSessionConfig: syncNativeSessionConfig,
    scheduleDailyPilotReminder: scheduleDailyPilotReminder,
    cancelDailyPilotReminder: cancelDailyPilotReminder,
    __resetForTests: function () {
      activeWatcherId = null;
      lastNativeCaptureMs = 0;
      lastNativeCaptureIso = null;
      lastRawNativeFix = null;
      nativePermissionMode = 'unknown';
      batteryTelemetrySentForSession = false;
      revokedAlertSent = false;
      limitedAlertSent = false;
      cachedBatteryStatus = null;
      cachedPermStatus = null;
    },
  };
})(typeof window !== 'undefined' ? window : self);
