package app.agentvan.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HashMap;
import java.util.UUID;
import javax.net.ssl.HttpsURLConnection;

// Only the foreground WebView can approve or send. Other machines return switcher metadata.
final class MachineOverview {
    final String machineId;
    final int working, waiting;
    final ArrayList<String> ids = new ArrayList<>(), titles = new ArrayList<>();
    final HashMap<String, String> statuses = new HashMap<>();
    final HashSet<String> requests = new HashSet<>();

    MachineOverview(JSONObject state) throws JSONException {
        machineId = state.optString("machineId");
        working = state.getInt("working");
        waiting = state.getInt("waiting");
        JSONArray rows = state.getJSONArray("rows");
        for (int i = 0; i < rows.length(); ++i) {
            JSONObject row = rows.getJSONObject(i);
            String id = UUID.fromString(row.getString("id")).toString();
            ids.add(id);
            statuses.put(id, row.getString("status"));
            titles.add(row.getString("status") + " · " + row.getString("title"));
        }
        JSONArray pending = state.optJSONArray("requests");
        if (pending != null) for (int i = 0; i < pending.length(); ++i) requests.add(pending.getString(i));
    }

    String change(MachineOverview old) {
        if (old == null || !machineId.equals(old.machineId)) return null;
        if (!old.requests.containsAll(requests)) return "approval";
        String result = null;
        for (String id : ids) {
            String before = old.statuses.get(id), after = statuses.get(id);
            if (after.equals(before)) continue;
            if ("Needs you".equals(after)) return "approval";
            if (before != null && before.matches("working|stopping|Needs you|On desktop")
                    && after.matches("ready|stopped|error")) result = after;
        }
        return result;
    }

    static String pairingCookie(String cookies) {
        if (cookies != null) for (String cookie : cookies.split(";")) {
            if (cookie.trim().matches("__Host-agentvan_phone=[a-f0-9]{64}")) return cookie.trim();
        }
        return null;
    }

    static MachineOverview read(String address, String cookie) throws IOException, JSONException {
        if (cookie == null) throw new java.net.ProtocolException();
        HttpsURLConnection request = (HttpsURLConnection) new URL(address + "/api/machine").openConnection();
        try {
            request.setInstanceFollowRedirects(false);
            request.setUseCaches(false);
            request.setConnectTimeout(5000);
            request.setReadTimeout(7000);
            request.setRequestProperty("Cookie", cookie);
            int status = request.getResponseCode();
            if (status == 401) throw new java.net.ProtocolException();
            if (status == 404) throw new java.io.FileNotFoundException();
            if (status != 200) throw new IOException();
            try (InputStream input = request.getInputStream()) {
                ByteArrayOutputStream body = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int n;
                while ((n = input.read(buffer)) != -1) {
                    if (body.size() + n > 2_000_000) throw new IOException();
                    body.write(buffer, 0, n);
                }
                return new MachineOverview(new JSONObject(body.toString("UTF-8")));
            }
        } finally {
            request.disconnect();
        }
    }
}
