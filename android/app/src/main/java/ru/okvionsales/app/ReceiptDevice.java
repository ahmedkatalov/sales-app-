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

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

/** Local ESC/POS transport. Only the native picker can grant a new destination. */
@SuppressLint("MissingPermission") // BLUETOOTH_CONNECT is checked before any Bluetooth operation.
public final class ReceiptDevice {
    private static final int REQUEST_BT = 7316;
    private static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805f9b34fb");
    private static final String USB = "usb", BT = "bluetooth";
    private static final String SELECT = "Выберите принтер в настройках печати.";
    private static final String CANCEL = "Подключение отменено.";
    private static final String LOST = "Связь с принтером прервалась. Проверьте чек перед повтором.";
    private final Activity host;
    private final UsbManager usb;
    private final SharedPreferences prefs;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final java.util.concurrent.ExecutorService io = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor();
    private volatile boolean closed;
    private Consumer<JSONObject> pending;
    private AlertDialog picker;
    private BroadcastReceiver receiver;
    private PendingIntent approval;
    private boolean waitingBt;
    private final Runnable timeout = () -> fail("Время ожидания разрешения истекло.");
    // Device handles are owned by the serial worker. A watchdog can close a stuck RFCOMM socket.
    private volatile BluetoothSocket socket;
    private UsbDevice device;
    private UsbDeviceConnection connection;
    private UsbEndpoint output;
    private String name;

    public ReceiptDevice(Activity activity) {
        host = activity;
        usb = host.getSystemService(UsbManager.class);
        prefs = host.getSharedPreferences("receipt-device", Context.MODE_PRIVATE);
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
        cleanup();
        if (!closed) callback.accept(response);
    }

    private void fail(String error) { finish(result(false, false, null, error)); }

    private boolean canBluetooth() {
        return Build.VERSION.SDK_INT < 31 || host.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                == PackageManager.PERMISSION_GRANTED;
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
            prefs.edit().remove(kind).apply();
            io.execute(() -> {
                if (USB.equals(kind) ? connection != null : socket != null) release();
                ui.post(() -> finish(result(true, false, null, null)));
            });
            return;
        }
        if ("connect".equals(action)) {
            // An explicit switch must not silently go back to a previously selected printer.
            prefs.edit().remove(kind).apply();
            io.execute(this::release);
            try {
                if (BT.equals(kind) && !canBluetooth()) {
                    waitingBt = true;
                    host.requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT}, REQUEST_BT);
                } else choose(kind);
            } catch (RuntimeException e) { fail("Не удалось открыть список принтеров."); }
            return;
        }
        if (!"restore".equals(action) && !"print".equals(action)) { fail("Неизвестная команда."); return; }
        String id = prefs.getString(kind, null);
        if (id == null) { fail(SELECT); return; }
        String data = "print".equals(action) ? msg.optString("data", "") : null;
        if (data != null && (data.isEmpty() || data.length() > 8 * 1024 * 1024)) {
            fail("Проверьте размер данных чека."); return;
        }
        run(kind, null, id, data);
    }

    public void onRequestPermissionsResult(int code) {
        if (code != REQUEST_BT || !waitingBt || closed) return;
        waitingBt = false;
        if (!canBluetooth()) { fail("Разрешите доступ к устройствам поблизости в настройках Android."); return; }
        choose(BT);
    }

    private ArrayList<Object> devices(String kind) {
        ArrayList<Object> list = new ArrayList<>();
        if (USB.equals(kind)) {
            if (usb != null) for (UsbDevice d : usb.getDeviceList().values()) {
                if (printerInterface(d) != null) list.add(d);
            }
        } else if (canBluetooth()) {
            BluetoothManager manager = host.getSystemService(BluetoothManager.class);
            BluetoothAdapter adapter = manager == null ? null : manager.getAdapter();
            if (adapter != null && adapter.isEnabled()) for (BluetoothDevice d : adapter.getBondedDevices()) {
                if (d.getType() != BluetoothDevice.DEVICE_TYPE_LE) list.add(d);
            }
        }
        return list;
    }

    private static String label(Object item) {
        String text = item instanceof UsbDevice ? ((UsbDevice)item).getProductName() : ((BluetoothDevice)item).getName();
        if (text == null || text.trim().isEmpty()) return item instanceof UsbDevice ? "USB-принтер" : "Bluetooth";
        return text.replaceAll("[\\p{Cntrl}\\p{Cf}]", " ").trim();
    }

    private void choose(String kind) {
        if (closed || pending == null) return;
        try {
            ArrayList<Object> list = devices(kind);
            if (list.isEmpty()) {
                fail(USB.equals(kind) ? "Подключите ESC/POS-принтер кабелем USB OTG."
                        : "Включите Bluetooth и выполните сопряжение с принтером в настройках Android.");
                return;
            }
            String[] labels = new String[list.size()];
            for (int i = 0; i < list.size(); i++) {
                Object item = list.get(i);
                labels[i] = label(item) + "\n" + (item instanceof UsbDevice ? ((UsbDevice)item).getDeviceName()
                        : ((BluetoothDevice)item).getAddress());
            }
            picker = new AlertDialog.Builder(host).setTitle("Выберите принтер для чеков")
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
                    else fail("Android не разрешил доступ к USB-принтеру.");
                }
            };
            IntentFilter filter = new IntentFilter(action);
            if (Build.VERSION.SDK_INT >= 33) host.registerReceiver(callback, filter, Context.RECEIVER_NOT_EXPORTED);
            else host.registerReceiver(callback, filter);
            receiver = callback;
            approval = PendingIntent.getBroadcast(host, 0, new Intent(action).setPackage(host.getPackageName()),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_ONE_SHOT);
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
        // Without a serial number only reuse the original attachment, never a lookalike.
        return d.getVendorId()+":"+d.getProductId()+":"+(serial == null || serial.trim().isEmpty()
                ? "port:"+d.getDeviceName()+":"+label(d) : "serial:"+serial);
    }

    private void run(String kind, Object selected, String remembered, String data) {
        io.execute(() -> {
            boolean writing = false;
            if (closed) return;
            try {
                byte[] bytes = data == null ? null : Base64.decode(data, Base64.NO_WRAP);
                if (bytes != null && bytes.length == 0) throw new IllegalArgumentException();
                Object target = selected;
                if (target == null) {
                    for (Object candidate : devices(kind)) {
                        if (!remembered.equals(identity(candidate))) continue;
                        if (target != null) throw new IOException("Несколько одинаковых принтеров. Подключите вручную.");
                        target = candidate;
                    }
                    if (target == null) throw new IOException("Проверьте питание и разрешение принтера. Подключите его в настройках.");
                }
                if (closed) return;
                open(target);
                String id = identity(target);
                if (id == null || (remembered != null && !remembered.equals(id))) throw new IOException("Нет доступа к принтеру.");
                if (closed) { release(); return; }
                if (selected != null) prefs.edit().putString(kind, id).apply();
                if (bytes != null) {
                    writing = true;
                    write(bytes);
                }
                JSONObject success = result(true, true, name, null);
                ui.post(() -> finish(success));
            } catch (Exception e) {
                release();
                String message = writing ? LOST : "Не удалось подключиться. Проверьте принтер и разрешения Android.";
                ui.post(() -> fail(message));
            }
        });
    }

    private void open(Object target) throws IOException {
        if (target instanceof UsbDevice) {
            UsbDevice d = (UsbDevice)target;
            if (!usb.hasPermission(d)) throw new IOException();
            if (connection != null && d.equals(device)) return;
            release();
            UsbInterface port = printerInterface(d);
            if (port == null) throw new IOException();
            connection = usb.openDevice(d);
            if (connection == null || !connection.claimInterface(port, true)) throw new IOException();
            if (port.getAlternateSetting() != 0 && !connection.setInterface(port)) throw new IOException();
            output = bulkOut(port);
            device = d;
        } else {
            BluetoothDevice d = (BluetoothDevice)target;
            if (!canBluetooth() || d.getBondState() != BluetoothDevice.BOND_BONDED) throw new IOException();
            if (socket != null && socket.isConnected() && d.equals(socket.getRemoteDevice())) return;
            release();
            BluetoothSocket next = d.createRfcommSocketToServiceRecord(SPP);
            socket = next;
            ScheduledFuture<?> watchdog = timer.schedule(() -> stop(next), 12, TimeUnit.SECONDS);
            try { next.connect(); } finally { watchdog.cancel(false); }
            if (!next.isConnected()) throw new IOException();
        }
        name = label(target);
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

    private void release() {
        stop(socket);
        socket = null;
        if (connection != null) connection.close();
        connection = null;
        output = null;
        device = null;
        name = null;
    }

    public void close() {
        if (closed) return;
        closed = true;
        pending = null;
        cleanup();
        timer.execute(() -> stop(socket));
        io.execute(() -> { release(); timer.shutdownNow(); });
        io.shutdown();
    }
}
