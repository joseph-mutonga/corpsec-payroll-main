package com.corpsec.guardportal;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Restores shift capture alarms and pending SQLite sync WorkManager jobs after device reboot or APK update.
 */
public class GuardBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        Context appCtx = context.getApplicationContext();
        if (GuardNativeLocationDb.isShiftActive(appCtx)) {
            GuardLocationCaptureReceiver.scheduleNext(appCtx, GuardNativeLocationDb.getIntervalMs(appCtx));
            GuardLocationSyncWorker.ensurePeriodicSync(appCtx, true);
        }
        if (GuardNativeLocationDb.getInstance(appCtx).getPendingCount() > 0) {
            GuardLocationSyncWorker.enqueueImmediateUpload(appCtx);
        }
    }
}
