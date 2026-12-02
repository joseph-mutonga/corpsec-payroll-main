# Guard Portal Field Guide: Offline GPS Tracking & PWA Setup

This handbook explains how to install and operate the **CorpSec Guard Portal** during active duty so every shift location check is captured and delivered reliably — even in areas with poor or zero mobile network.

---

## 1. Why the App Must Stay Open During Shifts

Mobile browsers (Chrome, Safari, Samsung Internet) restrict background scripts when a browser tab is closed or swiped away:

- **While on an active shift**, keep the Guard Portal open on your screen (or keep the screen unlocked/awake when prompted by the app).
- The app uses the **Screen Wake Lock** while you are clocked in so your phone stays ready to capture GPS fixes on schedule (every **5 minutes while moving** and **30 minutes while stationary**).
- If you accidentally close the app, swipe it out of recent apps, or turn off Location/GPS, pings stop being captured. Whenever you reopen the portal on shift, it automatically detects any missed window (>30 minutes), captures an immediate fix, and records a backfill gap marker.
- **iPhone / iPad (Safari) Users:** Apple's Safari enforces a **7-day IndexedDB storage eviction rule** — open the installed Guard Portal app at least once every 7 days (and before every shift) so offline storage is never cleared, and tap **Sync Now** whenever back in coverage because iOS Safari does not support silent Background Sync when closed.

---

## 2. What the "Tracking Active" Banner Means

At the top of your Guard Portal home screen during an active shift, you will see a green/amber status banner:

- **🟢 Tracking Active (Keep App Open):** GPS shift monitoring is running normally.
- **Last Capture Time (`Last capture: HH:MM EAT`):** Shows the most recent GPS fix safely saved on your phone.
- **Pending Sync Count (`Pending sync: N`):**
  - `0` means every captured GPS point has already reached headquarters.
  - `> 0` means your phone is currently offline or in weak signal and holding those fixes safely inside your phone's local database (`GuardTrackingDB` / IndexedDB). **Do not uninstall the app or clear browser data while `Pending sync > 0`.**
- **⚠️ Private Browsing Warning:** If you open the portal in Incognito/Private mode, offline storage cannot persist across reloads. Always use normal browser mode or the installed Home Screen app.

---

## 3. How "Sync Now" Works

Every GPS point is **saved to your phone's IndexedDB database FIRST**, before any upload is attempted:

1. **Automatic Sync:** Whenever mobile data or Wi-Fi returns (or when you return to the app), pending points are automatically compressed (trajectory + delta + MessagePack + gzip) and uploaded in order with idempotent UUIDs.
2. **Manual "Sync Now" Button:** In remote guard posts or basements with brief signal bars, tap **"↻ Sync Now"** next to the pending indicator:
   - Shows a spinning progress indicator while uploading up to 100 points per batch.
   - Displays a **green confirmation toast** once all buffered points reach the server (`Pending sync` drops to `0`).
   - If signal drops mid-upload, nothing is lost — records stay queued locally until a `2xx` confirmation comes back from the server.
   - Any point failing more than 5 upload attempts is flagged cleanly so supervisors can inspect it in Admin rather than blocking newer pings.

---

## 4. How to Install the Guard App (PWA) to Your Home Screen

Installing the app gives you a full-screen dedicated icon and more reliable foreground/Wake Lock behavior:

### Android (Chrome / Edge)
1. Open the Guard Portal link in **Chrome**.
2. Wait for the **"Install CorpSec Guard"** banner at the top/bottom and tap **Install** (or open Chrome menu `⋮` → **Install app** / **Add to Home screen**).
3. Accept **Precise Location ("While using the app" / "Always allow")** when prompted.
4. Launch from the new **Guard Portal** icon on your Home Screen going forward.

### iPhone / iPad (Safari)
1. Open the Guard Portal link in **Safari** (not in-app WhatsApp/Gmail browsers).
2. Tap the **Share** button (square with upward arrow) at the bottom of Safari.
3. Scroll down and tap **Add to Home Screen** → **Add**.
4. Open the app from your Home Screen icon, sign in, and allow **Precise Location**.
