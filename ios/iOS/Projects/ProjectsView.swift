import SwiftUI

struct ProjectsListView: View {
    let bot: BotSpace
    @ObservedObject var store: BotSpacesStore
    @EnvironmentObject private var app: AppModel
    @ObservedObject private var router = Router.shared
    @StateObject private var projects = StudioProjectsStore()
    @State private var showingNew = false
    @State private var newName = ""
    @State private var newBrief = ""
    @State private var selectedProjectId: String?

    var body: some View {
        List {
            if projects.importableTagCount > 0 {
                Section {
                    Button {
                        Task { await projects.importTags(client: app.client) }
                    } label: {
                        Label(
                            "Import \(projects.importableTagCount) existing tag\(projects.importableTagCount == 1 ? "" : "s") as Projects",
                            systemImage: "square.and.arrow.down"
                        )
                    }
                }
            }

            if projects.projects.isEmpty && projects.loaded {
                Section {
                    ContentUnavailableView {
                        Label("No Projects Yet", systemImage: "square.stack.3d.up")
                    } description: {
                        Text("Projects tie briefs, docs, repos, and live threads together across any Bot.")
                    } actions: {
                        Button("New Project") { showingNew = true }
                            .buttonStyle(.borderedProminent)
                    }
                }
                .listRowBackground(Color.clear)
            } else {
                ForEach(projects.projects) { project in
                    NavigationLink {
                        ProjectDetailView(projectId: project.id, bot: bot, store: store)
                    } label: {
                        ProjectSummaryRow(project: project)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .navigationTitle("Projects")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    showingNew = true
                } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel("New Project")
            }
        }
        .refreshable {
            await projects.load(client: app.client)
        }
        .task {
            await projects.load(client: app.client)
        }
        .sheet(isPresented: $showingNew) {
            NavigationStack {
                Form {
                    Section("Name") {
                        TextField("Project name", text: $newName)
                    }
                    Section("Brief (optional)") {
                        TextField("Goals, key context, constraints…", text: $newBrief, axis: .vertical)
                            .lineLimit(3...8)
                    }
                }
                .navigationTitle("New Project")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { showingNew = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Create") {
                            let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !name.isEmpty else { return }
                            let brief = newBrief
                            showingNew = false
                            newName = ""
                            newBrief = ""
                            Task {
                                _ = await projects.create(name: name, brief: brief, client: app.client)
                            }
                        }
                        .disabled(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .presentationDetents([.medium])
        }
    }
}

private struct ProjectSummaryRow: View {
    let project: StudioProjectSummary

    private var statusColor: Color {
        if project.needsYouCount > 0 { return .orange }
        if project.runningCount > 0 { return .green }
        if project.failedCount > 0 { return .red }
        return .secondary.opacity(0.45)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                Text(project.icon.map { "\($0) \(project.name)" } ?? project.name)
                    .font(.headline)
                    .lineLimit(1)
                Spacer()
                if project.runningCount > 0 {
                    Text("\(project.runningCount) live")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.green)
                } else if project.threadCount > 0 {
                    Text("\(project.threadCount)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            if !project.statusSummary.isEmpty {
                Text(project.statusSummary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            } else {
                Text("\(project.itemCount) doc\(project.itemCount == 1 ? "" : "s") · \(project.repoCount) repo\(project.repoCount == 1 ? "" : "s")")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 3)
    }
}

struct ProjectDetailView: View {
    enum Tab: String, CaseIterable {
        case overview = "Overview"
        case context = "Context"
    }

    let projectId: String
    let bot: BotSpace
    @ObservedObject var store: BotSpacesStore
    @EnvironmentObject private var app: AppModel
    @ObservedObject private var router = Router.shared

    @State private var detail: StudioProjectDetail?
    @State private var loading = true
    @State private var tab: Tab = .overview
    @State private var briefDraft = ""
    @State private var briefDirty = false
    @State private var noteDraft = ""
    @State private var refreshing = false

    var body: some View {
        Group {
            if let project = detail {
                List {
                    Section {
                        Picker("Section", selection: $tab) {
                            ForEach(Tab.allCases, id: \.self) { t in
                                Text(t.rawValue).tag(t)
                            }
                        }
                        .pickerStyle(.segmented)
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))

                    if tab == .overview {
                        overviewSections(project)
                    } else {
                        contextSections(project)
                    }
                }
                .scrollContentBackground(.hidden)
                .navigationTitle(project.name)
                .toolbar {
                    ToolbarItem(placement: .primaryAction) {
                        Button {
                            Task { await refreshStatus() }
                        } label: {
                            if refreshing {
                                ProgressView()
                            } else {
                                Image(systemName: "arrow.clockwise")
                            }
                        }
                        .disabled(refreshing)
                        .accessibilityLabel("Refresh Project Status")
                    }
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
    private func overviewSections(_ project: StudioProjectDetail) -> some View {
        Section("Current Status") {
            Text(project.statusSummary.isEmpty ? "No status summary yet. Tap refresh to synthesize one." : project.statusSummary)
                .font(.subheadline)
                .foregroundStyle(project.statusSummary.isEmpty ? .secondary : .primary)
        }

        Section("Threads (\(project.threads.count))") {
            if project.threads.isEmpty {
                Text("No threads attached yet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(project.threads) { thread in
                    Button {
                        router.openConversation(thread.threadId)
                    } label: {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(threadColor(thread.status))
                                .frame(width: 7, height: 7)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(thread.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    if let botName = thread.botName {
                                        Text(botName)
                                            .font(.caption2)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Color.secondary.opacity(0.15), in: Capsule())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                if let latest = thread.latest, !latest.isEmpty {
                                    Text(latest)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                    }
                }
            }
        }

        if !project.repos.isEmpty {
            Section("Linked Repos") {
                ForEach(project.repos) { repo in
                    Label(repo.repoName, systemImage: "folder")
                        .font(.subheadline)
                }
            }
        }

        Section("Recent Work Log") {
            HStack {
                TextField("Log a milestone or note…", text: $noteDraft)
                Button("Log") {
                    let text = noteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !text.isEmpty else { return }
                    noteDraft = ""
                    Task {
                        _ = try? await app.client.studioProjectLogWork(projectId: project.id, summary: text)
                        await load()
                    }
                }
                .disabled(noteDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            ForEach(project.worklog) { entry in
                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.summary)
                        .font(.subheadline)
                    if let botName = entry.botName {
                        Text(botName)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func contextSections(_ project: StudioProjectDetail) -> some View {
        Section {
            TextEditor(text: Binding(
                get: { briefDraft },
                set: {
                    briefDraft = $0
                    briefDirty = true
                }
            ))
            .frame(minHeight: 140)
            .font(.footnote.monospaced())
            if briefDirty {
                Button("Save Brief") {
                    Task {
                        if let updated = try? await app.client.studioProjectUpdate(project.id, brief: briefDraft) {
                            detail = updated
                            briefDirty = false
                        }
                    }
                }
            }
        } header: {
            Text("Project Brief")
        }

        Section("Attached Docs (\(project.items.count))") {
            if project.items.isEmpty {
                Text("Docs created in attached threads automatically appear here.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(project.items) { item in
                    HStack {
                        Text(item.kind.uppercased())
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.secondary.opacity(0.15), in: Capsule())
                        Text(item.title)
                            .font(.subheadline)
                            .lineLimit(1)
                    }
                }
            }
        }

        Section("Linked Repos (\(project.repos.count))") {
            if project.repos.isEmpty {
                Text("No repos linked yet.")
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
    }

    private func threadColor(_ status: String) -> Color {
        switch status {
        case "needs-you": return .orange
        case "running": return .green
        case "failed": return .red
        default: return .secondary.opacity(0.45)
        }
    }

    private func load() async {
        loading = detail == nil
        if let loaded = try? await app.client.studioProjectGet(projectId) {
            detail = loaded
            if !briefDirty { briefDraft = loaded.brief }
        }
        loading = false
    }

    private func refreshStatus() async {
        refreshing = true
        defer { refreshing = false }
        _ = try? await app.client.studioProjectRefreshStatus(projectId)
        await load()
    }
}
