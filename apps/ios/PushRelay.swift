import Foundation
import Security
import CryptoKit
import ActivityKit

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum PushRelay {
    static var available: Bool {
        #if PRODUCTION_PUSH && !targetEnvironment(simulator)
        return Bundle.main.bundleIdentifier == "tr.com.barantutal.agentvan"
        #else
        return false
        #endif
    }

    // Store only the random sending capability. Ask iOS for a fresh APNs token on launch.
    static func route(_ channel: String) -> String {
        SHA256.hash(data: Data(channel.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    private static func query(_ activity: Bool, _ server: String?) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "AgentVan.push", kSecAttrAccount as String: activity ? "activity" : server.map { "channel." + $0 } ?? "channel"]
    }

    static func read(_ activity: Bool, server: String? = nil) -> String? {
        var item = query(activity, server)
        item[kSecReturnData as String] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(item as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func create(activity: Bool = false, server: String? = nil) throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, 32, &bytes) == errSecSuccess else { throw URLError(.unknown) }
        let channel = bytes.map { String(format: "%02x", $0) }.joined()
        var item = query(activity, server)
        item[kSecAttrAccessible as String] = activity ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly :
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        item[kSecValueData as String] = Data(channel.utf8)
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw URLError(.unknown) }
        return channel
    }

    static func forget(activity: Bool = false, server: String? = nil) {
        SecItemDelete(query(activity, server) as CFDictionary)
    }

    static func post(_ channel: String, token: Data? = nil, activity: String? = nil, run: String? = nil) async throws {
        let action = token == nil && activity == nil ? "revoke" : "register"
        var request = URLRequest(url: URL(string: "https://push.barantutal.com.tr/v1/" + action)!, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = ["channel": channel]
        body["activity"] = activity
        body["run"] = run
        if let token { body["token"] = token.map { String(format: "%02x", $0) }.joined() }
        request.httpBody = try JSONEncoder().encode(body)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (_, response) = try await session.data(for: request, delegate: NoRedirect())
        guard (response as? HTTPURLResponse)?.statusCode == 204 else { throw URLError(.badServerResponse) }
    }
}

// A push-to-start can wake the process without creating a foreground SwiftUI view.
// Observe at app launch and reattach to activities that predate this process.
@MainActor
final class ActivityRelay {
    static let shared = ActivityRelay()
    private typealias Summary = Activity<ChatActivityAttributes>
    private var observers = [Task<Void, Never>]()
    private var tokens = [String: Task<Void, Never>]()
    private(set) var channel: String?

    @available(iOS 17.2, *)
    func startToken() async -> Data? {
        if let token = Summary.pushToStartToken { return token }
        return await withTaskGroup(of: Data?.self) { group in
            group.addTask {
                for await token in Summary.pushToStartTokenUpdates { return token }
                return nil
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(12))
                return nil
            }
            defer { group.cancelAll() }
            return await group.next() ?? nil
        }
    }

    func restore() {
        guard PushRelay.available, UserDefaults.standard.bool(forKey: "liveActivities"),
              UserDefaults.standard.string(forKey: "activityServer") != nil,
              let saved = PushRelay.read(true) else { return }
        observe(saved)
    }

    func observe(_ id: String) {
        guard #available(iOS 17.2, *), channel == nil else { return }
        channel = id
        observers.append(Task {
            for await activity in Summary.activityUpdates {
                guard !Task.isCancelled else { break }
                watch(activity, id)
            }
        })
        for activity in Summary.activities { watch(activity, id) }
        observers.append(Task {
            for await token in Summary.pushToStartTokenUpdates {
                guard !Task.isCancelled else { break }
                await register(token, id, run: nil)
            }
        })
    }

    private func register(_ token: Data, _ id: String, run: String?) async {
        for delay in [0, 1, 3, 6] {
            if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
            guard !Task.isCancelled, channel == id else { return }
            do {
                try await PushRelay.post(id, token: token, activity: run == nil ? "rotate" : "token", run: run)
                return
            } catch { continue }
        }
    }

    private func watch(_ activity: Summary, _ id: String) {
        guard let run = activity.attributes.run, tokens[activity.id] == nil else { return }
        tokens[activity.id] = Task {
            let updates = Task {
                var last: Data?
                if let token = activity.pushToken {
                    await register(token, id, run: run)
                    last = token
                }
                for await token in activity.pushTokenUpdates where token != last {
                    await register(token, id, run: run)
                    last = token
                }
            }
            defer { updates.cancel(); tokens[activity.id] = nil }
            for await state in activity.activityStateUpdates {
                guard !Task.isCancelled, channel == id else { return }
                if state == .dismissed || state == .ended {
                    try? await PushRelay.post(id, activity: "dismiss", run: run)
                    return
                }
            }
        }
    }

    func stop() {
        let old = channel
        channel = nil
        for task in observers + Array(tokens.values) { task.cancel() }
        observers.removeAll()
        tokens.removeAll()
        UserDefaults.standard.removeObject(forKey: "activityServer")
        PushRelay.forget(activity: true)
        if let old { Task { try? await PushRelay.post(old) } }
        for activity in Summary.activities where activity.attributes.run != nil {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }
}
