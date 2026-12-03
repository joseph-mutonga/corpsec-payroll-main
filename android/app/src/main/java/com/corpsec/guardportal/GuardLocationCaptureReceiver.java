package com.corpsec.guardportal;

import android.Manifest;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;

import androidx.core.content.ContextCompat;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;
import com.google.android.gms.tasks.CancellationTokenSource;

import java.util.UUID;

/**
 * AlarmManager wakeup receiver that runs during active shifts even when the phone is
 * locked / in Android Doze sleep mode or offline, writes the GPS fix directly to native
 * SQLite storage, reschedules the next 30-min check, and queues WorkManager network upload.
 */
public class GuardLocationCaptureReceiver extends BroadcastReceiver {
    private static final int ALARM_REQUEST_CODE = 44201;

    public static void scheduleNext(Context context, long delayMs) {
        Context appCtx = context.getApplicationContext();
        if (!GuardNativeLocationDb.isShiftActive(appCtx)) {
            cancel(appCtx);
            return;
        }
        AlarmManager am = (AlarmManager) appCtx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;

        Intent intent = new Intent(appCtx, GuardLocationCaptureReceiver.class);
        PendingIntent pi = PendingIntent.getBroadcast(
            appCtx,
            ALARM_REQUEST_CODE,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        long triggerAtMs = System.currentTimeMillis() + Math.max(5L * 60L * 1000L, delayMs);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi);
        } else {
            am.set(AlarmManager.RTC_WAKEUP, triggerAtMs, pi);
        }
    }

    public static void cancel(Context context) {
        Context appCtx = context.getApplicationContext();
        AlarmManager am = (AlarmManager) appCtx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        Intent intent = new Intent(appCtx, GuardLocationCaptureReceiver.class);
        PendingIntent pi = PendingIntent.getBroadcast(
            appCtx,
            ALARM_REQUEST_CODE,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        am.cancel(pi);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        Context appCtx = context.getApplicationContext();
        if (!GuardNativeLocationDb.isShiftActive(appCtx)) {
            return;
        }

        long intervalMs = GuardNativeLocationDb.getIntervalMs(appCtx);
        scheduleNext(appCtx, intervalMs);

        boolean hasFine = ContextCompat.checkSelfPermission(appCtx, Manifest.permission.ACCESS_FINE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
        boolean hasCoarse = ContextCompat.checkSelfPermission(appCtx, Manifest.permission.ACCESS_COARSE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
        if (!hasFine && !hasCoarse) {
            return;
        }

        final PendingResult pendingResult = goAsync();
        PowerManager pm = (PowerManager) appCtx.getSystemService(Context.POWER_SERVICE);
        final PowerManager.WakeLock wakeLock = pm != null
            ? pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CorpSecGuardPortal::LocationCapture")
            : null;
        if (wakeLock != null) {
            try {
                wakeLock.acquire(20_000L);
            } catch (Exception ignored) {}
        }

        final FusedLocationProviderClient fused = LocationServices.getFusedLocationProviderClient(appCtx);
        final CancellationTokenSource cts = new CancellationTokenSource();

        try {
            int priority = hasFine ? Priority.PRIORITY_HIGH_ACCURACY : Priority.PRIORITY_BALANCED_POWER_ACCURACY;
            fused.getCurrentLocation(priority, cts.getToken())
                .addOnSuccessListener(loc -> {
                    if (loc != null) {
                        persistAndEnqueue(appCtx, loc, "AUTO_30MIN");
                        finishAsync(pendingResult, wakeLock);
                    } else {
                        fallbackLastLocation(appCtx, fused, pendingResult, wakeLock);
                    }
                })
                .addOnFailureListener(err -> fallbackLastLocation(appCtx, fused, pendingResult, wakeLock));
        } catch (SecurityException se) {
            finishAsync(pendingResult, wakeLock);
        } catch (Exception ex) {
            fallbackLastLocation(appCtx, fused, pendingResult, wakeLock);
        }
    }

    private void fallbackLastLocation(
        Context appCtx,
        FusedLocationProviderClient fused,
        PendingResult pendingResult,
        PowerManager.WakeLock wakeLock
    ) {
        try {
            fused.getLastLocation()
                .addOnSuccessListener(lastLoc -> {
                    Location chosen = lastLoc != null ? lastLoc : readPlatformLastKnown(appCtx);
                    if (chosen != null) {
                        persistAndEnqueue(appCtx, chosen, "AUTO_30MIN");
                    }
                    finishAsync(pendingResult, wakeLock);
                })
                .addOnFailureListener(err -> {
                    Location chosen = readPlatformLastKnown(appCtx);
                    if (chosen != null) {
                        persistAndEnqueue(appCtx, chosen, "AUTO_30MIN");
                    }
                    finishAsync(pendingResult, wakeLock);
                });
        } catch (SecurityException se) {
            finishAsync(pendingResult, wakeLock);
        }
    }

    private Location readPlatformLastKnown(Context appCtx) {
        try {
            LocationManager lm = (LocationManager) appCtx.getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) return null;
            Location gps = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            Location net = lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER);
            if (gps != null && net != null) {
                return gps.getTime() >= net.getTime() ? gps : net;
            }
            return gps != null ? gps : net;
        } catch (SecurityException ignored) {
            return null;
        }
    }

    private void persistAndEnqueue(Context appCtx, Location loc, String source) {
        long nowMs = System.currentTimeMillis();
        Double battPct = readBatteryPercent(appCtx);
        long guardId = GuardNativeLocationDb.getGuardId(appCtx);
        GuardNativeLocationDb.getInstance(appCtx).insertLocation(
            guardId,
            UUID.randomUUID().toString(),
            loc.getLatitude(),
            loc.getLongitude(),
            loc.hasAccuracy() ? (double) Math.round(loc.getAccuracy()) : null,
            loc.hasSpeed() ? (double) loc.getSpeed() : null,
            loc.hasBearing() ? (double) loc.getBearing() : null,
            battPct,
            source,
            null,
            GuardNativeLocationDb.formatKenyaIso(nowMs)
        );
        GuardNativeLocationDb.setLastCaptureMs(appCtx, nowMs);
        GuardLocationSyncWorker.enqueueImmediateUpload(appCtx);
    }

    private Double readBatteryPercent(Context appCtx) {
        try {
            Intent batt = appCtx.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (batt == null) return null;
            int level = batt.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = batt.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            if (level >= 0 && scale > 0) {
                return (double) Math.round((level * 100.0) / scale);
            }
        } catch (Exception ignored) {}
        return null;
    }

    private void finishAsync(PendingResult pendingResult, PowerManager.WakeLock wakeLock) {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {}
        try {
            pendingResult.finish();
        } catch (Exception ignored) {}
    }
}
