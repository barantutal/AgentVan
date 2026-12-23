import ActivityKit
import Foundation

struct ChatActivityAttributes: ActivityAttributes {
    typealias ContentState = ActivitySummary
    var run: String? = nil
}

struct ActivitySummary: Codable, Hashable {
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
    var expires: Date { date.addingTimeInterval(15 * 60) }
    var hasActivity: Bool { working > 0 || waiting > 0 }
    func isFresh(at now: Date) -> Bool { date <= now && now < expires }

    func shouldRefresh(_ previous: Self?) -> Bool {
        guard let previous else { return true }
        return working != previous.working || waiting != previous.waiting ||
            updated - previous.updated >= 60_000
    }
}

func mobileOrigin(_ raw: String) -> URL? {
    let address = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard address.range(of: #"^https://[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(:[0-9]{1,5})?/?$"#,
                        options: .regularExpression) != nil, let url = URL(string: address),
          (1...65535).contains(url.port ?? 443) else { return nil }
    return url
}

struct MachineOverview: Decodable {
    struct Row: Decodable, Identifiable {
        let id: UUID
        let title: String
        let status: String
    }
    let machineId: String
    let rows: [Row]
    let working: Int
    let waiting: Int
    let requests: [String]

    func change(from old: Self) -> String? {
        guard machineId == old.machineId else { return nil }
        if !Set(requests).isSubset(of: old.requests) { return "approval" }
        let previous = Dictionary(old.rows.map { ($0.id, $0.status) }, uniquingKeysWith: { _, last in last })
        var result: String?
        for row in rows where previous[row.id] != row.status {
            if row.status == "Needs you" { return "approval" }
            if let before = previous[row.id], ["working", "stopping", "Needs you", "On desktop"].contains(before),
               ["ready", "stopped", "error"].contains(row.status) { result = row.status }
        }
        return result
    }
}

// Only accept the desktop's Pair phone QR. Keep the one-time code out of saved settings.
struct PairingLink {
    let origin: URL
    let page: URL

    init?(_ raw: String) {
        let parts = raw.components(separatedBy: "/#pair=")
        guard parts.count == 2, let server = mobileOrigin(parts[0]),
              !parts[0].hasSuffix("/"), parts[0] == server.absoluteString,
              parts[1].utf8.count == 8, parts[1].utf8.allSatisfy({ (48...57).contains($0) }),
              let url = URL(string: raw) else { return nil }
        origin = server
        page = url
    }
}
