package com.corpsec.guardportal;

import android.Manifest;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import java.util.Calendar;

import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "DeviceCompliance",
    permissions = {
        @Permission(
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION
            },
            alias = "location_fg"
        ),
        @Permission(
            strings = { Manifest.permission.ACCESS_BACKGROUND_LOCATION },
            alias = "location_bg"
        ),
        @Permission(
            strings = { Manifest.permission.POST_NOTIFICATIONS },
            alias = "notifications"
        )
    }
)
public class DeviceCompliancePlugin extends Plugin {

    private boolean isGranted(String perm) {
        return ContextCompat.checkSelfPermission(getContext(), perm) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean isIgnoringBatteryOptimizationsInternal() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true;
        }
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        if (pm == null) return false;
        return pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    private JSObject buildStatusObject() {
        boolean fine = isGranted(Manifest.permission.ACCESS_FINE_LOCATION);
        boolean coarse = isGranted(Manifest.permission.ACCESS_COARSE_LOCATION);
        boolean bg = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
            ? fine
            : isGranted(Manifest.permission.ACCESS_BACKGROUND_LOCATION);
        boolean notif = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            ? true
            : isGranted(Manifest.permission.POST_NOTIFICATIONS);

        JSObject ret = new JSObject();
        ret.put("locationFine", fine);
        ret.put("locationCoarse", coarse);
        ret.put("locationBackground", bg);
        ret.put("postNotifications", notif);
        ret.put("androidSdk", Build.VERSION.SDK_INT);
        ret.put("androidRelease", Build.VERSION.RELEASE != null ? Build.VERSION.RELEASE : "Unknown");
        ret.put("manufacturer", Build.MANUFACTURER != null ? Build.MANUFACTURER : "Unknown");
        ret.put("model", Build.MODEL != null ? Build.MODEL : "Unknown");
        ret.put("ignoringBatteryOptimizations", isIgnoringBatteryOptimizationsInternal());
        ret.put("packageName", getContext().getPackageName());
        return ret;
    }

    @PluginMethod
    public void getPermissionStatus(PluginCall call) {
        call.resolve(buildStatusObject());
    }

    @PluginMethod
    public void requestForegroundLocation(PluginCall call) {
        if (isGranted(Manifest.permission.ACCESS_FINE_LOCATION) || isGranted(Manifest.permission.ACCESS_COARSE_LOCATION)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !isGranted(Manifest.permission.POST_NOTIFICATIONS)) {
                requestPermissionForAlias("notifications", call, "notifAfterFgCallback");
                return;
            }
            JSObject ret = buildStatusObject();
            ret.put("granted", ret.getBoolean("locationFine", false) || ret.getBoolean("locationCoarse", false));
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("location_fg", call, "fgPermCallback");
    }

    @PermissionCallback
    private void fgPermCallback(PluginCall call) {
        boolean fineOrCoarse = isGranted(Manifest.permission.ACCESS_FINE_LOCATION)
            || isGranted(Manifest.permission.ACCESS_COARSE_LOCATION);
        if (fineOrCoarse && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !isGranted(Manifest.permission.POST_NOTIFICATIONS)) {
            requestPermissionForAlias("notifications", call, "notifAfterFgCallback");
            return;
        }
        JSObject ret = buildStatusObject();
        ret.put("granted", fineOrCoarse);
        call.resolve(ret);
    }

    @PermissionCallback
    private void notifAfterFgCallback(PluginCall call) {
        JSObject ret = buildStatusObject();
        ret.put("granted", isGranted(Manifest.permission.ACCESS_FINE_LOCATION) || isGranted(Manifest.permission.ACCESS_COARSE_LOCATION));
        call.resolve(ret);
    }

    @PluginMethod
    public void requestBackgroundLocation(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            JSObject ret = buildStatusObject();
            ret.put("granted", isGranted(Manifest.permission.ACCESS_FINE_LOCATION));
            call.resolve(ret);
            return;
        }
        if (isGranted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)) {
            JSObject ret = buildStatusObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("location_bg", call, "bgPermCallback");
    }

    @PermissionCallback
    private void bgPermCallback(PluginCall call) {
        JSObject ret = buildStatusObject();
        ret.put("granted", ret.getBoolean("locationBackground", false));
        call.resolve(ret);
    }

    @PluginMethod
    public void checkBatteryOptimization(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ignoring", isIgnoringBatteryOptimizationsInternal());
        ret.put("manufacturer", Build.MANUFACTURER != null ? Build.MANUFACTURER : "Unknown");
        ret.put("model", Build.MODEL != null ? Build.MODEL : "Unknown");
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        ret.put("androidRelease", Build.VERSION.RELEASE != null ? Build.VERSION.RELEASE : "Unknown");
        ret.put("packageName", getContext().getPackageName());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || isIgnoringBatteryOptimizationsInternal()) {
            JSObject ret = new JSObject();
            ret.put("ignoring", true);
            ret.put("launchedIntent", false);
            call.resolve(ret);
            return;
        }
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            startActivityForResult(call, intent, "batteryOptResult");
        } catch (Exception ex) {
            try {
                Intent fallback = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                startActivityForResult(call, fallback, "batteryOptResult");
            } catch (Exception ex2) {
                Intent appDetails = new Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getContext().getPackageName())
                );
                startActivityForResult(call, appDetails, "batteryOptResult");
            }
        }
    }

    @ActivityCallback
    private void batteryOptResult(PluginCall call, ActivityResult result) {
        JSObject ret = new JSObject();
        ret.put("ignoring", isIgnoringBatteryOptimizationsInternal());
        ret.put("launchedIntent", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent intent = new Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:" + getContext().getPackageName())
        );
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }

    @PluginMethod
    public void openOemAutostartSettings(PluginCall call) {
        Intent[] oemIntents = new Intent[] {
            new Intent().setComponent(new ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")),
            new Intent().setComponent(new ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity")),
            new Intent().setComponent(new ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity")),
            new Intent().setComponent(new ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity")),
            new Intent().setComponent(new ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"))
        };
        for (Intent candidate : oemIntents) {
            try {
                if (getContext().getPackageManager().resolveActivity(candidate, PackageManager.MATCH_DEFAULT_ONLY) != null) {
                    candidate.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(candidate);
                    JSObject ret = new JSObject();
                    ret.put("opened", "oem");
                    call.resolve(ret);
                    return;
                }
            } catch (Exception ignored) {}
        }
        Intent fallback = new Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:" + getContext().getPackageName())
        );
        fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(fallback);
        JSObject ret = new JSObject();
        ret.put("opened", "app_details");
        call.resolve(ret);
    }

    @PluginMethod
    public void scheduleDailyPilotReminder(PluginCall call) {
        int hour = call.getInt("hour", 10);
        int minute = call.getInt("minute", 0);
        AlarmManager am = (AlarmManager) getContext().getSystemService(Context.ALARM_SERVICE);
        if (am == null) {
            call.resolve(new JSObject().put("scheduled", false));
            return;
        }
        Intent intent = new Intent(getContext(), PilotReminderReceiver.class);
        PendingIntent pi = PendingIntent.getBroadcast(
            getContext(),
            PilotReminderReceiver.NOTIFICATION_ID,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        Calendar cal = Calendar.getInstance();
        cal.set(Calendar.HOUR_OF_DAY, hour);
        cal.set(Calendar.MINUTE, minute);
        cal.set(Calendar.SECOND, 0);
        if (cal.getTimeInMillis() <= System.currentTimeMillis()) {
            cal.add(Calendar.DAY_OF_YEAR, 1);
        }
        am.setInexactRepeating(
            AlarmManager.RTC_WAKEUP,
            cal.getTimeInMillis(),
            AlarmManager.INTERVAL_DAY,
            pi
        );
        JSObject ret = new JSObject();
        ret.put("scheduled", true);
        ret.put("hour", hour);
        ret.put("minute", minute);
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelDailyPilotReminder(PluginCall call) {
        AlarmManager am = (AlarmManager) getContext().getSystemService(Context.ALARM_SERVICE);
        if (am != null) {
            Intent intent = new Intent(getContext(), PilotReminderReceiver.class);
            PendingIntent pi = PendingIntent.getBroadcast(
                getContext(),
                PilotReminderReceiver.NOTIFICATION_ID,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            am.cancel(pi);
        }
        call.resolve(new JSObject().put("cancelled", true));
    }
}
