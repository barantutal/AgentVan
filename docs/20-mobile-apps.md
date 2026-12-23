# Mobile companions

[Download AgentVan for iPhone and iPad on the App Store](https://apps.apple.com/app/agentvan/id6850581411) or [build the Android companion from source](#build-and-connect). Both apps include QR pairing, chat switching, dictation and widgets. Your computer serves the paired phone interface, so update the desktop app to get the latest chat and approval features.

## Try the iOS demo

The App Store app includes the offline demo. If you build from source, use the current checkout. The `v1.1.0` source tag predates the demo.

On the iPhone or iPad connection screen, tap **Try Demo**. The sample workspace runs offline without an account, computer or Tailscale. Answer **Plan offline search**, approve or reject the test command in **Atlas**, then open **Sessions** to see the result. In **Review**, inspect changed files and the sample run. You can also start a chat, send a follow-up or try dictation.

Pair your phone with Desktop 1.3.0 or later to open **Activity** and explore the **While you were away** summary and timeline filters. The offline demo is bundled with the iOS app. It includes **Activity** only in builds made with the updated phone interface.

Replies and actions are simulated. The demo never runs commands or sends messages and files to a server. **Exit Demo** discards the temporary workspace and returns to pairing. The demo does not update the widget or save a server address.

## iOS feedback

Use **Haptic feedback** in the connection menu to turn tactile feedback on or off. Changing tabs or pinning a chat gives a light tap. Pairing, sending a message and responding to a request give feedback when the action succeeds or fails. Background refreshes stay silent. Turn on **Reduce Motion** in iOS Accessibility settings to skip the tab, button and status animations.

The offline demo includes these changes. For paired use, build both the iOS app and the desktop phone interface from this checkout. Check the feel on a physical iPhone.

## Build and connect

Find [Support](https://barantutal.github.io/AgentVan/support/) and the [Privacy Policy](https://barantutal.github.io/AgentVan/privacy/) on the connection screen. After connecting, use the network menu on iOS or **More** in the Android toolbar. These links open in your browser.

- **iOS 17 or later** — Run `npm ci` with Node.js 22+ at the repository root. Xcode builds the offline demo from the phone UI. If Node is installed through a version manager, set `NODE_BINARY` in `apps/ios/Signing.local.xcconfig` to its absolute path. Open `apps/ios/AgentVan.xcodeproj` in Xcode 26 or later for Icon Composer support. Choose the AgentVan scheme. For a physical device, use `apps/ios/Signing.local.xcconfig` with `DEVELOPMENT_TEAM = YOUR_TEAM_ID` and `AGENTVAN_BUNDLE = your.unique.bundle` on separate lines. Git ignores this file. The app and widget use these settings. Register the matching `group.<bundle>` App Group for both targets. Run the app and add Chat activity from the widget gallery.
- **Android 8 or later** — Open `apps/android` as a project in Android Studio with SDK 35, JDK 17 and Gradle 8.11.1. Build and run the application module. Add Chat activity from the launcher widget picker.

1. Connect both devices to your tailnet. In desktop **Settings → Mobile approvals**, enable the private listener and choose **Pair phone**.
2. In the app, tap **Scan QR code** and allow camera access. Scan the code on your own computer. The app fills in the private HTTPS address and eight-digit code. If the camera is unavailable, choose **Enter URL manually**, include the port, then enter the code.
3. Check the host and device name, then tap **Pair this device**. If the code expires after five minutes, choose **New code** on desktop and enter the replacement digits.

After pairing, the desktop highlights the new phone and opens **Chats**. Choose a folder and click **Allow**. The phone updates automatically and distinguishes an empty shared folder from a missing grant. Enable **Allow Continue** only on trusted devices. Each app has its own browser cookie store. Use **Disconnect** to clear local pairing data and revoke the device on desktop to invalidate its cookie.

Tap **Switch chat** to open a shared conversation. Widget counts reflect the last successful foreground sync. **Needs you** counts shared chats awaiting a decision, including those marked **On desktop**. After 15 minutes, the widget replaces the counts with **Tap to refresh**. System scheduling can delay that change. Tap to open AgentVan and request a fresh status before displaying shared chats. The app handles network access and keeps pairing credentials out of the widget. Use a separately paired phone browser or installed web app for Web Push.

## Use multiple machines

In the native apps, open the network menu on iOS or **More** on Android and choose **Add machine**. Pair each computer separately. Existing installations keep their saved connection. Use distinct Tailscale hostnames. Android shares cookies across ports on a host and refuses a second port for the same name.

- **Switch chat** opens shared chats grouped by machine. Use the filter to narrow the list. Select a machine to open its home and start a new chat there, or tap a chat to open it on its own computer. A sleeping computer does not block other machines.
- The phone reads the other computers’ shared chat titles and status while the app is in the foreground. Update each desktop for the combined list. Older desktops can still be opened directly. Widgets show the last combined counts from reachable machines. The widget never receives machine names, cookies or chat titles.
- Enable alerts separately on each machine. Foreground alerts compare snapshots, so short transitions between polls can be missed. iOS push uses a separate channel per computer. The updated relay adds an opaque routing hint to notifications. With an older relay and multiple push channels, tapping opens the picker. Background Live Activities remain tied to the computer that enabled them.
- Switching loads a new phone page. Enable **Save text drafts** separately where needed. Attachments, form answers and the offline outbox stay in memory and are discarded on switch. The updated phone page warns before leaving with pending edits. Finish sending before switching.
- **Disconnect** removes the selected machine locally. Revoke that phone on the corresponding desktop too. Folder grants, approvals and permission modes remain local to each computer.

Chats continue running on their original computer. This feature does not copy projects, move provider sessions or require a central account. Mobile browsers still use a separate page per address.

### Hand off a chat from your phone

Use the native iOS or Android app built from this checkout. Pair both computers with the phone and keep them awake. On each desktop, go to **Settings → Mobile approvals**, select this phone and enable **Allow Continue**. Share the source and destination chat folders and enable **Allow new chats** on the destination.

1. Finish the current turn and resolve queued messages. Open **Switch chat** or **All machines**. On iOS tap **Hand off** beside an idle chat. On Android choose **Hand off a chat…** and select the source chat. Choose another paired computer.
2. Pick a destination folder, agent and model. Review the message, remove sensitive information and add any missing instructions. The draft contains up to 4,000 characters of conversation excerpts. Attachments, tool logs and provider sessions stay on the original computer.
3. For text alone, tap **Start on destination** on iOS or **Start** on Android. Read-only chats stay read-only. Other handoffs start in Ask mode.
4. To include code instead, enable **Allow Git handoff** on both folders for this phone before starting. Select **Review Git changes**, inspect the entire diff and confirm the named destination. Tap **Apply and start**. Both folders must be Git roots at the same commit and the destination must be clean. [Git handoff limits and permissions](guide.md#transfer-git-changes) apply. Read-only chats support text only.

The original chat stays available. The app opens the new chat on the destination. If prompted about unsaved work, cancelling the switch leaves the new chat running. No handoff is queued for offline delivery. If a response is lost, check the destination before retrying. A confirmed Git transfer stays applied even if launching the agent fails. A retry in the same form reuses the chat request and skips an already confirmed patch.

### Multi-machine verification

Run the native handoff checks from the repository root with Swift on macOS and JDK 17.

```sh
mkdir -p out
swiftc apps/ios/HandoffFlow.swift apps/ios/tests/HandoffTests.swift -o out/handoff-tests
out/handoff-tests
javac -d out/handoff-java apps/android/src/main/java/app/agentvan/mobile/HandoffChecks.java apps/android/tests/HandoffTests.java
java -ea -cp out/handoff-java app.agentvan.mobile.HandoffTests
```

On both platforms, transfer a reviewed message between disposable shared folders. Confirm the source is unchanged, the message arrives only on the chosen host and an unsaved draft triggers the switch warning. Repeat after revoking Continue. Preview a Git diff, edit the source again, then verify the old preview cannot be applied. Prepare a fresh preview and check the destination working tree after a successful transfer.

Pair two computers with different shared folders. Check that identical chat titles open on the correct host, the filter selects only that host, and the widget totals include both. Queue an offline message and cancel a switch. Reconnect and verify one delivery. Put one host to sleep, answer a question on the other, then revoke a grant and confirm its rows disappear. Disconnect one host and relaunch to verify the other still opens without pairing. On a physical iPhone, test push taps from each host with the updated relay.

## Live Activities on iOS

After pairing, turn on **Live Activities** in the network menu. When a shared chat is working or needs your decision, AgentVan shows one summary on the Lock Screen and in the Dynamic Island on supported iPhones. The hand icon highlights decisions. Touch and hold the island to see both counts. Tap the activity to refresh and open **Shared chats**.

The activity shows counts for unarchived shared chats and the last sync time. Terminal sessions and tasks do not count. By default, the phone page polls 3.5 seconds after each successful response while open. The app checks the page every 4 seconds and requests an update when counts change or after a minute with unchanged counts. Short turns can finish between checks. After 15 minutes without a refresh, the activity hides stale counts.

For updates while locked, use the iOS 1.2.0 (6) distribution build or later on iOS 17.2 or later with a compatible desktop. Turn on **Live Activities** and then **Background Live Activities** in the network menu. Confirm the separate data sharing prompt. The computer must remain awake and online. The **Push notifications** setting and individual chat follows control regular alerts independently.

With background updates on, APNs manages the activity from start to finish. Desktop checks the active chats in folders shared with this device every 3 seconds and sends changed counts or a refresh after 9 minutes of unchanged activity. Apple controls delivery timing and may delay or throttle updates. The phone registers a separate ActivityKit channel and Apple tokens. Only counts and a random code leave the computer for this feature. The Home Screen widget continues to use foreground sync. Swiping away the activity suppresses new starts until the shared chats are idle.

The activity ends when a sync finds no work or decisions, when you turn it off, or when the app detects that pairing has ended. Disconnecting also clears the preference. Demo mode does not start an activity.

## Alerts

After pairing, open the network menu on iOS or the top **More** menu on Android. Choose **Foreground alerts** and grant notification permission. The app compares consecutive status updates while open. It displays a local notification for new decisions and questions or a shared chat finishing, stopping or failing. Multiple changes can produce one alert. Fast changes between refreshes can be missed. Alerts contain no project names, prompts, paths or commands. Disconnecting or losing pairing clears the preference.

**iOS push notifications.** Native push requires the iOS 1.2.0 distribution build on a physical device and desktop 1.2.0 or later. For iOS 1.1.0, use Web Push below. In the network menu choose **Push notifications**, confirm and grant permission. Under **More**, choose **Send test notification**. Follow a chat or session to receive results. The computer must be awake and online. Approval routing, Continue access and folder permissions still apply. Push replaces local foreground alerts while enabled. Turn it off in the same menu.

The phone registers its APNs token with `push.barantutal.com.tr` and shares a random channel with the paired computer. The computer sends the channel, event type and a random reference. The relay forwards generic alerts to Apple. Only the computer maps a reference to its target, for up to an hour or until restart. Opening an alert rechecks access over Tailscale. Registration expires after 90 days without refresh. Disconnecting, disabling push or revoking the phone requests deletion. See [relay operations](../services/ios-push/README.md).

**Web Push.** Choose **Set up background alerts** to open your private server address in the browser. On iPhone, add the site to the Home Screen in Safari and open it from there. Pair with a fresh code, share the required folders and enable notifications under **More**. This option works independently of native iOS push.

## Reconnecting

Keep AgentVan and Tailscale running on your computer. If the phone interface cannot load, the app retries in the foreground with delays up to 30 seconds. Tap **Retry now** to skip the wait. The QR code stays in memory during startup retries. Get a new code after five minutes.

Once the interface has loaded, temporary connection failures retry status reads without reloading your conversation. Returning to the app or restoring the network triggers an immediate check. A new pairing is required after revocation.

## Offline text

While a paired page remains open, use **Send when online** or **Queue when online** after a connection failure. The outbox accepts up to ten text messages. Keep the page open and bring it to the foreground to reconnect. Reloading, closing the page or OS termination discards pending texts. A cold start needs a connection.

Each successful status refresh can dispatch one waiting entry. A changed turn or incompatible action holds the message for review. Losing Continue or the shared folder clears its entries. A failed POST is never retried automatically. Check the conversation before moving a message back into an empty draft. Held messages block later entries in that chat. Attachments, approvals, interrupts, steering and new chat creation require a connection.

## Dictation

Open an editable message and choose **Dictate** or the microphone. Review the draft before sending. iOS requires on-device speech support for the current language. Android requests the system speech recognizer and prefers offline processing. Android or browser providers may process audio online. Use keyboard input if dictation is unavailable. Changing conversations discards late results.

## Verification

Test startup with the computer asleep and then wake it. Verify automatic recovery and manual retry. Pair a new phone, share an empty project and then open a chat there. With foreground alerts enabled, trigger a question and finish a turn. Check that repeated refreshes do not duplicate alerts. Disable alerts and repeat. Test background Web Push separately.

First test with **Background Live Activities** off. Start two shared chats and verify one activity shows both. Lock the phone for 15 minutes and verify the refresh prompt. Open AgentVan, finish both chats and verify dismissal.

Then enable **Background Live Activities**, lock the phone while idle and start a long shared chat on desktop. Allow the activity if iOS prompts. Start a second chat and request a file edit. Check the hand icon and expanded counts, approve on desktop, finish both and confirm dismissal without opening AgentVan. Repeat with a private folder, a removed grant, a dismissed activity and after disabling the feature. Verify that ordinary push alerts remain independent.

On a clean iOS simulator, run the **AgentVanUITests** scheme to check demo entry, approval, exit and reset. From the repository root, use an installed simulator name and a separate bundle identifier to keep test data isolated.

```sh
xcodebuild test -project apps/ios/AgentVan.xcodeproj -scheme AgentVanUITests \
  -destination 'platform=iOS Simulator,name=iPhone 17' -parallel-testing-enabled NO \
  AGENTVAN_BUNDLE=org.agentvan.demo.uitest NODE_BINARY="$(command -v node)"
```

Run `npm run check` and build both app targets. Test with a disposable pairing and a shared test folder. Disconnect the network, queue a text, then reconnect and verify a single delivery. Repeat with a turn change and with a revoked grant. Check microphone denial, cancelling dictation, widget freshness and disconnect cleanup on physical devices before distribution.
