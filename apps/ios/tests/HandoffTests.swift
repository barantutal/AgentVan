import Foundation

// Run with HandoffFlow.swift using swiftc. No WebKit cookie or live pairing needed.
@main struct HandoffTests {
    @MainActor static func main() async throws {
        let route = HandoffRoute(source: URL(string: "https://a.example.ts.net")!, chat: UUID(),
                                 title: "Example", destination: URL(string: "https://b.example.ts.net")!)
        let result = UUID()
        var turn = "turn"
        var patch = "diff --git a/sample b/sample\n"
        var readOnly = false
        var checks = 0
        var writes = 0
        var sessionMissing = false
        var launches = [Data]()
        var opened: UUID?

        func respond(_ value: [String: Any]) throws -> Data { try JSONSerialization.data(withJSONObject: value) }
        let request: (URL, String, Data?) async throws -> Data = { url, path, payload in
            if url == route.source {
                precondition(payload == nil)
                if path == route.chatPath + "/handoff" {
                    return try respond(["grant": "A", "turnId": turn, "prompt": "Source", "readOnly": readOnly])
                }
                precondition(path == route.chatPath + "/machine-patch")
                return try respond(["grant": "A", "turnId": turn, "base": String(repeating: "a", count: 40), "patch": patch])
            }
            precondition(url == route.destination)
            if path == "api/chats/options" {
                return try respond(["ticket": "once", "machineHandoff": true,
                                    "projects": [["id": "B", "name": "Test", "gitHandoff": true]],
                                    "agents": [["agent": "codex", "models": []]]])
            }
            let fields = try JSONDecoder().decode([String: String].self, from: payload!)
            precondition(fields["project"] == "B" && fields["ticket"] == "once")
            if path == "api/handoff-git" {
                if sessionMissing { throw HandoffError.session(url) }
                if fields["patch"] != nil { writes += 1 } else { checks += 1 }
                return try respond(["applied": fields["patch"] != nil])
            }
            precondition(path == "api/chats" && fields["prompt"] == "Reviewed")
            precondition(fields["handoff"] == (readOnly ? "deny-edits" : "ask") && fields["patch"] == nil)
            launches.append(payload!)
            if launches.count == 1 { throw URLError(.timedOut) }
            return try respond(["id": result.uuidString])
        }
        let flow = HandoffFlow(route: route, request: request) { opened = $0 }
        await flow.prepare()
        precondition(!flow.canSend)
        flow.project = "B"
        flow.prompt = "Reviewed"
        await flow.review()
        precondition(checks == 1 && !flow.canSend)
        flow.reviewed = true
        turn = "changed"
        await flow.send()
        precondition(!flow.error.isEmpty && writes == 0 && launches.isEmpty)
        turn = "turn"
        patch += "+edit\n"
        await flow.send()
        precondition(!flow.error.isEmpty && writes == 0 && launches.isEmpty)
        flow.project = "B"
        precondition(!flow.reviewed && flow.diff == nil)
        await flow.review()
        flow.reviewed = true
        sessionMissing = true
        await flow.send()
        precondition(flow.canSend && !flow.checkFiles && writes == 0 && launches.isEmpty)
        sessionMissing = false
        await flow.send()
        precondition(flow.applied && writes == 1 && launches.count == 1 && opened == nil)
        await flow.send()
        precondition(writes == 1 && launches.count == 2 && launches[0] == launches[1] && opened == result)

        readOnly = true
        let restricted = HandoffFlow(route: route, request: request) { opened = $0 }
        await restricted.prepare()
        restricted.project = "B"
        restricted.prompt = "Reviewed"
        await restricted.review()
        precondition(restricted.diff == nil)
        await restricted.send()
        precondition(writes == 1 && launches.count == 3)
        precondition(HandoffDraft.valid(String(repeating: "🚀", count: 2000)))
        for bad in ["", "  ／command", "!run", "bad\u{202e}", "bad\\", String(repeating: "🚀", count: 2001)] {
            precondition(!HandoffDraft.valid(bad))
        }
        func cookie(_ host: String, path: String = "/", name: String = "__Host-agentvan_phone") -> HTTPCookie {
            HTTPCookie(properties: [.name: name, .value: "test", .domain: host, .path: path, .secure: "TRUE"])!
        }
        let sourceCookie = cookie("a.example.ts.net")
        let wrong = [cookie("b.example.ts.net"), cookie("a.example.ts.net", name: "other")]
        var reads = 0
        let recovered = try await MachineSession.cookie(for: route.source) {
            reads += 1
            return reads == 3 ? wrong + [sourceCookie] : []
        }
        precondition(recovered === sourceCookie && reads == 3)
        let cancelled = Task { @MainActor in
            try await MachineSession.cookie(for: route.source) { preconditionFailure() }
        }
        cancelled.cancel()
        do { _ = try await cancelled.value; preconditionFailure() } catch is CancellationError {}
        reads = 0
        let missing = HandoffFlow(route: route, request: { url, _, _ in
            _ = try await MachineSession.cookie(for: url) { reads += 1; return wrong }
            preconditionFailure()
        }) { _ in preconditionFailure() }
        await missing.prepare()
        precondition(reads == 3)
        precondition(missing.error.contains("a.example.ts.net") && !missing.error.contains("Pair this phone"))
        var rejected = 0
        let revoked = HandoffFlow(route: route, request: { url, path, payload in
            if url == route.destination { rejected += 1; throw HandoffError.unpaired(url) }
            return try await request(url, path, payload)
        }) { _ in preconditionFailure() }
        await revoked.prepare()
        precondition(rejected == 1)
        precondition(revoked.error.contains("b.example.ts.net") && revoked.error.contains("Pair this phone"))
        print("iOS handoff tests passed")
    }
}
