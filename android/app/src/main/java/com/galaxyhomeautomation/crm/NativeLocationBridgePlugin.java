package com.galaxyhomeautomation.crm;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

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
                @Permission(alias = "phoneState", strings = { Manifest.permission.READ_PHONE_STATE })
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
}
