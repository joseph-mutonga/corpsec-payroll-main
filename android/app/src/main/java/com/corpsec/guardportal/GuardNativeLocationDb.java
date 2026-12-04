package com.corpsec.guardportal;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;

/**
 * Durable SQLite offline location store and sync configuration persisted directly
 * on Android storage so GPS captures survive Doze/sleep, offline periods, and WebView suspension.
 */
public class GuardNativeLocationDb extends SQLiteOpenHelper {
    private static final String DB_NAME = "corpsec_guard_native.db";
    private static final int DB_VERSION = 2;
    private static final String TABLE_LOCATIONS = "pending_locations";
    private static final String TABLE_CLOCK_ACTIONS = "pending_clock_actions";
    private static final String PREFS_NAME = "corpsec_native_sync_prefs";

    public static final String DEFAULT_API_ORIGIN = "https://corpsec.store";
    public static final long DEFAULT_INTERVAL_MS = 30L * 60L * 1000L;

    private static volatile GuardNativeLocationDb instance;

    public static final class LocationRecord {
        public long id;
        public String clientUuid;
        public long guardId;
        public double lat;
        public double lng;
        public Double accuracy;
        public Double speed;
        public Double heading;
        public Double batteryLevel;
        public String source;
        public String eventType;
        public String recordedAt;
        public int attempts;
    }

    public static final class ClockActionRecord {
        public long id;
        public String actionUuid;
        public long guardId;
        public String action;
        public Long shiftId;
        public Double latitude;
        public Double longitude;
        public Double accuracy;
        public String recordedAt;
        public int attempts;
    }

    public static GuardNativeLocationDb getInstance(Context context) {
        if (instance == null) {
            synchronized (GuardNativeLocationDb.class) {
                if (instance == null) {
                    instance = new GuardNativeLocationDb(context.getApplicationContext());
                }
            }
        }
        return instance;
    }

    private GuardNativeLocationDb(Context context) {
        super(context, DB_NAME, null, DB_VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS " + TABLE_LOCATIONS + " (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
                "client_uuid TEXT UNIQUE NOT NULL, " +
                "guard_id INTEGER DEFAULT 0, " +
                "lat REAL NOT NULL, " +
                "lng REAL NOT NULL, " +
                "accuracy REAL, " +
                "speed REAL, " +
                "heading REAL, " +
                "battery_level REAL, " +
                "source TEXT, " +
                "event_type TEXT, " +
                "recorded_at TEXT NOT NULL, " +
                "synced INTEGER DEFAULT 0, " +
                "attempts INTEGER DEFAULT 0, " +
                "last_error TEXT, " +
                "created_at_ms INTEGER NOT NULL" +
            ")"
        );
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_pending_loc_synced ON " + TABLE_LOCATIONS + "(synced, id)");
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS " + TABLE_CLOCK_ACTIONS + " (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
                "action_uuid TEXT UNIQUE NOT NULL, " +
                "guard_id INTEGER DEFAULT 0, " +
                "action TEXT NOT NULL, " +
                "shift_id INTEGER, " +
                "latitude REAL, " +
                "longitude REAL, " +
                "accuracy REAL, " +
                "recorded_at TEXT NOT NULL, " +
                "synced INTEGER DEFAULT 0, " +
                "attempts INTEGER DEFAULT 0, " +
                "last_error TEXT, " +
                "created_at_ms INTEGER NOT NULL" +
            ")"
        );
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_pending_clk_synced ON " + TABLE_CLOCK_ACTIONS + "(synced, id)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        onCreate(db);
    }

    public static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public static void saveSessionConfig(
        Context context,
        String authToken,
        String apiOrigin,
        long guardId,
        boolean shiftActive,
        long intervalMs
    ) {
        SharedPreferences.Editor ed = prefs(context).edit();
        if (authToken != null && !authToken.trim().isEmpty()) {
            ed.putString("auth_token", authToken.trim());
        }
        if (apiOrigin != null && apiOrigin.trim().startsWith("https://")) {
            ed.putString("api_origin", apiOrigin.trim().replaceAll("/+$", ""));
        } else if (!prefs(context).contains("api_origin")) {
            ed.putString("api_origin", DEFAULT_API_ORIGIN);
        }
        if (guardId > 0) {
            ed.putLong("guard_id", guardId);
        }
        ed.putBoolean("shift_active", shiftActive);
        if (intervalMs >= 60_000L) {
            ed.putLong("interval_ms", intervalMs);
        }
        ed.apply();
    }

    public static String getAuthToken(Context context) {
        return prefs(context).getString("auth_token", "");
    }

    public static String getApiOrigin(Context context) {
        String raw = prefs(context).getString("api_origin", DEFAULT_API_ORIGIN);
        if (raw == null || raw.trim().isEmpty() || raw.contains("guard.corpsec.store")) {
            return DEFAULT_API_ORIGIN;
        }
        return raw.trim().replaceAll("/+$", "");
    }

    public static long getGuardId(Context context) {
        return prefs(context).getLong("guard_id", 0L);
    }

    public static boolean isShiftActive(Context context) {
        return prefs(context).getBoolean("shift_active", false);
    }

    public static long getIntervalMs(Context context) {
        long val = prefs(context).getLong("interval_ms", DEFAULT_INTERVAL_MS);
        return Math.max(5L * 60L * 1000L, val);
    }

    public static long getLastCaptureMs(Context context) {
        return prefs(context).getLong("last_capture_ms", 0L);
    }

    public static void setLastCaptureMs(Context context, long tsMs) {
        prefs(context).edit().putLong("last_capture_ms", tsMs).apply();
    }

    public static String formatKenyaIso(long millis) {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("Africa/Nairobi"));
        return sdf.format(new Date(millis)) + "+03:00";
    }

    public synchronized String insertLocation(
        long guardId,
        String clientUuid,
        double lat,
        double lng,
        Double accuracy,
        Double speed,
        Double heading,
        Double batteryLevel,
        String source,
        String eventType,
        String recordedAtIso
    ) {
        if (lat < -90.0 || lat > 90.0 || lng < -180.0 || lng > 180.0) {
            return null;
        }
        long nowMs = System.currentTimeMillis();
        String normUuid = (clientUuid != null && !clientUuid.trim().isEmpty())
            ? clientUuid.trim()
            : UUID.randomUUID().toString();
        String normRecAt = (recordedAtIso != null && !recordedAtIso.trim().isEmpty())
            ? recordedAtIso.trim()
            : formatKenyaIso(nowMs);
        String normSrc = (source != null && !source.trim().isEmpty())
            ? source.trim()
            : "native";

        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("client_uuid", normUuid);
        cv.put("guard_id", guardId);
        cv.put("lat", lat);
        cv.put("lng", lng);
        if (accuracy != null) cv.put("accuracy", accuracy);
        if (speed != null && speed >= 0) cv.put("speed", speed);
        if (heading != null && heading >= 0) cv.put("heading", heading);
        if (batteryLevel != null && batteryLevel >= 0) cv.put("battery_level", batteryLevel);
        cv.put("source", normSrc);
        if (eventType != null && !eventType.trim().isEmpty()) cv.put("event_type", eventType.trim());
        cv.put("recorded_at", normRecAt);
        cv.put("synced", 0);
        cv.put("attempts", 0);
        cv.put("created_at_ms", nowMs);

        db.insertWithOnConflict(TABLE_LOCATIONS, null, cv, SQLiteDatabase.CONFLICT_IGNORE);

        // Prune ONLY verified synced rows older than 3 days (never delete unsynced rows)
        long cutoffMs = nowMs - (3L * 24L * 3600L * 1000L);
        db.delete(TABLE_LOCATIONS, "synced = 1 AND created_at_ms < ?", new String[]{String.valueOf(cutoffMs)});
        return normUuid;
    }

    public synchronized int getPendingCount() {
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.rawQuery("SELECT COUNT(*) FROM " + TABLE_LOCATIONS + " WHERE synced = 0", null)) {
            if (c.moveToFirst()) {
                return c.getInt(0);
            }
        }
        return 0;
    }

    public synchronized List<LocationRecord> getPendingBatch(int limit) {
        List<LocationRecord> out = new ArrayList<>();
        int safeLimit = Math.max(1, Math.min(100, limit));
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.rawQuery(
            "SELECT id, client_uuid, guard_id, lat, lng, accuracy, speed, heading, battery_level, source, event_type, recorded_at, attempts " +
                "FROM " + TABLE_LOCATIONS + " WHERE synced = 0 ORDER BY id ASC LIMIT ?",
            new String[]{String.valueOf(safeLimit)}
        )) {
            while (c.moveToNext()) {
                LocationRecord r = new LocationRecord();
                r.id = c.getLong(0);
                r.clientUuid = c.getString(1);
                r.guardId = c.getLong(2);
                r.lat = c.getDouble(3);
                r.lng = c.getDouble(4);
                r.accuracy = c.isNull(5) ? null : c.getDouble(5);
                r.speed = c.isNull(6) ? null : c.getDouble(6);
                r.heading = c.isNull(7) ? null : c.getDouble(7);
                r.batteryLevel = c.isNull(8) ? null : c.getDouble(8);
                r.source = c.getString(9);
                r.eventType = c.getString(10);
                r.recordedAt = c.getString(11);
                r.attempts = c.getInt(12);
                out.add(r);
            }
        }
        return out;
    }

    public synchronized void markSynced(List<String> clientUuids) {
        if (clientUuids == null || clientUuids.isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            ContentValues cv = new ContentValues();
            cv.put("synced", 1);
            cv.put("last_error", (String) null);
            for (String uuid : clientUuids) {
                if (uuid == null) continue;
                db.update(TABLE_LOCATIONS, cv, "client_uuid = ?", new String[]{uuid});
            }
            long cutoffMs = System.currentTimeMillis() - (3L * 24L * 3600L * 1000L);
            db.delete(TABLE_LOCATIONS, "synced = 1 AND created_at_ms < ?", new String[]{String.valueOf(cutoffMs)});
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    public synchronized void recordFailure(List<String> clientUuids, String errorMsg) {
        if (clientUuids == null || clientUuids.isEmpty()) return;
        String safeErr = errorMsg != null ? errorMsg.substring(0, Math.min(240, errorMsg.length())) : "Sync error";
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            for (String uuid : clientUuids) {
                if (uuid == null) continue;
                db.execSQL(
                    "UPDATE " + TABLE_LOCATIONS + " SET attempts = attempts + 1, last_error = ? WHERE client_uuid = ?",
                    new Object[]{safeErr, uuid}
                );
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    public synchronized String insertClockAction(
        long guardId,
        String actionUuid,
        String action,
        Long shiftId,
        Double latitude,
        Double longitude,
        Double accuracy,
        String recordedAtIso
    ) {
        if (!"clock_in".equals(action) && !"clock_out".equals(action)) {
            return null;
        }
        long nowMs = System.currentTimeMillis();
        String normUuid = (actionUuid != null && !actionUuid.trim().isEmpty())
            ? actionUuid.trim()
            : ("clk_" + UUID.randomUUID().toString());
        String normRecAt = (recordedAtIso != null && !recordedAtIso.trim().isEmpty())
            ? recordedAtIso.trim()
            : formatKenyaIso(nowMs);

        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("action_uuid", normUuid);
        cv.put("guard_id", guardId);
        cv.put("action", action);
        if (shiftId != null && shiftId > 0) cv.put("shift_id", shiftId);
        if (latitude != null && longitude != null) {
            cv.put("latitude", latitude);
            cv.put("longitude", longitude);
        }
        if (accuracy != null && accuracy >= 0) cv.put("accuracy", accuracy);
        cv.put("recorded_at", normRecAt);
        cv.put("synced", 0);
        cv.put("attempts", 0);
        cv.put("created_at_ms", nowMs);
        db.insertWithOnConflict(TABLE_CLOCK_ACTIONS, null, cv, SQLiteDatabase.CONFLICT_IGNORE);

        long cutoffMs = nowMs - (3L * 24L * 3600L * 1000L);
        db.delete(TABLE_CLOCK_ACTIONS, "synced = 1 AND created_at_ms < ?", new String[]{String.valueOf(cutoffMs)});
        return normUuid;
    }

    public synchronized int getPendingClockActionsCount() {
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.rawQuery("SELECT COUNT(*) FROM " + TABLE_CLOCK_ACTIONS + " WHERE synced = 0", null)) {
            if (c.moveToFirst()) {
                return c.getInt(0);
            }
        }
        return 0;
    }

    public synchronized List<ClockActionRecord> getPendingClockActions(String actionFilter) {
        List<ClockActionRecord> out = new ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        String sql = "SELECT id, action_uuid, guard_id, action, shift_id, latitude, longitude, accuracy, recorded_at, attempts " +
            "FROM " + TABLE_CLOCK_ACTIONS + " WHERE synced = 0";
        String[] args = null;
        if (actionFilter != null && !actionFilter.isEmpty()) {
            sql += " AND action = ?";
            args = new String[]{actionFilter};
        }
        sql += " ORDER BY id ASC";
        try (Cursor c = db.rawQuery(sql, args)) {
            while (c.moveToNext()) {
                ClockActionRecord r = new ClockActionRecord();
                r.id = c.getLong(0);
                r.actionUuid = c.getString(1);
                r.guardId = c.getLong(2);
                r.action = c.getString(3);
                r.shiftId = c.isNull(4) ? null : c.getLong(4);
                r.latitude = c.isNull(5) ? null : c.getDouble(5);
                r.longitude = c.isNull(6) ? null : c.getDouble(6);
                r.accuracy = c.isNull(7) ? null : c.getDouble(7);
                r.recordedAt = c.getString(8);
                r.attempts = c.getInt(9);
                out.add(r);
            }
        }
        return out;
    }

    public synchronized void markClockActionSynced(String actionUuid) {
        if (actionUuid == null || actionUuid.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("synced", 1);
        cv.put("last_error", (String) null);
        db.update(TABLE_CLOCK_ACTIONS, cv, "action_uuid = ?", new String[]{actionUuid.trim()});
        long cutoffMs = System.currentTimeMillis() - (3L * 24L * 3600L * 1000L);
        db.delete(TABLE_CLOCK_ACTIONS, "synced = 1 AND created_at_ms < ?", new String[]{String.valueOf(cutoffMs)});
    }

    public synchronized void recordClockActionFailure(String actionUuid, String errorMsg) {
        if (actionUuid == null || actionUuid.trim().isEmpty()) return;
        String safeErr = errorMsg != null ? errorMsg.substring(0, Math.min(240, errorMsg.length())) : "Sync error";
        SQLiteDatabase db = getWritableDatabase();
        db.execSQL(
            "UPDATE " + TABLE_CLOCK_ACTIONS + " SET attempts = attempts + 1, last_error = ? WHERE action_uuid = ?",
            new Object[]{safeErr, actionUuid.trim()}
        );
    }

    public synchronized List<String> getSyncedClockActionUuids() {
        List<String> out = new ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.rawQuery(
            "SELECT action_uuid FROM " + TABLE_CLOCK_ACTIONS + " WHERE synced = 1 ORDER BY id DESC LIMIT 100",
            null
        )) {
            while (c.moveToNext()) {
                out.add(c.getString(0));
            }
        }
        return out;
    }
}
