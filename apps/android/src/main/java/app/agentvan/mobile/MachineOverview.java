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

// Background polling only reads switcher metadata. Handoffs use explicit native actions.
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
        return new MachineOverview(request(address, cookie, "/api/machine", null));
    }

    static final class Rejected extends IOException {
        final int status;
        Rejected(int status) { this.status = status; }
    }

    static JSONObject request(String address, String cookie, String path, String payload) throws IOException, JSONException {
        if (cookie == null) throw new java.net.ProtocolException();
        if (!address.equals(Server.origin(address)) || !path.startsWith("/api/")) throw new IOException();
        HttpsURLConnection request = (HttpsURLConnection) new URL(address + path).openConnection();
        try {
            request.setInstanceFollowRedirects(false);
            request.setUseCaches(false);
            request.setConnectTimeout(5000);
            request.setReadTimeout(7000);
            request.setRequestProperty("Cookie", cookie);
            if (payload != null) {
                byte[] json = payload.getBytes(java.nio.charset.StandardCharsets.UTF_8);
                request.setRequestMethod("POST");
                request.setRequestProperty("Origin", address);
                request.setRequestProperty("Content-Type", "application/json");
                request.setDoOutput(true);
                request.setFixedLengthStreamingMode(json.length);
                try (var output = request.getOutputStream()) { output.write(json); }
            }
            int status = request.getResponseCode();
            if (status == 401) throw new java.net.ProtocolException();
            if (status == 404) throw new java.io.FileNotFoundException();
            if (status != 200) throw new Rejected(status);
            try (InputStream input = request.getInputStream()) {
                ByteArrayOutputStream body = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int n;
                while ((n = input.read(buffer)) != -1) {
                    if (body.size() + n > 2_000_000) throw new IOException();
                    body.write(buffer, 0, n);
                }
                return new JSONObject(body.toString("UTF-8"));
            }
        } finally {
            request.disconnect();
        }
    }
}
