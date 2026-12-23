package app.agentvan.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognizerIntent;
import android.text.InputType;
import android.view.WindowInsets;
import android.view.View;
import android.webkit.*;
import android.widget.*;
import com.journeyapps.barcodescanner.ScanIntentResult;
import com.journeyapps.barcodescanner.ScanOptions;
import org.json.*;
import java.util.ArrayList;

public final class MainActivity extends Activity {
    private static final String SUPPORT = "https://barantutal.github.io/AgentVan/support/";
    private static final String PRIVACY = "https://barantutal.github.io/AgentVan/privacy/";
    private static final int SCAN_PAIRING = 9;
    private static final int ALERT_PERMISSION = 10;
    private static final String ALERTS = "foregroundAlerts";
    private int lastAlert;
    private boolean paired, resumed;
    private String pendingPage;
    private LinearLayout retryPanel;
    private int retryDelay = 2000;
    private final Runnable retry = this::retryConnection;

    private void retryConnection() {
        if (!resumed || web == null || retryPanel.getVisibility() != View.VISIBLE) return;
        handler.removeCallbacks(retry);
        lastAlert = 0;
        retryPanel.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        web.loadUrl(pendingPage);
    }
    private final Handler handler = new Handler(Looper.getMainLooper());

    private WebView web;
    private SharedPreferences settings;
    private long widgetRequest;
    private AlertDialog picker;
    private String voiceToken;
    private ValueCallback<Uri[]> files;
    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        settings = getSharedPreferences("server", MODE_PRIVATE);
        String saved = Server.origin(settings.getString("origin", ""));
        for (String raw : settings.getStringSet("machines", java.util.Collections.emptySet())) {
            String address = Server.origin(raw);
            if (address != null) machines.add(address);
        }
        if (saved != null && settings.contains(ALERTS))
            settings.edit().putBoolean(ALERTS + saved, settings.getBoolean(ALERTS, false)).remove(ALERTS).apply();
        if (saved == null && !machines.isEmpty()) saved = machines.iterator().next();
        if (saved == null) setup();
        else {
            if ("app.agentvan.ACTIVITY".equals(getIntent().getAction())) widgetRequest = System.currentTimeMillis();
            connect(saved);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if ("app.agentvan.ACTIVITY".equals(intent.getAction()) && web != null) {
            widgetRequest = System.currentTimeMillis();
            if (picker != null) picker.dismiss();
            if (resumed) requestWidgetSync();
        }
    }

    private void requestWidgetSync() {
        if (web == null || widgetRequest == 0) return;
        reads.clear();
        snapshots.clear();
        nextRead.clear();
        pollMachines();
        web.evaluateJavascript("window.dispatchEvent(new Event('agentvan-widget-sync'))", null);
        if (machines.size() > 1) { switchChats(); widgetRequest = 0; }
    }

    private LinearLayout layout() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(0xff0c0e12);
        if (android.os.Build.VERSION.SDK_INT >= 35) root.setOnApplyWindowInsetsListener((v, insets) -> {
            android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars() |
                    WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            v.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return insets;
        });
        setContentView(root);
        return root;
    }

    private Button button(String label, View.OnClickListener action) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextColor(0xffd7e866);
        b.setAllCaps(false);
        b.setOnClickListener(action);
        return b;
    }

    private void setup() {
        LinearLayout root = layout();
        ScrollView scroll = new ScrollView(this);
        root.addView(scroll);
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(24), dp(44), dp(24), dp(24));
        scroll.addView(form);
        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.agentvan);
        form.addView(logo, dp(88), dp(88));
        TextView title = new TextView(this);
        if (adding) form.addView(button("Cancel", v -> connect(active)));
        title.setText(adding ? "Add machine" : "Connect to AgentVan");
        title.setPadding(0, dp(16), 0, 0);
        title.setTextSize(30);
        title.setTextColor(0xffffffff);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        form.addView(title);
        TextView instructions = new TextView(this);
        instructions.setText("1. Join the same Tailscale network on both devices.\n\n"
            + "2. On your computer, open Settings → Mobile approvals and enable access.\n\n"
            + "3. Choose Pair phone. Scan the QR code within 5 minutes.");
        instructions.setTextSize(16);
        instructions.setPadding(0, dp(16), 0, dp(24));
        form.addView(instructions);
        Button scan = button("Scan QR code", v -> {
            ScanOptions options = new ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setBeepEnabled(false).setOrientationLocked(false)
                .setPrompt("Scan the Pair phone QR code from AgentVan");
            startActivityForResult(options.createScanIntent(this), SCAN_PAIRING);
        });
        scan.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xffd7e866));
        scan.setTextColor(0xff0c0e12);
        form.addView(scan);
        LinearLayout manual = new LinearLayout(this);
        manual.setOrientation(LinearLayout.VERTICAL);
        manual.setVisibility(View.GONE);
        form.addView(button("Enter URL manually", v -> {
            manual.setVisibility(View.VISIBLE);
            v.setVisibility(View.GONE);
        }));
        form.addView(manual);
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("https://mac.example.ts.net:8443");
        manual.addView(input);
        manual.addView(button("Continue to pairing", v -> {
            String address = Server.origin(input.getText().toString());
            if (address == null) input.setError("Enter the private HTTPS address from Tailscale Serve.");
            else connect(address);
        }));
        LinearLayout links = new LinearLayout(this);
        links.setGravity(android.view.Gravity.CENTER);
        links.setPadding(0, dp(20), 0, 0);
        links.addView(button("Support", v -> openHelp(SUPPORT)));
        links.addView(button("Privacy Policy", v -> openHelp(PRIVACY)));
        form.addView(links);
    }

    private void openHelp(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (android.content.ActivityNotFoundException missing) {
            new AlertDialog.Builder(this).setTitle("Open in a browser").setMessage(url)
                .setPositiveButton("OK", null).show();
        }
    }

    private void showMenu(View anchor) {
        PopupMenu menu = new PopupMenu(this, anchor);
        menu.getMenu().add("All machines").setOnMenuItemClickListener(item -> { switchChats(); return true; });
        menu.getMenu().add("Add machine").setOnMenuItemClickListener(item -> { addMachine(); return true; });
        if (paired) menu.getMenu().add("Foreground alerts").setCheckable(true)
            .setChecked(settings.getBoolean(ALERTS + active, false)).setOnMenuItemClickListener(item -> {
                if (item.isChecked()) setAlerts(false);
                else if (android.os.Build.VERSION.SDK_INT >= 33 &&
                    checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED)
                    requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, ALERT_PERMISSION);
                else setAlerts(true);
                return true;
            });
        if (paired) menu.getMenu().add("Set up background alerts").setOnMenuItemClickListener(item -> {
            String address = Server.origin(settings.getString("origin", ""));
            if (address != null) new AlertDialog.Builder(this).setTitle("Background alerts in Chrome")
                .setMessage("Open your private address in Chrome. Pair the browser separately with a new code, then choose More → Enable notifications. Share chat folders separately for this browser.")
                .setNegativeButton("Cancel", null).setPositiveButton("Open browser", (d, i) -> openHelp(address + "/")).show();
            return true;
        });
        menu.getMenu().add("Support").setOnMenuItemClickListener(item -> {
            openHelp(SUPPORT);
            return true;
        });
        menu.getMenu().add("Privacy Policy").setOnMenuItemClickListener(item -> {
            openHelp(PRIVACY);
            return true;
        });
        menu.getMenu().add("Disconnect").setOnMenuItemClickListener(item -> {
            new AlertDialog.Builder(this).setTitle("Disconnect " + active.substring(8) + "?")
                .setMessage("Only this machine’s local pairing, drafts and outbox will be cleared. Revoke this device on desktop too.")
                .setNegativeButton("Cancel", null).setPositiveButton("Disconnect", (d, i) -> disconnect()).show();
            return true;
        });
        menu.show();
    }

    private void setAlerts(boolean enabled) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (enabled) {
            manager.createNotificationChannel(new NotificationChannel(ALERTS, "Foreground alerts", NotificationManager.IMPORTANCE_HIGH));
            if (!manager.areNotificationsEnabled() || manager.getNotificationChannel(ALERTS).getImportance() == NotificationManager.IMPORTANCE_NONE) {
                Toast.makeText(this, "Allow notifications in Android settings.", Toast.LENGTH_LONG).show();
                return;
            }
        } else manager.cancel(active, 1);
        settings.edit().putBoolean(ALERTS + active, enabled).apply();
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == ALERT_PERMISSION && paired) {
            if (results.length > 0 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED) setAlerts(true);
            else Toast.makeText(this, "Allow notifications in Android settings.", Toast.LENGTH_LONG).show();
        }
    }

    private void present(JSONObject event) {
        if (event == null || event.optInt("sequence") <= lastAlert) return;
        lastAlert = event.optInt("sequence");
        notifyAlert(event.optString("kind"), active);
    }

    private void notifyAlert(String kind, String address) {
        if (!resumed || !settings.getBoolean(ALERTS + address, false)) return;
        String body = switch (kind) {
            case "approval" -> "An agent is waiting for permission.";
            case "question" -> "An agent has a question.";
            case "ready" -> "An agent finished a turn.";
            case "stopped" -> "An agent stopped before finishing.";
            case "error" -> "An agent encountered an error.";
            default -> null;
        };
        if (body == null) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (!manager.areNotificationsEnabled()) return;
        Intent overview = new Intent(this, MainActivity.class).setAction("app.agentvan.ACTIVITY");
        PendingIntent open = PendingIntent.getActivity(this, 0, overview, PendingIntent.FLAG_IMMUTABLE);
        manager.notify(address, 1, new Notification.Builder(this, ALERTS).setSmallIcon(R.drawable.ic_alert)
            .setContentTitle("AgentVan").setContentText(body).setAutoCancel(true).setContentIntent(open).build());
    }

    private void unavailable(WebView page) {
        if (web != page || isFinishing() || retryPanel.getVisibility() == View.VISIBLE) return;
        snapshots.remove(active);
        problems.put(active, "Offline");
        updatePicker();
        publish(false);
        page.setVisibility(View.GONE);
        retryPanel.setVisibility(View.VISIBLE);
        if (resumed) handler.postDelayed(retry, retryDelay);
        retryDelay = Math.min(30000, retryDelay * 2);
    }

    private void connect(String address) {
        connect(address, address + "/");
    }

    private void connect(String address, String initialPage) {
        // Android WebView cookies are scoped to the host, independent of port.
        for (String known : machines) {
            if (!known.equals(address) && Uri.parse(known).getHost().equals(Uri.parse(address).getHost())) {
                Toast.makeText(this, "Disconnect the existing address for this host first.", Toast.LENGTH_LONG).show();
                return;
            }
        }
        closePage();
        adding = false;
        active = address;
        machines.add(address);
        reads.remove(address);
        snapshots.remove(address);
        problems.remove(address);
        pendingPage = initialPage;
        retryDelay = 2000;
        settings.edit().putString("origin", address).putStringSet("machines", machines).apply();
        LinearLayout root = layout();
        LinearLayout bar = new LinearLayout(this);
        bar.addView(button("Switch chat", v -> switchChats()), new LinearLayout.LayoutParams(0, dp(48), 1));
        bar.addView(button("Dictate", v -> dictate()));
        bar.addView(button("More", this::showMenu));
        root.addView(bar);
        if (machines.size() > 1) {
            TextView current = new TextView(this);
            current.setText(address.substring(8));
            current.setGravity(android.view.Gravity.CENTER);
            current.setOnClickListener(v -> switchChats());
            root.addView(current);
        }
        retryPanel = new LinearLayout(this);
        retryPanel.setOrientation(LinearLayout.VERTICAL);
        retryPanel.setPadding(dp(24), dp(36), dp(24), dp(24));
        TextView problem = new TextView(this);
        problem.setText("Connection unavailable\n\nRetrying automatically. Check Tailscale and wake your computer.");
        problem.setTextSize(17);
        problem.setPadding(0, 0, 0, dp(16));
        retryPanel.addView(problem);
        retryPanel.addView(button("Retry now", v -> retry.run()));
        retryPanel.setVisibility(View.GONE);
        root.addView(retryPanel);
        WebView page = new WebView(this);
        web = page;
        root.addView(page, new LinearLayout.LayoutParams(-1, 0, 1));
        WebSettings preferences = page.getSettings();
        preferences.setJavaScriptEnabled(true);
        preferences.setDomStorageEnabled(true);
        preferences.setAllowFileAccess(false);
        preferences.setAllowContentAccess(false);
        preferences.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        preferences.setUserAgentString(preferences.getUserAgentString() + " AgentVanMobile/1 ForegroundAlerts/1");
        CookieManager.getInstance().setAcceptThirdPartyCookies(page, false);
        page.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                        FileChooserParams params) {
                if (view != web || files != null) return false;
                Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE,
                        params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                files = callback;
                try { startActivityForResult(picker, 8); }
                catch (android.content.ActivityNotFoundException unavailable) {
                    files = null;
                    return false;
                }
                return true;
            }
        });
        page.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                return !request.isForMainFrame() || !(url.equals(address + "/") || url.startsWith(address + "/#"));
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) unavailable(view);
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse error) {
                if (request.isForMainFrame()) unavailable(view);
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (view != web || retryPanel.getVisibility() == View.VISIBLE) return;
                // A proxy error page or a missing script can finish without rendering the phone UI.
                view.postDelayed(() -> {
                    if (view != web || retryPanel.getVisibility() == View.VISIBLE) return;
                    view.evaluateJavascript("!!document.querySelector('#root > main')", ready -> {
                        if (view != web || retryPanel.getVisibility() == View.VISIBLE) return;
                        if (!"true".equals(ready)) { unavailable(view); return; }
                        pendingPage = address + "/";
                        retryDelay = 2000;
                    });
                }, 1200);
            }
        });
        page.loadUrl(initialPage);
        if (resumed) pollMachines();
    }

    private void dictate() {
        WebView page = web;
        page.evaluateJavascript("document.querySelector('[data-voice]')?.dataset.voice", value -> {
            if (web != page) return;
            if (value == null || !value.matches("\"[0-9a-f-]{36}\"")) {
                Toast.makeText(this, "Open an editable chat message first.", Toast.LENGTH_LONG).show();
                return;
            }
            String token = value.substring(1, value.length() - 1);
            new AlertDialog.Builder(this).setTitle("Dictate into your draft?")
                .setMessage("Your device speech service may process audio online. Review the text before sending.")
                .setNegativeButton("Cancel", null).setPositiveButton("Dictate", (dialog, which) -> {
                    voiceToken = token;
                    Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                        .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                        .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
                    try { startActivityForResult(intent, 7); }
                    catch (android.content.ActivityNotFoundException missing) {
                        voiceToken = null;
                        Toast.makeText(this, "Speech service unavailable. Try keyboard dictation.", Toast.LENGTH_LONG).show();
                    }
                }).show();
        });
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == SCAN_PAIRING) {
            if (web != null || result != RESULT_OK || data == null) return;
            String page = ScanIntentResult.parseActivityResult(result, data).getContents();
            String address = Server.pairingOrigin(page);
            if (address == null) {
                Toast.makeText(this, "Use the Pair phone QR code from AgentVan on your computer.", Toast.LENGTH_LONG).show();
            } else {
                connect(address, page);
            }
            return;
        }
        if (request == 8 && files != null) {
            ArrayList<Uri> selected = new ArrayList<>();
            if (result == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    for (int i = 0; i < data.getClipData().getItemCount(); ++i)
                        selected.add(data.getClipData().getItemAt(i).getUri());
                } else selected.add(data.getData());
            }
            selected.removeIf(uri -> uri == null || !"content".equals(uri.getScheme()));
            files.onReceiveValue(selected.isEmpty() ? null : selected.toArray(new Uri[0]));
            files = null;
            return;
        }
        if (request != 7) return;
        String token = voiceToken;
        voiceToken = null;
        if (token == null || web == null || result != RESULT_OK || data == null) return;
        ArrayList<String> phrases = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
        if (phrases == null || phrases.isEmpty()) return;
        web.evaluateJavascript("window.dispatchEvent(new CustomEvent('agentvan-dictation',{detail:{token:'"
            + token + "', text:" + JSONObject.quote(phrases.get(0)) + "}}))", null);
    }

    private final java.util.LinkedHashSet<String> machines = new java.util.LinkedHashSet<>();
    private final java.util.HashMap<String, MachineOverview> snapshots = new java.util.HashMap<>();
    private final java.util.HashMap<String, String> problems = new java.util.HashMap<>();
    private final java.util.HashMap<String, Long> nextRead = new java.util.HashMap<>();
    private final java.util.HashMap<String, Object> reads = new java.util.HashMap<>();
    private final java.util.concurrent.ExecutorService workers = java.util.concurrent.Executors.newFixedThreadPool(4);
    private String active;
    private long updatedAt;
    private boolean adding;

    private void pollMachines() {
        for (String address : machines) {
            if (address.equals(active) || reads.containsKey(address) ||
                    nextRead.getOrDefault(address, 0L) > System.currentTimeMillis()) continue;
            String cookie = MachineOverview.pairingCookie(CookieManager.getInstance().getCookie(address + "/"));
            Object ticket = new Object();
            reads.put(address, ticket);
            workers.execute(() -> {
                try {
                    MachineOverview state = MachineOverview.read(address, cookie);
                    handler.post(() -> complete(address, ticket, state, null));
                } catch (java.net.ProtocolException e) {
                    handler.post(() -> complete(address, ticket, null, "Pair again"));
                } catch (java.io.FileNotFoundException e) {
                    handler.post(() -> complete(address, ticket, null, "Update desktop"));
                } catch (java.io.IOException | JSONException | IllegalArgumentException e) {
                    handler.post(() -> complete(address, ticket, null, "Offline"));
                }
            });
        }
    }

    private void complete(String address, Object ticket, MachineOverview state, String error) {
        if (reads.get(address) != ticket || !machines.contains(address) || address.equals(active)) return;
        reads.remove(address);
        nextRead.put(address, System.currentTimeMillis() + (error == null ? 8000 : 20000));
        if (state != null) {
            problems.remove(address);
            String kind = state.change(snapshots.put(address, state));
            if (kind != null) notifyAlert(kind, address);
        } else {
            snapshots.remove(address);
            problems.put(address, error);
        }
        publish(false);
        updatePicker();
    }

    private void publish(boolean force) {
        int working = 0, waiting = 0;
        for (MachineOverview state : snapshots.values()) {
            working += state.working;
            waiting += state.waiting;
        }
        long updated = snapshots.isEmpty() ? 0 :
            (snapshots.size() == 1 && snapshots.containsKey(active) ? updatedAt : System.currentTimeMillis());
        ActivityWidget.publish(this, updated, working, waiting, force);
    }

    private String filter;
    private boolean handingOff;
    private Handoff handoff;

    private void chooseDestination(String source, String id, String title) {
        ArrayList<String> targets = new ArrayList<>(machines);
        targets.remove(source);
        String[] labels = targets.stream().map(url -> url.substring(8)).toArray(String[]::new);
        new AlertDialog.Builder(this).setTitle("Continue on another machine").setItems(labels, (dialog, index) -> {
            String destination = targets.get(index);
            if (!machines.contains(source) || !machines.contains(destination)) return;
            picker.dismiss();
            handoff = new Handoff(this, workers, source, id, title, destination,
                () -> resumed && machines.contains(source) && machines.contains(destination),
                chat -> {
                    if (destination.equals(active)) web.evaluateJavascript("location.hash = 'chat=" + chat + "'", null);
                    else leavingPage(() -> connect(destination, destination + "/#chat=" + chat));
                });
            Handoff shown = handoff;
            shown.show(() -> { if (handoff == shown) handoff = null; });
        }).setNegativeButton("Back", null).show();
    }
    private final ArrayList<Runnable> actions = new ArrayList<>();
    private ArrayAdapter<String> adapter;

    private void option(String label, Runnable action) {
        adapter.add(label);
        actions.add(action);
    }

    private void updatePicker() {
        if (picker == null || !picker.isShowing()) return;
        adapter.setNotifyOnChange(false);
        adapter.clear();
        actions.clear();
        if (machines.size() > 1) option(handingOff ? "Back to shared chats" : "Hand off a chat…", () -> {
            handingOff = !handingOff;
            picker.setTitle(handingOff ? "Choose an idle chat" : "Shared chats");
            updatePicker();
        });
        if (machines.size() > 1) option(filter == null ? "All machines  ·  Filter…" : "Show all machines", () -> {
            if (filter != null) { filter = null; updatePicker(); return; }
            String[] hosts = machines.toArray(new String[0]);
            new AlertDialog.Builder(this).setTitle("Filter by machine").setItems(hosts, (d, i) -> {
                filter = hosts[i];
                updatePicker();
            }).show();
        });
        for (String address : machines) {
            if (filter != null && !filter.equals(address)) continue;
            MachineOverview state = snapshots.get(address);
            String status = state == null ? problems.getOrDefault(address, "Syncing…") :
                state.working + " working · " + state.waiting + " need you";
            option((address.equals(active) ? "✓ " : "") + address.substring(8) + "\n" + status, () -> {
                if (handingOff) return;
                picker.dismiss();
                if (!address.equals(active)) leavingPage(() -> connect(address));
            });
            if (state == null) continue;
            for (int i = 0; i < state.ids.size(); ++i) {
                String id = state.ids.get(i);
                if (handingOff) {
                    String title = state.titles.get(i);
                    if (state.statuses.get(id).matches("ready|stopped|error"))
                        option("    " + title + "  →", () -> chooseDestination(address, id, title));
                    continue;
                }
                option("    " + state.titles.get(i), () -> {
                    picker.dismiss();
                    if (address.equals(active)) web.evaluateJavascript("location.hash = 'chat=" + id + "'", null);
                    else leavingPage(() -> connect(address, address + "/#chat=" + id));
                });
            }
        }
        adapter.notifyDataSetChanged();
    }

    private void switchChats() {
        if (web == null || (picker != null && picker.isShowing()) || (handoff != null && handoff.isShowing())) return;
        handingOff = false;
        filter = null;
        adapter = new ArrayAdapter<>(this, android.R.layout.simple_list_item_1);
        picker = new AlertDialog.Builder(this).setTitle("Shared chats")
            .setAdapter(adapter, null)
            .setNeutralButton("Add machine", (d, i) -> addMachine())
            .setNegativeButton("Close", null).show();
        picker.getListView().setOnItemClickListener((parent, view, i, id) -> actions.get(i).run());
        updatePicker();
        nextRead.clear();
        pollMachines();
    }

    private void clear() {
        widgetRequest = 0;
        if (paired || settings.getBoolean(ALERTS + active, false)) setAlerts(false);
        paired = false;
        lastAlert = 0;
        snapshots.remove(active);
        problems.put(active, "Pair again");
        updatePicker();
        publish(false);
    }

    private void closePage() {
        if (handoff != null) { handoff.dismiss(); handoff = null; }
        handler.removeCallbacks(retry);
        pendingPage = null;
        voiceToken = null;
        if (files != null) { files.onReceiveValue(null); files = null; }
        if (picker != null) picker.dismiss();
        paired = false;
        lastAlert = 0;
        if (web != null) {
            WebView previous = web;
            web = null;
            previous.stopLoading();
            ((android.view.ViewGroup) previous.getParent()).removeView(previous);
            previous.destroy();
        }
    }

    private void leavingPage(Runnable action) {
        WebView page = web;
        if (page == null) return;
        page.evaluateJavascript("window.agentvanUnsaved?.() ?? !!document.querySelector('textarea')?.value", value -> {
            if (web != page || isFinishing()) return;
            if (!"true".equals(value)) { action.run(); return; }
            new AlertDialog.Builder(this).setTitle("Switch machines?")
                .setMessage("Unsaved drafts, attachments and offline messages on this machine will be lost.")
                .setNegativeButton("Cancel", null).setPositiveButton("Switch", (d, i) -> action.run()).show();
        });
    }

    private void addMachine() {
        leavingPage(() -> {
            closePage();
            adding = true;
            setup();
        });
    }

    @Override public void onBackPressed() {
        if (adding) connect(active);
        else super.onBackPressed();
    }

    private void disconnect() {
        String address = active;
        clear();
        // WebView storage and cookies must be cleared only for this origin.
        closePage();
        machines.remove(address);
        settings.edit().remove("origin").remove(ALERTS + address).putStringSet("machines", machines).apply();
        WebStorage.getInstance().deleteOrigin(address);
        CookieManager.getInstance().setCookie(address + "/",
            "__Host-agentvan_phone=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict",
            done -> CookieManager.getInstance().flush());
        problems.remove(address);
        nextRead.remove(address);
        active = null;
        if (machines.isEmpty()) setup();
        else connect(machines.iterator().next());
    }

    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            if (!adding) pollMachines();
            WebView page = web;
            if (page != null && retryPanel.getVisibility() != View.VISIBLE) page.evaluateJavascript("typeof window.agentvanSnapshot === 'undefined' ? 'loading' : window.agentvanSnapshot", text -> {
                if (page != web || text == null || retryPanel.getVisibility() == View.VISIBLE) return;
                try {
                    if ("null".equals(text)) { clear(); return; }
                    JSONObject state = new JSONObject(text);
                    long updated = state.getLong("updated");
                    if (state.optBoolean("offline")) {
                        snapshots.remove(active);
                        problems.put(active, "Offline");
                        publish(false);
                        updatePicker();
                        return;
                    }
                    if (updated < widgetRequest) return;
                    snapshots.put(active, new MachineOverview(state));
                    problems.remove(active);
                    paired = true;
                    updatedAt = updated;
                    present(state.optJSONObject("alert"));
                    publish(widgetRequest != 0);
                    updatePicker();
                    if (widgetRequest != 0) { widgetRequest = 0; switchChats(); }
                } catch (JSONException | IllegalArgumentException ignored) { /* Page still loading. */ }
            });
            handler.postDelayed(this, 4000);
        }
    };

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        nextRead.clear();
        if (web != null) web.onResume();
        retry.run();
        requestWidgetSync();
        handler.post(refresh);
    }
    @Override protected void onPause() {
        resumed = false;
        handler.removeCallbacks(retry);
        handler.removeCallbacks(refresh);
        if (web != null) web.onPause();
        super.onPause();
    }
    @Override protected void onDestroy() {
        if (handoff != null) handoff.dismiss();
        if (web != null) { web.destroy(); web = null; }
        reads.clear();
        workers.shutdownNow();
        super.onDestroy();
    }
}
