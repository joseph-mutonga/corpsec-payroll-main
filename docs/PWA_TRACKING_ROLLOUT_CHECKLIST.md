# Guard PWA Offline Tracking — Staged Rollout Checklist

**Target Outcome:** Achieve **≥ 95% shift tracking data completeness** (`received valid pings / expected shift pings`) across active guard shifts without silent outages or dropped offline queues.

---

## Phase 0 — Pre-Deployment Verification (Complete Before Pilot)

- [ ] **Service Worker & Offline Shell:** Confirm `/guard-sw.js` (`GUARD_SW_VERSION = '20261202_v8'`) precaches `/portal`, `/static/js/dexie.min.js`, `error-reporter.js`, `guard-db.js`, `msgpack-trajectory.js`, `sync-engine.js`, and `portal.js` so `/portal` opens cleanly in Airplane Mode.
- [ ] **Client Error Telemetry Active:** Confirm `POST /api/locations/client-errors` and `GET /api/v1/attendance/client-errors` are reachable and capturing `sync_failure`, `capture_error`, `unhandled_exception`, and `unhandled_rejection` with device/browser metadata.
- [ ] **90-Minute Silent Guard Monitor Running:** Confirm `_shift_grace_monitor_loop` invokes `monitor_silent_active_shifts(db, silence_minutes=90)` every 60s and surfaces `NO_GPS_PING_90M` alerts in `GET /api/v1/attendance/notifications` and `GET /api/v1/attendance/monitoring/silent-guards`.
- [ ] **localStorage Migration Verified:** Confirm `migrateLocalStorageLocationsToIdb()` automatically runs on first portal load after deploy, imports legacy `guard_offline_location_queue_v1*` records into `GuardTrackingDB.locations`, removes migrated `localStorage` keys, and avoids duplicate uploads via `clientUuid`.
- [ ] **Supervisor Briefing:** Share [docs/GUARD_APP_FIELD_GUIDE.md](./GUARD_APP_FIELD_GUIDE.md) with supervisors and pilot guards.

---

## Phase 1 — Staged Canary Pilot (5 Test Guards × 7 Days)

Select **5 representative pilot guards** (e.g., 2 stationary urban day guards, 2 night-shift guards in fringe signal areas, 1 roving/iOS Safari guard):

- [ ] **Day 0 Onboarding:**
  - Verify each of the 5 guards installs the Guard Portal PWA to their Home Screen and grants **Location** permission (verify in Admin/Guard Hidden Diagnostics: 5 rapid taps on brand header or `#diagnostics`).
  - Confirm **Persistent Storage (`navigator.storage.persist()`)** shows granted/enabled where supported and any legacy `localStorage` queue migrated cleanly (`Pending sync` accurate).
  - Run one 5-minute Airplane Mode test per pilot device: capture 1 fix while offline, reconnect, verify `Pending sync` drops to `0` and appears in **Geofence Audit**.
- [ ] **Daily Checkpoints (Days 1–7):**
  - Inspect **Admin → Attendance → Shift Tracking Coverage & Data Completeness** (`GET /api/v1/attendance/data-completeness`) daily for the 5 pilot guards.
  - Monitor `GET /api/v1/attendance/monitoring/silent-guards?silence_minutes=90` and topbar notification bell (`NO_GPS_PING_90M`) for app kills or turned-off devices.
  - Review **Admin → Failed Location Syncs (`>5 retries`)** (`GET /api/v1/attendance/failed-sync`) and **Client Error Telemetry** (`GET /api/v1/attendance/client-errors`) in Supervisor Diagnostics (`Ctrl+Shift+D` / `#diagnostics`).
- [ ] **Day 7 Exit Gate (Must All Pass Before Full Rollout):**
  - [ ] **Data Completeness ≥ 95%:** Mean completeness ratio across the 5 pilot guards over Days 2–7 reaches **≥ 95%** of expected pings received.
  - [ ] **Zero Lost Offline Buffering:** Every simulated or real dead-zone period uploads chronologically on reconnect without duplicates.
  - [ ] **Silent Outage Alerts < 5% of Shifts:** Any `NO_GPS_PING_90M` triggers correlate strictly to real phone power-off or guard swiping app closed (zero false positives).
  - [ ] **Unhandled Telemetry Errors Near Zero:** No recurring `unhandled_exception`, `sync_failure`, or `capture_error` blockers remaining.

---

## Phase 2 — Full Fleet Rollout

- [ ] Announce upgrade window and distribute quick-start PWA install & "Keep App Open + Sync Now" instructions to all sites/supervisors.
- [ ] Instruct guards to open `/portal` while on Wi-Fi or normal data once so `guard-sw.js` activates and runs automatic `localStorage` → `GuardTrackingDB` migration.
- [ ] Monitor company-wide `data-completeness`, `silent-guards`, `failed-sync`, and `client-errors` every morning for the first **14 days post-rollout** until fleet completeness stabilizes at **≥ 95%**.
