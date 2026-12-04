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
        GuardNativeLocationDb db = GuardNativeLocationDb.getInstance(appCtx);
        boolean hasPending = db.getPendingCount() > 0 || db.getPendingClockActionsCount() > 0;
        if (GuardNativeLocationDb.isShiftActive(appCtx) || hasPending) {
            if (GuardNativeLocationDb.isShiftActive(appCtx)) {
                GuardLocationCaptureReceiver.scheduleNext(appCtx, GuardNativeLocationDb.getIntervalMs(appCtx));
            }
            GuardLocationSyncWorker.ensurePeriodicSync(appCtx, true);
        }
        if (hasPending) {
            GuardLocationSyncWorker.enqueueImmediateUpload(appCtx);
        }
    }
}
