import SwiftUI

struct HandoffView: View {
    @State private var flow: HandoffFlow
    @Environment(\.dismiss) private var dismiss

    init(route: HandoffRoute, request: @escaping (URL, String, Data?) async throws -> Data, opened: @escaping (UUID) -> Void) {
        _flow = State(initialValue: HandoffFlow(route: route, request: request, opened: opened))
    }

    @ViewBuilder private func form(_ source: HandoffDraft, _ choices: HandoffOptions) -> some View {
        @Bindable var flow = flow
        Section("Destination") {
            Text(flow.route.destination.machineName)
            Picker("Folder", selection: $flow.project) {
                Text("Choose a folder").tag("")
                ForEach(choices.projects, id: \.id) { Text($0.name).tag($0.id) }
            }
            Picker("Agent", selection: $flow.agent) {
                ForEach(choices.agents, id: \.agent) { Text($0.agent).tag($0.agent) }
            }
            Picker("Model", selection: $flow.model) {
                Text("Default").tag("")
                ForEach(choices.agents.first { $0.agent == flow.agent }?.models ?? [], id: \.value) { Text($0.label).tag($0.value) }
            }
        }.disabled(flow.frozen)
        Section("Review message · \(flow.prompt.utf16.count) / 4000") {
            TextEditor(text: $flow.prompt).frame(minHeight: 160).disabled(flow.frozen)
                .autocorrectionDisabled().textInputAutocapitalization(.never)
            if !HandoffDraft.valid(flow.prompt) { Text("Enter up to 4,000 characters without CLI commands.").foregroundStyle(.red) }
            Text("Remove sensitive content. A new chat starts with this text. The original stays on its host. " +
                 (source.readOnly ? "Read only." : "Ask before edits.")).font(.footnote)
        }
        if let folder = flow.folder, !source.readOnly, folder.gitHandoff != true {
            Text("To transfer code too, enable Allow Git handoff on both computers.").font(.footnote)
        } else if let folder = flow.folder, !source.readOnly {
            Section("Optional Git changes") {
                if let diff = flow.diff {
                    Text("Review the full diff at \(diff.base.prefix(10)), including unrelated edits and deletions. Changes remain even if the chat fails.").font(.footnote)
                    ScrollView([.horizontal, .vertical]) {
                        Text(verbatim: diff.patch).font(.system(.caption, design: .monospaced)).fixedSize()
                    }.frame(height: 200)
                    Toggle("Apply to \(flow.route.destination.machineName) · \(folder.name)", isOn: $flow.reviewed)
                    Button("Remove diff") { flow.diff = nil; flow.reviewed = false; flow.error = "" }
                } else {
                    Button("Review Git changes") {
                        Task { await flow.review() }
                    }
                    Text("Enable Git handoff on both folders. Untracked files stay behind.").font(.footnote)
                }
            }.disabled(flow.frozen)
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("From \(flow.route.source.machineName)") { Text(flow.route.title).lineLimit(2) }
                if let draft = flow.draft, let options = flow.options { form(draft, options) }
                if flow.busy { ProgressView() }
                if !flow.error.isEmpty { Text(flow.error).foregroundStyle(.red) }
                if flow.checkFiles && !flow.busy { Text("Check the destination files before trying again. No chat was started.") }
                if flow.applied { Text("Changes applied. A retry only starts the chat.") }
                if flow.submission != nil && !flow.busy { Text("Check the destination for the new chat before retrying.") }
                if flow.draft != nil {
                    Button(flow.submission != nil ? "Retry handoff" : flow.diff == nil ? "Start on destination" : "Apply and start") {
                        Task { await flow.send() }
                    }.disabled(!flow.canSend)
                } else if !flow.busy { Button("Retry") { Task { await flow.prepare() } } }
            }
            .navigationTitle("Hand off chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(flow.busy) } }
        }.interactiveDismissDisabled(flow.busy).task { await flow.prepare() }
    }
}
