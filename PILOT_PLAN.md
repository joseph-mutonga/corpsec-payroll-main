# Native Android Guard Tracking — 7-Day Controlled Pilot Plan (`com.corpsec.guardportal`)

**Objective:** Validate in live field conditions over 7 consecutive days that the native Capacitor Android wrapper delivers **≥ 95% shift GPS data completeness** (`received valid pings / expected shift pings`) compared to the browser PWA baseline before rolling out fleet-wide.

---

## 1. Pilot Cohort & Control Group (5 Pilot Guards × 7 Days)

Select **5 guards** covering diverse patrol profiles, OEM handsets, and network conditions, alongside **5 comparable control guards** running the existing browser PWA on the same/similar routes:

| Slot | Guard Profile | Assignment Type | Target Handset Mix | Tracking Mode |
|---|---|---|---|---|
| **P1** | Night Roving Patrol | Patrol-heavy (mobile perimeter) | Xiaomi / Redmi (MIUI) | Native Android APK |
| **P2** | Night Roving Patrol | Patrol-heavy (fringe signal) | Samsung Galaxy (One UI) | Native Android APK |
| **P3** | Day Site Gate Post | Static post | Huawei / Tecno | Native Android APK |
| **P4** | Day Mixed Rover | Gate + perimeter sweeps | Samsung / Nokia | Native Android APK |
| **P5** | Relief / Cover Guard | Multi-site 12h shifts | Xiaomi / Android 14+ | Native Android APK |
| **C1–C5** | Matched Control Cohort | Same/equivalent posts & shifts | Mixed Android phones | Browser PWA (`guard.corpsec.store/portal`) |

---

## 2. Day 0 Installation & Permission Setup Checklist (Per DISTRIBUTION.md)

Complete the onboarding sequence documented in [DISTRIBUTION.md](./DISTRIBUTION.md) with each of the 5 pilot guards in person:

1. **Install Signed APK:** Enable *"Install unknown apps"* for Chrome/WhatsApp/Files, install signed `app-release.apk`, launch **Guard Portal**, and sign in with the guard's phone number & password.
2. **OEM Battery Optimization Onboarding:** On the **Keep Shift Tracking Alive** post-login screen:
   - Tap **Disable Battery Optimization Now** → **Allow**.
   - On Xiaomi/Huawei/Samsung, open **Manufacturer Autostart / Battery Settings** and set Autostart ON + **No restrictions / Unrestricted / Never sleeping**.
   - Confirm `BATTERY_OPTIMIZATION_STATE` telemetry shows `ignoring = true` in Admin Diagnostics (`Ctrl+Shift+D`).
3. **Shift Clock-In Two-Step Location Flow:**
   - Have the guard perform an initial **Clock In Now** test at site.
   - Approve **Precise Location → "While using the app"**, approve **Notifications → Allow** (Android 13+), read `"Allow Background Location for Shifts"`, tap **Continue & Allow**, and set Android Location Permission to **"Allow all the time"**.
4. **Locked-Screen Verification:**
   - Confirm the persistent **"Guard tracking active"** notification appears.
   - Lock the phone screen for 2–3 minutes, tap the daily reminder / notification to confirm the portal opens directly to diagnostics (`Tracking Mode: NATIVE`, `Battery Optimization Exemption: Exempted`).

---

## 3. Daily Supervisor Checklist (Days 1–7)

Every morning at **08:00 EAT** and evening at **19:30 EAT**, the Operations Supervisor checks:

- [ ] **Pilot Summary Endpoint / Panel:** Open **Admin → Attendance → Shift Tracking Coverage & Data Completeness → 7-Day Pilot Summary** (`GET /api/v1/attendance/pilot-summary`) and review each of P1–P5 vs C1–C5:
  - Per-guard `coverage_pct` (target **≥ 95%**)
  - Any row flagged **`⚠️ <95% Target`**
  - `gap_backfill_count` & `avg_gap_length_minutes`
  - `permission_revoked_count` & `permission_limited_count`
  - `battery_optimization_exempt` state & OEM `device_model`
- [ ] **90-Minute Silent Guard Alerts:** Inspect topbar **Notifications** (`NO_GPS_PING_90M`) and `GET /api/v1/attendance/monitoring/silent-guards` noting the guard's `last_ping_source` (`native` vs `pwa`).
- [ ] **Client Telemetry & Failed Syncs:** Review `GET /api/v1/attendance/client-errors` and `GET /api/v1/attendance/failed-sync?status=FAILED` for any `native_plugin_error`, `sync_failure`, or `PERMISSION_REVOKED` events.
- [ ] **Guard Check-In Prompt:** Remind pilot guards to tap the daily **10:00 AM** *"Pilot Check: Confirm Tracking Is Active"* notification to verify diagnostics in 5 seconds.

---

## 4. Day 7 Evaluation & Rollout Decision Rule

Evaluate aggregate metrics across Days 1–7 via `GET /api/v1/attendance/pilot-summary`:

1. **GO — Proceed to Full Native Rollout:**
   - Mean coverage of the **5 Native Pilot Guards ≥ 95%** (and each shift achieves zero unexplained silent >90m gaps), **AND**
   - Control PWA guards on comparable routes score significantly lower (`< 95%`, e.g., background screen-lock drops), **AND**
   - Zero unresolved `native_plugin_error` / crash regressions in `client-errors`.
   - **Action:** Distribute signed `app-release.apk` (or Play Store listing via `app-release.aab`) fleet-wide alongside OEM onboarding.
2. **HOLD — Investigate Device-Specific Kills Before Expanding:**
   - Native pilot guards ALSO score **< 95%** overall OR any specific OEM handset (`Xiaomi`, `Huawei`, `Samsung`) drops tracking mid-shift despite the foreground service notification.
   - **Action:** Inspect `BATTERY_OPTIMIZATION_STATE`, `PERMISSION_REVOKED`, `avg_gap_length_minutes`, and Android OEM logs (`adb logcat` + vendor power manager policies) for the failing handset model, refine OEM autostart/service survival mitigation, and re-run a targeted 48-hour verification before full rollout.
