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
                            ForEach(availableBots) { b in
                                Button {
                                    selectedBotId = b.id
                                    Task {
                                        if let updated = try? await app.client.studioProjectUpdate(project.id, defaultBotId: .some(b.id)) {
                                            detail = updated
                                            await load()
                                        }
                                    }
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
                        Task {
                            _ = try? await app.client.studioProjectNoteUpdate(noteId: note.id, title: title, body: body)
                            await load()
                        }
                    }
                }
                .sheet(isPresented: $showRefsSheet) {
                    ProjectRefsSheet(project: project)
                }
            } else if loading {
                ProgressView("Loading Project…")
            } else {
                ContentUnavailableView("Project Not Found", systemImage: "exclamationmark.triangle")
            }
        }
        .refreshable {
            await load()
        }
        .task(id: projectId) {
            await load()
        }
    }

    @ViewBuilder
    private func commandCenterSection(_ project: StudioProjectDetail) -> some View {
        Section {
            if !project.statusSummary.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    Text(project.statusSummary)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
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
                            Task {
                                try? await app.client.studioProjectThreadStop(threadId: thread.threadId)
                                await load()
                            }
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
                Task {
                    try? await app.client.studioProjectThreadArchive(threadId: thread.threadId, archived: !thread.isArchived)
                    await load()
                }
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
                    Task {
                        try? await app.client.studioProjectThreadStop(threadId: thread.threadId)
                        await load()
                    }
                } label: {
                    Label("Stop", systemImage: "stop.circle")
                }
            }
            Button {
                Task {
                    try? await app.client.studioProjectThreadArchive(threadId: thread.threadId, archived: !thread.isArchived)
                    await load()
                }
            } label: {
                Label(thread.isArchived ? "Unarchive" : "Archive", systemImage: "archivebox")
            }
            Button(role: .destructive) {
                Task {
                    try? await app.client.studioProjectDetachThread(projectId: projectId, threadId: thread.threadId)
                    await load()
                }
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
                }
            }

            ForEach(allNotes) { note in
                HStack(alignment: .top, spacing: 10) {
                    if note.isTask {
                        Button {
                            Task {
                                _ = try? await app.client.studioProjectNoteUpdate(noteId: note.id, done: !note.done)
                                await load()
                            }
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
                        Task {
                            try? await app.client.studioProjectNoteDelete(noteId: note.id)
                            await load()
                        }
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
                        Task {
                            _ = try? await app.client.studioProjectNoteUpdate(noteId: note.id, isTask: !note.isTask)
                            await load()
                        }
                    } label: {
                        Label(note.isTask ? "Remove Task Status" : "Turn into Task", systemImage: "checklist")
                    }
                    Button {
                        Task {
                            _ = try? await app.client.studioProjectNoteUpdate(noteId: note.id, pinned: !note.pinned)
                            await load()
                        }
                    } label: {
                        Label(note.pinned ? "Unpin" : "Pin to Top", systemImage: "pin")
                    }
                    Button(role: .destructive) {
                        Task {
                            try? await app.client.studioProjectNoteDelete(noteId: note.id)
                            await load()
                        }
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
        let repoId = project.repos.first?.bbProjectId ?? "proj_personal"
        Task {
            defer { startingThread = false }
            if let newThreadId = try? await app.client.startConversation(botId: targetBot, projectId: repoId, text: prompt) {
                try? await app.client.studioProjectAttachThread(projectId: project.id, threadId: newThreadId)
                promptDraft = ""
                await load()
                router.openConversation(newThreadId)
            }
        }
    }

    private func sendInlineSteer(_ threadId: String) {
        let text = (steerDrafts[threadId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, steeringThreadId == nil else { return }
        steeringThreadId = threadId
        steerDrafts[threadId] = ""
        Task {
            defer { steeringThreadId = nil }
            try? await app.client.studioProjectReplyThread(threadId: threadId, text: text)
            await load()
        }
    }

    private func refreshStatus() async {
        refreshingStatus = true
        defer { refreshingStatus = false }
        _ = try? await app.client.studioProjectRefreshStatus(projectId)
        await load()
    }

    private func addQuickNote(_ projectId: String) {
        var text = quickNote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        var isTask = quickIsTask
        if text.hasPrefix("[] ") {
            isTask = true
            text = String(text.dropFirst(3))
        } else if text.hasPrefix("[ ] ") {
            isTask = true
            text = String(text.dropFirst(4))
        }
        quickNote = ""
        Task {
            _ = try? await app.client.studioProjectNoteCreate(projectId: projectId, title: text, isTask: isTask)
            await load()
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

    private func load() async {
        loading = detail == nil
        let loadedDetail = try? await app.client.studioProjectGet(projectId)
        detail = loadedDetail
        if let rows = try? await app.client.studioProjectAutomations(botId: loadedDetail?.defaultBotId) {
            automations = rows
        }
        loading = false
    }
}

private struct ProjectNoteEditorSheet: View {
    let note: StudioProjectNoteView
    let onSave: (String, String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    @State private var noteBody: String

    init(note: StudioProjectNoteView, onSave: @escaping (String, String) -> Void) {
        self.note = note
        self.onSave = onSave
        _title = State(initialValue: note.title)
        _noteBody = State(initialValue: note.body)
    }

    var body: some View {
        NavigationStack {
            Form {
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
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        onSave(trimmed, noteBody)
                        dismiss()
                    }
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct ProjectRefsSheet: View {
    let project: StudioProjectDetail
    @Environment(\.dismiss) private var dismiss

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
