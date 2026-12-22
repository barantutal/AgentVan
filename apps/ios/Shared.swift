import Foundation

struct ActivitySummary: Codable {
    let updated: Double
    let working: Int
    let waiting: Int

    static let defaults = (Bundle.main.object(forInfoDictionaryKey: "AgentVanGroup") as? String)
        .flatMap { UserDefaults(suiteName: $0) }
    static var latest: ActivitySummary? {
        get {
            guard let data = defaults?.data(forKey: "activity") else { return nil }
            return try? JSONDecoder().decode(Self.self, from: data)
        }
        set {
            guard let value = newValue else { defaults?.removeObject(forKey: "activity"); return }
            defaults?.set(try? JSONEncoder().encode(value), forKey: "activity")
        }
    }
    var date: Date { Date(timeIntervalSince1970: updated / 1000) }
}

func mobileOrigin(_ raw: String) -> URL? {
    let address = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard address.range(of: #"^https://[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(:[0-9]{1,5})?/?$"#,
                        options: .regularExpression) != nil, let url = URL(string: address),
          (1...65535).contains(url.port ?? 443) else { return nil }
    return url
}
