package com.corpsec.guardportal;

import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import androidx.annotation.NonNull;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private ConnectivityManager.NetworkCallback networkCallback;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(DeviceCompliancePlugin.class);
        registerPlugin(NativeSyncPlugin.class);
        super.onCreate(savedInstanceState);
        handleDiagnosticsIntent(getIntent());
        registerBackgroundNetworkSyncCallback();
    }

    @Override
    public void onDestroy() {
        unregisterBackgroundNetworkSyncCallback();
        super.onDestroy();
    }

    private void registerBackgroundNetworkSyncCallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(@NonNull Network network) {
                    Context appCtx = getApplicationContext();
                    GuardNativeLocationDb db = GuardNativeLocationDb.getInstance(appCtx);
                    if (db.getPendingCount() > 0 || db.getPendingClockActionsCount() > 0) {
                        GuardLocationSyncWorker.enqueueImmediateUpload(appCtx);
                    }
                }
            };
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {}
    }

    private void unregisterBackgroundNetworkSyncCallback() {
        if (networkCallback == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) cm.unregisterNetworkCallback(networkCallback);
        } catch (Exception ignored) {
        } finally {
            networkCallback = null;
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleDiagnosticsIntent(intent);
    }

    private void handleDiagnosticsIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        boolean openDiag = intent.getBooleanExtra("openDiagnostics", false)
            || (data != null && "diagnostics".equalsIgnoreCase(data.getFragment()));
        if (openDiag && getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().post(() -> {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().evaluateJavascript(
                        "window.location.hash='#diagnostics'; if (typeof openPwaDiagnosticsModal === 'function') openPwaDiagnosticsModal();",
                        null
                    );
                }
            });
        }
    }
}
