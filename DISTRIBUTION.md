# Guard Portal Android Distribution Guide (`com.corpsec.guardportal`)

This guide covers **(A) Direct APK Distribution** onto company/guard Android phones and **(B) Google Play Store Submission** including Google's mandatory Background Location review requirements.

---

## A. Direct APK Installation on Guard Phones

### Step 1: Enable "Install unknown apps"
Android blocks APKs downloaded via WhatsApp/Chrome until the source app is permitted:
1. Send the signed `app-release.apk` (hosted over HTTPS or shared via company WhatsApp/Files).
2. Tap the `.apk` file to open it.
3. When Android shows *"For your security, your phone currently isn't allowed to install unknown apps from this source"*, tap **Settings**.
4. Toggle **Allow from this source** ON → tap Back → tap **Install**.

*(Optional post-install security: toggle "Allow from this source" back OFF after installation completes.)*

### Step 2: Mandatory First-Run Permission Grant Sequence
Supervisors should verify all three steps on each phone right after installing and logging in:
1. **OEM Battery Optimization Setup (Post-Login Onboarding Screen):**
   - On login, the **Keep Shift Tracking Alive** screen detects the phone manufacturer (`Xiaomi/Redmi`, `Huawei/Honor`, `Samsung`, or generic Android) and displays the exact Settings steps.
   - Tap **Disable Battery Optimization Now** → tap **Allow**.
   - On **Xiaomi/Huawei**, also tap **Open Manufacturer Autostart / Battery Settings** and enable Autostart + No Restrictions / Manual Launch so the OS does not kill the service when the screen locks.
2. **Foreground Location & Notifications (First Clock-In):**
   - Tap **Clock In Now**.
   - Approve **Precise Location → "While using the app"**.
   - On Android 13+, approve **Notifications → Allow** so the shift foreground service status icon can appear.
3. **Background Location ("Allow all the time"):**
   - Immediately after foreground approval on Android 10+, the app displays the **"Allow Background Location for Shifts"** explanation modal.
   - Tap **Continue & Allow** → in Android Location Settings, select **"Allow all the time"**.

### Step 3: What the Persistent Notification Means
While a guard is clocked in on an active shift, Android displays an ongoing notification:

> **Guard tracking active** — *Shift GPS monitoring running (30-min cadence). Tap to return to Guard Portal.*

- This is required by Android 8–14+ (`foregroundServiceType="location"`) so the phone's operating system keeps GPS capture alive when the guard locks their screen or puts the phone in their pocket.
- Guards **must NOT force-stop the app or block its notification channel** during active duty; tapping the notification reopens the Guard Portal immediately.
- Once the guard taps **Clock Out Now**, the foreground service stops automatically and the notification disappears.

---

## B. Google Play Store Submission (`app-release.aab`)

### 1. Required Google Play Console Declarations
- **Permissions Used:** `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `ACCESS_BACKGROUND_LOCATION`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_LOCATION`, `POST_NOTIFICATIONS`.
- **Foreground Service Type:** `location` (active strictly between shift Clock-In and Clock-Out).
- **Data Safety Form:** Declare Location (Precise) and Device/App Diagnostics (`ClientErrorReport`) collected strictly for *App functionality* and *Security / Workforce attendance compliance*; **not** shared with third-party advertisers or data brokers; encrypted in transit over HTTPS (`android:usesCleartextTraffic="false"`).

### 2. Background Location Declaration Text (Copy for Play Console)
Use the following justification in **Policy → App content → Sensitive permissions → Location permissions**:

> **Core Feature Requiring Background Location:**
> CorpSec Guard Portal is an enterprise workforce attendance and guard-patrol verification application used exclusively by employed security officers on active assigned shifts. Security guards patrol client sites and guard posts for 12-hour shifts with their phones locked in pockets or holsters. Between Shift Clock-In and Shift Clock-Out, the app captures GPS checkpoints at 30-minute intervals (and 5-minute intervals while moving) to verify site perimeter compliance, protect lone-worker safety, and reconcile payroll attendance logs.
>
> **Why Foreground-Only Location Is Insufficient:**
> Guards cannot keep their phone screens unlocked continuously for an entire 12-hour day or night shift. If location access stops when the screen locks or another app is opened, perimeter checkpoints and lone-worker safety alerts fail.
>
> **User Transparency & Control:**
> Background location runs strictly while clocked in and displays a persistent *"Guard tracking active"* foreground-service notification at all times. Before requesting `ACCESS_BACKGROUND_LOCATION`, an in-app prominent disclosure screen explains why *"Allow all the time"* is needed and lets guards opt for foreground-only mode. Tracking stops immediately upon Clock-Out. Location data is never used for advertising or sold to third parties.

### 3. Demo Video Requirement for Play Review
Google Play rejects `ACCESS_BACKGROUND_LOCATION` apps unless accompanied by a short unedited screencast (< 60 seconds, uploaded as an unlisted YouTube link in Play Console):
1. Record directly on a physical Android phone or emulator (`adb shell screenrecord` / Android Studio).
2. Show **signing in** as a test guard, tapping **Clock In Now**, showing the **in-app prominent disclosure dialog** (`"Allow Background Location for Shifts"`), tapping **Continue & Allow**, and selecting **"Allow all the time"** in Android System Settings.
3. Lock/background the app briefly, pull down the notification shade showing the persistent **"Guard tracking active"** notification, tap it to return to Guard Portal, and show the captured GPS ping / **Tracking Active** status.
4. *(Supply a working demo guard phone/PIN in Play Console App Access instructions so Google's automated and human reviewers can complete clock-in.)*
