# Mobile companions

The iOS and Android apps are development builds. Native screens handle connection setup, chat switching, dictation and widgets. A same-origin WKWebView or Android WebView runs the phone interface served by your computer. This keeps pairing, drafts, file uploads and permission decisions on the existing phone protocol. Run a daemon with the updated phone build.

## Build and connect

Find [Support](https://barantutal.github.io/AgentVan/support/) and the [Privacy Policy](https://barantutal.github.io/AgentVan/privacy/) on the connection screen. After connecting, use the network menu on iOS or **More** in the Android toolbar. These links open in your browser.

- **iOS 17 or later** — Open `apps/ios/AgentVan.xcodeproj` in Xcode 26 or later for Icon Composer support. Choose the AgentVan scheme. For a physical device, create `apps/ios/Signing.local.xcconfig` with `DEVELOPMENT_TEAM = YOUR_TEAM_ID` and `AGENTVAN_BUNDLE = your.unique.bundle` on separate lines. Git ignores this file. Both targets use these settings. Register the matching `group.<bundle>` App Group for both targets. Run the app and add Chat activity from the widget gallery.
- **Android 8 or later** — Open `apps/android` as a project in Android Studio with SDK 35, JDK 17 and Gradle 8.11.1. Build and run the application module. Add Chat activity from the launcher widget picker.

1. Connect both devices to your tailnet. In desktop **Settings → Mobile approvals**, enable the private listener and choose **Pair phone**.
2. In the app, tap **Scan QR code** and allow camera access. Scan the code on your own computer. The app fills in the private HTTPS address and eight-digit code. If the camera is unavailable, choose **Enter URL manually**, include the port, then enter the code.
3. Check the host and device name, then tap **Pair this device**. If the code expires after five minutes, choose **New code** on desktop and enter the replacement digits.

After pairing, share a folder under Chats. Enable Allow Continue only on trusted devices. Each app has its own browser cookie store. Use Disconnect to clear local pairing data and revoke the device on desktop to invalidate its cookie.

Tap **Switch chat** to open a shared conversation. Widget counts reflect the last foreground sync. **Needs you** counts chat decisions available to this device. Tapping the widget opens the chat switcher. The widget makes no network requests. Use a separately paired phone browser or installed web app for Web Push.

## Offline text

While a paired page remains open, use **Send when online** or **Queue when online** after a connection failure. The outbox accepts up to ten text messages. Keep the page open and bring it to the foreground to reconnect. Reloading, closing the page or OS termination discards pending texts. A cold start needs a connection.

Each successful status refresh can dispatch one waiting entry. A changed turn or incompatible action holds the message for review. Losing Continue or the shared folder clears its entries. A failed POST is never retried automatically. Check the conversation before moving a message back into an empty draft. Held messages block later entries in that chat. Attachments, approvals, interrupts, steering and new chat creation require a connection.

## Dictation

Open an editable message and choose **Dictate** or the microphone. Review the draft before sending. iOS requires on-device speech support for the current language. Android requests the system speech recognizer and prefers offline processing. Android or browser providers may process audio online. Use keyboard input if dictation is unavailable. Changing conversations discards late results.

## Verification

Run `npm run check` and build both app targets. Test with a disposable pairing and a shared test folder. Disconnect the network, queue a text, then reconnect and verify a single delivery. Repeat with a turn change and with a revoked grant. Check microphone denial, cancelling dictation, widget freshness and disconnect cleanup on physical devices before distribution.
