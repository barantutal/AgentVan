import ActivityKit
import SwiftUI
import WebKit
import WidgetKit
import Speech
import AVFoundation
import VisionKit
import UserNotifications

@MainActor
private final class PushDelegate: NSObject, UIApplicationDelegate {
    static weak var connection: Connection?
    static var pendingRef: String?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = AlertPresenter.shared
        ActivityRelay.shared.restore()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        Self.connection?.receivedToken(token)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Self.connection?.registrationFailed()
    }
}

private final class AlertPresenter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = AlertPresenter()
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let ref = response.notification.request.content.userInfo["ref"] as? String,
              ref.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil else {
            completionHandler()
            return
        }
        Task { @MainActor in
            PushDelegate.pendingRef = ref
            PushDelegate.connection?.retryIfNeeded(resumed: true)
            completionHandler()
        }
    }
}

private struct Snapshot: Decodable {
    struct Alert: Decodable {
        let kind: String
        let sequence: Int
    }
    let alert: Alert?
    let iosAlerts: Bool?
    let iosActivity: Bool?
    struct Row: Decodable, Identifiable {
        let id: UUID
        let title: String
        let status: String
    }
    let rows: [Row]
    let working: Int
    let waiting: Int
    let updated: Double
}

// WebKit retains its handlers. Keep the connection weak so exiting Demo releases its store.
@MainActor
private final class HapticHandler: NSObject, WKScriptMessageHandler {
    weak var connection: Connection?
    private var lastFeedback: TimeInterval = 0

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let connection, message.webView === connection.web, message.frameInfo.isMainFrame,
              connection.allowsPage(message.frameInfo.request.url),
              UIApplication.shared.applicationState == .active,
              UserDefaults.standard.object(forKey: "hapticFeedback") as? Bool != false,
              let event = message.body as? String else { return }
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastFeedback >= 0.1 else { return }
        switch event {
        case "selection": UISelectionFeedbackGenerator().selectionChanged()
        case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
        default: return
        }
        lastFeedback = now
    }
}

@MainActor
private final class Connection: NSObject, ObservableObject, WKNavigationDelegate {
    @Published var origin: URL?
    @Published var rows: [Snapshot.Row] = []
    @Published var failed = false
    @Published var showingChats = false
    @Published var voiceToken: String?
    @Published var needsComposer = false
    @Published var notificationDenied = false
    @Published var pushError = false
    @Published var pushBusy = false
    @Published var pushEnabled = false
    @Published var pushSupported = false
    private var channel: String?
    private var registration: Task<Void, Never>?
    @Published var paired = false
    @Published var alertsEnabled = UserDefaults.standard.bool(forKey: "foregroundAlerts")
    @Published private(set) var liveActivitiesEnabled = UserDefaults.standard.bool(forKey: "liveActivities")
    @Published var liveActivityUnavailable = false
    @Published var activitySupported = false
    @Published var activityBusy = false
    @Published var activityError = false
    @Published var backgroundActivity = false
    private var enrolledAt = Date.distantPast
    private typealias ChatActivity = Activity<ChatActivityAttributes>
    private var liveActivity: ChatActivity?
    private var lastAlert = 0
    @Published private(set) var widgetRequest: Double?
    private var pendingPage: URL?
    private var nextRetry = Date.distantPast
    private var delay: TimeInterval = 2
    private var navigation: WKNavigation?
    private(set) var web: WKWebView

    let isDemo: Bool
    private let demoPage = Bundle.main.url(forResource: "Demo", withExtension: "html")

    init(demo: Bool) {
        isDemo = demo
        let config = WKWebViewConfiguration()
        let haptics = HapticHandler()
        config.userContentController.add(haptics, name: "agentvanHaptic")
        if demo { config.websiteDataStore = .nonPersistent() }
        config.applicationNameForUserAgent = "AgentVanMobile/1 ForegroundAlerts/1"
        if !demo && PushRelay.available { config.applicationNameForUserAgent? += " AgentVanAPNs/1" }
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        haptics.connection = self
        web.navigationDelegate = self
        web.isOpaque = false
        if demo {
            loadDemo()
        } else if let saved = UserDefaults.standard.string(forKey: "server"), let url = mobileOrigin(saved) {
            connect(url)
        }
        if !demo {
            PushDelegate.connection = self
            ActivityRelay.shared.restore()
            backgroundActivity = ActivityRelay.shared.channel != nil
            liveActivity = ChatActivity.activities.first { $0.attributes.run == nil }
            if origin == nil || !liveActivitiesEnabled { setLiveActivities(false) }
            if PushRelay.available, UserDefaults.standard.string(forKey: "pushServer") == origin?.absoluteString,
               origin != nil, let saved = PushRelay.saved {
                channel = saved
                pushEnabled = true
            }
        }
    }

    func loadDemo() {
        guard isDemo, let demoPage else { failed = true; return }
        failed = false
        web.loadFileURL(demoPage, allowingReadAccessTo: demoPage)
    }

    func connect(_ url: URL, pairingPage: URL? = nil) {
        guard !isDemo else { return }
        origin = url
        pendingPage = pairingPage
        delay = 2
        UserDefaults.standard.set(url.absoluteString, forKey: "server")
        retry()
    }

    func retry() {
        guard !isDemo, let origin else { return }
        failed = false
        lastAlert = 0
        navigation = web.load(URLRequest(url: pendingPage ?? origin, timeoutInterval: 12))
    }

    func retryIfNeeded(resumed: Bool) {
        if failed && (resumed || Date() >= nextRetry) { retry() }
    }

    private func unavailable() {
        guard !failed else { return }
        failed = true
        nextRetry = Date().addingTimeInterval(delay)
        delay = min(delay * 2, 30)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === web, self.navigation === navigation else { return }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1200))
            guard webView === web, self.navigation === navigation, !failed else { return }
            let ready = try? await webView.evaluateJavaScript("!!document.querySelector('#root > main')")
            guard webView === web, self.navigation === navigation, !failed else { return }
            guard ready as? Bool == true else { unavailable(); return }
            pendingPage = nil
            delay = 2
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === web && (isDemo || navigation === self.navigation) { unavailable() }
    }

    func allowsPage(_ url: URL?) -> Bool {
        guard let url else { return false }
        if isDemo { return url.isFileURL && url.path == demoPage?.path }
        guard let origin else { return false }
        return url.scheme == "https" && url.host == origin.host && url.port == origin.port &&
            url.user == nil && url.password == nil && url.query == nil && ["", "/"].contains(url.path)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allowed = action.targetFrame?.isMainFrame == true && allowsPage(action.request.url)
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if webView === web && (isDemo || navigation === self.navigation) { unavailable() }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === web { unavailable() }
    }

    func enablePush() async {
        guard pushSupported, !pushBusy, paired, !isDemo, let origin else { return }
        pushBusy = true
        let granted = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        guard paired, self.origin == origin else { pushBusy = false; return }
        guard granted == true else { notificationDenied = true; pushBusy = false; return }
        PushRelay.forget()
        do {
            channel = try PushRelay.create()
            requestToken()
        } catch { registrationFailed() }
    }

    private func requestToken() {
        pushBusy = true
        UIApplication.shared.registerForRemoteNotifications()
        registration = Task {
            try? await Task.sleep(for: .seconds(20))
            if !Task.isCancelled { registrationFailed() }
        }
    }

    func registrationFailed() {
        guard pushBusy else { return }
        registration?.cancel()
        pushBusy = false
        pushError = true
        if !pushEnabled { clearPush() }
    }

    private func updateDesktop(_ channel: String?, activity: Bool = false) async throws {
        let ok = try await web.callAsyncJavaScript("""
            if (location.origin !== new URL(expected).origin) return false
            const options = { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(8000) }
            if (channel) Object.assign(options, { method: 'POST', headers: {'Content-Type':'application/json'},
                body: JSON.stringify({channel}) })
            const response = await fetch(activity ? '/api/push/activity' : channel ? '/api/push/ios' : '/api/push', options)
            if (response.ok) window.dispatchEvent(new Event('agentvan-widget-sync'))
            return response.ok
            """, arguments: ["expected": origin?.absoluteString ?? "", "channel": channel ?? "", "activity": activity],
            in: nil, contentWorld: .defaultClient)
        guard ok as? Bool == true else { throw URLError(.badServerResponse) }
    }

    func receivedToken(_ token: Data) {
        guard paired, let origin, let channel, pushSupported else { return }
        registration?.cancel()
        pushBusy = true
        registration = Task {
            do {
                try await PushRelay.post(channel, token: token)
                guard self.channel == channel, !Task.isCancelled else { return }
                try await updateDesktop(channel)
                guard self.channel == channel, !Task.isCancelled else { return }
                UserDefaults.standard.set(origin.absoluteString, forKey: "pushServer")
                pushEnabled = true
                pushBusy = false
            } catch {
                if !Task.isCancelled { registrationFailed() }
            }
        }
    }

    private func clearPush() {
        registration?.cancel()
        registration = nil
        PushDelegate.pendingRef = nil
        pushSupported = false
        pushEnabled = false
        pushBusy = false
        guard let channel else { return }
        self.channel = nil
        UserDefaults.standard.removeObject(forKey: "pushServer")
        PushRelay.forget()
        UIApplication.shared.unregisterForRemoteNotifications()
        Task { try? await PushRelay.post(channel) }
    }

    func disablePush() async {
        clearPush()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        pushBusy = true
        defer { pushBusy = false }
        do { try await updateDesktop(nil) } catch { pushError = true }
    }

    func checkPermission() async {
        if !isDemo, liveActivitiesEnabled, !ActivityAuthorizationInfo().areActivitiesEnabled {
            setLiveActivities(false)
        }
        guard pushEnabled else { return }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        if settings.authorizationStatus == .denied && pushEnabled {
            if paired { await disablePush() } else { clearPush() }
        }
    }

    func enableBackgroundActivity() async {
        guard #available(iOS 17.2, *), let origin, paired, !isDemo, liveActivitiesEnabled,
              !activityBusy, !backgroundActivity, activitySupported else { return }
        activityBusy = true
        defer { activityBusy = false }
        var pending: String?
        do {
            let token = await ActivityRelay.shared.startToken()
            guard let token, self.origin == origin, paired, liveActivitiesEnabled else { throw URLError(.cancelled) }
            PushRelay.forget(activity: true)
            let id = try PushRelay.create(activity: true)
            pending = id
            try await PushRelay.post(id, token: token, activity: "start")
            guard self.origin == origin, paired, liveActivitiesEnabled else { throw URLError(.cancelled) }
            try await updateDesktop(id, activity: true)
            guard self.origin == origin, paired, liveActivitiesEnabled else { throw URLError(.cancelled) }
            UserDefaults.standard.set(origin.absoluteString, forKey: "activityServer")
            ActivityRelay.shared.observe(id)
            enrolledAt = Date()
            backgroundActivity = true
            endLiveActivity()
        } catch {
            if let pending {
                PushRelay.forget(activity: true)
                try? await PushRelay.post(pending)
            }
            activityError = true
        }
    }

    func disableBackgroundActivity() {
        guard backgroundActivity else { return }
        backgroundActivity = false
        ActivityRelay.shared.stop()
        activityBusy = true
        Task {
            defer { activityBusy = false }
            do { try await updateDesktop(nil, activity: true) }
            catch { if paired { activityError = true } }
        }
    }

    func setLiveActivities(_ enabled: Bool) {
        guard !isDemo else { return }
        if enabled {
            guard paired else { return }
            guard ActivityAuthorizationInfo().areActivitiesEnabled else {
                liveActivityUnavailable = true
                return
            }
        }
        liveActivitiesEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: "liveActivities")
        if enabled {
            Task { await refresh() }
        } else {
            disableBackgroundActivity()
            endLiveActivity()
        }
    }

    private func endLiveActivity() {
        guard let activity = liveActivity else { return }
        liveActivity = nil
        Task { await activity.end(nil, dismissalPolicy: .immediate) }
    }

    private func syncLiveActivity(_ summary: ActivitySummary) async {
        // When opted in the relay owns the full lifecycle, including starts.
        guard liveActivitiesEnabled, paired, !isDemo, !backgroundActivity else { return }
        guard summary.hasActivity else {
            endLiveActivity()
            return
        }
        guard summary.isFresh(at: Date()), UIApplication.shared.applicationState == .active else { return }
        let content = ActivityContent(state: summary, staleDate: summary.expires)
        if let activity = liveActivity {
            // After a swipe to dismiss, wait for idle before starting another activity.
            guard activity.activityState == .active || activity.activityState == .stale,
                  summary.shouldRefresh(activity.content.state) else { return }
            await activity.update(content)
        } else {
            do {
                liveActivity = try ChatActivity.request(attributes: ChatActivityAttributes(), content: content)
            } catch {
                setLiveActivities(false)
                liveActivityUnavailable = true
            }
        }
    }

    func setAlerts(_ enabled: Bool) async {
        let center = UNUserNotificationCenter.current()
        if enabled {
            guard paired, !isDemo, let origin else { return }
            let granted = try? await center.requestAuthorization(options: [.alert, .sound])
            guard self.origin == origin, paired else { return }
            guard granted == true else { notificationDenied = true; return }
        } else {
            center.removeAllPendingNotificationRequests()
            center.removeAllDeliveredNotifications()
        }
        alertsEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: "foregroundAlerts")
    }

    private func present(_ alert: Snapshot.Alert?) {
        guard let alert, alert.sequence > lastAlert else { return }
        lastAlert = alert.sequence
        guard alertsEnabled, !pushEnabled, UIApplication.shared.applicationState == .active else { return }
        let content = UNMutableNotificationContent()
        content.title = "AgentVan"
        content.sound = .default
        switch alert.kind {
        case "approval": content.body = "An agent is waiting for permission."
        case "question": content.body = "An agent has a question."
        case "ready": content.body = "An agent finished a turn."
        case "stopped": content.body = "An agent stopped before finishing."
        case "error": content.body = "An agent encountered an error."
        default: return
        }
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "activity", content: content, trigger: nil),
                                                 withCompletionHandler: nil)
    }

    private func clearPairing() {
        clearPush()
        setLiveActivities(false)
        widgetRequest = nil
        paired = false
        lastAlert = 0
        alertsEnabled = false
        UserDefaults.standard.removeObject(forKey: "foregroundAlerts")
        UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    func disconnect() {
        guard !isDemo else { return }
        web.stopLoading()
        navigation = nil
        pendingPage = nil
        clearPairing()
        web.navigationDelegate = nil
        web.loadHTMLString("", baseURL: nil)
        voiceToken = nil
        origin = nil
        rows = []
        showingChats = false
        UserDefaults.standard.removeObject(forKey: "server")
        ActivitySummary.latest = nil
        WidgetCenter.shared.reloadAllTimelines()
        let store = web.configuration.websiteDataStore
        web = WKWebView(frame: .zero, configuration: web.configuration)
        web.navigationDelegate = self
        web.isOpaque = false
        store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {}
    }

    func dictate() async {
        let value = try? await web.evaluateJavaScript("document.querySelector('[data-voice]')?.dataset.voice")
        guard let token = value as? String, UUID(uuidString: token) != nil else {
            needsComposer = true
            return
        }
        voiceToken = token
    }

    func insert(_ text: String) {
        guard let token = voiceToken else { return }
        voiceToken = nil
        web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('agentvan-dictation', {detail:{token,text}}))",
            arguments: ["token": token, "text": text], in: nil, in: .page, completionHandler: nil)
    }

    func openWidget() {
        guard !isDemo, origin != nil else { return }
        rows = []
        widgetRequest = Date().timeIntervalSince1970 * 1000
        showingChats = true
        retryIfNeeded(resumed: true)
        web.evaluateJavaScript("window.dispatchEvent(new Event('agentvan-widget-sync'))", completionHandler: nil)
    }

    func refresh() async {
        let origin = self.origin
        guard !failed, isDemo || (origin != nil && web.url?.host == origin?.host) else { return }
        let result = try? await web.evaluateJavaScript("JSON.stringify(window.agentvanSnapshot)")
        guard self.origin == origin, let text = result as? String else { return }
        // Demo snapshots drive only the chat switcher, never the shared widget.
        if isDemo {
            rows = (try? JSONDecoder().decode(Snapshot.self, from: Data(text.utf8)))?.rows ?? []
            return
        }
        let previous = ActivitySummary.latest
        if text == "null" {
            widgetRequest = nil
            if paired || alertsEnabled || pushEnabled || liveActivitiesEnabled { clearPairing() }
            rows = []
            if previous != nil {
                ActivitySummary.latest = nil
                WidgetCenter.shared.reloadAllTimelines()
            }
            return
        }
        guard let state = try? JSONDecoder().decode(Snapshot.self, from: Data(text.utf8)) else { return }
        let requested = widgetRequest != nil
        if let since = widgetRequest, state.updated < since { return }
        widgetRequest = nil
        pushSupported = PushRelay.available && state.iosAlerts != nil
        if #available(iOS 17.2, *) {
            activitySupported = PushRelay.available && state.iosActivity != nil
            if backgroundActivity && !activityBusy && state.iosActivity == false &&
                state.updated > enrolledAt.addingTimeInterval(8).timeIntervalSince1970 * 1000 {
                backgroundActivity = false
                ActivityRelay.shared.stop()
                activityError = true
            }
        }
        if !paired && pushEnabled && pushSupported { requestToken() }
        paired = true
        if pushEnabled, let ref = PushDelegate.pendingRef {
            PushDelegate.pendingRef = nil
            showingChats = false
            web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('agentvan-push', {detail:ref}))",
                arguments: ["ref": ref], in: nil, in: .page, completionHandler: nil)
        }
        present(state.alert)
        rows = state.rows
        let summary = ActivitySummary(updated: state.updated, working: state.working, waiting: state.waiting)
        if requested || summary.shouldRefresh(previous) {
            ActivitySummary.latest = summary
            WidgetCenter.shared.reloadAllTimelines()
        }
        await syncLiveActivity(summary)
    }

    func open(_ id: UUID) {
        showingChats = false
        web.evaluateJavaScript("location.hash = 'chat=\(id.uuidString.lowercased())'", completionHandler: nil)
    }
}

private struct PhoneView: UIViewRepresentable {
    let web: WKWebView
    func makeUIView(context: Context) -> WKWebView { web }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

private struct PairingScanner: UIViewControllerRepresentable {
    let finish: (String?) -> Void

    class Coordinator: NSObject, DataScannerViewControllerDelegate {
        var finish: ((String?) -> Void)?
        func complete(_ text: String?) {
            let callback = finish
            finish = nil
            callback?(text)
        }
        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem],
                         allItems: [RecognizedItem]) {
            for case .barcode(let code) in items {
                complete(code.payloadStringValue ?? "")
                return
            }
        }
        func dataScanner(_ scanner: DataScannerViewController,
                         becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            complete(nil)
        }
    }
    func makeCoordinator() -> Coordinator {
        let delegate = Coordinator()
        delegate.finish = finish
        return delegate
    }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                                recognizesMultipleItems: false)
        scanner.delegate = context.coordinator
        let delegate = context.coordinator
        Task { @MainActor in
            guard delegate.finish != nil else { return }
            do { try scanner.startScanning() } catch { delegate.complete(nil) }
        }
        return scanner
    }
    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        coordinator.finish = nil
        scanner.stopScanning()
    }
}

private struct HelpLinks: View {
    var body: some View {
        Link("Support", destination: URL(string: "https://barantutal.github.io/AgentVan/support/")!)
        Link("Privacy Policy", destination: URL(string: "https://barantutal.github.io/AgentVan/privacy/")!)
    }
}

private struct Home: View {
    @StateObject private var connection: Connection
    let toggleDemo: () -> Void

    init(demo: Bool, toggleDemo: @escaping () -> Void) {
        _connection = StateObject(wrappedValue: Connection(demo: demo))
        self.toggleDemo = toggleDemo
    }
    @Environment(\.scenePhase) var phase
    @State private var server = ""
    @State private var query = ""
    @State private var confirm = false
    @State private var backgroundHelp = false
    @State private var pushConsent = false
    @State private var activityConsent = false
    @AppStorage("hapticFeedback") private var hapticFeedback = true
    @State private var manual = false
    @State private var scanning = false
    @State private var scanError = ""

    private func scan() async {
        scanError = ""
        guard DataScannerViewController.isSupported,
              await AVCaptureDevice.requestAccess(for: .video),
              DataScannerViewController.isAvailable else {
            scanFinished(nil)
            return
        }
        scanning = true
    }

    private func scanFinished(_ raw: String?) {
        scanning = false
        guard let raw else {
            scanError = "Camera unavailable. Check camera access in Settings or enter the URL below."
            manual = true
            return
        }
        guard let link = PairingLink(raw) else {
            scanError = "Use the Pair phone QR code from AgentVan on your computer."
            return
        }
        connection.connect(link.origin, pairingPage: link.page)
    }

    var body: some View {
        NavigationStack {
            if connection.isDemo || connection.origin != nil {
                Group {
                    if connection.isDemo && connection.failed {
                        ContentUnavailableView {
                            Label("Demo unavailable", systemImage: "exclamationmark.triangle")
                        } actions: {
                            Button("Restart demo") { connection.loadDemo() }
                        }
                    } else if connection.failed {
                        ContentUnavailableView {
                            Label("Connection unavailable", systemImage: "wifi.slash")
                        } description: {
                            Text("Retrying automatically. Check Tailscale and wake your computer.")
                        } actions: {
                            Button("Retry now") { connection.retry() }
                            Button("Disconnect", role: .destructive) { confirm = true }
                        }
                    } else {
                        PhoneView(web: connection.web)
                    }
                }
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Switch chat", systemImage: "bubble.left.and.bubble.right") {
                            Task {
                                await connection.refresh()
                                connection.showingChats = true
                            }
                        }
                    }
                    if connection.isDemo {
                        ToolbarItem(placement: .principal) {
                            Text("Demo").font(.headline).foregroundStyle(.tint)
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Dictate", systemImage: "mic") { Task { await connection.dictate() } }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        if connection.isDemo {
                            Button("Exit Demo", action: toggleDemo)
                        } else {
                            Menu {
                                Text(connection.origin?.host ?? "")
                                Toggle("Haptic feedback", isOn: $hapticFeedback)
                                if connection.paired {
                                    Toggle("Live Activities", isOn: Binding(get: { connection.liveActivitiesEnabled },
                                        set: connection.setLiveActivities))
                                    if connection.liveActivitiesEnabled && (connection.activitySupported || connection.backgroundActivity) {
                                        Toggle("Background Live Activities", isOn: Binding(get: { connection.backgroundActivity },
                                            set: { value in
                                                if value { activityConsent = true }
                                                else { connection.disableBackgroundActivity() }
                                            })).disabled(connection.activityBusy)
                                    }
                                    if connection.pushSupported || connection.pushEnabled {
                                        Toggle("Push notifications", isOn: Binding(get: { connection.pushEnabled },
                                            set: { value in
                                                if value { pushConsent = true }
                                                else { Task { await connection.disablePush() } }
                                            })).disabled(connection.pushBusy)
                                    }
                                    if !connection.pushEnabled {
                                        Toggle("Foreground alerts", isOn: Binding(get: { connection.alertsEnabled },
                                            set: { value in Task { await connection.setAlerts(value) } }))
                                        Button("Set up background alerts") { backgroundHelp = true }
                                    }
                                }
                                HelpLinks()
                                Divider()
                                Button("Disconnect", role: .destructive) { confirm = true }
                            } label: { Label("Connection", systemImage: "network") }
                        }
                    }
                }
                .alert("Open an editable chat message first.", isPresented: $connection.needsComposer) {
                    Button("OK", role: .cancel) {}
                }
                .alert("Live Activities unavailable", isPresented: $connection.liveActivityUnavailable) {
                    Button("OK", role: .cancel) {}
                } message: {
                    Text("Check that Live Activities are allowed for AgentVan in Settings, then try again.")
                }
                .alert("Enable background Live Activities?", isPresented: $activityConsent) {
                    Button("Enable") { Task { await connection.enableBackgroundActivity() } }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("Your iPhone shares ActivityKit tokens with push.barantutal.com.tr. Your computer sends only working and waiting counts for shared chats and a random code. Apple can show these counts on your Lock Screen. Chat content stays private.")
                }
                .alert("Could not sync background Live Activities.", isPresented: $connection.activityError) {
                    Button("OK", role: .cancel) {}
                } message: {
                    Text("Check your connection and desktop version, then try again.")
                }
                .alert("Enable push notifications?", isPresented: $pushConsent) {
                    Button("Enable") { Task { await connection.enablePush() } }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("Your iPhone sends a device token to push.barantutal.com.tr. Your computer sends event types and random codes for delivery via Apple. Chat text, commands and project names stay private. Push replaces foreground alerts while enabled.")
                }
                .alert("Could not sync push notifications. Check your connection and try again.", isPresented: $connection.pushError) {
                    Button("OK", role: .cancel) {}
                }
                .alert("Allow notifications in Settings to see alerts.", isPresented: $connection.notificationDenied) {
                    Button("OK", role: .cancel) {}
                }
                .alert("Background alerts on Home Screen", isPresented: $backgroundHelp) {
                    if let origin = connection.origin {
                        Button("Open browser") { UIApplication.shared.open(origin) }
                    }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("In Safari, choose Share → Add to Home Screen. Open the Home Screen app, pair it with a new code and choose More → Enable notifications. Share chat folders separately for this device.")
                }
                .sheet(isPresented: Binding(get: { connection.voiceToken != nil },
                    set: { if !$0 { connection.voiceToken = nil } })) {
                    VoiceInput(insert: connection.insert)
                }
                .alert("Disconnect this phone?", isPresented: $confirm) {
                    Button("Disconnect", role: .destructive) { connection.disconnect() }
                    Button("Cancel", role: .cancel) {}
                } message: { Text("Local pairing, drafts and outbox will be cleared. Revoke this device on desktop too.") }
                .sheet(isPresented: $connection.showingChats) {
                    NavigationStack {
                        List(connection.rows.filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) }) { row in
                            Button { connection.open(row.id) } label: {
                                VStack(alignment: .leading) {
                                    Text(row.title).foregroundStyle(.primary).lineLimit(2)
                                    Text(row.status.capitalized).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .overlay {
                            if connection.widgetRequest != nil {
                                ProgressView("Syncing… Check Tailscale if this takes a while.")
                            } else if connection.rows.isEmpty {
                                Text(connection.isDemo ? "Loading demo chats…" : "Pair and share a chat folder on desktop.")
                            }
                        }
                        .searchable(text: $query)
                        .navigationTitle("Shared chats")
                        .toolbar { Button("Done") { connection.showingChats = false } }
                    }
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        VStack(alignment: .leading, spacing: 12) {
                            Image("AgentVan").resizable().frame(width: 72, height: 72).accessibilityHidden(true)
                            Text("Connect to AgentVan").font(.largeTitle.bold())
                        }
                        VStack(alignment: .leading, spacing: 16) {
                            Label("Join the same Tailscale network on both devices.", systemImage: "1.circle.fill")
                            Label("On your computer, open **Settings → Mobile approvals** and enable access.", systemImage: "2.circle.fill")
                            Label("Choose **Pair phone**. Scan the QR code within 5 minutes.", systemImage: "3.circle.fill")
                        }
                        .font(.subheadline)
                        .foregroundStyle(.primary, .tint)
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20))
                        Button { Task { await scan() } } label: {
                            Label("Scan QR code", systemImage: "qrcode.viewfinder")
                                .font(.headline).frame(maxWidth: .infinity)
                        }.buttonStyle(.borderedProminent).controlSize(.large).foregroundStyle(.black)
                        if !scanError.isEmpty { Text(scanError).foregroundStyle(.orange) }
                        DisclosureGroup("Enter URL manually", isExpanded: $manual) {
                            VStack(spacing: 12) {
                                TextField("https://mac.example.ts.net:8443", text: $server)
                                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                                    .textFieldStyle(.roundedBorder)
                                Button("Continue to pairing") {
                                    if let url = mobileOrigin(server) { connection.connect(url) }
                                }.disabled(mobileOrigin(server) == nil)
                            }.padding(.top, 12)
                        }
                        Divider()
                        VStack(spacing: 10) {
                            Button(action: toggleDemo) {
                                Label("Try Demo", systemImage: "play.circle")
                                    .font(.headline).frame(maxWidth: .infinity)
                            }.buttonStyle(.bordered).controlSize(.large)
                            Text("Explore sample projects and simulated replies offline. No computer required. Changes reset on exit.")
                                .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        }
                        HStack(spacing: 24) { HelpLinks() }
                            .font(.subheadline).frame(maxWidth: .infinity, minHeight: 44)
                    }.padding(24)
                }
                .sheet(isPresented: $scanning) {
                    NavigationStack {
                        PairingScanner(finish: scanFinished)
                            .navigationTitle("Scan the Pair phone QR code")
                            .navigationBarTitleDisplayMode(.inline)
                            .toolbar { Button("Cancel") { scanning = false } }
                    }
                }
            }
        }
        .task(id: phase) {
            if phase == .active {
                await connection.checkPermission()
                connection.retryIfNeeded(resumed: true)
            }
            while phase == .active && !Task.isCancelled {
                connection.retryIfNeeded(resumed: false)
                await connection.refresh()
                try? await Task.sleep(for: .seconds(connection.failed ? 1 : 4))
            }
        }
        .onOpenURL { url in
            if url.absoluteString == "agentvan://activity" { connection.openWidget() }
        }
    }
}

@MainActor
private final class Dictation: ObservableObject {
    @Published var text = ""
    @Published var recording = false
    @Published var error = ""
    private let engine = AVAudioEngine()
    private var task: SFSpeechRecognitionTask?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var session: UUID?

    func start() async {
        guard !recording else { return }
        let id = UUID()
        session = id
        recording = true
        error = ""
        let auth = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        guard auth == .authorized, session == id, await AVAudioApplication.requestRecordPermission(),
              session == id, let recognizer = SFSpeechRecognizer(), recognizer.supportsOnDeviceRecognition else {
            if session == id { error = "Check microphone access and on-device speech support, or use keyboard dictation."; stop() }
            return
        }
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .measurement)
            try audio.setActive(true)
            let mic = engine.inputNode
            let format = mic.outputFormat(forBus: 0)
            guard format.channelCount > 0, format.sampleRate > 0 else { throw CocoaError(.featureUnsupported) }
            let input = SFSpeechAudioBufferRecognitionRequest()
            input.requiresOnDeviceRecognition = true
            request = input
            mic.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in input.append(buffer) }
            task = recognizer.recognitionTask(with: input) { [weak self] result, failure in
                Task { @MainActor in
                    guard let self, self.session == id else { return }
                    if let result { self.text = result.bestTranscription.formattedString }
                    if failure != nil { self.error = "Dictation stopped. Review the text or try again." }
                    if failure != nil || result?.isFinal == true { self.stop() }
                }
            }
            try engine.start()
        } catch {
            self.error = "Microphone unavailable."
            stop()
        }
    }

    func stop() {
        guard recording else { return }
        session = nil
        recording = false
        engine.stop()
        if request != nil { engine.inputNode.removeTap(onBus: 0) }
        request?.endAudio()
        request = nil
        task?.cancel()
        task = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

private struct VoiceInput: View {
    let insert: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @StateObject private var mic = Dictation()
    var body: some View {
        NavigationStack {
            Form {
                Section("On-device dictation") {
                    Button(mic.recording ? "Stop" : "Start listening") {
                        if mic.recording { mic.stop() } else { Task { await mic.start() } }
                    }
                    if !mic.error.isEmpty { Text(mic.error) }
                    TextEditor(text: $mic.text).frame(minHeight: 100).disabled(mic.recording)
                }
                Button("Add to draft") { mic.stop(); insert(mic.text) }.disabled(mic.text.isEmpty)
            }
            .toolbar { Button("Cancel") { dismiss() } }
        }
        .onDisappear { mic.stop() }
        .onChange(of: phase) { if phase == .background { mic.stop() } }
    }
}

@main
struct AgentVan: App {
    @UIApplicationDelegateAdaptor(PushDelegate.self) private var pushDelegate
    @State private var demo = false
    var body: some Scene {
        WindowGroup {
            // Rebuild the entire connection and its WebKit store on every mode change.
            Home(demo: demo) { demo.toggle() }.id(demo)
                .preferredColorScheme(.dark).tint(Color(red: 0.84, green: 0.91, blue: 0.4))
        }
    }
}
