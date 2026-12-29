package ru.okvionsales.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import androidx.core.content.IntentCompat;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Local ESC/POS transport. Only the native picker can grant a new destination. */
@SuppressLint("MissingPermission") // BLUETOOTH_CONNECT is checked before any Bluetooth operation.
public final class ReceiptDevice {
    private static final int REQUEST_BT = 7316;
    private static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805f9b34fb");
    private static final String USB = "usb", BT = "bluetooth";
    private static final String AUTO = "auto", P83 = "p83", USB_POS = "usb-escpos", BT_POS = "system";
    private static final String P83_CABLE = "Для Xprinter P83 подключите принтер кабелем и выберите USB.";
    private static final String UNKNOWN = "Модель не распознана. Для чекового принтера ESC/POS откройте «Другие способы» → «Режим печати».";
    private static final Pattern P83_NAME = Pattern.compile("(?i)(?:^|[^a-z0-9])P83(?:C[CD]?|[- ]D)?(?=$|[^a-z0-9])");
    private static final Pattern POS_NAME = Pattern.compile(
            "(?iu)receipt|чеков|(?:^|[^a-z0-9])(?:pos(?=printer|[^a-z]|$)|TM[ _-]?[TMP]\\d|"
            + "(?:bluetooth|bt|thermal|mobile)[ _-]?printer|"
            + "(?:XP|Xprinter|GP|MTP|PT|RPP?|ZJ|HPRT|Thermal)[ _-]?(?:58|80))");
    private static final Pattern OTHER_PRINTER = Pattern.compile(
            "(?iu)\\b(?:IPP|PCL|PostScript|PDF|ZPL|EPL|CPCL|TSPL|PWG)|label|officejet|laserjet|laserwriter|deskjet|inkjet|pixma|ecotank|этикет|лазерн|струйн");
    private static final Pattern ESC_POS = Pattern.compile("(?i)\\bESC[ /_-]*POS\\b");
    private static final Pattern MODEL_FIELD = Pattern.compile("(?i)(?:^|;)\\s*(?:MDL|MODEL)\\s*:\\s*([^;]+)");
    private static final Pattern COMMAND_FIELD = Pattern.compile("(?i)(?:^|;)\\s*(?:CMD|COMMAND SET)\\s*:\\s*([^;]+)");
    private static final String SELECT = "Выберите принтер в настройках печати.";
    private static final String CANCEL = "Подключение отменено.";
    private static final String LOST = "Связь с принтером прервалась. Проверьте чек перед повтором.";
    private final Activity host;
    private final UsbManager usb;
    private final SharedPreferences prefs;
    // The WebView owns workspace settings, Android alone knows hardware addresses.
    // A USB port is reusable, so never persist it as a physical printer identity.
    private final Map<String, String> attachments = new HashMap<>();
    private volatile String expectedBluetooth;
    private final Consumer<String> changed;
    private boolean listening;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final java.util.concurrent.ExecutorService io = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor();
    private volatile boolean closed;
    private Consumer<JSONObject> pending;
    private String choosing, requestedModel;
    private AlertDialog picker;
    private BroadcastReceiver receiver;
    private PendingIntent approval;
    private boolean waitingBt;
    private final Runnable timeout = () -> fail("Время ожидания разрешения истекло.");
    // Device handles are owned by the serial worker. A watchdog can close a stuck RFCOMM socket.
    private volatile BluetoothSocket socket;
    private UsbDevice device;
    private volatile UsbDeviceConnection connection;
    private UsbEndpoint output;
    private String name, usbModel;

    public ReceiptDevice(Activity activity, Consumer<String> changed) {
        host = activity;
        this.changed = changed;
        usb = host.getSystemService(UsbManager.class);
        prefs = host.getSharedPreferences("receipt-device", Context.MODE_PRIVATE);
        migrateLegacy(USB);
        migrateLegacy(BT);
        // Only protected system actions. The private permission callback is separate.
        IntentFilter filter = new IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED);
        filter.addAction(BluetoothAdapter.ACTION_STATE_CHANGED);
        filter.addAction(BluetoothDevice.ACTION_ACL_CONNECTED);
        filter.addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED);
        try {
            host.registerReceiver(hardware, filter);
            listening = true;
        } catch (RuntimeException ignored) { /* Still recheck on resume and before a print. */ }
    }

    void usbAttached() {
        if (!closed) changed.accept(USB);
    }

    private final BroadcastReceiver hardware = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (closed) return;
            String action = intent.getAction();
            if (UsbManager.ACTION_USB_DEVICE_DETACHED.equals(action)) {
                UsbDevice removed = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice.class);
                io.execute(() -> {
                    if (removed == null) attachments.clear();
                    else attachments.values().removeIf(id -> id.contains(":port:" + removed.getDeviceName() + ":"));
                    if (device != null && (removed == null || device.equals(removed))) {
                        release();
                        notifyHardware(USB);
                    }
                });
            } else if (BluetoothAdapter.ACTION_STATE_CHANGED.equals(action)) {
                int state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR);
                if (state != BluetoothAdapter.STATE_ON && state != BluetoothAdapter.STATE_OFF) return;
                io.execute(() -> {
                    if (state == BluetoothAdapter.STATE_OFF && socket != null) release();
                    notifyHardware(BT);
                });
            } else if (BluetoothDevice.ACTION_ACL_CONNECTED.equals(action)
                    || BluetoothDevice.ACTION_ACL_DISCONNECTED.equals(action)) {
                if (Build.VERSION.SDK_INT >= 33 && intent.getIntExtra(BluetoothDevice.EXTRA_TRANSPORT,
                        BluetoothDevice.TRANSPORT_AUTO) == BluetoothDevice.TRANSPORT_LE) return;
                if (!canBluetooth()) return;
                BluetoothDevice remote = IntentCompat.getParcelableExtra(intent,
                        BluetoothDevice.EXTRA_DEVICE, BluetoothDevice.class);
                if (remote == null) return;
                // Ignore ACL events generated by our own connection attempts and teardown.
                if (BluetoothDevice.ACTION_ACL_CONNECTED.equals(action)) {
                    if (socket == null && pending == null && remote.getAddress().equals(expectedBluetooth)) notifyHardware(BT);
                } else {
                    BluetoothSocket active = socket;
                    if (active == null || !remote.equals(active.getRemoteDevice())) return;
                    io.execute(() -> {
                        if (socket != active) return;
                        release();
                        notifyHardware(BT);
                    });
                }
            }
        }
    };

    private void notifyHardware(String kind) {
        ui.post(() -> {
            if (!closed) changed.accept(kind);
        });
    }

    private static JSONObject result(boolean ok, boolean connected, String name, String error) {
        try {
            return new JSONObject().put("ok", ok).put("connected", connected)
                    .put("name", name).put("error", error);
        } catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    private void cleanup() {
        ui.removeCallbacks(timeout);
        waitingBt = false;
        if (picker != null) { picker.dismiss(); picker = null; }
        if (receiver != null) { host.unregisterReceiver(receiver); receiver = null; }
        if (approval != null) { approval.cancel(); approval = null; }
    }

    private void finish(JSONObject response) {
        if (pending == null) return;
        Consumer<JSONObject> callback = pending;
        pending = null;
        choosing = null;
        cleanup();
        if (!closed) callback.accept(response);
    }

    private JSONObject failure(String error) {
        BluetoothSocket active = socket;
        boolean kept = USB.equals(choosing) ? connection != null :
                BT.equals(choosing) && active != null && active.isConnected();
        JSONObject response = result(false, kept, null, error);
        if (CANCEL.equals(error)) {
            try { response.put("cancelled", true); } catch (JSONException ignored) { }
        }
        return response;
    }

    private void fail(String error) { finish(failure(error)); }

    private void unavailable(String status, String error) {
        JSONObject response = failure(error);
        try { response.put("reconnect", status); } catch (JSONException ignored) { }
        finish(response);
    }

    private boolean canBluetooth() {
        return Build.VERSION.SDK_INT < 31 || host.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                == PackageManager.PERMISSION_GRANTED;
    }

    private static String prefix(String kind) { return kind + ".device."; }

    private static boolean persistent(String kind, String identity) {
        return BT.equals(kind) || identity.matches("^\\d+:\\d+:serial:.*");
    }

    private void migrateLegacy(String kind) {
        String identity = prefs.getString(kind, null);
        if (identity == null) return;
        String id = prefs.getString(kind + ".deviceId", null);
        SharedPreferences.Editor change = prefs.edit().remove(kind).remove(kind + ".deviceId").remove(kind + ".model");
        if (id != null && persistent(kind, identity)) change.putString(prefix(kind) + id, identity);
        change.apply();
    }

    // A repeated manual selection must yield the same opaque ID, even after
    // choosing a different printer of the very same model at another point.
    private String deviceIdFor(String kind, String identity) {
        if (!persistent(kind, identity)) {
            for (Map.Entry<String, String> entry : attachments.entrySet()) {
                if (identity.equals(entry.getValue())) return entry.getKey();
            }
            String id = UUID.randomUUID().toString();
            attachments.put(id, identity);
            return id;
        }
        String prefix = prefix(kind);
        for (Map.Entry<String, ?> entry : prefs.getAll().entrySet()) {
            if (entry.getKey().startsWith(prefix) && identity.equals(entry.getValue())) {
                return entry.getKey().substring(prefix.length());
            }
        }
        String id = UUID.randomUUID().toString();
        prefs.edit().putString(prefix + id, identity).apply();
        return id;
    }

    private String approvedIdentity(String kind, String deviceId) throws RestoreFailure {
        String identity = prefs.getString(prefix(kind) + deviceId, null);
        if (identity == null && USB.equals(kind)) identity = attachments.get(deviceId);
        if (identity == null || prefs.contains("duplicate." + identity)) throw new RestoreFailure("unpaired", SELECT);
        return identity;
    }

    public void handle(JSONObject msg, Consumer<JSONObject> reply) {
        String kind = msg.optString("transport"), action = msg.optString("action");
        if (closed || pending != null) {
            reply.accept(result(false, false, null, closed ? "Печать недоступна." : "Принтер занят."));
            return;
        }
        pending = reply;
        if (!USB.equals(kind) && !BT.equals(kind)) { fail("Неизвестный тип подключения."); return; }
        if ("disconnect".equals(action)) {
            // Pausing reconnect is per workspace. Keep the stable device ID for
            // checking any later explicit selection against other workspaces.
            if (BT.equals(kind)) expectedBluetooth = null;
            io.execute(() -> {
                releaseTransport(kind);
                ui.post(() -> finish(result(true, false, null, null)));
            });
            return;
        }
        requestedModel = msg.optString("model", AUTO);
        if ("connect".equals(action)) {
            // Commit a new destination only after permission, identification and opening succeed.
            choosing = kind;
            try {
                ui.postDelayed(timeout, 90000);
                if (BT.equals(kind) && !canBluetooth()) {
                    waitingBt = true;
                    host.requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT}, REQUEST_BT);
                } else choose(kind);
            } catch (RuntimeException e) { fail("Не удалось открыть список принтеров."); }
            return;
        }
        if (!"restore".equals(action) && !"print".equals(action)) { fail("Неизвестная команда."); return; }
        String id = msg.optString("deviceId", "");
        if (id.isEmpty() || AUTO.equals(requestedModel)) { unavailable("unpaired", SELECT); return; }
        String data = "print".equals(action) ? msg.optString("data", "") : null;
        if (data != null && (data.isEmpty() || data.length() > 8 * 1024 * 1024)) {
            fail("Проверьте размер данных чека."); return;
        }
        run(kind, null, id, data);
    }

    public void onRequestPermissionsResult(int code) {
        if (code != REQUEST_BT || !waitingBt || closed) return;
        waitingBt = false;
        if (!canBluetooth()) {
            unavailable("permission-denied", "Разрешите доступ к устройствам поблизости в настройках Android.");
            return;
        }
        choose(BT);
    }

    private ArrayList<Object> devices(String kind, boolean detect) {
        ArrayList<Object> list = new ArrayList<>();
        if (USB.equals(kind)) {
            if (usb != null) for (UsbDevice d : usb.getDeviceList().values()) {
                if (printerInterface(d) != null) list.add(d);
            }
        } else if (canBluetooth()) {
            BluetoothManager manager = host.getSystemService(BluetoothManager.class);
            BluetoothAdapter adapter = manager == null ? null : manager.getAdapter();
            if (adapter != null && adapter.isEnabled()) for (BluetoothDevice d : adapter.getBondedDevices()) {
                if (detect && P83_NAME.matcher(label(d)).find()) list.add(d);
                else if (d.getType() != BluetoothDevice.DEVICE_TYPE_LE && (!detect || looksLikePos(label(d)))) list.add(d);
            }
        }
        return list;
    }

    private static String label(Object item) {
        String text = item instanceof UsbDevice ? ((UsbDevice)item).getProductName() : ((BluetoothDevice)item).getName();
        if (text == null || text.trim().isEmpty()) return item instanceof UsbDevice ? "USB-принтер" : "Bluetooth";
        return cleanName(text);
    }

    private static String cleanName(String name) {
        return name.replaceAll("[\\p{Cntrl}\\p{Cf}]", " ").trim();
    }

    private static boolean looksLikePos(String name) {
        return !OTHER_PRINTER.matcher(name).find() && (POS_NAME.matcher(name).find() || ESC_POS.matcher(name).find());
    }

    private void choose(String kind) {
        if (closed || pending == null) return;
        try {
            boolean detect = AUTO.equals(requestedModel);
            ArrayList<Object> list = devices(kind, detect);
            if (list.isEmpty()) {
                fail(USB.equals(kind) ? "Подключите принтер кабелем передачи данных. На телефоне может понадобиться переходник USB OTG."
                        : "Включите Bluetooth и выполните сопряжение с принтером в настройках Android."
                        + (detect ? " Если принтер уже сопряжён, выберите его вручную в разделе «Другие способы»." : ""));
                return;
            }
            // A tap on USB already selected the only attached printer. Android still
            // asks for permission, and open() must identify it before we bind it.
            if (detect && USB.equals(kind) && list.size() == 1) {
                select(kind, list.get(0));
                return;
            }
            if (BT.equals(kind) && list.size() == 1 && P83_NAME.matcher(label(list.get(0))).find()) {
                fail(P83_CABLE);
                return;
            }
            String[] labels = new String[list.size()];
            for (int i = 0; i < list.size(); i++) {
                Object item = list.get(i);
                labels[i] = label(item);
                // Only show a port/address when two devices have the same display name.
                for (Object other : list) {
                    if (other != item && label(other).equals(labels[i])) {
                        labels[i] += "\n" + (item instanceof UsbDevice ? ((UsbDevice)item).getDeviceName()
                                : ((BluetoothDevice)item).getAddress());
                        break;
                    }
                }
            }
            picker = new AlertDialog.Builder(host).setTitle(USB.equals(kind) ? "Выберите USB-принтер" : "Выберите Bluetooth-принтер")
                    .setItems(labels, (dialog, index) -> select(kind, list.get(index)))
                    .setNegativeButton("Отмена", (dialog, which) -> fail(CANCEL))
                    .setOnCancelListener(dialog -> fail(CANCEL)).show();
        } catch (RuntimeException e) { fail("Не удалось получить список принтеров."); }
    }

    private void select(String kind, Object target) {
        if (closed || pending == null) return;
        try {
            if (!(target instanceof UsbDevice) || usb.hasPermission((UsbDevice)target)) {
                run(kind, target, null, null);
                return;
            }
            UsbDevice chosen = (UsbDevice)target;
            String action = host.getPackageName() + ".USB_PERMISSION." + UUID.randomUUID();
            BroadcastReceiver callback = new BroadcastReceiver() {
                @Override public void onReceive(Context context, Intent intent) {
                    if (closed || receiver != this || !action.equals(intent.getAction())) return;
                    cleanup();
                    // Never trust extras supplied by a broadcaster; check the OS grant directly.
                    if (usb.hasPermission(chosen)) run(USB, chosen, null, null);
                    else unavailable("permission-denied", "Android не разрешил доступ к USB-принтеру.");
                }
            };
            IntentFilter filter = new IntentFilter(action);
            if (Build.VERSION.SDK_INT >= 33) host.registerReceiver(callback, filter, Context.RECEIVER_NOT_EXPORTED);
            else host.registerReceiver(callback, filter);
            receiver = callback;
            approval = PendingIntent.getBroadcast(host, 0, new Intent(action).setPackage(host.getPackageName()),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_ONE_SHOT);
            ui.removeCallbacks(timeout);
            ui.postDelayed(timeout, 60000);
            usb.requestPermission(chosen, approval);
        } catch (RuntimeException e) { fail("Не удалось запросить доступ к принтеру."); }
    }

    private static UsbEndpoint bulkOut(UsbInterface port) {
        for (int i = 0; i < port.getEndpointCount(); i++) {
            UsbEndpoint ep = port.getEndpoint(i);
            if (ep.getDirection() == UsbConstants.USB_DIR_OUT && ep.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK) return ep;
        }
        return null;
    }

    private static UsbInterface printerInterface(UsbDevice d) {
        UsbInterface fallback = null;
        for (int i = 0; i < d.getInterfaceCount(); i++) {
            UsbInterface port = d.getInterface(i);
            if (bulkOut(port) == null) continue;
            if (port.getInterfaceClass() == UsbConstants.USB_CLASS_PRINTER) return port;
            if (port.getInterfaceClass() == UsbConstants.USB_CLASS_VENDOR_SPEC &&
                    (d.getVendorId() == 0x2d84 || d.getVendorId() == 0x2d85) &&
                    label(d).toUpperCase(java.util.Locale.ROOT).contains("P83")) fallback = port;
        }
        return fallback;
    }

    private String identity(Object target) {
        if (target instanceof BluetoothDevice) return ((BluetoothDevice)target).getAddress();
        UsbDevice d = (UsbDevice)target;
        if (!usb.hasPermission(d)) return null;
        String serial = d.getSerialNumber();
        String base = d.getVendorId() + ":" + d.getProductId() + ":";
        String stable = base + "serial:" + serial;
        // A missing or duplicated serial only identifies the original attachment.
        return serial == null || serial.trim().isEmpty() || prefs.contains("duplicate." + stable)
                ? base + "port:" + d.getDeviceName() + ":" + label(d) : stable;
    }

    private static final class RestoreFailure extends IOException {
        final String status;
        RestoreFailure(String status, String message) { super(message); this.status = status; }
    }

    private Object findRemembered(String kind, String remembered) throws RestoreFailure {
        if (BT.equals(kind) && !canBluetooth()) {
            throw new RestoreFailure("permission-denied", "Разрешите доступ к устройствам поблизости в настройках Android.");
        }
        Object target = null;
        boolean permissionMissing = false;
        for (Object candidate : devices(kind, false)) {
            if (candidate instanceof UsbDevice) {
                UsbDevice d = (UsbDevice) candidate;
                if (!remembered.startsWith(d.getVendorId() + ":" + d.getProductId() + ":")) continue;
                if (!usb.hasPermission(d)) {
                    permissionMissing = true;
                    continue;
                }
            }
            if (!remembered.equals(identity(candidate))) continue;
            if (target != null) {
                if (USB.equals(kind)) prefs.edit().putBoolean("duplicate." + remembered, true).apply();
                throw new RestoreFailure("unpaired", "Несколько одинаковых принтеров. Выберите нужный вручную.");
            }
            target = candidate;
        }
        if (target != null) return target;
        if (permissionMissing) {
            throw new RestoreFailure("permission-denied", "Выберите принтер и подтвердите доступ к USB в Android.");
        }
        throw new RestoreFailure("waiting", USB.equals(kind)
                ? "Проверьте питание и USB-кабель. Если у принтера нет серийного номера, выберите его заново."
                : "Включите Bluetooth и проверьте сопряжение принтера в Android.");
    }

    // Printer-class GET_DEVICE_ID reads metadata only. Some P83 variants expose
    // their true model solely as MDL in this IEEE 1284 descriptor.
    private static String printerDescriptor(UsbDeviceConnection link, UsbInterface port) {
        if (port.getInterfaceClass() != UsbConstants.USB_CLASS_PRINTER) return "";
        byte[] bytes = new byte[1024];
        int index = (port.getId() << 8) | port.getAlternateSetting();
        int count = link.controlTransfer(UsbConstants.USB_DIR_IN | UsbConstants.USB_TYPE_CLASS | 1,
                0, 0, index, bytes, bytes.length, 1000);
        if (count < 3) return "";
        // Most printers prefix the two-byte length. Some start directly with MFG/MDL.
        int start = bytes[0] < 32 ? 2 : 0;
        return new String(bytes, start, count - start, StandardCharsets.UTF_8).replace("\0", "");
    }

    private static String field(Pattern key, String descriptor) {
        Matcher m = key.matcher(descriptor);
        return m.find() ? cleanName(m.group(1)) : "";
    }

    private static String usbProfile(String product, String model, String commands, String requested) throws IOException {
        boolean p83 = P83_NAME.matcher(model).find() || P83_NAME.matcher(product).find();
        boolean escPos = ESC_POS.matcher(commands).find();
        if (!p83 && !escPos && OTHER_PRINTER.matcher(product + " " + model + " " + commands).find()) {
            throw new RestoreFailure("unsupported", "У этого принтера другой язык печати. Используйте системную печать или приложение производителя.");
        }
        boolean known = p83 || escPos || looksLikePos(model) || looksLikePos(product);
        if (!known && AUTO.equals(requested)) throw new RestoreFailure("unknown", UNKNOWN);
        String detected = p83 ? P83 : USB_POS;
        if (!AUTO.equals(requested) && !detected.equals(requested)) {
            throw new RestoreFailure("unsupported", "Режим печати не подходит. Подключите принтер заново через USB.");
        }
        return detected;
    }

    private void run(String kind, Object selected, String requestedId, String data) {
        ui.removeCallbacks(timeout);
        String requested = requestedModel;
        io.execute(() -> {
            boolean writing = false;
            if (closed) return;
            try {
                byte[] bytes = data == null ? null : Base64.decode(data, Base64.NO_WRAP);
                if (bytes != null && bytes.length == 0) throw new IllegalArgumentException();
                String remembered = selected != null ? null : approvedIdentity(kind, requestedId);
                if (BT.equals(kind) && remembered != null) expectedBluetooth = remembered;
                Object target = selected != null ? selected : findRemembered(kind, remembered);
                if (closed) return;
                String id = identity(target);
                if (id == null || (remembered != null && !remembered.equals(id))) throw new IOException("Нет доступа к принтеру.");
                if (selected != null && USB.equals(kind) && persistent(kind, id)) {
                    // Some printers ship with a shared factory serial. A manual
                    // choice can still bind the selected port until unplugged.
                    try { findRemembered(kind, id); }
                    catch (RestoreFailure e) {
                        if (!"unpaired".equals(e.status)) throw e;
                        id = identity(target);
                        if (id == null) throw e;
                    }
                }
                String detected = open(target, requested);
                if (closed) { release(); return; }
                String deviceId = selected == null ? requestedId : deviceIdFor(kind, id);
                if (BT.equals(kind)) expectedBluetooth = id;
                if (bytes != null) {
                    writing = true;
                    write(bytes);
                }
                JSONObject success = result(true, true, name, null).put("deviceId", deviceId).put("model", detected);
                ui.post(() -> finish(success));
            } catch (RestoreFailure e) {
                if (selected == null) releaseTransport(kind);
                ui.post(() -> unavailable(e.status, e.getMessage()));
            } catch (Exception e) {
                if (selected == null) releaseTransport(kind);
                String message = writing ? LOST : "Не удалось подключиться. Проверьте принтер и разрешения Android.";
                ui.post(() -> fail(message));
            }
        });
    }

    private String open(Object target, String requested) throws IOException {
        if (target instanceof UsbDevice) {
            UsbDevice d = (UsbDevice)target;
            if (!usb.hasPermission(d)) throw new IOException();
            if (connection != null && d.equals(device) && requested.equals(usbModel)) return requested;
            UsbInterface port = printerInterface(d);
            if (port == null) throw new IOException();
            boolean reuse = connection != null && d.equals(device);
            UsbDeviceConnection next = reuse ? connection : usb.openDevice(d);
            if (next == null) throw new IOException();
            try {
                if (!reuse && !next.claimInterface(port, true)) throw new IOException();
                if (!reuse && port.getAlternateSetting() != 0 && !next.setInterface(port)) throw new IOException();
                String descriptor = printerDescriptor(next, port);
                String model = field(MODEL_FIELD, descriptor);
                String product = label(d);
                String profile = usbProfile(product, model, field(COMMAND_FIELD, descriptor), requested);
                if (!reuse) release();
                connection = next;
                output = bulkOut(port);
                device = d;
                usbModel = profile;
                name = model.isEmpty() || (P83.equals(profile) && !P83_NAME.matcher(model).find())
                        || (!P83.equals(profile) && !looksLikePos(model) && looksLikePos(product)) ? product : model;
                return profile;
            } finally {
                if (connection != next) next.close();
            }
        }
        BluetoothDevice d = (BluetoothDevice)target;
        if (!canBluetooth() || d.getBondState() != BluetoothDevice.BOND_BONDED) throw new IOException();
        String bluetoothName = label(target);
        if (P83_NAME.matcher(bluetoothName).find()) throw new RestoreFailure("unsupported", P83_CABLE);
        if ((!AUTO.equals(requested) && !BT_POS.equals(requested)) || OTHER_PRINTER.matcher(bluetoothName).find()) {
            throw new RestoreFailure("unsupported", "Этот принтер не поддерживает прямую печать чеков через Bluetooth Classic.");
        }
        if (AUTO.equals(requested) && !looksLikePos(bluetoothName)) throw new RestoreFailure("unknown", UNKNOWN);
        if (socket != null && socket.isConnected() && d.equals(socket.getRemoteDevice())) return BT_POS;
        BluetoothSocket next = d.createRfcommSocketToServiceRecord(SPP);
        ScheduledFuture<?> watchdog = timer.schedule(() -> stop(next), 12, TimeUnit.SECONDS);
        try {
            next.connect();
            if (closed || !next.isConnected()) throw new IOException();
            release();
            socket = next;
            name = bluetoothName;
            return BT_POS;
        } finally {
            watchdog.cancel(false);
            if (socket != next) stop(next);
        }
    }

    private void write(byte[] bytes) throws IOException {
        if (connection != null) {
            long deadline = SystemClock.elapsedRealtime() + 25000;
            for (int off = 0; off < bytes.length;) {
                if (closed || SystemClock.elapsedRealtime() >= deadline || !usb.hasPermission(device)) throw new IOException();
                int sent = connection.bulkTransfer(output, bytes, off, Math.min(16384, bytes.length - off), 3000);
                if (sent <= 0) throw new IOException();
                off += sent;
            }
        } else {
            BluetoothSocket active = socket;
            ScheduledFuture<?> watchdog = timer.schedule(() -> stop(active), 25, TimeUnit.SECONDS);
            try {
                OutputStream stream = active.getOutputStream();
                for (int off = 0; off < bytes.length; off += 4096) {
                    if (closed || !canBluetooth()) throw new IOException();
                    stream.write(bytes, off, Math.min(4096, bytes.length - off));
                }
                stream.flush();
            } finally { watchdog.cancel(false); }
        }
    }

    private static void stop(BluetoothSocket s) {
        if (s != null) try { s.close(); } catch (IOException ignored) { }
    }

    private void releaseTransport(String kind) {
        if (USB.equals(kind) ? connection != null : socket != null) release();
    }

    private void release() {
        stop(socket);
        socket = null;
        if (connection != null) connection.close();
        connection = null;
        output = null;
        device = null;
        usbModel = null;
        name = null;
    }

    public void close() {
        if (closed) return;
        closed = true;
        if (listening) host.unregisterReceiver(hardware);
        pending = null;
        cleanup();
        timer.execute(() -> stop(socket));
        io.execute(() -> { release(); timer.shutdownNow(); });
        io.shutdown();
    }
}
