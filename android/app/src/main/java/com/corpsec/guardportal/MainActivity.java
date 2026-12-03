package com.corpsec.guardportal;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(DeviceCompliancePlugin.class);
        registerPlugin(NativeSyncPlugin.class);
        super.onCreate(savedInstanceState);
        handleDiagnosticsIntent(getIntent());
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
