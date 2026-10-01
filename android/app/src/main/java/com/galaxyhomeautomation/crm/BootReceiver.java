package com.galaxyhomeautomation.crm;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

/**
 * Restarts location sharing after the phone reboots or the app is updated — without this, tracking stayed off until
 * the employee happened to open Galaxy CRM again. Only resumes for a phone that was already sharing (an employee id is
 * saved; "Switch account" clears it). Outside work hours the service starts idle and wakes itself at 10 AM.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action) && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                && !"android.intent.action.QUICKBOOT_POWERON".equals(action)) return;
        String employeeId = context.getSharedPreferences("native_location_service", Context.MODE_PRIVATE)
                .getString("employeeId", null);
        if (employeeId == null) return;
        Intent service = new Intent(context, NativeLocationService.class).putExtra("employeeId", employeeId);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(service);
            else context.startService(service);
        } catch (Exception e) {
            Log.w("BootReceiver", "Could not restart location sharing", e);
        }
    }
}
