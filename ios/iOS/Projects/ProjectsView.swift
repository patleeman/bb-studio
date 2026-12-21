import SwiftUI

struct ProjectDetailView: View {
    let projectId: String
    let bot: BotSpace
    @ObservedObject var store: BotSpacesStore
    @EnvironmentObject private var app: AppModel
    @ObservedObject private var router = Router.shared

    @State private var detail: StudioProjectDetail?
    @State private var automations: [StudioProjectAutomationRow] = []
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var showArchived = false
    @State private var showRefsSheet = false

    // Command Center state
    @State private var selectedBotId: String = ""
    @State private var promptDraft = ""
    @State private var startingThread = false
    @State private var refreshingStatus = false
    @State private var steerDrafts: [String: String] = [:]
    @State private var steeringThreadId: String?

    // Unified Notes / Tasks state
    @State private var quickNote = ""
    @State private var quickIsTask = false
    @State private var addingNote = false
    @State private var editingNote: StudioProjectNoteView?

    private var availableBots: [BotSpace] {
        let list = store.spaces?.bots ?? [bot]
        return list.isEmpty ? [bot] : list
    }

    private var activeBotId: String {
        if !selectedBotId.isEmpty { return selectedBotId }
        return detail?.defaultBotId ?? bot.id
    }

    var body: some View {
        Group {
            if let project = detail {
                List {
                    if let errorMessage {
                        Section {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(.red)
                                Text(errorMessage)
                                    .font(.footnote)
                                    .foregroundStyle(.red)
                                Spacer(minLength: 4)
                                Button {
                                    self.errorMessage = nil
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Dismiss error")
                            }
                        }
                    }
                    commandCenterSection(project)
                    threadsSection(project)
                    notesSection(project)
                    automationsSection(project)
                }
                .scrollContentBackground(.hidden)
                .navigationTitle(project.name)
                .toolbar {
                    ToolbarItemGroup(placement: .primaryAction) {
                        Menu {
                            Button {
                                assignDefaultBot(nil, for: project)
                            } label: {
                                if project.defaultBotId == nil {
                                    Label("None", systemImage: "checkmark")
                                } else {
                                    Text("None")
                                }
                            }
                            Divider()
                            ForEach(availableBots) { b in
                                Button {
                                    selectedBotId = b.id
                                    assignDefaultBot(b.id, for: project)
                                } label: {
                                    if project.defaultBotId == b.id {
                                        Label("\(b.avatar) \(b.name)", systemImage: "checkmark")
                                    } else {
                                        Text("\(b.avatar) \(b.name)")
                                    }
                                }
                            }
                        } label: {
                            Image(systemName: "person.crop.circle")
                        }
                        .accessibilityLabel("Assign Bot")

                        Button {
                            showRefsSheet = true
                        } label: {
                            Image(systemName: "doc.text")
                        }
                        .accessibilityLabel("Repos and Docs")
                    }
                }
                .sheet(item: $editingNote) { note in
                    ProjectNoteEditorSheet(note: note) { title, body in
                        _ = try await app.client.studioProjectNoteUpdate(noteId: note.id, title: title, body: body)
                        await load(reloadAutomations: false)
                    }
                }
                .sheet(isPresented: $showRefsSheet) {
                    ProjectRefsSheet(project: project) { route in
                        router.push(route)
                    }
                }
            } else if loading {
                ProgressView("Loading Project…")
            } else if let errorMessage {
                ContentUnavailableView {
                    Label("Couldn't Load Project", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(errorMessage)
                } actions: {
                    Button("Try Again") {
                        Task { await load() }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else {
                ContentUnavailableView("Project Not Found", systemImage: "exclamationmark.triangle")
            }
        }
        .refreshable {
            await load()
        }
        .task(id: projectId) {
            resetLocalState()
            await load()
        }
    }

    private func resetLocalState() {
        detail = nil
        automations = []
        loading = true
        errorMessage = nil
        showArchived = false
        showRefsSheet = false
        selectedBotId = ""
        promptDraft = ""
        startingThread = false
        refreshingStatus = false
        steerDrafts = [:]
        steeringThreadId = nil
        quickNote = ""
        quickIsTask = false
        addingNote = false
        editingNote = nil
    }

    private func assignDefaultBot(_ botId: String?, for project: StudioProjectDetail) {
        let serverURL = app.client.baseURL
        Task {
            do {
                let updated = try await app.client.studioProjectUpdate(project.id, defaultBotId: .some(botId))
                detail = updated
                if botId == nil { selectedBotId = "" }
                errorMessage = nil
                await loadAutomations(botId: updated.defaultBotId)
            } catch {
                errorMessage = "Couldn't update assigned Bot: " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    @ViewBuilder
    private func commandCenterSection(_ project: StudioProjectDetail) -> some View {
        Section {
            HStack(alignment: .top, spacing: 8) {
                Text(project.statusSummary.isEmpty ? "No status summary yet." : project.statusSummary)
                    .font(.subheadline)
                    .foregroundStyle(project.statusSummary.isEmpty ? .tertiary : .secondary)
                Spacer(minLength: 4)
                Button {
                    Task { await refreshStatus() }
                } label: {
                    if refreshingStatus {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .buttonStyle(.plain)
                .disabled(refreshingStatus)
                .accessibilityLabel("Refresh status")
            }

            // Compact Bot picker + inline thread launcher
            VStack(alignment: .leading, spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(availableBots) { b in
                            let selected = activeBotId == b.id
                            Button {
                                selectedBotId = b.id
                            } label: {
                                HStack(spacing: 4) {
                                    Text(b.avatar).font(.caption)
                                    Text(b.name).font(.caption.weight(selected ? .semibold : .regular))
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(
                                    selected ? Color.accentColor.opacity(0.22) : Color.secondary.opacity(0.12),
                                    in: Capsule()
                                )
                                .foregroundStyle(selected ? .primary : .secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                HStack(spacing: 8) {
                    TextField("Start a thread in \(project.name)…", text: $promptDraft, axis: .vertical)
                        .lineLimit(1...4)
                        .submitLabel(.send)
                        .onSubmit { startProjectThread(project) }

                    Button {
                        startProjectThread(project)
                    } label: {
                        if startingThread {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.up.circle.fill")
                                .font(.title3)
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(promptDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || startingThread)
                    .accessibilityLabel("Start thread")
                }
            }
            .padding(.vertical, 2)
        } header: {
            Text("Command Center")
        }
    }

    @ViewBuilder
    private func threadsSection(_ project: StudioProjectDetail) -> some View {
        let active = project.threads.filter { !$0.isArchived }
        let archived = project.threads.filter(\.isArchived)

        Section("Threads") {
            if active.isEmpty {
                Text("No active threads yet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(active) { thread in
                    threadRow(thread, projectId: project.id)
                }
            }

            if !archived.isEmpty {
                DisclosureGroup("Archived", isExpanded: $showArchived) {
                    ForEach(archived) { thread in
                        threadRow(thread, projectId: project.id)
                    }
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private func threadRow(_ thread: StudioProjectThreadView, projectId: String) -> some View {
        let needsAction = !thread.isArchived && (thread.status == "needs-you" || thread.status == "running")

        VStack(alignment: .leading, spacing: 8) {
            Button {
                router.openConversation(thread.threadId)
            } label: {
                HStack(spacing: 10) {
                    Circle()
                        .fill(threadColor(thread))
                        .frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(thread.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if let botName = thread.botName {
                                Text(botName)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Text(activityLine(thread))
                            .font(.caption)
                            .foregroundStyle(thread.status == "needs-you" ? .orange : (thread.status == "running" ? .green : .secondary))
                            .lineLimit(2)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
                .padding(.vertical, 2)
            }

            if needsAction {
                HStack(spacing: 8) {
                    TextField(
                        thread.status == "running" ? "Steer \(thread.title)…" : "Reply to \(thread.title)…",
                        text: Binding(
                            get: { steerDrafts[thread.threadId] ?? "" },
                            set: { steerDrafts[thread.threadId] = $0 }
                        )
                    )
                    .font(.caption)
                    .submitLabel(.send)
                    .onSubmit { sendInlineSteer(thread.threadId) }

                    if !(steerDrafts[thread.threadId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button("Send") { sendInlineSteer(thread.threadId) }
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.plain)
                            .disabled(steeringThreadId == thread.threadId)
                    } else if thread.status == "running" {
                        Button("Stop") {
                            stopThread(thread.threadId)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .swipeActions(edge: .trailing) {
            Button {
                archiveThread(thread.threadId, archived: !thread.isArchived)
            } label: {
                Label(thread.isArchived ? "Restore" : "Archive", systemImage: thread.isArchived ? "tray.and.arrow.up" : "archivebox")
            }
            .tint(.indigo)
        }
        .contextMenu {
            Button {
                router.openConversation(thread.threadId)
            } label: {
                Label("Open Thread", systemImage: "arrow.up.right")
            }
            if thread.status == "running" {
                Button {
                    stopThread(thread.threadId)
                } label: {
                    Label("Stop", systemImage: "stop.circle")
                }
            }
            Button {
                archiveThread(thread.threadId, archived: !thread.isArchived)
            } label: {
                Label(thread.isArchived ? "Unarchive" : "Archive", systemImage: "archivebox")
            }
            Button(role: .destructive) {
                detachThread(projectId: projectId, threadId: thread.threadId)
            } label: {
                Label("Remove from Project", systemImage: "minus.circle")
            }
        }
    }

    @ViewBuilder
    private func notesSection(_ project: StudioProjectDetail) -> some View {
        let allNotes = project.notes ?? []

        Section("Notes") {
            HStack(spacing: 8) {
                Button {
                    quickIsTask.toggle()
                } label: {
                    Image(systemName: quickIsTask ? "checkmark.square.fill" : "square")
                        .foregroundStyle(quickIsTask ? .orange : .secondary)
                }
                .buttonStyle(.plain)

                TextField("Jot a note ([] for a task)…", text: $quickNote)
                    .submitLabel(.done)
                    .onSubmit { addQuickNote(project.id) }

                if !quickNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Button("Add") { addQuickNote(project.id) }
                        .font(.subheadline.weight(.medium))
                        .disabled(addingNote)
                }
            }

            ForEach(allNotes) { note in
                HStack(alignment: .top, spacing: 10) {
                    if note.isTask {
                        Button {
                            updateNote(note.id, done: !note.done)
                        } label: {
                            Image(systemName: note.done ? "checkmark.square.fill" : "square")
                                .foregroundStyle(note.done ? .secondary : .primary)
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 2)
                    } else {
                        Circle()
                            .fill(Color.secondary.opacity(0.45))
                            .frame(width: 6, height: 6)
                            .padding(.top, 7)
                    }

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(note.title)
                                .font(.subheadline.weight(.medium))
                                .strikethrough(note.done)
                                .foregroundStyle(note.done ? .secondary : .primary)
                            if note.pinned {
                                Text("PINNED")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.orange)
                            }
                        }
                        if !note.body.isEmpty {
                            Text(note.body)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                    }
                    Spacer()
                }
                .contentShape(Rectangle())
                .onTapGesture { editingNote = note }
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) {
                        deleteNote(note.id)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
                .contextMenu {
                    Button {
                        editingNote = note
                    } label: {
                        Label("Edit", systemImage: "pencil")
                    }
                    Button {
                        updateNote(note.id, isTask: !note.isTask)
                    } label: {
                        Label(note.isTask ? "Remove Task Status" : "Turn into Task", systemImage: "checklist")
                    }
                    Button {
                        updateNote(note.id, pinned: !note.pinned)
                    } label: {
                        Label(note.pinned ? "Unpin" : "Pin to Top", systemImage: "pin")
                    }
                    Button(role: .destructive) {
                        deleteNote(note.id)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func automationsSection(_ project: StudioProjectDetail) -> some View {
        let projectThreadIds = Set(project.threads.map(\.threadId))
        let threadsById = Dictionary(uniqueKeysWithValues: project.threads.map { ($0.threadId, $0) })
        let direct = automations.filter { row in
            if row.studioProjectId == project.id { return true }
            guard let tid = row.threadId else { return false }
            return projectThreadIds.contains(tid)
        }

        if !direct.isEmpty {
            Section("Upcoming Automations") {
                ForEach(direct) { auto in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(auto.status == "active" ? Color.green : Color.secondary.opacity(0.45))
                                .frame(width: 7, height: 7)
                            Text(auto.name)
                                .font(.subheadline.weight(.medium))
                        }
                        if let tid = auto.threadId {
                            Button {
                                router.openConversation(tid)
                            } label: {
                                Text("↳ \(threadsById[tid]?.title ?? "Open thread")")
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                        Text("\(auto.when)\(auto.lastRun.map { " · \($0.uppercased())" } ?? "")")
                            .font(.caption2.monospaced())
                            .foregroundStyle(.tertiary)
                    }
                    .padding(.vertical, 2)
                }
            }
        }
    }

    private func startProjectThread(_ project: StudioProjectDetail) {
        let prompt = promptDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !startingThread else { return }
        startingThread = true
        let targetBot = activeBotId
        let repoId = project.repos.first?.bbProjectId
            ?? store.view(for: targetBot)?.conversations.compactMap(\.projectId).first(where: { !$0.isEmpty })
            ?? NewThreadProject.personalId
        let serverURL = app.client.baseURL
        Task {
            defer { startingThread = false }
            let newThreadId: String
            do {
                newThreadId = try await app.client.startConversation(botId: targetBot, projectId: repoId, text: prompt)
            } catch {
                errorMessage = "Couldn't start thread: " + BBClient.describe(error, server: serverURL)
                return
            }
            promptDraft = ""
            do {
                try await app.client.studioProjectAttachThread(projectId: project.id, threadId: newThreadId)
                errorMessage = nil
                await load(reloadAutomations: false)
                router.openConversation(newThreadId)
            } catch {
                errorMessage = "Thread started, but couldn't attach to \(project.name): " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    private func sendInlineSteer(_ threadId: String) {
        let text = (steerDrafts[threadId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, steeringThreadId == nil else { return }
        steeringThreadId = threadId
        let serverURL = app.client.baseURL
        Task {
            defer { steeringThreadId = nil }
            do {
                try await app.client.studioProjectReplyThread(threadId: threadId, text: text)
                steerDrafts[threadId] = ""
                errorMessage = nil
                await load(reloadAutomations: false)
            } catch {
                errorMessage = "Couldn't send reply: " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    private func stopThread(_ threadId: String) {
        let serverURL = app.client.baseURL
        Task {
            do {
                try await app.client.studioProjectThreadStop(threadId: threadId)
                errorMessage = nil
                await load(reloadAutomations: false)
            } catch {
                errorMessage = "Couldn't stop thread: " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    private func archiveThread(_ threadId: String, archived: Bool) {
        let serverURL = app.client.baseURL
        Task {
            do {
                try await app.client.studioProjectThreadArchive(threadId: threadId, archived: archived)
                errorMessage = nil
                await load(reloadAutomations: false)
            } catch {
                errorMessage = "Couldn't \(archived ? "archive" : "restore") thread: " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    private func detachThread(projectId: String, threadId: String) {
        let serverURL = app.client.baseURL
        Task {
            do {
                try await app.client.studioProjectDetachThread(projectId: projectId, threadId: threadId)
                errorMessage = nil
                await load(reloadAutomations: false)
            } catch {
                errorMessage = "Couldn't remove thread from project: " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    private func refreshStatus() async {
        refreshingStatus = true
        defer { refreshingStatus = false }
        let serverURL = app.client.baseURL
        do {
            _ = try await app.client.studioProjectRefreshStatus(projectId)
            errorMessage = nil
            await load(reloadAutomations: false)
        } catch {
            errorMessage = "Couldn't refresh status: " + BBClient.describe(error, server: serverURL)
        }
    }

    private func addQuickNote(_ projectId: String) {
        var text = quickNote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !addingNote else { return }
        var isTask = quickIsTask
        if text.hasPrefix("[] ") {
            isTask = true
            text = String(text.dropFirst(3))
        } else if text.hasPrefix("[ ] ") {
            isTask = true
            text = String(text.dropFirst(4))
        }
        addingNote = true
        let serverURL = app.client.baseURL
        Task {
            defer { addingNote = false }
            do {
                _ = try await app.client.studioProjectNoteCreate(projectId: projectId, title: text, isTask: isTask)
                quickNote = ""
                quickIsTask = false
                errorMessage = nil
                await load(reloadAutomations: false)
            } catch {
                errorMessage = "Couldn't add note: " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    private func updateNote(_ noteId: String, isTask: Bool? = nil, done: Bool? = nil, pinned: Bool? = nil) {
        let serverURL = app.client.baseURL
        Task {
            do {
                _ = try await app.client.studioProjectNoteUpdate(noteId: noteId, isTask: isTask, done: done, pinned: pinned)
                errorMessage = nil
                await load(reloadAutomations: false)
            } catch {
                errorMessage = "Couldn't update note: " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    private func deleteNote(_ noteId: String) {
        let serverURL = app.client.baseURL
        Task {
            do {
                try await app.client.studioProjectNoteDelete(noteId: noteId)
                errorMessage = nil
                await load(reloadAutomations: false)
            } catch {
                errorMessage = "Couldn't delete note: " + BBClient.describe(error, server: serverURL)
            }
        }
    }

    private func threadColor(_ thread: StudioProjectThreadView) -> Color {
        if thread.isArchived { return .secondary.opacity(0.4) }
        switch thread.status {
        case "needs-you": return .orange
        case "running": return .green
        case "failed": return .red
        default: return .secondary.opacity(0.45)
        }
    }

    private func activityLine(_ thread: StudioProjectThreadView) -> String {
        let cleaned = (thread.latest ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if thread.status == "needs-you" {
            return cleaned.isEmpty ? "Needs you" : "Needs you · \(cleaned)"
        }
        if thread.status == "running" {
            return cleaned.isEmpty ? "Working…" : "Working · \(cleaned)"
        }
        return cleaned.isEmpty ? "Idle" : cleaned
    }

    private func load(reloadAutomations: Bool = true) async {
        loading = detail == nil
        let serverURL = app.client.baseURL
        do {
            let loadedDetail = try await app.client.studioProjectGet(projectId)
            detail = loadedDetail
            errorMessage = nil
            if reloadAutomations {
                await loadAutomations(botId: loadedDetail?.defaultBotId)
            }
        } catch {
            errorMessage = BBClient.describe(error, server: serverURL)
        }
        loading = false
    }

    private func loadAutomations(botId: String?) async {
        do {
            automations = try await app.client.studioProjectAutomations(botId: botId)
        } catch {
            // Non-fatal: keep existing automations list
        }
    }
}

private struct ProjectNoteEditorSheet: View {
    let note: StudioProjectNoteView
    let onSave: (String, String) async throws -> Void

    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    @State private var noteBody: String
    @State private var saving = false
    @State private var saveError: String?

    init(note: StudioProjectNoteView, onSave: @escaping (String, String) async throws -> Void) {
        self.note = note
        self.onSave = onSave
        _title = State(initialValue: note.title)
        _noteBody = State(initialValue: note.body)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let saveError {
                    Section {
                        Text(saveError)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
                Section("Title") {
                    TextField("Note title", text: $title)
                }
                Section("Details") {
                    TextEditor(text: $noteBody)
                        .frame(minHeight: 140)
                }
            }
            .navigationTitle("Edit Note")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty, !saving else { return }
                        saving = true
                        saveError = nil
                        let serverURL = app.client.baseURL
                        Task {
                            defer { saving = false }
                            do {
                                try await onSave(trimmed, noteBody)
                                dismiss()
                            } catch {
                                saveError = BBClient.describe(error, server: serverURL)
                            }
                        }
                    }
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || saving)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct ProjectRefsSheet: View {
    let project: StudioProjectDetail
    let onOpen: (Route) -> Void
    @Environment(\.dismiss) private var dismiss

    private func route(for item: StudioProjectItemView) -> Route? {
        switch item.pluginId {
        case "pages": .page(id: item.itemId)
        case "talk": .recording(id: item.itemId)
        case "excalidraw": .drawing(id: item.itemId)
        case "artifacts": .artifact(id: item.itemId)
        case "design": .design(id: item.itemId)
        case "reviews", "dataset-review", "dataset_review": .datasetReview(id: item.itemId)
        default: nil
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("Linked Repos") {
                    if project.repos.isEmpty {
                        Text("No repos linked.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(project.repos) { repo in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(repo.repoName).font(.subheadline.weight(.medium))
                                if let path = repo.repoPath, !path.isEmpty {
                                    Text(path).font(.caption2.monospaced()).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
                Section("Studio Docs") {
                    if project.items.isEmpty {
                        Text("No Studio docs attached.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(project.items) { item in
                            if let itemRoute = route(for: item) {
                                Button {
                                    dismiss()
                                    onOpen(itemRoute)
                                } label: {
                                    HStack {
                                        Text(item.title)
                                            .font(.subheadline)
                                            .foregroundStyle(.primary)
                                            .lineLimit(1)
                                        Spacer()
                                        Text(item.kind.uppercased())
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.secondary)
                                        Image(systemName: "chevron.right")
                                            .font(.caption2)
                                            .foregroundStyle(.tertiary)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            } else {
                                HStack {
                                    Text(item.title)
                                        .font(.subheadline)
                                        .lineLimit(1)
                                    Spacer()
                                    Text(item.kind.uppercased())
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Repos & Docs")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
