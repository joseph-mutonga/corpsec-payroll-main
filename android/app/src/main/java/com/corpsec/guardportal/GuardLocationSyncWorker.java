package com.corpsec.guardportal;

import android.content.Context;

import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Doze-safe WorkManager uploader requiring NetworkType.CONNECTED.
 * Runs in the background even when the screen is off or the WebView is closed,
 * draining SQLite pending_locations to /api/locations/batch in FIFO batches of 100.
 */
public class GuardLocationSyncWorker extends Worker {
    public static final String UNIQUE_UPLOAD_WORK = "corpsec_native_loc_upload";
    public static final String PERIODIC_UPLOAD_WORK = "corpsec_native_loc_periodic";

    public GuardLocationSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    public static void enqueueImmediateUpload(Context context) {
        try {
            Constraints netConstraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();
            OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(GuardLocationSyncWorker.class)
                .setConstraints(netConstraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build();
            WorkManager.getInstance(context.getApplicationContext()).enqueueUniqueWork(
                UNIQUE_UPLOAD_WORK,
                ExistingWorkPolicy.REPLACE,
                req
            );
        } catch (Exception ignored) {}
    }

    public static void ensurePeriodicSync(Context context, boolean enable) {
        try {
            WorkManager wm = WorkManager.getInstance(context.getApplicationContext());
            GuardNativeLocationDb db = GuardNativeLocationDb.getInstance(context);
            if (!enable && db.getPendingCount() == 0 && db.getPendingClockActionsCount() == 0) {
                wm.cancelUniqueWork(PERIODIC_UPLOAD_WORK);
                return;
            }
            Constraints netConstraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();
            PeriodicWorkRequest req = new PeriodicWorkRequest.Builder(
                GuardLocationSyncWorker.class,
                15,
                TimeUnit.MINUTES
            )
                .setConstraints(netConstraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build();
            wm.enqueueUniquePeriodicWork(
                PERIODIC_UPLOAD_WORK,
                ExistingPeriodicWorkPolicy.KEEP,
                req
            );
        } catch (Exception ignored) {}
    }

    private int uploadClockActionGroup(
        GuardNativeLocationDb db,
        String origin,
        String token,
        String actionFilter
    ) {
        List<GuardNativeLocationDb.ClockActionRecord> items = db.getPendingClockActions(actionFilter);
        for (GuardNativeLocationDb.ClockActionRecord rec : items) {
            HttpURLConnection conn = null;
            try {
                String path = "clock_in".equals(rec.action) ? "/api/v1/attendance/clock-in" : "/api/v1/attendance/clock-out";
                StringBuilder qs = new StringBuilder("offline_queued=true");
                if (rec.latitude != null && rec.longitude != null) {
                    qs.append("&latitude=").append(URLEncoder.encode(String.valueOf(rec.latitude), "UTF-8"));
                    qs.append("&longitude=").append(URLEncoder.encode(String.valueOf(rec.longitude), "UTF-8"));
                }
                if (rec.accuracy != null) {
                    qs.append("&accuracy=").append(URLEncoder.encode(String.valueOf(rec.accuracy), "UTF-8"));
                }
                if (rec.shiftId != null && rec.shiftId > 0) {
                    qs.append("&shift_id=").append(URLEncoder.encode(String.valueOf(rec.shiftId), "UTF-8"));
                }
                if (rec.recordedAt != null && !rec.recordedAt.isEmpty()) {
                    qs.append("&recorded_at=").append(URLEncoder.encode(rec.recordedAt, "UTF-8"));
                }
                URL url = new URL(origin + path + "?" + qs);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                int code = conn.getResponseCode();
                if ((code >= 200 && code < 300) || code == 400 || code == 409 || code == 422) {
                    db.markClockActionSynced(rec.actionUuid);
                } else if (code == 401 || code == 403) {
                    db.recordClockActionFailure(rec.actionUuid, "Auth HTTP " + code);
                    return -1;
                } else {
                    db.recordClockActionFailure(rec.actionUuid, "HTTP " + code);
                    return 1;
                }
            } catch (Exception ex) {
                db.recordClockActionFailure(rec.actionUuid, ex.getClass().getSimpleName() + ": " + ex.getMessage());
                return 1;
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        return 0;
    }

    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        GuardNativeLocationDb db = GuardNativeLocationDb.getInstance(ctx);
        if (db.getPendingClockActionsCount() == 0 && db.getPendingCount() == 0) {
            return Result.success();
        }

        String token = GuardNativeLocationDb.getAuthToken(ctx);
        if (token == null || token.trim().isEmpty()) {
            return Result.retry();
        }
        String origin = GuardNativeLocationDb.getApiOrigin(ctx);

        int inStatus = uploadClockActionGroup(db, origin, token, "clock_in");
        if (inStatus < 0) return Result.failure();
        if (inStatus > 0) return Result.retry();

        String endpointUrl = origin + "/api/locations/batch";

        while (true) {
            List<GuardNativeLocationDb.LocationRecord> batch = db.getPendingBatch(100);
            if (batch.isEmpty()) {
                int outStatus = uploadClockActionGroup(db, origin, token, "clock_out");
                if (outStatus < 0) return Result.failure();
                if (outStatus > 0) return Result.retry();
                return Result.success();
            }

            List<String> batchUuids = new ArrayList<>(batch.size());
            HttpURLConnection conn = null;
            try {
                JSONArray arr = new JSONArray();
                for (GuardNativeLocationDb.LocationRecord rec : batch) {
                    batchUuids.add(rec.clientUuid);
                    JSONObject item = new JSONObject();
                    item.put("clientUuid", rec.clientUuid);
                    item.put("lat", rec.lat);
                    item.put("lng", rec.lng);
                    if (rec.accuracy != null) item.put("accuracy", rec.accuracy);
                    if (rec.speed != null) item.put("speed", rec.speed);
                    if (rec.heading != null) item.put("heading", rec.heading);
                    if (rec.batteryLevel != null) item.put("batteryLevel", rec.batteryLevel);
                    item.put("capturedAt", rec.recordedAt);
                    item.put("offline_queued", true);
                    item.put("source", rec.source != null ? rec.source : "native");
                    if (rec.eventType != null && !rec.eventType.isEmpty()) {
                        item.put("eventType", rec.eventType);
                    }
                    arr.put(item);
                }

                JSONObject envelope = new JSONObject();
                envelope.put("locations", arr);
                byte[] bodyBytes = envelope.toString().getBytes(StandardCharsets.UTF_8);

                URL url = new URL(endpointUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setFixedLengthStreamingMode(bodyBytes.length);

                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bodyBytes);
                    os.flush();
                }

                int code = conn.getResponseCode();
                if (code >= 200 && code < 300) {
                    StringBuilder sb = new StringBuilder();
                    try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            sb.append(line);
                        }
                    }
                    List<String> verifiedUuids = new ArrayList<>();
                    JSONObject respJson = new JSONObject(sb.toString());
                    if ("ok".equalsIgnoreCase(respJson.optString("status", ""))) {
                        JSONArray confirmed = respJson.optJSONArray("synced_uuids");
                        if (confirmed != null && confirmed.length() > 0) {
                            for (int i = 0; i < confirmed.length(); i++) {
                                String cid = confirmed.optString(i, "");
                                if (!cid.isEmpty()) verifiedUuids.add(cid);
                            }
                        } else if ((respJson.optInt("saved", 0) + respJson.optInt("duplicates_skipped", 0)) >= batchUuids.size()) {
                            verifiedUuids.addAll(batchUuids);
                        }
                    }
                    if (verifiedUuids.isEmpty()) {
                        db.recordFailure(batchUuids, "Server did not confirm synced_uuids");
                        return Result.retry();
                    }
                    db.markSynced(verifiedUuids);
                    continue;
                }
                if (code == 401 || code == 403) {
                    db.recordFailure(batchUuids, "Auth HTTP " + code);
                    return Result.failure();
                }
                db.recordFailure(batchUuids, "HTTP " + code);
                return Result.retry();
            } catch (Exception ex) {
                db.recordFailure(batchUuids, ex.getClass().getSimpleName() + ": " + ex.getMessage());
                return Result.retry();
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        }
    }
}
