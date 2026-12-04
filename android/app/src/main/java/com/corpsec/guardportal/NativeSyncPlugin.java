package com.corpsec.guardportal;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.List;

/**
 * Capacitor bridge exposing durable native SQLite queueing, Doze-proof shift capture scheduling,
 * and WorkManager CONNECTED auto-sync to the Guard Portal WebView.
 */
@CapacitorPlugin(name = "NativeSync")
public class NativeSyncPlugin extends Plugin {

    @PluginMethod
    public void setSessionConfig(PluginCall call) {
        String authToken = call.getString("authToken", "");
        String apiOrigin = call.getString("apiOrigin", GuardNativeLocationDb.DEFAULT_API_ORIGIN);
        long guardId = call.getInt("guardId", 0);
        boolean shiftActive = Boolean.TRUE.equals(call.getBoolean("shiftActive", false));
        long intervalMs = call.getInt("intervalMs", (int) GuardNativeLocationDb.DEFAULT_INTERVAL_MS);

        GuardNativeLocationDb.saveSessionConfig(
            getContext(),
            authToken,
            apiOrigin,
            guardId,
            shiftActive,
            intervalMs
        );

        GuardNativeLocationDb db = GuardNativeLocationDb.getInstance(getContext());
        int pending = db.getPendingCount();
        int pendingClock = db.getPendingClockActionsCount();
        boolean hasPending = (pending + pendingClock) > 0;

        if (shiftActive) {
            GuardLocationCaptureReceiver.scheduleNext(getContext(), GuardNativeLocationDb.getIntervalMs(getContext()));
        } else {
            GuardLocationCaptureReceiver.cancel(getContext());
        }
        GuardLocationSyncWorker.ensurePeriodicSync(getContext(), shiftActive || hasPending);

        if (hasPending) {
            GuardLocationSyncWorker.enqueueImmediateUpload(getContext());
        }

        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("shiftActive", shiftActive);
        ret.put("pendingCount", pending);
        ret.put("pendingClockCount", pendingClock);
        call.resolve(ret);
    }

    @PluginMethod
    public void enqueueLocation(PluginCall call) {
        Double lat = call.getDouble("lat");
        Double lng = call.getDouble("lng");
        if (lat == null || lng == null) {
            call.reject("Missing coordinates");
            return;
        }
        String clientUuid = call.getString("clientUuid", "");
        Double accuracy = call.getDouble("accuracy");
        Double speed = call.getDouble("speed");
        Double heading = call.getDouble("heading");
        Double batteryLevel = call.getDouble("batteryLevel");
        String recordedAt = call.getString("recordedAt", "");
        String source = call.getString("source", "native");
        String eventType = call.getString("eventType", "");

        long guardId = GuardNativeLocationDb.getGuardId(getContext());
        String savedUuid = GuardNativeLocationDb.getInstance(getContext()).insertLocation(
            guardId,
            clientUuid,
            lat,
            lng,
            accuracy,
            speed,
            heading,
            batteryLevel,
            source,
            eventType,
            recordedAt
        );
        GuardNativeLocationDb.setLastCaptureMs(getContext(), System.currentTimeMillis());
        GuardLocationSyncWorker.enqueueImmediateUpload(getContext());

        JSObject ret = new JSObject();
        ret.put("ok", savedUuid != null);
        ret.put("clientUuid", savedUuid);
        ret.put("pendingCount", GuardNativeLocationDb.getInstance(getContext()).getPendingCount());
        call.resolve(ret);
    }

    @PluginMethod
    public void enqueueClockAction(PluginCall call) {
        String actionUuid = call.getString("actionUuid", "");
        String action = call.getString("action", "");
        if (!"clock_in".equals(action) && !"clock_out".equals(action)) {
            call.reject("Invalid clock action");
            return;
        }
        Integer shiftIdInt = call.getInt("shiftId");
        Long shiftId = (shiftIdInt != null && shiftIdInt > 0) ? shiftIdInt.longValue() : null;
        Double lat = call.getDouble("lat");
        Double lng = call.getDouble("lng");
        Double accuracy = call.getDouble("accuracy");
        String recordedAt = call.getString("recordedAt", "");

        long guardId = GuardNativeLocationDb.getGuardId(getContext());
        GuardNativeLocationDb db = GuardNativeLocationDb.getInstance(getContext());
        String savedUuid = db.insertClockAction(
            guardId,
            actionUuid,
            action,
            shiftId,
            lat,
            lng,
            accuracy,
            recordedAt
        );
        boolean active = "clock_in".equals(action);
        GuardNativeLocationDb.prefs(getContext()).edit().putBoolean("shift_active", active).apply();
        if (active) {
            GuardLocationCaptureReceiver.scheduleNext(getContext(), GuardNativeLocationDb.getIntervalMs(getContext()));
        } else {
            GuardLocationCaptureReceiver.cancel(getContext());
        }
        GuardLocationSyncWorker.ensurePeriodicSync(getContext(), true);
        GuardLocationSyncWorker.enqueueImmediateUpload(getContext());

        JSObject ret = new JSObject();
        ret.put("ok", savedUuid != null);
        ret.put("actionUuid", savedUuid);
        ret.put("pendingClockCount", db.getPendingClockActionsCount());
        call.resolve(ret);
    }

    @PluginMethod
    public void flushNow(PluginCall call) {
        GuardNativeLocationDb db = GuardNativeLocationDb.getInstance(getContext());
        int pending = db.getPendingCount();
        int pendingClock = db.getPendingClockActionsCount();
        if (pending > 0 || pendingClock > 0) {
            GuardLocationSyncWorker.enqueueImmediateUpload(getContext());
        }
        JSObject ret = new JSObject();
        ret.put("enqueued", (pending + pendingClock) > 0);
        ret.put("pendingCount", pending);
        ret.put("pendingClockCount", pendingClock);
        call.resolve(ret);
    }

    @PluginMethod
    public void getPendingStatus(PluginCall call) {
        GuardNativeLocationDb db = GuardNativeLocationDb.getInstance(getContext());
        JSArray syncedClockIds = new JSArray();
        List<String> syncedList = db.getSyncedClockActionUuids();
        for (String id : syncedList) {
            syncedClockIds.put(id);
        }
        JSObject ret = new JSObject();
        ret.put("pendingCount", db.getPendingCount());
        ret.put("pendingClockCount", db.getPendingClockActionsCount());
        ret.put("syncedClockActionIds", syncedClockIds);
        ret.put("shiftActive", GuardNativeLocationDb.isShiftActive(getContext()));
        ret.put("lastCaptureMs", GuardNativeLocationDb.getLastCaptureMs(getContext()));
        call.resolve(ret);
    }
}
