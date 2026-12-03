package com.corpsec.guardportal;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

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

        if (shiftActive) {
            GuardLocationCaptureReceiver.scheduleNext(getContext(), GuardNativeLocationDb.getIntervalMs(getContext()));
            GuardLocationSyncWorker.ensurePeriodicSync(getContext(), true);
        } else {
            GuardLocationCaptureReceiver.cancel(getContext());
            GuardLocationSyncWorker.ensurePeriodicSync(getContext(), false);
        }

        int pending = GuardNativeLocationDb.getInstance(getContext()).getPendingCount();
        if (pending > 0) {
            GuardLocationSyncWorker.enqueueImmediateUpload(getContext());
        }

        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("shiftActive", shiftActive);
        ret.put("pendingCount", pending);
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
    public void flushNow(PluginCall call) {
        int pending = GuardNativeLocationDb.getInstance(getContext()).getPendingCount();
        if (pending > 0) {
            GuardLocationSyncWorker.enqueueImmediateUpload(getContext());
        }
        JSObject ret = new JSObject();
        ret.put("enqueued", pending > 0);
        ret.put("pendingCount", pending);
        call.resolve(ret);
    }

    @PluginMethod
    public void getPendingStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("pendingCount", GuardNativeLocationDb.getInstance(getContext()).getPendingCount());
        ret.put("shiftActive", GuardNativeLocationDb.isShiftActive(getContext()));
        ret.put("lastCaptureMs", GuardNativeLocationDb.getLastCaptureMs(getContext()));
        call.resolve(ret);
    }
}
