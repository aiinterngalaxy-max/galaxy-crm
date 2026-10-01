package com.galaxyhomeautomation.crm;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.PendingIntent;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.telephony.PhoneStateListener;
import android.telephony.TelephonyManager;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationAvailability;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Calendar;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Captures location AND writes it to Firestore entirely in native code —
 * deliberately never round-tripping through the app's WebView/JS layer.
 *
 * The previous design (@capacitor-community/background-geolocation) captured
 * location natively but delivered it back into JS to actually perform the
 * Firestore write via the Firebase JS SDK. That works fine with the screen
 * on, but Android's WebView renders in its own process, separate from this
 * app's main process — and many phones (aggressive OEM battery managers
 * especially, but not only those) suspend that renderer process the moment
 * the screen locks, even though this Service and its foreground notification
 * stay alive the whole time. The result: location kept being *found*, but
 * never *reported*, and the CRM correctly showed the employee as stale.
 *
 * Writing straight to Firestore's REST API from here sidesteps that
 * entirely — nothing here depends on the WebView being awake.
 *
 * Uses the same public Firebase Web API key the CRM's own website already
 * ships in its JS bundle (Firebase API keys identify a project, they don't
 * grant access on their own — firestore.rules is what actually authorizes
 * this write, restricted to only the lastLocation/lastLocationAt/deviceStatus
 * fields on employees/{id}, same as the web check-in page).
 */
public class NativeLocationService extends Service {

    private static final String TAG = "NativeLocationService";

    private static final String TRACKING_CHANNEL_ID = "galaxy_location_tracking";
    private static final int TRACKING_NOTIFICATION_ID = 8721;

    private static final String ALERT_CHANNEL_ID = "galaxy_location_lost";
    private static final int ALERT_NOTIFICATION_ID = 8722;

    private static final String PROJECT_ID = "galaxy-crm-7d4dc";
    private static final String API_KEY = "AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU";

    // Balanced power (network/cell-based positioning, not raw GPS polling) —
    // a home-automation field app doesn't need meter-level precision, and
    // this draws noticeably less battery than PRIORITY_HIGH_ACCURACY.
    private static final long INTERVAL_MS = 45_000;

    // How long with no successful write before this phone starts nagging —
    // comfortably above the CRM's own 90s staleness threshold, so a single
    // slow request never triggers it.
    private static final long ALERT_AFTER_MS = 3 * 60_000;
    private static final long ALERT_REPEAT_MS = 15_000;
    private static final long WATCHDOG_INTERVAL_MS = 20_000;

    // Survives this Service being killed and auto-restarted by the OS
    // (START_STICKY redelivers with a null Intent, losing any extras) —
    // without this, a restart on an aggressive OEM (MIUI especially) would
    // keep the tracking notification showing and keep fetching location,
    // but silently forget *whose* record to write to, forever.
    // Work hours (phone's local time): location is only tracked from 10:00 to 21:00. Outside them the service stays
    // alive but idle — no location requests, no writes, no alerts — and wakes itself at the next boundary.
    static final int WORK_START_HOUR = 10;
    static final int WORK_END_HOUR = 21;
    static final String ACTION_SCHEDULE = "com.galaxyhomeautomation.crm.LOCATION_SCHEDULE";
    private static final long SCHEDULE_CHECK_MS = 60_000;

    // "Still here" signal. A phone lying idle (screen off, not moving) gets few or no new fixes from Android, so with
    // location ON it would look lost on the CRM. Every few minutes the service reports that it is alive (and whether
    // location is on) without claiming a fresh position: every 2 min while the CPU is awake, and by a Doze-safe alarm
    // every 10 min while the phone sleeps. The CRM shows such a phone as "on · idle", not lost.
    static final String ACTION_HEARTBEAT = "com.galaxyhomeautomation.crm.LOCATION_HEARTBEAT";
    private static final long HEARTBEAT_MS = 2 * 60_000;
    private static final long HEARTBEAT_ALARM_MS = 10 * 60_000;
    private String appVersion = "?";
    private volatile boolean updatesActive = false;

    static boolean inWorkHours() {
        int hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY);
        return hour >= WORK_START_HOUR && hour < WORK_END_HOUR;
    }

    private static final String PREFS_NAME = "native_location_service";
    private static final String PREF_EMPLOYEE_ID = "employeeId";

    private FusedLocationProviderClient fusedClient;
    private LocationCallback locationCallback;
    private ExecutorService writeExecutor;
    private String employeeId;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private volatile long lastSuccessMillis = 0;
    private volatile boolean alerting = false;

    // Test-build-only device status (see TeamMapPage.tsx's on-call/screen
    // badges) — degrades gracefully to "unknown" if READ_PHONE_STATE was
    // never granted, since call state is a nice-to-have, not a blocker for
    // location sharing itself.
    private volatile boolean hasLocation = false;
    private volatile double lastLat;
    private volatile double lastLng;
    private volatile boolean onCall = false;
    private volatile boolean screenOn = true;

    // When the last REAL fix arrived, and whether the phone's Location switch is off. A position is only ever re-sent
    // with a fresh "last seen" while location is on and the last fix is recent — otherwise an employee who switched
    // location off would keep showing as Live on the CRM (screen on/off and call changes used to re-send the old fix).
    private volatile long lastFixMillis = 0;
    private volatile boolean locationOff = false;
    private BroadcastReceiver locationSwitchReceiver;
    private TelephonyManager telephonyManager;
    private PhoneStateListener phoneStateListener;
    private BroadcastReceiver screenReceiver;

    private final Runnable watchdog = new Runnable() {
        @Override
        public void run() {
            if (inWorkHours() && lastSuccessMillis > 0 && System.currentTimeMillis() - lastSuccessMillis > ALERT_AFTER_MS) {
                startAlert();
            }
            handler.postDelayed(this, WATCHDOG_INTERVAL_MS);
        }
    };

    private final Runnable heartbeat = new Runnable() {
        @Override
        public void run() {
            sendHeartbeat();
            handler.postDelayed(this, HEARTBEAT_MS);
        }
    };

    /** status-only write that stamps deviceStatus.heartbeatAt (never lastLocationAt) — "the app is alive" */
    private void sendHeartbeat() {
        if (employeeId == null || !inWorkHours()) return;
        locationOff = !isLocationSwitchOn();
        final String id = employeeId;
        final double lat = lastLat;
        final double lng = lastLng;
        final boolean call = onCall;
        final boolean screen = screenOn;
        final boolean off = locationOff;
        writeExecutor.execute(() -> writeLocation(id, lat, lng, call, screen, off, false));
    }

    private void scheduleHeartbeatAlarm() {
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        Intent intent = new Intent(this, NativeLocationService.class).setAction(ACTION_HEARTBEAT);
        PendingIntent pi = PendingIntent.getService(this, 3, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + HEARTBEAT_ALARM_MS, pi);
    }

    // Backup for the alarm: re-checks the work-hours schedule every minute while the CPU is awake.
    private final Runnable scheduleCheck = new Runnable() {
        @Override
        public void run() {
            applySchedule();
            handler.postDelayed(this, SCHEDULE_CHECK_MS);
        }
    };

    private final Runnable alertPoster = new Runnable() {
        @Override
        public void run() {
            if (!alerting) return;
            postAlertNotification();
            handler.postDelayed(this, ALERT_REPEAT_MS);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        fusedClient = LocationServices.getFusedLocationProviderClient(this);
        try { appVersion = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception ignored) { }
        writeExecutor = Executors.newSingleThreadExecutor();
        createChannels();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_HEARTBEAT.equals(intent.getAction()) && employeeId != null) {
            sendHeartbeat();
            scheduleHeartbeatAlarm();
            return START_STICKY;
        }
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (intent != null && intent.hasExtra("employeeId")) {
            employeeId = intent.getStringExtra("employeeId");
            prefs.edit().putString(PREF_EMPLOYEE_ID, employeeId).apply();
            // Genuinely fresh start (the JS side just called start()) — a
            // clean grace period is correct here, since nothing has had a
            // chance to write yet.
            lastSuccessMillis = System.currentTimeMillis();
        } else if (employeeId == null) {
            // A restart with no extras: either the OS killed and revived us
            // (START_STICKY), or something else started this Service without
            // an id. Recover the last known employee rather than running
            // blind and never writing again.
            employeeId = prefs.getString(PREF_EMPLOYEE_ID, null);
            if (employeeId == null) {
                Log.w(TAG, "Restarted with no employeeId available; stopping.");
                stopSelf();
                return START_NOT_STICKY;
            }
            // Deliberately NOT resetting lastSuccessMillis here: if writes
            // were already failing before this restart, the watchdog should
            // keep counting from when they actually last succeeded, not
            // forget that on every kill+restart cycle.
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(TRACKING_NOTIFICATION_ID, trackingNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
            } else {
                startForeground(TRACKING_NOTIFICATION_ID, trackingNotification());
            }
        } catch (Exception e) {
            // Android 14+ refuses to start location tracking from the background (after a reboot) unless location is
            // allowed "all the time": ask the employee to open the app instead of failing silently.
            Log.w(TAG, "Could not start in the foreground", e);
            postResumeNotification();
            stopSelf();
            return START_NOT_STICKY;
        }

        startDeviceStatusMonitoring();
        applySchedule();
        handler.removeCallbacks(scheduleCheck);
        handler.postDelayed(scheduleCheck, SCHEDULE_CHECK_MS);
        handler.removeCallbacks(heartbeat);
        handler.postDelayed(heartbeat, 5_000);
        scheduleHeartbeatAlarm();
        handler.removeCallbacks(watchdog);
        handler.postDelayed(watchdog, WATCHDOG_INTERVAL_MS);

        // If the OS kills this process, restart it — the restart above
        // recovers employeeId from SharedPreferences (the intent that
        // originally started us is gone), so tracking actually resumes
        // instead of running blind with a persistent notification and no
        // idea whose record to write to.
        return START_STICKY;
    }

    private Notification trackingNotification() {
        boolean on = inWorkHours();
        return new NotificationCompat.Builder(this, TRACKING_CHANNEL_ID)
                .setContentTitle(on ? "Galaxy CRM is tracking your location" : "Location sharing paused")
                .setContentText(on ? "Your location is being shared with your team (10 AM – 9 PM)."
                        : "Not tracking outside work hours — resumes automatically at 10 AM.")
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setOngoing(true)
                .build();
    }

    /**
     * Starts or stops location requests for the work-hours window and books an alarm for the next boundary (10:00 or
     * 21:00). Called on start, every minute, on screen-on, and by that alarm — so a late alarm in Doze is caught up as
     * soon as the employee picks up the phone.
     */
    private synchronized void applySchedule() {
        boolean on = inWorkHours();
        if (on && !updatesActive) {
            startLocationUpdates();
            refreshNotification();
        } else if (!on && updatesActive) {
            stopLocationUpdates();
            stopAlert();
            refreshNotification();
            writeOffHours();
        }
        scheduleNextBoundary();
    }

    private void refreshNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.notify(TRACKING_NOTIFICATION_ID, trackingNotification());
    }

    private void scheduleNextBoundary() {
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        Calendar next = Calendar.getInstance();
        int hour = next.get(Calendar.HOUR_OF_DAY);
        int target = hour < WORK_START_HOUR ? WORK_START_HOUR : hour < WORK_END_HOUR ? WORK_END_HOUR : WORK_START_HOUR;
        if (hour >= WORK_END_HOUR) next.add(Calendar.DAY_OF_YEAR, 1);
        next.set(Calendar.HOUR_OF_DAY, target);
        next.set(Calendar.MINUTE, 0);
        next.set(Calendar.SECOND, 5);
        next.set(Calendar.MILLISECOND, 0);
        Intent intent = new Intent(this, NativeLocationService.class).setAction(ACTION_SCHEDULE);
        PendingIntent pi = PendingIntent.getService(this, 1, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        // inexact but allowed in Doze: fires within minutes of the boundary even on an idle phone
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next.getTimeInMillis(), pi);
    }

    /** Tells the CRM this phone is off duty (status only, lastLocationAt untouched). */
    private void writeOffHours() {
        if (employeeId == null) return;
        final String id = employeeId;
        final double lat = lastLat;
        final double lng = lastLng;
        final boolean call = onCall;
        final boolean screen = screenOn;
        final boolean off = locationOff;
        writeExecutor.execute(() -> writeLocation(id, lat, lng, call, screen, off, false));
    }

    private void postResumeNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pi = open == null ? null : PendingIntent.getActivity(this, 2, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, ALERT_CHANNEL_ID)
                .setContentTitle("Tap to resume location sharing")
                .setContentText("Galaxy CRM couldn't restart sharing by itself — open the app once.")
                .setSmallIcon(android.R.drawable.ic_dialog_alert)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true);
        if (pi != null) b.setContentIntent(pi);
        manager.notify(ALERT_NOTIFICATION_ID + 1, b.build());
    }

    private void stopLocationUpdates() {
        if (fusedClient != null && locationCallback != null) fusedClient.removeLocationUpdates(locationCallback);
        locationCallback = null;
        updatesActive = false;
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;

        NotificationChannel tracking = new NotificationChannel(
                TRACKING_CHANNEL_ID, "Location tracking", NotificationManager.IMPORTANCE_LOW);
        manager.createNotificationChannel(tracking);

        NotificationChannel alert = new NotificationChannel(
                ALERT_CHANNEL_ID, "Location sharing lost", NotificationManager.IMPORTANCE_HIGH);
        alert.enableVibration(true);
        alert.enableLights(true);
        manager.createNotificationChannel(alert);
    }

    private void startLocationUpdates() {
        if (updatesActive) return;
        boolean hasFine = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
        boolean hasCoarse = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
        if (!hasFine && !hasCoarse) {
            Log.w(TAG, "Location permission not granted; stopping.");
            stopSelf();
            return;
        }

        LocationRequest request = new LocationRequest.Builder(Priority.PRIORITY_BALANCED_POWER_ACCURACY, INTERVAL_MS)
                .setMinUpdateIntervalMillis(INTERVAL_MS)
                .build();

        locationCallback = new LocationCallback() {
            @Override
            public void onLocationAvailability(LocationAvailability availability) {
                if (!availability.isLocationAvailable()) checkLocationSwitch();
            }

            @Override
            public void onLocationResult(LocationResult result) {
                Location loc = result.getLastLocation();
                if (loc != null && employeeId != null) {
                    lastLat = loc.getLatitude();
                    lastLng = loc.getLongitude();
                    hasLocation = true;
                    lastFixMillis = System.currentTimeMillis();
                    if (locationOff) { locationOff = false; handler.post(NativeLocationService.this::stopAlert); }
                    final String id = employeeId;
                    final double lat = lastLat;
                    final double lng = lastLng;
                    final boolean call = onCall;
                    final boolean screen = screenOn;
                    writeExecutor.execute(() -> writeLocation(id, lat, lng, call, screen, false, true));
                }
            }
        };

        try {
            fusedClient.requestLocationUpdates(request, locationCallback, Looper.getMainLooper());
            updatesActive = true;
            // the CRM's grace for a fresh "Live" starts now
            lastSuccessMillis = System.currentTimeMillis();
        } catch (SecurityException e) {
            Log.e(TAG, "Location permission revoked", e);
            stopSelf();
        }
    }

    /**
     * Call state and screen state — both optional, test-build-only signals.
     * A change in either fires an immediate write using the last known fix
     * rather than waiting for the next 45s location update, since "are they
     * on a call right now" is far less useful several tens of seconds late.
     */
    private void startDeviceStatusMonitoring() {
        if (telephonyManager == null) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_PHONE_STATE)
                    == PackageManager.PERMISSION_GRANTED) {
                telephonyManager = (TelephonyManager) getSystemService(Context.TELEPHONY_SERVICE);
                if (telephonyManager != null) {
                    phoneStateListener = new PhoneStateListener() {
                        @Override
                        public void onCallStateChanged(int state, String phoneNumber) {
                            boolean nowOnCall = state == TelephonyManager.CALL_STATE_OFFHOOK
                                    || state == TelephonyManager.CALL_STATE_RINGING;
                            if (nowOnCall != onCall) {
                                onCall = nowOnCall;
                                writeStatusChange();
                            }
                        }
                    };
                    try {
                        //noinspection deprecation — TelephonyCallback (API 31+) would need SDK
                        // branching for no real benefit here; LISTEN_CALL_STATE still functions
                        // on every current Android version.
                        telephonyManager.listen(phoneStateListener, PhoneStateListener.LISTEN_CALL_STATE);
                    } catch (SecurityException e) {
                        Log.w(TAG, "READ_PHONE_STATE denied; on-call status unavailable.", e);
                    }
                }
            } else {
                Log.i(TAG, "READ_PHONE_STATE not granted; on-call status unavailable.");
            }
        }

        if (locationSwitchReceiver == null) {
            locationSwitchReceiver = new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    checkLocationSwitch();
                }
            };
            registerReceiver(locationSwitchReceiver, new IntentFilter(LocationManager.PROVIDERS_CHANGED_ACTION));
        }
        checkLocationSwitch();

        if (screenReceiver == null) {
            screenReceiver = new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    boolean nowOn = Intent.ACTION_SCREEN_ON.equals(intent.getAction());
                    if (nowOn) applySchedule();
                    if (nowOn != screenOn) {
                        screenOn = nowOn;
                        writeStatusChange();
                    }
                }
            };
            IntentFilter filter = new IntentFilter();
            filter.addAction(Intent.ACTION_SCREEN_ON);
            filter.addAction(Intent.ACTION_SCREEN_OFF);
            registerReceiver(screenReceiver, filter);
        }
    }

    private boolean isLocationSwitchOn() {
        LocationManager lm = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) return lm.isLocationEnabled();
        return lm.isProviderEnabled(LocationManager.GPS_PROVIDER) || lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
    }

    /**
     * The phone's Location switch was flipped (or fixes stopped arriving): report it at once WITHOUT refreshing
     * lastLocationAt, so the CRM shows "Location off" instead of a stale "Live", and nag the employee to turn it back on.
     */
    private void checkLocationSwitch() {
        boolean off = !isLocationSwitchOn();
        if (off == locationOff) return;
        locationOff = off;
        if (off && inWorkHours()) startAlert(); else stopAlert();
        if (employeeId == null) return;
        final String id = employeeId;
        final double lat = lastLat;
        final double lng = lastLng;
        final boolean call = onCall;
        final boolean screen = screenOn;
        writeExecutor.execute(() -> writeLocation(id, lat, lng, call, screen, off, false));
    }

    private void writeStatusChange() {
        if (!hasLocation || employeeId == null || !inWorkHours()) return;
        final String id = employeeId;
        final double lat = lastLat;
        final double lng = lastLng;
        final boolean call = onCall;
        final boolean screen = screenOn;
        final boolean off = locationOff;
        // the last fix only counts as "now" while location is on and it is recent (two update intervals)
        final boolean fresh = !off && System.currentTimeMillis() - lastFixMillis < 2 * INTERVAL_MS;
        writeExecutor.execute(() -> writeLocation(id, lat, lng, call, screen, off, fresh));
    }

    private void startAlert() {
        if (alerting) return;
        alerting = true;
        handler.post(alertPoster);
    }

    private void stopAlert() {
        if (!alerting) return;
        alerting = false;
        handler.removeCallbacks(alertPoster);
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.cancel(ALERT_NOTIFICATION_ID);
    }

    private void postAlertNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        Notification notification = new NotificationCompat.Builder(this, ALERT_CHANNEL_ID)
                .setContentTitle(locationOff ? "Location is turned off" : "Location sharing stopped")
                .setContentText(locationOff
                        ? "Turn Location on so you're visible on the CRM."
                        : "You're not visible on the CRM right now — reopen Galaxy CRM to reconnect.")
                .setSmallIcon(android.R.drawable.ic_dialog_alert)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setVibrate(new long[]{0, 400, 200, 400})
                .setAutoCancel(false)
                .build();
        manager.notify(ALERT_NOTIFICATION_ID, notification);
    }

    /**
     * Writes lastLocation and a true server timestamp for lastLocationAt in
     * one atomic commit — the REST equivalent of the JS SDK's
     * `updateDoc(ref, { lastLocation, lastLocationAt: serverTimestamp() })`.
     * Using the device's own clock instead of a server timestamp would work
     * too, but risks false staleness readings on a phone with a wrong clock.
     */
    private void writeLocation(String employeeId, double lat, double lng, boolean onCall, boolean screenOn,
                               boolean locOff, boolean refreshTime) {
        try {
            String urlStr = "https://firestore.googleapis.com/v1/projects/" + PROJECT_ID
                    + "/databases/(default)/documents:commit?key=" + API_KEY;
            URL url = new URL(urlStr);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setDoOutput(true);
            conn.setConnectTimeout(15_000);
            conn.setReadTimeout(15_000);

            JSONObject locationFields = new JSONObject()
                    .put("lat", new JSONObject().put("doubleValue", lat))
                    .put("lng", new JSONObject().put("doubleValue", lng));
            JSONObject deviceStatusFields = new JSONObject()
                    .put("onCall", new JSONObject().put("booleanValue", onCall))
                    .put("screenOn", new JSONObject().put("booleanValue", screenOn))
                    .put("locationOff", new JSONObject().put("booleanValue", locOff))
                    .put("offHours", new JSONObject().put("booleanValue", !inWorkHours()))
                    .put("appVersion", new JSONObject().put("stringValue", appVersion));
            JSONObject fields = new JSONObject()
                    .put("deviceStatus", new JSONObject().put("mapValue", new JSONObject().put("fields", deviceStatusFields)));
            if (refreshTime) fields.put("lastLocation", new JSONObject().put("mapValue", new JSONObject().put("fields", locationFields)));

            JSONObject update = new JSONObject()
                    .put("name", "projects/" + PROJECT_ID + "/databases/(default)/documents/employees/" + employeeId)
                    .put("fields", fields);

            JSONObject fieldTransform = new JSONObject()
                    .put("fieldPath", "lastLocationAt")
                    .put("setToServerValue", "REQUEST_TIME");

            // a status-only write (location off, or no recent fix) leaves lastLocation / lastLocationAt untouched
            JSONObject write = new JSONObject()
                    .put("update", update)
                    .put("updateMask", new JSONObject().put("fieldPaths", refreshTime
                            ? new JSONArray().put("lastLocation").put("deviceStatus")
                            : new JSONArray().put("deviceStatus")));
            // every write proves the app is alive; only a real, recent fix moves lastLocationAt
            JSONObject heartbeatTransform = new JSONObject()
                    .put("fieldPath", "deviceStatus.heartbeatAt")
                    .put("setToServerValue", "REQUEST_TIME");
            JSONArray transforms = new JSONArray().put(heartbeatTransform);
            if (refreshTime) transforms.put(fieldTransform);
            write.put("updateTransforms", transforms);

            JSONObject body = new JSONObject().put("writes", new JSONArray().put(write));

            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }

            int code = conn.getResponseCode();
            if (code >= 200 && code < 300 && refreshTime) {
                lastSuccessMillis = System.currentTimeMillis();
                handler.post(this::stopAlert);
            } else if (code >= 200 && code < 300) {
                // status-only write landed; the employee is still not visible, so the alert stays
            } else {
                Log.w(TAG, "Firestore write failed: HTTP " + code);
            }
            conn.disconnect();
        } catch (Exception e) {
            Log.w(TAG, "Firestore write error", e);
        }
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        handler.removeCallbacks(watchdog);
        handler.removeCallbacks(alertPoster);
        handler.removeCallbacks(scheduleCheck);
        handler.removeCallbacks(heartbeat);
        stopLocationUpdates();
        if (telephonyManager != null && phoneStateListener != null) {
            telephonyManager.listen(phoneStateListener, PhoneStateListener.LISTEN_NONE);
        }
        if (screenReceiver != null) {
            try { unregisterReceiver(screenReceiver); } catch (IllegalArgumentException ignored) { }
        }
        if (locationSwitchReceiver != null) {
            try { unregisterReceiver(locationSwitchReceiver); } catch (IllegalArgumentException ignored) { }
        }
        if (writeExecutor != null) writeExecutor.shutdown();
    }

    /**
     * The app was swiped away from Recents. Android keeps this service (stopWithTask=false), but many phones (Xiaomi,
     * Oppo, Vivo, Realme...) kill the whole app then — so book an alarm that restarts sharing a few seconds later.
     * If the service is still running, the restart is a no-op (onStartCommand just carries on).
     */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        if (employeeId == null) return;
        try {
            Intent restart = new Intent(getApplicationContext(), NativeLocationService.class).putExtra("employeeId", employeeId);
            PendingIntent pi = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? PendingIntent.getForegroundService(getApplicationContext(), 4, restart, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
                    : PendingIntent.getService(getApplicationContext(), 4, restart, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            long at = System.currentTimeMillis() + 3_000;
            // an exact alarm may start a location service from the background; fall back to an inexact one
            boolean exact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am.canScheduleExactAlarms();
            if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        } catch (Exception e) {
            Log.w(TAG, "Could not book the restart after the app was swiped away", e);
        }
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
