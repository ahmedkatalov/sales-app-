package ru.okvionsales.app;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.print.PrintAttributes;
import android.print.PrintJob;
import android.print.PrintManager;
import android.util.Base64;
import android.webkit.WebMessage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.OutputStream;
import java.util.Collections;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** Exposes a small, origin-scoped interface to the packaged register, never to the demo. */
final class NativeTools {
    private static final String ORIGIN = "https://okvionsales.ru";
    private static final int EXPORT_DOCUMENT = 4208;
    private final Activity host;
    private final ReceiptDevice device;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private WebView printView;
    private PrintJob printJob;
    private String saveData;
    private Consumer<JSONObject> saveReply;
    private boolean closed;

    NativeTools(Activity host, WebView view) {
        this.host = host;
        device = new ReceiptDevice(host, kind -> {
            if (closed || host.isFinishing()) return;
            // Only signal a change. Device names, addresses and permissions stay in Android.
            try { view.postWebMessage(new WebMessage("okvion-printer-change:" + kind), Uri.parse(ORIGIN)); }
            catch (IllegalStateException ignored) { /* Reloading. Startup also checks the printer. */ }
        });
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;
        WebViewCompat.addWebMessageListener(view, "OkvionNative", Collections.singleton(ORIGIN),
            (web, message, origin, mainFrame, proxy) -> {
                if (closed || !mainFrame || !ORIGIN.equals(origin.toString())) return;
                String body = message.getData();
                if (body == null || body.length() > 24 * 1024 * 1024) return;
                try {
                    JSONObject msg = new JSONObject(body);
                    int id = msg.getInt("id");
                    Consumer<JSONObject> reply = result -> answer(proxy, id, result);
                    try {
                        switch (msg.getString("action")) {
                            case "print": case "connect": case "disconnect": case "restore":
                                device.handle(msg, reply);
                                break;
                            case "systemPrint":
                                print(web, msg.optString("html"), reply);
                                break;
                            case "save":
                                save(msg, reply);
                                break;
                            default: reply.accept(error("Неизвестная операция."));
                        }
                    } catch (Exception ex) {
                        reply.accept(error("Операция Android недоступна на этом устройстве."));
                    }
                } catch (JSONException ignored) { /* Uncorrelated messages cannot receive a response. */ }
            });
    }

    private void answer(JavaScriptReplyProxy proxy, int id, JSONObject result) {
        if (closed || host.isFinishing()) return;
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            try { proxy.postMessage(result.put("id", id).toString()); }
            catch (JSONException | IllegalStateException ignored) { /* Page left. */ }
        }
    }

    private static JSONObject error(String text) {
        JSONObject result = new JSONObject();
        try { result.put("ok", text == null); if (text != null) result.put("error", text); }
        catch (JSONException ignored) { }
        return result;
    }

    private void startPrint(WebView target, Consumer<JSONObject> reply) {
        if (closed) return;
        try {
            PrintManager manager = host.getSystemService(PrintManager.class);
            printJob = manager.print("Okvion Sales", target.createPrintDocumentAdapter("Okvion Sales"),
                    new PrintAttributes.Builder().build());
            reply.accept(error(printJob == null ? "Не удалось открыть печать." : null));
        } catch (RuntimeException unavailable) {
            reply.accept(error("Системная печать недоступна."));
        }
    }

    private void print(WebView main, String html, Consumer<JSONObject> reply) {
        if (printView != null) {
            if (printJob != null && !printJob.isCompleted() && !printJob.isCancelled() && !printJob.isFailed()) {
                reply.accept(error("Закройте предыдущий диалог печати."));
                return;
            }
            printView.destroy();
            printView = null;
        }
        if (html.isEmpty()) { startPrint(main, reply); return; }
        // Separate, script-free renderer for HTML reports. No data leaves the device here.
        WebView page = new WebView(host);
        printView = page;
        page.getSettings().setAllowFileAccess(false);
        page.getSettings().setAllowContentAccess(false);
        page.getSettings().setBlockNetworkLoads(true);
        page.setWebViewClient(new WebViewClient() {
            @Override public void onPageFinished(WebView view, String url) {
                if (closed || printView != view) return;
                view.setWebViewClient(new WebViewClient());
                startPrint(view, reply);
            }
        });
        page.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    private void save(JSONObject msg, Consumer<JSONObject> reply) throws JSONException {
        if (saveReply != null) { reply.accept(error("Сохранение уже открыто.")); return; }
        String title = msg.getString("filename").replaceAll("[\\\\/\\p{Cntrl}]", "_");
        String lower = title.toLowerCase(Locale.ROOT);
        String mime = lower.endsWith(".pdf") ? "application/pdf" : lower.endsWith(".csv") ?
                "text/csv" : lower.endsWith(".json") ? "application/json" : null;
        if (mime == null || title.length() > 250) { reply.accept(error("Неподдерживаемый тип файла.")); return; }
        String data = msg.getString("data");
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).setType(mime)
                .addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_TITLE, title);
        host.startActivityForResult(intent, EXPORT_DOCUMENT);
        saveData = data;
        saveReply = reply;
    }

    boolean onActivityResult(int requestCode, int resultCode, Intent intent) {
        if (requestCode != EXPORT_DOCUMENT) return false;
        Consumer<JSONObject> reply = saveReply;
        String encoded = saveData;
        saveData = null;
        saveReply = null;
        if (reply == null) return true;
        Uri uri = intent != null ? intent.getData() : null;
        if (resultCode != Activity.RESULT_OK || uri == null || !"content".equals(uri.getScheme())) {
            JSONObject cancelled = error("Отменено");
            try { cancelled.put("cancelled", true); } catch (JSONException ignored) { }
            reply.accept(cancelled);
            return true;
        }
        io.execute(() -> {
            try {
                byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
                try (OutputStream out = host.getContentResolver().openOutputStream(uri, "wt")) {
                    if (out == null) throw new java.io.IOException();
                    out.write(bytes);
                }
                host.runOnUiThread(() -> reply.accept(error(null)));
            } catch (Exception e) {
                host.runOnUiThread(() -> reply.accept(error("Не удалось сохранить файл.")));
            }
        });
        return true;
    }

    void onRequestPermissionsResult(int code) { device.onRequestPermissionsResult(code); }

    void usbAttached() { device.usbAttached(); }

    void close() {
        closed = true;
        saveReply = null;
        saveData = null;
        io.shutdown();
        if (printView != null) printView.destroy();
        device.close();
    }
}
