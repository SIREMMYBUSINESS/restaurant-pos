package com.siremmybusiness.restaurantpos;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

/**
 * Durable Android-side storage substrate for the local kitchen hub.
 * The schema intentionally matches the Node hub ticket/event invariants.
 * No network listener is started by this class.
 */
public final class LocalHubStore extends SQLiteOpenHelper {
    private static final String DATABASE_NAME = "restaurant-pos-local-hub.db";
    private static final int DATABASE_VERSION = 1;

    public LocalHubStore(Context context) {
        super(context.getApplicationContext(), DATABASE_NAME, null, DATABASE_VERSION);
        setWriteAheadLoggingEnabled(true);
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        db.setForeignKeyConstraintsEnabled(true);
        // These PRAGMAs return rows. SQLiteDatabase.execSQL rejects statements
        // that produce a result set; execute them through rawQuery instead.
        try (android.database.Cursor ignored = db.rawQuery("PRAGMA synchronous=FULL", null)) {
            while (ignored.moveToNext()) { /* consume configuration result */ }
        }
        try (android.database.Cursor ignored = db.rawQuery("PRAGMA busy_timeout=5000", null)) {
            while (ignored.moveToNext()) { /* consume configuration result */ }
        }
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE local_kitchen_tickets (" +
            "business_id TEXT NOT NULL, outlet_id TEXT NOT NULL, " +
            "local_ticket_id TEXT NOT NULL, order_operation_id TEXT NOT NULL, " +
            "ticket_json TEXT NOT NULL, " +
            "status TEXT NOT NULL CHECK(status IN ('queued','preparing','ready','served')), " +
            "version INTEGER NOT NULL CHECK(version >= 1), " +
            "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, cloud_order_id TEXT, " +
            "PRIMARY KEY(business_id,outlet_id,local_ticket_id), " +
            "UNIQUE(business_id,outlet_id,order_operation_id))"
        );
        db.execSQL(
            "CREATE INDEX local_kitchen_tickets_queue " +
            "ON local_kitchen_tickets(business_id,outlet_id,created_at,local_ticket_id)"
        );
        db.execSQL(
            "CREATE TABLE local_kitchen_events (" +
            "business_id TEXT NOT NULL, outlet_id TEXT NOT NULL, event_id TEXT NOT NULL, " +
            "local_ticket_id TEXT NOT NULL, expected_version INTEGER NOT NULL CHECK(expected_version >= 1), " +
            "status TEXT NOT NULL CHECK(status IN ('preparing','ready','served')), " +
            "device_id TEXT NOT NULL, created_at INTEGER NOT NULL, " +
            "PRIMARY KEY(business_id,outlet_id,event_id), " +
            "FOREIGN KEY(business_id,outlet_id,local_ticket_id) " +
            "REFERENCES local_kitchen_tickets(business_id,outlet_id,local_ticket_id))"
        );
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        throw new IllegalStateException("Explicit local-hub database migration required");
    }
}
