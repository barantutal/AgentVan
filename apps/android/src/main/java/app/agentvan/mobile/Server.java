package app.agentvan.mobile;

import java.net.URI;
import java.util.Locale;

final class Server {
    static String origin(String raw) {
        String address = raw.trim().toLowerCase(Locale.ROOT);
        if (!address.matches("https://[a-z0-9-]+\\.[a-z0-9-]+\\.ts\\.net(:[0-9]{1,5})?/?")) return null;
        int port = URI.create(address).getPort();
        if (port == 0 || port > 65535) return null;
        return address.replaceFirst("/$", "");
    }
}
