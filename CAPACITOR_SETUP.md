# Capacitor Native Android Setup (`com.corpsec.guardportal`)

This document describes the Phase 1 Capacitor wrapper built around the existing **FastAPI + unbundled vanilla-JS Guard Portal PWA** without changing web deployment or introducing any JS bundler (no Vite/Webpack).

---

## 1. What Was Added & Modified

### Root Tooling & Staging
- **[package.json](package.json):** Minimal `private: true` manifest containing only `@capacitor/core`, `@capacitor/cli`, and `@capacitor/android` (`^6.2.0`), plus convenience scripts (`stage:web`, `cap:sync`, `android:apk`).
- **[scripts/stage-capacitor-web.js](scripts/stage-capacitor-web.js):** Zero-dependency Node script that stages `application/frontend/` into `capacitor-web/` (excluding dev/temp artifacts `.map`, `.bak`, `.tmp`, `.log`, `desktop-entry.js`, dotfiles) and maps `capacitor-web/index.html` to `portal.html` so Capacitor's WebView opens directly to the Guard Portal while leaving `application/frontend/index.html` untouched for the web Admin ERP.
- **[capacitor.config.json](capacitor.config.json):** Configured with `appId: "com.corpsec.guardportal"`, `appName: "Guard Portal"`, `webDir: "capacitor-web"`, `server.androidScheme: "https"`, and `android.allowMixedContent: false`.
- **[.gitignore](.gitignore):** Ignores `capacitor-web/` staging output and Gradle/Android generated build folders (`android/.gradle/`, `android/build/`, `android/app/build/`, `android/app/src/main/assets/public/`, `android/local.properties`).

### Native Runtime Config & API Rewriting (Browser Unchanged)
- **[application/frontend/static/js/native-config.js](application/frontend/static/js/native-config.js):** Detects `Capacitor.isNativePlatform()` (or `capacitor:` protocol):
  - **When Native:** Rewrites relative `/api/...` endpoints to `https://guard.corpsec.store` (`getApiV1Base()` → `https://guard.corpsec.store/api/v1`, `resolveApiUrl('/api/locations/batch')` → `https://guard.corpsec.store/api/locations/batch`).
  - **When in Web Browser:** Leaves paths relative (`''`, `/api/v1`, `/api/locations/...`) so browser behavior is unchanged.
- Integrated into:
  - **[application/frontend/portal.html](application/frontend/portal.html)** (`<script src="/static/js/native-config.js?v=20261202_v9" defer>`)
  - **[application/frontend/static/js/portal.js](application/frontend/static/js/portal.js)** (`API_BASE` uses `window.nativeConfig.getApiV1Base()`)
  - **[application/frontend/static/js/sync-engine.js](application/frontend/static/js/sync-engine.js)** (`SYNC_BATCH_ENDPOINT` and `FAILED_SYNC_ENDPOINT` resolved via `nativeConfig.resolveApiUrl(...)`)
  - **[application/frontend/static/js/error-reporter.js](application/frontend/static/js/error-reporter.js)** (`CLIENT_ERRORS_ENDPOINT` resolved via `nativeConfig.resolveApiUrl(...)`)
  - **[application/frontend/guard-sw.js](application/frontend/guard-sw.js)** (adds `native-config.js` to `GUARD_APP_SHELL` and `GUARD_STATIC_ASSETS` for web PWA caching)

### Android Project Configuration (`android/`)
- **[android/app/src/main/res/values/strings.xml](android/app/src/main/res/values/strings.xml):** App name `Guard Portal`, package `com.corpsec.guardportal`.
- **[android/app/src/main/AndroidManifest.xml](android/app/src/main/AndroidManifest.xml):**
  - `android:usesCleartextTraffic="false"` (enforces HTTPS-only network traffic)
  - `android:screenOrientation="portrait"` on `.MainActivity`
  - Permissions: `INTERNET`, `ACCESS_COARSE_LOCATION`, `ACCESS_FINE_LOCATION`
- **Launcher Icons (`android/app/src/main/res/mipmap-*/` & `ic_launcher_background.xml`):** Generated density-scaled `ic_launcher.png`, `ic_launcher_round.png`, and adaptive `ic_launcher_foreground.png` from `application/frontend/static/images/guard_pwa_512.png` with `#000000` background.

### Backend CORS Verification & Safeguard
- **[application/backend/app/main.py](application/backend/app/main.py):** Verified CORS preflight against live `https://guard.corpsec.store/api/locations/batch` (`200 OK`, `access-control-allow-origin: https://localhost`, `access-control-allow-credentials: true`, allowing `authorization`, `content-type`, `content-encoding`). Added explicit `_NATIVE_CAPACITOR_ORIGINS` (`https://localhost`, `capacitor://localhost`, `http://localhost`, `https://guard.corpsec.store`, `https://admin.corpsec.store`) safeguard in `main.py` whenever explicit origins are configured in `.env`.

---

## 2. Service Worker Strategy Inside the Native Shell

**Decision: Disable & unregister `guard-sw.js` inside Capacitor Native WebView while keeping it 100% active in web browsers.**

- Implemented in both [portal.html](application/frontend/portal.html) (`<head>` inline SW registration script) and `registerPortalServiceWorker()` in [portal.js](application/frontend/static/js/portal.js) (checking `Capacitor.isNativePlatform()` / `nativeConfig.shouldRegisterServiceWorker()`), plus skipping SW Background Sync registration in `sync-engine.js` when native.
- **Justification:**
  1. All Guard Portal HTML/CSS/JS/Dexie assets are already bundled inside the APK (`android/app/src/main/assets/public/`) and served locally from `https://localhost`, so SW offline caching provides zero benefit inside the native app.
  2. Avoiding SW caching inside the APK eliminates stale cache version conflicts across APK upgrades (`on-disk` assets update atomically with every APK install).
  3. Disabling `guard-sw.js` in the WebView prevents duplicate background sync / `location_queue` races between `flushOfflineQueuesInSW()` (which lacks main-thread runtime context) and `syncEngine.syncPending()`.
  4. Browser visitors at `https://guard.corpsec.store/portal` continue registering `/guard-sw.js` (`GUARD_SW_VERSION = '20261202_v9'`) with full offline PWA caching unchanged.

---

## 3. Copy / Sync / Build Commands

### Prerequisites on Windows Build Host
- **Node.js:** `v20.20.0` (`npm 10.8.2`)
- **JDK 17 LTS:** `C:\Users\Administrator\.jdks\ms-17.0.18` (Capacitor 6 / AGP 8.2 targets Java 17)
- **Android SDK:** `%LOCALAPPDATA%\Android\Sdk` (with `platforms;android-34` and `build-tools;34.0.0`)

### Daily Rebuild Workflow
1. **Stage `application/frontend/` into `capacitor-web/`:**
   ```powershell
   npm run stage:web
   ```
2. **Sync web assets & plugins to `android/`:**
   ```powershell
   npm run cap:sync
   ```
3. **Build the Debug APK with Gradle:**
   ```powershell
   $env:JAVA_HOME = 'C:\Users\Administrator\.jdks\ms-17.0.18'
   $env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
   $env:ANDROID_SDK_ROOT = "$env:LOCALAPPDATA\Android\Sdk"
   $env:Path = "$env:JAVA_HOME\bin;$env:Path"
   cd android
   .\gradlew.bat assembleDebug --no-daemon
   ```
   Output APK location:
   `android\app\build\outputs\apk\debug\app-debug.apk`

---

## 4. Phase 2: Native Background Geolocation & OEM Battery Onboarding

- **Chosen Plugin:** `@capacitor-community/background-geolocation@1.3.2` (evaluated against `@capgo/background-geolocation@9.0.1`, which has no Capacitor 6 release and requires Capacitor 9 / newer AGP+JDK, whereas `@capacitor-community/background-geolocation` supports `@capacitor/core >=3.0.0`, is actively maintained, declares `foregroundServiceType="location"`, and handles `POST_NOTIFICATIONS` / `FOREGROUND_SERVICE_LOCATION` for Android 14+).
- **Abstraction Layer:** [application/frontend/static/js/location-service.js](application/frontend/static/js/location-service.js) routes captures cleanly to `@capacitor-community/background-geolocation` when native (persisting `source: 'native'` via `saveLocation()` into `GuardTrackingDB.locations`) and falls back to `portal.js`'s browser capture loop (`source: 'pwa'`) in mobile/desktop browsers.
- **Native Compliance Plugin:** [android/app/src/main/java/com/corpsec/guardportal/DeviceCompliancePlugin.java](android/app/src/main/java/com/corpsec/guardportal/DeviceCompliancePlugin.java) provides Android 10+ two-step location prompts (`ACCESS_FINE_LOCATION` → explanation modal → `ACCESS_BACKGROUND_LOCATION`), `POST_NOTIFICATIONS` (Android 13+), `PowerManager.isIgnoringBatteryOptimizations`, `Build.MANUFACTURER` detection (`Xiaomi`/`Huawei`/`Samsung`/others), and `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` + OEM autostart intents.
- **End-to-End Source Tracking:** `source: 'native' | 'pwa'` flows through `msgpack-trajectory.js` (indices `8` and `9`) → `/api/locations/batch` → `GuardLocationLog` → `/api/v1/attendance/data-completeness` + `#coverage-completeness-panel` → `monitor_silent_active_shifts` (`NO_GPS_PING_90M` includes `last ping source`).
