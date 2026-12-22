package app.agentvan.mobile;

import android.app.Activity;
import android.app.AlertDialog;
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
import java.util.UUID;

public final class MainActivity extends Activity {
    private static final String SUPPORT = "https://barantutal.github.io/AgentVan/support/";
    private static final String PRIVACY = "https://barantutal.github.io/AgentVan/privacy/";
    private static final int SCAN_PAIRING = 9;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ArrayList<String> ids = new ArrayList<>(), titles = new ArrayList<>();
    private WebView web;
    private SharedPreferences settings;
    private boolean switchWhenReady;
    private AlertDialog picker;
    private String voiceToken;
    private ValueCallback<Uri[]> files;
    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        settings = getSharedPreferences("server", MODE_PRIVATE);
        switchWhenReady = "app.agentvan.ACTIVITY".equals(getIntent().getAction());
        String saved = Server.origin(settings.getString("origin", ""));
        if (saved == null) setup();
        else connect(saved);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if ("app.agentvan.ACTIVITY".equals(intent.getAction())) switchChats();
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
        title.setText("Connect to AgentVan");
        title.setPadding(0, dp(16), 0, 0);
        title.setTextSize(30);
        title.setTextColor(0xffffffff);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        form.addView(title);
        TextView instructions = new TextView(this);
        instructions.setText("Join the same Tailscale network as your computer. On your computer, open Settings → Mobile approvals → Pair phone.");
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
        menu.getMenu().add("Support").setOnMenuItemClickListener(item -> {
            openHelp(SUPPORT);
            return true;
        });
        menu.getMenu().add("Privacy Policy").setOnMenuItemClickListener(item -> {
            openHelp(PRIVACY);
            return true;
        });
        menu.getMenu().add("Disconnect").setOnMenuItemClickListener(item -> {
            new AlertDialog.Builder(this).setTitle("Disconnect this phone?")
                .setMessage("Local pairing, drafts and outbox will be cleared. Revoke this device on desktop too.")
                .setNegativeButton("Cancel", null).setPositiveButton("Disconnect", (d, i) -> disconnect()).show();
            return true;
        });
        menu.show();
    }

    private void connect(String address) {
        connect(address, address + "/");
    }

    private void connect(String address, String initialPage) {
        settings.edit().putString("origin", address).apply();
        LinearLayout root = layout();
        LinearLayout bar = new LinearLayout(this);
        bar.addView(button("Switch chat", v -> switchChats()), new LinearLayout.LayoutParams(0, dp(48), 1));
        bar.addView(button("Dictate", v -> dictate()));
        bar.addView(button("More", this::showMenu));
        root.addView(bar);
        WebView page = new WebView(this);
        web = page;
        root.addView(page, new LinearLayout.LayoutParams(-1, 0, 1));
        WebSettings preferences = page.getSettings();
        preferences.setJavaScriptEnabled(true);
        preferences.setDomStorageEnabled(true);
        preferences.setAllowFileAccess(false);
        preferences.setAllowContentAccess(false);
        preferences.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        preferences.setUserAgentString(preferences.getUserAgentString() + " AgentVanMobile/1");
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
                if (!request.isForMainFrame() || web != view || isFinishing()) return;
                new AlertDialog.Builder(MainActivity.this).setTitle("Connection unavailable")
                    .setMessage("Check Tailscale and wake your computer.")
                    .setPositiveButton("Retry", (d, i) -> view.loadUrl(address + "/"))
                    .setNegativeButton("Close", null).show();
            }
        });
        page.loadUrl(initialPage);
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

    private void switchChats() {
        if (web == null || (picker != null && picker.isShowing())) return;
        if (ids.isEmpty()) {
            Toast.makeText(this, "Pair and share a chat folder on desktop.", Toast.LENGTH_LONG).show();
            return;
        }
        ArrayList<String> choices = new ArrayList<>(ids);
        picker = new AlertDialog.Builder(this).setTitle("Shared chats")
            .setItems(titles.toArray(new String[0]), (d, i) -> {
                if (web != null) web.evaluateJavascript("location.hash = 'chat=" + choices.get(i) + "'", null);
            }).setNegativeButton("Close", null).show();
    }

    private void clear() {
        if (picker != null) picker.dismiss();
        ids.clear();
        titles.clear();
        ActivityWidget.publish(this, 0, 0, 0);
    }

    private void disconnect() {
        voiceToken = null;
        if (files != null) { files.onReceiveValue(null); files = null; }
        clear();
        settings.edit().clear().apply();
        WebView previous = web;
        web = null;
        previous.stopLoading();
        setup();
        previous.destroy();
        WebStorage.getInstance().deleteAllData();
        CookieManager.getInstance().removeAllCookies(null);
    }

    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            WebView page = web;
            if (page != null) page.evaluateJavascript("typeof window.agentvanSnapshot === 'undefined' ? 'loading' : window.agentvanSnapshot", text -> {
                if (page != web || text == null) return;
                try {
                    if ("null".equals(text)) { clear(); return; }
                    JSONObject state = new JSONObject(text);
                    JSONArray rows = state.getJSONArray("rows");
                    ids.clear();
                    titles.clear();
                    for (int i = 0; i < rows.length(); ++i) {
                        JSONObject row = rows.getJSONObject(i);
                        String id = UUID.fromString(row.getString("id")).toString();
                        ids.add(id);
                        titles.add(row.getString("status") + " · " + row.getString("title"));
                    }
                    ActivityWidget.publish(MainActivity.this, state.getLong("updated"),
                            state.getInt("working"), state.getInt("waiting"));
                    if (switchWhenReady) { switchWhenReady = false; switchChats(); }
                } catch (JSONException | IllegalArgumentException ignored) { /* Page still loading. */ }
            });
            handler.postDelayed(this, 4000);
        }
    };

    @Override protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        handler.post(refresh);
    }
    @Override protected void onPause() {
        handler.removeCallbacks(refresh);
        if (web != null) web.onPause();
        super.onPause();
    }
    @Override protected void onDestroy() {
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
    }
}
