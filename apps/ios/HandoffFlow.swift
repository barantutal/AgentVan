import Foundation
import Observation

extension URL {
    var machineName: String { (host ?? "") + (port.map { ":" + String($0) } ?? "") }
}

// WebKit may have no cookies available just after switching machines. Retry only
// the local lookup, never a request that might already have applied edits.
@MainActor
enum MachineSession {
    static func cookie(for url: URL, read: () async -> [HTTPCookie]) async throws -> HTTPCookie {
        for delay in [0, 150, 450] {
            if delay > 0 { try await Task.sleep(for: .milliseconds(delay)) }
            try Task.checkCancellation()
            let cookies = await read()
            try Task.checkCancellation()
            if let cookie = cookies.first(where: {
                $0.name == "__Host-agentvan_phone" && $0.domain == url.host && $0.path == "/" &&
                    $0.isSecure && !$0.value.isEmpty && ($0.expiresDate ?? .distantFuture) > Date()
            }) { return cookie }
        }
        throw HandoffError.session(url)
    }
}

struct HandoffRoute: Identifiable {
    let id = UUID()
    let source: URL
    let chat: UUID
    let title: String
    let destination: URL

    var chatPath: String { "api/chat/" + chat.uuidString.lowercased() }
}

enum HandoffError: LocalizedError {
    case access, changed, git, update, empty
    case session(URL), unpaired(URL)
    var errorDescription: String? {
        switch self {
        case .session(let url): "Open \(url.machineName) in Switch chat to check its session, then retry."
        case .unpaired(let url): "Pair this phone again with \(url.machineName)."
        case .access: "Check pairing, shared folder and Continue permissions on both machines."
        case .changed: "The chat, access or form changed. Finish any queued messages and prepare a new handoff."
        case .git: "Check Git handoff permissions, tracked text changes and a clean destination at the same commit."
        case .update: "Update AgentVan on both computers."
        case .empty: "Enable Allow new chats on a shared folder and install an agent on the destination."
        }
    }
}

struct HandoffDraft: Decodable {
    let turnId, grant, prompt: String
    let readOnly: Bool

    func matches(_ other: Self) -> Bool {
        turnId == other.turnId && grant == other.grant && readOnly == other.readOnly &&
            prompt.utf8.elementsEqual(other.prompt.utf8)
    }

    static func valid(_ input: String) -> Bool {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = text.precomposedStringWithCompatibilityMapping.first else { return false }
        return input.utf16.count <= 4000 && !"!/?#\\".contains(first) && !text.hasSuffix("\\") &&
            input.range(of: #"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]"#, options: .regularExpression) == nil
    }
}

struct HandoffOptions: Decodable {
    struct Project: Decodable { let id, name: String; let gitHandoff: Bool? }
    struct Model: Decodable { let value, label: String }
    struct Agent: Decodable { let agent: String; let models: [Model] }
    let projects: [Project]
    let agents: [Agent]
    let ticket: String
    let machineHandoff: Bool?
}

struct HandoffPatch: Decodable {
    let turnId, grant, base, patch: String
}
private struct Receipt: Decodable { let applied: Bool }
private struct ChatResult: Decodable { let id: UUID }

@MainActor @Observable final class HandoffFlow {
    init(route: HandoffRoute, request: @escaping (URL, String, Data?) async throws -> Data,
         opened: @escaping (UUID) -> Void) {
        self.route = route
        self.request = request
        self.opened = opened
    }

    let route: HandoffRoute
    let request: (URL, String, Data?) async throws -> Data
    let opened: (UUID) -> Void
    var draft: HandoffDraft?
    var options: HandoffOptions?
    var project = "" { didSet { diff = nil; reviewed = false; error = "" } }
    var agent = "" { didSet { model = "" } }
    var model = ""
    var prompt = ""
    var diff: HandoffPatch?
    var reviewed = false
    var busy = false
    var error = ""
    var applied = false
    var checkFiles = false
    var submission: Data?

    var folder: HandoffOptions.Project? { options?.projects.first { $0.id == project } }
    var frozen: Bool { busy || checkFiles || submission != nil || applied }

    private func read<T: Decodable>(_ url: URL, _ path: String, _ body: Data? = nil) async throws -> T {
        let data = try await request(url, path, body)
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func perform(_ action: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        error = ""
        defer { busy = false }
        do { try await action() }
        catch let problem as HandoffError { error = problem.localizedDescription }
        catch let problem as URLError where problem.code == .unsupportedURL { error = HandoffError.update.localizedDescription }
        catch { self.error = "Could not confirm the request. Check both connections and desktop versions." }
    }

    func prepare() async {
        guard draft == nil else { return }
        await perform {
            guard route.source != route.destination else { throw HandoffError.access }
            let source: HandoffDraft = try await read(route.source, route.chatPath + "/handoff")
            guard !source.grant.isEmpty, !source.turnId.isEmpty, source.prompt.utf16.count <= 4000 else {
                throw HandoffError.changed
            }
            let choices: HandoffOptions = try await read(route.destination, "api/chats/options")
            guard choices.machineHandoff == true else { throw HandoffError.update }
            guard let first = choices.agents.first, !choices.projects.isEmpty else { throw HandoffError.empty }
            options = choices
            agent = first.agent
            prompt = source.prompt
            draft = source
        }
    }

    private func getPatch(_ source: HandoffDraft) async throws -> HandoffPatch {
        let data: HandoffPatch = try await read(route.source, route.chatPath + "/machine-patch")
        guard data.grant == source.grant, data.turnId == source.turnId, !data.patch.isEmpty,
              data.base.range(of: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$", options: .regularExpression) != nil,
              data.patch.utf8.count <= 96 * 1024 else { throw HandoffError.git }
        return data
    }

    private func receive(_ ticket: String, _ base: String, patch: String? = nil) async throws {
        var body = ["project": project, "ticket": ticket, "base": base]
        body["patch"] = patch
        let result: Receipt = try await read(route.destination, "api/handoff-git", JSONEncoder().encode(body))
        guard result.applied == (patch != nil) else { throw HandoffError.git }
    }

    func review() async {
        guard let draft, let options, !frozen, !draft.readOnly, folder?.gitHandoff == true else { return }
        await perform {
            let data = try await getPatch(draft)
            try await receive(options.ticket, data.base)
            diff = data
        }
    }

    var canSend: Bool {
        !busy && !checkFiles && folder != nil && HandoffDraft.valid(prompt) &&
            (diff == nil || (reviewed && folder?.gitHandoff == true && draft?.readOnly == false))
    }

    func send() async {
        guard canSend, let source = draft, let choices = options else { return }
        await perform {
            let latest: HandoffDraft = try await read(route.source, route.chatPath + "/handoff")
            guard source.matches(latest) else { throw HandoffError.changed }
            if let diff, !applied {
                let next = try await getPatch(source)
                guard reviewed, diff.base == next.base, diff.patch.utf8.elementsEqual(next.patch.utf8) else {
                    throw HandoffError.changed
                }
                checkFiles = true
                do { try await receive(choices.ticket, diff.base, patch: diff.patch) }
                catch HandoffError.session(let url) {
                    // Cookie lookup failed before transmission. Other failures may have written files.
                    checkFiles = false
                    throw HandoffError.session(url)
                }
                applied = true
                checkFiles = false
            }
            // The host matches retries by the exact request, including JSON key order.
            if submission == nil {
                submission = try JSONEncoder().encode(["project": project, "ticket": choices.ticket, "agent": agent,
                    "model": model, "prompt": prompt, "handoff": source.readOnly ? "deny-edits" : "ask"])
            }
            guard let submission else { return }
            let result: ChatResult = try await read(route.destination, "api/chats", submission)
            opened(result.id)
        }
    }
}
