package com.zenix.bot;

import android.annotation.SuppressLint;
import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import androidx.appcompat.app.AppCompatActivity;

public class MainActivity extends AppCompatActivity {
    private WebView webView;
    private static final String PREFS = "zenix_prefs";
    private static final String KEY_URL = "panel_url";
    private static final String DEFAULT_URL = "http://127.0.0.1:3000";

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView = findViewById(R.id.webView);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);

        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient());

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String url = prefs.getString(KEY_URL, DEFAULT_URL);
        webView.loadUrl(url);

        findViewById(R.id.btnReload).setOnClickListener(v -> webView.reload());

        Button btnUrl = findViewById(R.id.btnUrl);
        btnUrl.setOnClickListener(v -> {
            EditText input = new EditText(this);
            input.setText(prefs.getString(KEY_URL, DEFAULT_URL));
            new AlertDialog.Builder(this)
                .setTitle("رابط سيرفر ZENIX")
                .setView(input)
                .setPositiveButton("حفظ", (d, w) -> {
                    String next = input.getText().toString().trim();
                    if (!next.startsWith("http")) next = "http://" + next;
                    prefs.edit().putString(KEY_URL, next).apply();
                    webView.loadUrl(next);
                })
                .setNegativeButton("إلغاء", null)
                .show();
        });
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
