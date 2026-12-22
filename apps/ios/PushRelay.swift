import Foundation
import Security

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
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "AgentVan.push", kSecAttrAccount as String: "channel"]
    }

    static var saved: String? {
        var item = query
        item[kSecReturnData as String] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(item as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func create() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, 32, &bytes) == errSecSuccess else { throw URLError(.unknown) }
        let channel = bytes.map { String(format: "%02x", $0) }.joined()
        var item = query
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        item[kSecValueData as String] = Data(channel.utf8)
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw URLError(.unknown) }
        return channel
    }

    static func forget() {
        SecItemDelete(query as CFDictionary)
    }

    static func post(_ channel: String, token: Data? = nil) async throws {
        let action = token == nil ? "revoke" : "register"
        var request = URLRequest(url: URL(string: "https://push.barantutal.com.tr/v1/" + action)!, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = ["channel": channel]
        if let token { body["token"] = token.map { String(format: "%02x", $0) }.joined() }
        request.httpBody = try JSONEncoder().encode(body)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (_, response) = try await session.data(for: request, delegate: NoRedirect())
        guard (response as? HTTPURLResponse)?.statusCode == 204 else { throw URLError(.badServerResponse) }
    }
}
