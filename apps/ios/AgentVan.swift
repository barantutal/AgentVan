import SwiftUI
import WebKit
import WidgetKit
import Speech
import AVFoundation
import VisionKit

private struct Snapshot: Decodable {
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

@MainActor
private final class Connection: NSObject, ObservableObject, WKNavigationDelegate {
    @Published var origin: URL?
    @Published var rows: [Snapshot.Row] = []
    @Published var failed = false
    @Published var showingChats = false
    @Published var voiceToken: String?
    @Published var needsComposer = false
    private(set) var web: WKWebView

    override init() {
        let config = WKWebViewConfiguration()
        config.applicationNameForUserAgent = "AgentVanMobile/1"
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        web.navigationDelegate = self
        web.isOpaque = false
        if let saved = UserDefaults.standard.string(forKey: "server"), let url = mobileOrigin(saved) {
            connect(url)
        }
    }

    func connect(_ url: URL, pairingPage: URL? = nil) {
        origin = url
        UserDefaults.standard.set(url.absoluteString, forKey: "server")
        failed = false
        web.load(URLRequest(url: pairingPage ?? url))
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let origin, action.targetFrame?.isMainFrame == true,
              url.scheme == "https", url.host == origin.host, url.port == origin.port,
              url.user == nil, url.password == nil, url.query == nil, ["", "/"].contains(url.path)
        else { decisionHandler(.cancel); return }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { failed = true }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failed = true }

    func disconnect() {
        web.stopLoading()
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

    func refresh() async {
        guard let origin, !failed, web.url?.host == origin.host else { return }
        let result = try? await web.evaluateJavaScript("JSON.stringify(window.agentvanSnapshot)")
        guard self.origin == origin, let text = result as? String else { return }
        let previous = ActivitySummary.latest
        if text == "null" {
            rows = []
            if previous != nil {
                ActivitySummary.latest = nil
                WidgetCenter.shared.reloadAllTimelines()
            }
            return
        }
        guard let state = try? JSONDecoder().decode(Snapshot.self, from: Data(text.utf8)) else { return }
        rows = state.rows
        if previous?.waiting != state.waiting || previous?.working != state.working ||
            state.updated - (previous?.updated ?? 0) >= 60000 {
            ActivitySummary.latest = ActivitySummary(updated: state.updated, working: state.working, waiting: state.waiting)
            WidgetCenter.shared.reloadAllTimelines()
        }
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
    @StateObject private var connection = Connection()
    @Environment(\.scenePhase) var phase
    @State private var server = ""
    @State private var query = ""
    @State private var confirm = false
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
            if let origin = connection.origin {
                Group {
                    if connection.failed {
                        ContentUnavailableView {
                            Label("Connection unavailable", systemImage: "wifi.slash")
                        } description: {
                            Text("Check Tailscale and wake your computer.")
                        } actions: {
                            Button("Retry") { connection.connect(origin) }
                        }
                    } else {
                        PhoneView(web: connection.web)
                    }
                }
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Switch chat", systemImage: "bubble.left.and.bubble.right") {
                            connection.showingChats = true
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Dictate", systemImage: "mic") { Task { await connection.dictate() } }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Text(origin.host ?? "")
                            HelpLinks()
                            Divider()
                            Button("Disconnect", role: .destructive) { confirm = true }
                        } label: { Label("Connection", systemImage: "network") }
                    }
                }
                .alert("Open an editable chat message first.", isPresented: $connection.needsComposer) {
                    Button("OK", role: .cancel) {}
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
                        .overlay { if connection.rows.isEmpty { Text("Pair and share a chat folder on desktop.") } }
                        .searchable(text: $query)
                        .navigationTitle("Shared chats")
                        .toolbar { Button("Done") { connection.showingChats = false } }
                    }
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        Image("AgentVan").resizable().frame(width: 88, height: 88).accessibilityHidden(true)
                        Text("Connect to AgentVan").font(.largeTitle.bold())
                        Text("Join the same Tailscale network as your computer. On your computer, open Settings → Mobile approvals → Pair phone.")
                            .foregroundStyle(.secondary)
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
            while phase == .active && !Task.isCancelled {
                await connection.refresh()
                try? await Task.sleep(for: .seconds(4))
            }
        }
        .onOpenURL { url in
            if url.absoluteString == "agentvan://activity", connection.origin != nil {
                connection.showingChats = true
            }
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
    var body: some Scene { WindowGroup { Home().preferredColorScheme(.dark).tint(Color(red: 0.84, green: 0.91, blue: 0.4)) } }
}
