package com.siremmybusiness.restaurantpos;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

/**
 * User-visible lifecycle shell for the Android local hub.
 * This slice deliberately does not open a LAN listener.
 */
public final class LocalHubForegroundService extends Service {
    public static final String ACTION_START = "com.siremmybusiness.restaurantpos.LOCAL_HUB_START";
    public static final String ACTION_STOP = "com.siremmybusiness.restaurantpos.LOCAL_HUB_STOP";
    private static final String CHANNEL_ID = "local_hub";
    private static final int NOTIFICATION_ID = 7314;
    private static volatile String state = "stopped";
    private static volatile String lastError = "";

    public static String getState() { return state; }
    public static String getLastError() { return lastError; }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            state = "stopped";
            lastError = "";
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        state = "starting";
        lastError = "";
        startForeground(NOTIFICATION_ID, notification(
            "Local hub service active",
            "Runtime foundation active. LAN hosting is not enabled yet."
        ));
        try (LocalHubStore store = new LocalHubStore(this)) {
            store.getWritableDatabase();
            LocalHubTlsIdentity.ensureFingerprint();
            state = "foundation_ready";
            updateNotification(
                "Local hub service active",
                "Storage and device identity ready. LAN hosting is not enabled yet."
            );
        } catch (Exception error) {
            state = "error";
            lastError = error.getClass().getSimpleName();
            updateNotification("Local hub unavailable", "Local storage or device identity failed.");
            stopForeground(STOP_FOREGROUND_DETACH);
            stopSelf();
        }
        // No automatic restart in this increment. Recovery policy is a later, explicit slice.
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        if (!"error".equals(state)) state = "stopped";
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Local hub", NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Shows when the local hub runtime service is active.");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
    }

    private Notification notification(String title, String body) {
        Intent stop = new Intent(this, LocalHubForegroundService.class);
        stop.setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(
            this, 1, stop, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        return builder.setSmallIcon(getApplicationInfo().icon)
            .setContentTitle(title)
            .setContentText(body)
            .setOngoing(true)
            .addAction(new Notification.Action.Builder(null, "Stop", stopPending).build())
            .build();
    }

    private void updateNotification(String title, String body) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.notify(NOTIFICATION_ID, notification(title, body));
    }
}
