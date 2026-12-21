import SwiftUI

struct ProjectDetailView: View {
    enum SectionTab: String, CaseIterable {
        case threads = "Threads"
        case notes = "Notes"
        case automations = "Automations"
    }

    enum ThreadScope: String, CaseIterable {
        case active = "Active"
        case archived = "Archived"
    }

    let projectId: String
    let bot: BotSpace
    @ObservedObject var store: BotSpacesStore
    @EnvironmentObject private var app: AppModel
    @ObservedObject private var router = Router.shared

    @State private var detail: StudioProjectDetail?
    @State private var automations: [StudioProjectAutomationRow] = []
    @State private var loading = true
    @State private var tab: SectionTab = .threads
    @State private var threadScope: ThreadScope = .active
    @State private var showRefsSheet = false

    // Unified Notes / Tasks state
    @State private var quickNote = ""
    @State private var quickIsTask = false
    @State private var tasksOnly = false
    @State private var editingNote: StudioProjectNoteView?

    var body: some View {
        Group {
            if let project = detail {
                List {
                    Section {
                        Picker("Section", selection: $tab) {
                            ForEach(SectionTab.allCases, id: \.self) { t in
                                Text(t.rawValue).tag(t)
                            }
                        }
                        .pickerStyle(.segmented)
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))

                    switch tab {
                    case .threads:
                        threadsSections(project)
                    case .notes:
                        notesSections(project)
                    case .automations:
                        automationsSections(project)
                    }
                }
                .scrollContentBackground(.hidden)
                .navigationTitle(project.name)
                .toolbar {
                    ToolbarItemGroup(placement: .primaryAction) {
                        Button {
                            showRefsSheet = true
                        } label: {
                            Image(systemName: "doc.text")
                        }
                        .accessibilityLabel("Repos and Docs")

                        Button {
                            router.newConversation(botId: bot.id)
                        } label: {
                            Image(systemName: "plus")
                        }
                        .accessibilityLabel("New Thread")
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
    private func threadsSections(_ project: StudioProjectDetail) -> some View {
        let filtered = project.threads.filter { threadScope == .archived ? $0.isArchived : !$0.isArchived }

        Section {
            Picker("Threads", selection: $threadScope) {
                ForEach(ThreadScope.allCases, id: \.self) { scope in
                    Text(scope.rawValue).tag(scope)
                }
            }
            .pickerStyle(.segmented)
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 2, trailing: 0))

        Section {
            if filtered.isEmpty {
                Text(threadScope == .archived ? "No archived threads in this project." : "No active threads yet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(filtered) { thread in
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
                        .padding(.vertical, 3)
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
                                try? await app.client.studioProjectDetachThread(projectId: project.id, threadId: thread.threadId)
                                await load()
                            }
                        } label: {
                            Label("Remove from Project", systemImage: "minus.circle")
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func notesSections(_ project: StudioProjectDetail) -> some View {
        let allNotes = project.notes ?? []
        let shownNotes = tasksOnly ? allNotes.filter(\.isTask) : allNotes

        Section {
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

            Toggle("Tasks only", isOn: $tasksOnly)
                .font(.caption)
        }

        Section {
            if shownNotes.isEmpty {
                Text(tasksOnly ? "No tasks yet." : "Jot down your own notes or tasks here.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(shownNotes) { note in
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
    }

    @ViewBuilder
    private func automationsSections(_ project: StudioProjectDetail) -> some View {
        let projectThreadIds = Set(project.threads.map(\.threadId))
        let threadsById = Dictionary(uniqueKeysWithValues: project.threads.map { ($0.threadId, $0) })
        let direct = automations.filter { row in
            guard let tid = row.threadId else { return false }
            return projectThreadIds.contains(tid)
        }
        let shown = direct.isEmpty ? automations : direct

        Section {
            if shown.isEmpty {
                Text("No upcoming automations scheduled.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(shown) { auto in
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
        async let loadedDetail = try? app.client.studioProjectGet(projectId)
        async let loadedAutos = try? app.client.studioProjectAutomations()
        detail = await loadedDetail
        if let rows = await loadedAutos {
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
