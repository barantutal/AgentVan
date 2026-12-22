# iOS notification relay

This service is separate from the desktop and phone builds. It accepts a random 256-bit channel and an Apple device token from the iOS app. The desktop sends a channel, event kind and random reference. The channel authorizes delivery and deletion. Keep it private. The service only targets the production APNs endpoint and a single app topic.

## Host setup

1. Point the DNS A record for `push.barantutal.com.tr` at the host. Expose only the Nginx ports for this service. Docker binds the relay to loopback.
2. Copy `Dockerfile`, `.dockerignore`, `server.mjs` and `compose.yaml` to a root-only project directory. Set `APNS_KEY_ID` and `APNS_TEAM_ID` in a private host-side `.env`. Keep the production topic-specific key outside this directory at `/etc/agentvan-push/apns.p8` with mode 0400, owned by UID 10001 inside a root-only parent. Create `/var/lib/agentvan-push` owned by 10001 with mode 0700. Never bundle keys or database files.
3. Run `docker compose up -d --build --wait` and check for HTTP 204 at `http://127.0.0.1:17641/health`. The local endpoint checks process readiness. It cannot verify Apple credentials.
4. Install `http.conf` in the Nginx HTTP context, create `/var/www/agentvan-acme`, validate with `nginx -t` and reload. Use Certbot webroot mode with this directory and the configured hostname. Install `https.conf` after certificate issuance. Validate, reload and configure certificate renewal to reload Nginx.

The relay keeps channel hashes, device tokens, expiry times and the last accepted random reference in SQLite. Registrations expire after 90 days, with hourly cleanup. Disable, disconnect and desktop revocation request deletion. APNs invalidations remove matching tokens. Keep body logging off. Restrict access to the host and any backups. For key rotation, install the new private file and ID, recreate the container and confirm delivery before retiring the old key.

## Verification

Run `node --test services/ios-push/server.test.mjs` from the repository root on Node 24. Tests use an in-memory database and simulated delivery.

For a release, verify the signed app has the production APS entitlement. Use TestFlight on an iPhone. Check denied permission, opt-in, a test alert, a question, an approval and followed results with the app open, backgrounded and closed. Confirm single delivery and tap navigation. Remove a grant before opening an alert, then test disabling, disconnect and desktop revocation. Review the privacy page and App Store Connect device identifier disclosure before publication.
