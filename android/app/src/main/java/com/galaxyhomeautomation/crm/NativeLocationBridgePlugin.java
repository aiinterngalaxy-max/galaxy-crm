package com.galaxyhomeautomation.crm;

import android.Manifest;
import android.content.Context;
import android.content.ComponentName;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Thin JS-to-native bridge: starts/stops NativeLocationService, which does
 * the actual location capture and Firestore write entirely in Java (see that
 * class for why — this plugin only exists to let NativeCheckIn.tsx flip it
 * on and off), plus requests the extra READ_PHONE_STATE permission the
 * on-call badge needs (test build only).
 */
@CapacitorPlugin(
        name = "NativeLocationWriter",
        permissions = {
                @Permission(alias = "phoneState", strings = { Manifest.permission.READ_PHONE_STATE }),
                @Permission(alias = "backgroundLocation", strings = { Manifest.permission.ACCESS_BACKGROUND_LOCATION })
        }
)
public class NativeLocationBridgePlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        String employeeId = call.getString("employeeId");
        if (employeeId == null || employeeId.isEmpty()) {
            call.reject("employeeId is required");
            return;
        }
        Intent intent = new Intent(getContext(), NativeLocationService.class);
        intent.putExtra("employeeId", employeeId);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getContext().startForegroundService(intent);
        } else {
            getContext().startService(intent);
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), NativeLocationService.class));
        // Clears the employee id NativeLocationService persists to survive
        // OS-triggered restarts — without this, an intentional stop here
        // could still get "resumed" under the previous employee's identity
        // if something (e.g. Android) started the service again later.
        getContext().getSharedPreferences("native_location_service", Context.MODE_PRIVATE)
                .edit().remove("employeeId").apply();
        call.resolve();
    }

    // Optional: call state monitoring degrades gracefully if this is never
    // granted (NativeLocationService just never reports onCall), so this is
    // a nice-to-have prompt, not a blocker for location sharing itself.
    @PluginMethod
    public void requestPhoneStatePermission(PluginCall call) {
        if (getPermissionState("phoneState") == PermissionState.GRANTED) {
            call.resolve();
        } else {
            requestPermissionForAlias("phoneState", call, "phoneStatePermsCallback");
        }
    }

    @PermissionCallback
    private void phoneStatePermsCallback(PluginCall call) {
        call.resolve();
    }

    /**
     * Location "Allow all the time" — needed for sharing to restart by itself after a reboot. On Android 11+ the system
     * shows its own settings page for this; best-effort, sharing still works while the app has been opened.
     */
    @PluginMethod
    public void requestBackgroundLocation(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || getPermissionState("backgroundLocation") == PermissionState.GRANTED) {
            call.resolve();
        } else {
            requestPermissionForAlias("backgroundLocation", call, "backgroundLocationCallback");
        }
    }

    @PermissionCallback
    private void backgroundLocationCallback(PluginCall call) {
        call.resolve();
    }

    /** Asks Android once to stop battery optimisation from killing sharing ("No restrictions"). */
    @PluginMethod
    public void requestBatteryExemption(PluginCall call) {
        Context ctx = getContext();
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && pm != null && !pm.isIgnoringBatteryOptimizations(ctx.getPackageName())) {
            try {
                Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + ctx.getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
            } catch (Exception ignored) { }
        }
        call.resolve();
    }

    /**
     * Opens the phone maker's "Autostart" / background-app screen (Xiaomi, Oppo, Vivo, Realme, OnePlus, Huawei,
     * Samsung) — the setting that most often kills sharing. Falls back to this app's own settings page.
     */
    @PluginMethod
    public void openAutostartSettings(PluginCall call) {
        Context ctx = getContext();
        String[][] screens = {
                { "com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity" },
                { "com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity" },
                { "com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity" },
                { "com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity" },
                { "com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity" },
                { "com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity" },
                { "com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity" },
                { "com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity" },
                { "com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity" },
        };
        for (String[] s : screens) {
            try {
                // not every phone has every screen: a missing one throws, and the next is tried
                ctx.startActivity(new Intent().setComponent(new ComponentName(s[0], s[1])).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                call.resolve();
                return;
            } catch (Exception ignored) { }
        }
        try {
            Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
        } catch (Exception ignored) { }
        call.resolve();
    }
}
