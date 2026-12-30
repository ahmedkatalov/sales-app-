package ru.okvionsales.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Insets;
import android.hardware.usb.UsbManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.MimeTypeMap;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Map;

/** The UI belongs to this APK. Only API traffic goes to the live service. */
public final class MainActivity extends Activity {
    private static final String HOST = "okvionsales.ru";
    private static final String ORIGIN = "https://" + HOST;
    private static final String DEMO_HOST = "demo." + HOST;
    private static final String DEMO_ORIGIN = "https://" + DEMO_HOST;
    private static final int PICK_FILE = 4107;

    private static String policy(boolean demo) {
        String assets = (demo ? DEMO_ORIGIN : ORIGIN) + "/assets/";
        return "default-src 'none'; base-uri 'none'; form-action 'none'; "
                + "script-src 'unsafe-inline' " + assets + "; style-src 'self' 'unsafe-inline'; "
                + "img-src 'self' data: blob:; font-src 'self' data:; manifest-src 'self'; "
                + "connect-src " + (demo ? "" : ORIGIN + "/api/ ") + assets + " blob:; "
                + "worker-src " + assets + " blob:; frame-src 'none'; frame-ancestors 'none'";
    }

    private FrameLayout root;
    private WebView webView;
    private boolean showingDemo;
    private NativeTools tools;
    private ValueCallback<Uri[]> fileCallback;
    private boolean allowMultiple;
    private AlertDialog loadError;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        root.setBackgroundColor(0xff0f1216);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets edges = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(edges.left, edges.top, edges.right, edges.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::goBack);
        }
        openSite(false);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // Keep the open sale. An intent is only a hint to re-enumerate authorized printers.
        if (tools != null && UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(intent.getAction())) {
            tools.usbAttached();
        }
    }

    // Never share navigation history, page state or native objects with the demo.
    @SuppressLint("SetJavaScriptEnabled")
    private void openSite(boolean demo) {
        if (isFinishing() || isDestroyed()) return;
        releaseWebView();
        showingDemo = demo;
        try {
            webView = new WebView(this);
        } catch (RuntimeException unavailable) {
            showLoadError("Обновите Android System WebView или Chrome и откройте приложение снова.");
            return;
        }
        root.addView(webView);
        webView.setBackgroundColor(0xff0f1216);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " OkvionSalesAndroid/1.0");
        webView.setWebViewClient(new LocalClient(demo));
        if (!demo) {
            webView.setWebChromeClient(new DocumentChooser());
            tools = new NativeTools(this, webView);
        }
        webView.loadUrl((demo ? DEMO_ORIGIN : ORIGIN) + "/");
    }

    private static boolean matchesHost(Uri uri, String host) {
        String authority = uri.getEncodedAuthority();
        return "https".equalsIgnoreCase(uri.getScheme())
                && (host.equalsIgnoreCase(authority) || (host + ":443").equalsIgnoreCase(authority));
    }

    private static boolean isApi(String path) {
        return path.equals("/api") || path.startsWith("/api/");
    }

    private static String mime(String filename) {
        String extension = filename.substring(filename.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        switch (extension) {
            case "js": case "mjs": return "text/javascript";
            case "css": return "text/css";
            case "html": return "text/html";
            case "json": return "application/json";
            case "webmanifest": return "application/manifest+json";
            case "svg": return "image/svg+xml";
            case "woff": return "font/woff";
            case "woff2": return "font/woff2";
            case "wasm": return "application/wasm";
            default: return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
        }
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                null, new ByteArrayInputStream(new byte[0]));
    }

    private final class LocalClient extends WebViewClient {
        private final boolean demo;
        private final String host;

        LocalClient(boolean demo) {
            this.demo = demo;
            host = demo ? DEMO_HOST : HOST;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String path = uri.getPath();
            if (!matchesHost(uri, host) || path == null || path.contains("..")
                    || path.indexOf('\\') >= 0 || path.indexOf(0) >= 0) return notFound();

            // Never render a server response as the main document of this privileged origin.
            if (isApi(path)) return demo || request.isForMainFrame() ? notFound() : null;
            if (!"GET".equals(request.getMethod()) || path.equals("/sw.js")) return notFound();
            String entry = demo ? "/demo.html" : "/index.html";
            if (request.isForMainFrame()) {
                if (!path.equals(entry) && path.contains(".")) return notFound();
                path = entry;
            } else if (path.endsWith(".html")) {
                return notFound();
            }
            String type = mime(path);
            if (type == null) return notFound();
            try {
                InputStream stream = getAssets().open("www" + path);
                Map<String, String> headers = new HashMap<>();
                headers.put("X-Content-Type-Options", "nosniff");
                headers.put("Cache-Control", "no-store");
                headers.put("X-DNS-Prefetch-Control", "off");
                if (request.isForMainFrame()) headers.put("Content-Security-Policy", policy(demo));
                String charset = type.startsWith("text/") || type.contains("json") ? "UTF-8" : null;
                return new WebResourceResponse(type, charset, 200, "OK", headers, stream);
            } catch (IOException missing) {
                return notFound();
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!request.isForMainFrame()) return true;
            String path = uri.getPath();
            if (matchesHost(uri, host)) return path == null || isApi(path);
            if (matchesHost(uri, demo ? HOST : DEMO_HOST)) {
                if ("/".equals(path) || "".equals(path) || (demo ? "/login" : "/demo.html").equals(path)) {
                    // Finish the navigation callback before destroying its WebView.
                    root.post(() -> {
                        if (webView == view) openSite(!demo);
                    });
                }
                return true;
            }
            if (demo) return true;
            if (request.hasGesture() && "https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
                } catch (ActivityNotFoundException | SecurityException unavailable) {
                    Toast.makeText(MainActivity.this, "Нет браузера для открытия ссылки", Toast.LENGTH_SHORT).show();
                }
            }
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view == webView && request.isForMainFrame()) showLoadError("Не удалось открыть приложение.");
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (view == webView && request.isForMainFrame()) showLoadError("Не удалось загрузить интерфейс кассы.");
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view != webView) return true;
            releaseWebView();
            showLoadError("Окно кассы закрылось. Перед повторной оплатой проверьте последние чеки.");
            return true;
        }
    }

    private void showLoadError(String message) {
        if (isFinishing() || isDestroyed() || loadError != null) return;
        loadError = new AlertDialog.Builder(this).setTitle("Okvion Sales").setMessage(message)
                .setPositiveButton("Повторить", (dialog, button) -> recreate())
                .setNegativeButton("Закрыть", (dialog, button) -> finish())
                .setOnCancelListener(dialog -> finish()).show();
    }

    private final class DocumentChooser extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            finishPicker(null);
            fileCallback = callback;
            allowMultiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
            LinkedHashSet<String> types = new LinkedHashSet<>();
            for (String accept : params.getAcceptTypes()) {
                for (String item : accept.split(",")) {
                    String type = item.trim();
                    if (type.startsWith(".")) type = mime(type);
                    if (type != null && type.contains("/")) types.add(type);
                }
            }
            Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(types.size() == 1 ? types.iterator().next() : "*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple);
            if (types.size() > 1) picker.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
            try {
                startActivityForResult(picker, PICK_FILE);
            } catch (ActivityNotFoundException | SecurityException unavailable) {
                finishPicker(null);
                Toast.makeText(MainActivity.this, "Не удалось открыть выбор файла", Toast.LENGTH_SHORT).show();
            }
            return true;
        }
    }

    private void finishPicker(Uri[] files) {
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        if (callback != null) callback.onReceiveValue(files);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (tools != null && tools.onActivityResult(requestCode, resultCode, data)) return;
        if (requestCode != PICK_FILE || fileCallback == null) return;
        ArrayList<Uri> files = new ArrayList<>();
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                    Uri uri = data.getClipData().getItemAt(i).getUri();
                    if (uri != null && "content".equals(uri.getScheme())) files.add(uri);
                    if (!allowMultiple) break;
                }
            } else if (data.getData() != null && "content".equals(data.getData().getScheme())) {
                files.add(data.getData());
            }
        }
        finishPicker(files.isEmpty() ? null : files.toArray(new Uri[0]));
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (tools != null) tools.onRequestPermissionsResult(code);
    }

    @Override
    @SuppressLint("GestureBackNavigation") // API 26-32 fallback. API 33+ registers OnBackInvokedDispatcher in onCreate.
    public void onBackPressed() {
        goBack();
    }

    private void goBack() {
        if (webView == null || loadError != null) {
            finish();
            return;
        }
        webView.evaluateJavascript("(() => {"
                + "const picker=document.querySelector('dialog.ui-picker[open] .ui-picker-close');"
                + "if(picker){picker.click();return true;}"
                + "if(document.querySelector('.app-modal-overlay,.pos-receipt[aria-modal=true],.shop-cart[aria-modal=true]')){"
                + "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));return true;}"
                + "const back=document.querySelector('.pos-search button,.pos-back-categories');"
                + "if(back){back.click();return true;}return false;})()", handled -> {
            if ("true".equals(handled) || webView == null || isFinishing()) return;
            if (showingDemo) {
                openSite(false);
                return;
            }
            if (webView.canGoBack()) webView.goBack();
            else moveTaskToBack(true);
        });
    }

    private void releaseWebView() {
        finishPicker(null);
        if (tools != null) {
            tools.close();
            tools = null;
        }
        if (webView != null) {
            root.removeView(webView);
            webView.destroy();
            webView = null;
            if (showingDemo) WebStorage.getInstance().deleteOrigin(DEMO_ORIGIN);
        }
    }

    @Override
    protected void onDestroy() {
        if (loadError != null) loadError.dismiss();
        releaseWebView();
        super.onDestroy();
    }
}
