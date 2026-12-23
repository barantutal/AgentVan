package app.agentvan.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.text.InputType;
import android.view.View;
import android.webkit.CookieManager;
import android.widget.*;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.IOException;
import java.util.UUID;
import java.util.concurrent.Executor;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** Native-only transfer. Neither WebView gets a bridge to another origin. */
final class Handoff {
    private final Activity activity;
    private final Executor workers;
    private final String source, path, target;
    private final BooleanSupplier foreground;
    private final Consumer<UUID> opened;
    private final AlertDialog dialog;
    private final LinearLayout form;
    private final ScrollView scroll;
    private final TextView status;
    private final EditText prompt;
    private final Button folder, agent, model, review;
    private final TextView diff;
    private final CheckBox consent;
    private HandoffChecks draft;
    private JSONObject project, selected, patch;
    private JSONArray projects, agents;
    private String ticket, modelValue = "", submission;
    private boolean busy, applying, applied;

    Handoff(Activity activity, Executor workers, String source, String chat, String title, String target,
            BooleanSupplier foreground, Consumer<UUID> opened) {
        this.activity = activity;
        this.workers = workers;
        this.source = source;
        this.path = "/api/chat/" + UUID.fromString(chat);
        this.target = target;
        this.foreground = foreground;
        this.opened = opened;
        scroll = new ScrollView(activity);
        form = new LinearLayout(activity);
        form.setOrientation(LinearLayout.VERTICAL);
        int inset = (int)(20 * activity.getResources().getDisplayMetrics().density);
        form.setPadding(inset, inset, inset, inset);
        scroll.addView(form);
        label("From " + source.substring(8) + "\n" + title + "\n\nTo " + target.substring(8));
        folder = button("Choose a folder", () -> choose("Folder", projects, "name", this::selectFolder));
        agent = button("Agent", () -> choose("Agent", agents, "agent", this::selectAgent));
        model = button("Default model", this::chooseModel);
        prompt = new EditText(activity);
        prompt.setMinLines(5);
        prompt.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        prompt.setHint("Review message · 4,000 characters max");
        prompt.setSaveEnabled(false);
        form.addView(prompt);
        label("Remove sensitive details. Only the reviewed text starts a new chat. The original stays on its host.");
        review = button("Review Git changes", this::toggleGit);
        diff = label("");
        diff.setTypeface(android.graphics.Typeface.MONOSPACE);
        consent = new CheckBox(activity);
        form.addView(consent);
        consent.setOnCheckedChangeListener((box, checked) -> update());
        status = label("");
        dialog = new AlertDialog.Builder(activity).setTitle("Hand off to " + target.substring(8)).setView(scroll)
            .setNegativeButton("Cancel", null).setPositiveButton("Start", null).create();
    }

    private TextView label(String text) {
        TextView view = new TextView(activity);
        view.setText(text);
        form.addView(view);
        return view;
    }

    private Button button(String text, Runnable action) {
        Button view = new Button(activity);
        view.setAllCaps(false);
        view.setText(text);
        view.setOnClickListener(v -> action.run());
        form.addView(view);
        return view;
    }

    void show(Runnable onDismiss) {
        dialog.setOnDismissListener(d -> onDismiss.run());
        dialog.show();
        dialog.getButton(-1).setOnClickListener(v -> {
            if (draft == null) prepare();
            else send();
        });
        prepare();
    }

    boolean isShowing() { return dialog.isShowing(); }
    void dismiss() { dialog.dismiss(); }

    private void update() {
        boolean edit = !busy && !applying && submission == null && !applied && draft != null;
        dialog.setCancelable(!busy);
        dialog.getButton(-2).setEnabled(!busy);
        for (View v : new View[]{folder, agent, model, prompt, review, consent}) v.setEnabled(edit);
        review.setVisibility(draft != null && !draft.readOnly && project != null && project.optBoolean("gitHandoff") ? View.VISIBLE : View.GONE);
        review.setText(patch == null ? "Review Git changes" : "Remove diff");
        diff.setVisibility(patch == null ? View.GONE : View.VISIBLE);
        consent.setVisibility(diff.getVisibility());
        Button start = dialog.getButton(-1);
        start.setEnabled(!busy && !applying && (draft == null || (project != null && (patch == null || consent.isChecked()))));
        start.setText(draft == null ? "Retry" : submission != null ? "Retry handoff" : patch != null ? "Apply and start" : "Start");
    }

    private void finish(String message) {
        busy = false;
        status.setText(message);
        update();
        if (!message.isEmpty()) scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
    }

    private void failed(String message) {
        if (applying) message += " No chat started. Inspect the destination files before trying again.";
        if (applied) message += " Changes applied. A retry only starts the chat.";
        if (submission != null) message += " Check the destination for a new chat before retrying.";
        finish(message);
    }

    private interface Reply { void accept(JSONObject result) throws JSONException; }

    private void request(String address, String route, String body, Reply reply) {
        if (!isShowing()) return;
        if (!foreground.getAsBoolean() || source.equals(target)) { failed("Reopen the handoff."); return; }
        busy = true;
        status.setText("Working…");
        update();
        String cookie = MachineOverview.pairingCookie(CookieManager.getInstance().getCookie(address + "/"));
        workers.execute(() -> {
            try {
                JSONObject response = MachineOverview.request(address, cookie, route, body);
                activity.runOnUiThread(() -> {
                    if (!isShowing()) return;
                    try { reply.accept(response); }
                    catch (JSONException | IllegalArgumentException error) { failed("Unexpected response. Update both desktops."); }
                });
            } catch (IOException | JSONException | IllegalArgumentException error) {
                activity.runOnUiThread(() -> {
                    if (!isShowing()) return;
                    if (error instanceof java.net.ProtocolException) failed("Pair this phone again.");
                    else if (error instanceof java.io.FileNotFoundException) failed("Update AgentVan on both computers.");
                    else if (error instanceof MachineOverview.Rejected r) failed(switch (r.status) {
                        case 403 -> "Check shared folders, Continue and Git handoff permissions.";
                        case 409 -> "Chat or access changed. Resolve queued messages and prepare a new handoff.";
                        case 422 -> "Check tracked text changes and a clean Git destination at the same commit.";
                        default -> "Check the message and agent settings.";
                    });
                    else failed("Could not confirm the request. Check both connections.");
                });
            }
        });
    }

    private void prepare() {
        request(source, path + "/handoff", null, original -> {
            String text = original.getString("prompt");
            HandoffChecks snapshot = new HandoffChecks(original.getString("grant"), original.getString("turnId"),
                text, original.getBoolean("readOnly"));
            request(target, "/api/chats/options", null, options -> {
                if (!options.optBoolean("machineHandoff")) { failed("Update the destination desktop."); return; }
                projects = options.getJSONArray("projects");
                agents = options.getJSONArray("agents");
                ticket = options.getString("ticket");
                if (projects.length() == 0 || agents.length() == 0) {
                    failed("Enable Allow new chats in a shared folder and install an agent on the destination.");
                    return;
                }
                for (int i = 0; i < projects.length(); i++) {
                    projects.getJSONObject(i).getString("id");
                    projects.getJSONObject(i).getString("name");
                }
                for (int i = 0; i < agents.length(); i++) {
                    JSONObject item = agents.getJSONObject(i);
                    item.getString("agent");
                    JSONArray models = item.getJSONArray("models");
                    for (int k = 0; k < models.length(); k++) {
                        models.getJSONObject(k).getString("value");
                        models.getJSONObject(k).getString("label");
                    }
                }
                selectAgent(agents.getJSONObject(0));
                prompt.setText(text);
                draft = snapshot;
                finish("");
            });
        });
    }

    private void choose(String title, JSONArray values, String key, Consumer<JSONObject> action) {
        String[] items = new String[values.length()];
        for (int i = 0; i < values.length(); i++) items[i] = values.optJSONObject(i).optString(key);
        new AlertDialog.Builder(activity).setTitle(title).setItems(items, (d, i) -> action.accept(values.optJSONObject(i))).show();
    }

    private void selectFolder(JSONObject item) {
        project = item;
        folder.setText("Folder · " + item.optString("name"));
        clearDiff();
        status.setText(draft.readOnly ? "Read only. Text handoff only." : item.optBoolean("gitHandoff")
            ? "Ask before edits." : "Ask before edits. For code, enable Allow Git handoff on both computers.");
    }

    private void selectAgent(JSONObject item) {
        selected = item;
        agent.setText("Agent · " + item.optString("agent"));
        modelValue = "";
        model.setText("Default model");
    }

    private void chooseModel() {
        JSONArray choices = new JSONArray().put(new JSONObject(java.util.Collections.singletonMap("label", "Default model")));
        JSONArray models = selected.optJSONArray("models");
        if (models != null) for (int i = 0; i < models.length(); i++) choices.put(models.opt(i));
        choose("Model", choices, "label", item -> {
            modelValue = item.optString("value");
            model.setText(item.optString("label"));
        });
    }

    private void clearDiff() {
        patch = null;
        consent.setChecked(false);
        diff.setText("");
        update();
    }

    private JSONObject destination() throws JSONException {
        return new JSONObject().put("ticket", ticket).put("project", project.getString("id"));
    }

    private boolean acceptsPatch(JSONObject other) throws JSONException {
        return draft.acceptsPatch(other.getString("grant"), other.getString("turnId"),
            other.getString("base"), other.getString("patch"));
    }

    private void toggleGit() {
        if (patch != null) { clearDiff(); return; }
        request(source, path + "/machine-patch", null, data -> {
            String text = data.getString("patch");
            String base = data.getString("base");
            if (!acceptsPatch(data)) {
                failed("Source changed or diff too large. Prepare a new handoff.");
                return;
            }
            request(target, "/api/handoff-git", destination().put("base", base).toString(), result -> {
                if (result.getBoolean("applied")) { failed("Inspect the destination files."); return; }
                patch = data;
                diff.setText("Review the entire diff, including unrelated changes and deletions. Untracked files stay behind.\n\n" + text);
                consent.setText("Apply to " + target.substring(8) + " · " + project.getString("name") +
                    " even if the chat fails to start");
                finish("");
                scroll.post(() -> scroll.smoothScrollTo(0, review.getTop()));
            });
        });
    }

    private void send() {
        String text = prompt.getText().toString();
        if (!HandoffChecks.valid(text)) { finish("Enter 1–4,000 characters without CLI commands."); return; }
        request(source, path + "/handoff", null, latest -> {
            if (!draft.matches(latest.getString("grant"), latest.getString("turnId"),
                    latest.getString("prompt"), latest.getBoolean("readOnly"))) {
                failed("The source changed. Prepare a new handoff.");
                return;
            }
            if (patch == null || applied) { launch(text); return; }
            request(source, path + "/machine-patch", null, current -> {
                if (!consent.isChecked() || !acceptsPatch(current) || !patch.getString("base").equals(current.getString("base"))
                        || !patch.getString("patch").equals(current.getString("patch"))) {
                    failed("The diff changed. Remove it and review again.");
                    return;
                }
                String body = destination().put("base", patch.getString("base")).put("patch", patch.getString("patch")).toString();
                applying = true;
                request(target, "/api/handoff-git", body, result -> {
                    if (!result.getBoolean("applied")) { failed("Git transfer not confirmed."); return; }
                    applying = false;
                    applied = true;
                    launch(text);
                });
            });
        });
    }

    private void launch(String text) throws JSONException {
        if (submission == null) submission = destination().put("agent", selected.getString("agent")).put("model", modelValue)
            .put("prompt", text).put("handoff", draft.readOnly ? "deny-edits" : "ask").toString();
        request(target, "/api/chats", submission, result -> {
            UUID id = UUID.fromString(result.getString("id"));
            dismiss();
            opened.accept(id);
        });
    }
}
