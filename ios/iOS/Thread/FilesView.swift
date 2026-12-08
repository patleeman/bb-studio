import SwiftUI

/// A thread's workspace: uncommitted changes with their diffs, and the files.
struct FilesView: View {
    @EnvironmentObject private var app: AppModel
    let environmentId: String
    @Environment(\.dismiss) private var dismiss
    @State private var tab = Tab.changes
    @State private var status: WorkspaceStatus?
    @State private var pullRequest: WorkspacePullRequest?
    @State private var diffs: [String: String] = [:]
    @State private var children: [String: [WorkspacePath]] = [:]
    @State private var all: [WorkspacePath] = []
    @State private var truncated = false
    @State private var loaded = false
    @State private var error: String?
    @State private var query = ""

    enum Tab: Hashable { case changes, files }

    enum Destination: Hashable {
        case directory(String)
        case file(String)
        case change(WorkspaceStatus.Change)
    }

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Text(error).font(.footnote).foregroundStyle(.red)
                }
                if !query.isEmpty {
                    let matches = all.filter { !$0.isDirectory && $0.path.localizedCaseInsensitiveContains(query) }.prefix(200)
                    ForEach(matches) { entry in
                        NavigationLink(value: Destination.file(entry.path)) {
                            PathRow(entry: entry, detail: entry.parent)
                        }
                    }
                } else if tab == .changes {
                    if let pullRequest {
                        Section("Pull request") {
                            Link(destination: pullRequest.url) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("#\(pullRequest.number) \(pullRequest.title)")
                                    Text("\(pullRequest.state.capitalized) · \(pullRequest.headRefName) → \(pullRequest.baseRefName)")
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    changes
                } else {
                    directory("")
                }
            }
            .overlay {
                if !loaded { ProgressView() }
            }
            .safeAreaInset(edge: .top) {
                if query.isEmpty {
                    Picker("Show", selection: $tab) {
                        Text("Changes").tag(Tab.changes)
                        Text("Files").tag(Tab.files)
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal)
                    .padding(.bottom, 6)
                }
            }
            .searchable(text: $query, prompt: "Find a file")
            .navigationTitle(status?.branch ?? "Files")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
            .navigationDestination(for: Destination.self) { destination in
                switch destination {
                case .directory(let path):
                    List { directory(path) }
                        .navigationTitle(URL(fileURLWithPath: path).lastPathComponent)
                        .navigationBarTitleDisplayMode(.inline)
                case .file(let path):
                    WorkspaceFileView(environmentId: environmentId, path: path)
                case .change(let change):
                    ChangeDiffView(change: change, diff: diffs[change.path])
                }
            }
            .refreshable { await load() }
            .task { await load() }
        }
    }

    @ViewBuilder private var changes: some View {
        if let status {
            if status.changes.isEmpty {
                ContentUnavailableView("No uncommitted changes", systemImage: "checkmark.seal",
                    description: Text(status.branch.map { "On \($0)" } ?? ""))
            } else {
                let added = status.changes.reduce(0) { $0 + ($1.insertions ?? 0) }
                let removed = status.changes.reduce(0) { $0 + ($1.deletions ?? 0) }
                Section {
                    ForEach(status.changes) { change in
                        NavigationLink(value: Destination.change(change)) { ChangeRow(change: change) }
                    }
                } header: {
                    Text("\(status.changes.count) changed · +\(added) −\(removed)")
                }
            }
        } else if loaded {
            ContentUnavailableView("Not a git workspace", systemImage: "folder", description: Text("Browse its files instead."))
        }
    }

    @ViewBuilder
    private func directory(_ path: String) -> some View {
        let entries = children[path] ?? []
        ForEach(entries) { entry in
            NavigationLink(value: entry.isDirectory ? Destination.directory(entry.path) : Destination.file(entry.path)) {
                PathRow(entry: entry, change: status?.changes.first { $0.path == entry.path }?.status)
            }
        }
        if path.isEmpty, truncated {
            Text("Large workspace: some files aren't listed. Search finds them by name.")
                .font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func load() async {
        do {
            async let status = app.client.workspaceStatus(environmentId)
            async let pullRequest = app.client.workspacePullRequest(environmentId)
            async let paths = app.client.workspacePaths(environmentId)
            let listing = try await paths
            all = listing.paths
            truncated = listing.truncated
            children = Dictionary(grouping: listing.paths, by: \.parent).mapValues {
                $0.sorted { ($0.isDirectory ? 0 : 1, $0.name.localizedLowercase) < ($1.isDirectory ? 0 : 1, $1.name.localizedLowercase) }
            }
            self.status = try? await status
            self.pullRequest = try? await pullRequest
            if self.status?.changes.isEmpty == false {
                diffs = (try? await app.client.uncommittedDiffs(environmentId)) ?? [:]
            } else if self.status == nil {
                tab = .files
            }
            error = nil
        } catch where BBClient.isCancellation(error) {
        } catch {
            self.error = BBClient.describe(error, server: app.client.baseURL)
        }
        loaded = true
    }
}

private struct PathRow: View {
    let entry: WorkspacePath
    var detail: String?
    var change: String?

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: entry.isDirectory ? "folder.fill" : FileIcon.name(entry.name))
                .foregroundStyle(entry.isDirectory ? Color.accentColor : .secondary)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(entry.name).lineLimit(1)
                if let detail, !detail.isEmpty {
                    Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                }
            }
            Spacer(minLength: 0)
            if let change { ChangeBadge(status: change) }
        }
    }
}

private struct ChangeRow: View {
    let change: WorkspaceStatus.Change

    var body: some View {
        HStack(spacing: 10) {
            ChangeBadge(status: change.status)
            VStack(alignment: .leading, spacing: 1) {
                Text(URL(fileURLWithPath: change.path).lastPathComponent).lineLimit(1)
                let folder = (change.path as NSString).deletingLastPathComponent
                if !folder.isEmpty {
                    Text(folder).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                }
            }
            Spacer(minLength: 0)
            HStack(spacing: 4) {
                if let added = change.insertions, added > 0 { Text("+\(added)").foregroundStyle(.green) }
                if let removed = change.deletions, removed > 0 { Text("−\(removed)").foregroundStyle(.red) }
            }
            .font(.caption.monospacedDigit())
        }
    }
}

struct ChangeBadge: View {
    @Environment(\.look) private var look
    /// Git's letter; untracked comes as `?` or `??`.
    private let status: String

    init(status: String) {
        self.status = status.hasPrefix("?") ? "?" : String(status.prefix(1))
    }

    var body: some View {
        Text(status == "?" ? "U" : status)
            .font(.caption2.weight(.bold).monospaced())
            .frame(width: 18, height: 18)
            .background(color.opacity(0.18), in: .rect(cornerRadius: 4))
            .foregroundStyle(color)
            .accessibilityLabel(label)
    }

    private var color: Color {
        switch status {
        case "A", "?": .green
        case "D": .red
        case "R", "C": .purple
        default: .yellow
        }
    }

    private var label: String {
        switch status {
        case "A": "Added"
        case "?": "Untracked"
        case "D": "Deleted"
        case "R": "Renamed"
        default: "Modified"
        }
    }
}

private struct ChangeDiffView: View {
    let change: WorkspaceStatus.Change
    let diff: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let diff, !diff.isEmpty {
                    DiffView(diff: diff, maxLines: 3000)
                } else {
                    Text(change.status.hasPrefix("?") ? "A new file, not yet tracked by git." : "No text diff for this file.")
                        .foregroundStyle(.secondary)
                }
                if change.status != "D" {
                    NavigationLink(value: FilesView.Destination.file(change.path)) {
                        Label("View file", systemImage: "doc.text")
                    }
                }
            }
            .padding()
        }
        .navigationTitle(URL(fileURLWithPath: change.path).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// One file: images shown, Markdown rendered or raw, anything else as text.
struct WorkspaceFileView: View {
    @EnvironmentObject private var app: AppModel
    /// Nil for a file on the conversation's host, read by its absolute path.
    let environmentId: String?
    let path: String
    /// Lets a path outside the workspace, like `/tmp/shot.png`, open from the host.
    var threadId: String?
    @State private var file: WorkspaceFile?
    @State private var error: String?
    @State private var raw = false
    @State private var resolvedPath: String?
    @State private var matches: [WorkspacePath] = []
    @State private var loading = false
    @State private var pickTask: Task<Void, Never>?

    /// Past this the text view gets slow; the rest is left out.
    private static let maxCharacters = 200_000

    @Environment(\.inWorkbench) private var inWorkbench

    private var displayedPath: String { resolvedPath ?? path }

    var body: some View {
        if inWorkbench {
            // A Workbench tab: no title of its own; the shell's bar shows its actions.
            loaded.screenActions(tabActions)
        } else {
            loaded
                .navigationTitle(URL(fileURLWithPath: displayedPath).lastPathComponent)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbarActions }
        }
    }

    private var canToggleSource: Bool { isMarkdown && file?.text != nil }

    @ViewBuilder private var toolbarActions: some View {
        if canToggleSource {
            Button { raw.toggle() } label: {
                Image(systemName: raw ? "doc.richtext" : "chevron.left.forwardslash.chevron.right")
            }
            .accessibilityLabel(raw ? "Show rendered" : "Show source")
        }
        if let text = file?.text { ShareLink(item: text) }
    }

    private var tabActions: [ScreenAction] {
        var actions: [ScreenAction] = []
        if canToggleSource {
            actions.append(ScreenAction(id: "source", title: raw ? "Show Rendered" : "Show Source",
                                              systemImage: raw ? "doc.richtext" : "chevron.left.forwardslash.chevron.right",
                                              run: { raw.toggle() }))
        }
        if let text = file?.text {
            actions.append(ScreenAction(id: "copy", title: "Copy", systemImage: "doc.on.doc", run: { UIPasteboard.general.string = text }))
        }
        return actions
    }

    private var loaded: some View {
        Group {
            if let file {
                VStack(spacing: 0) {
                    if let resolvedPath {
                        HStack(spacing: 8) {
                            Text(resolvedPath)
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.head)
                            Spacer(minLength: 0)
                            if matches.count > 1 {
                                Button("All matches") {
                                    self.file = nil
                                    self.resolvedPath = nil
                                    self.error = nil
                                    self.raw = false
                                }
                                .font(.caption)
                            }
                        }
                        .padding(.horizontal)
                        .padding(.vertical, 6)
                        Divider()
                    }
                    content(file)
                }
            } else if loading {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if !matches.isEmpty {
                List {
                    if let error {
                        Text(error).font(.footnote).foregroundStyle(.red)
                    }
                    Section {
                        ForEach(matches) { entry in
                            Button {
                                pick(entry)
                            } label: {
                                PathRow(entry: entry, detail: entry.parent)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    } header: {
                        Text("\(matches.count) files match \"\(path)\"")
                    }
                }
            } else if let error {
                ContentUnavailableView("Couldn't open the file", systemImage: "exclamationmark.triangle", description: Text(error))
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: "\(environmentId ?? ""):\(threadId ?? ""):\(path)") {
            await load()
        }
        .onDisappear {
            pickTask?.cancel()
            pickTask = nil
        }
    }

    private func load() async {
        pickTask?.cancel()
        pickTask = nil
        file = nil
        error = nil
        resolvedPath = nil
        matches = []
        raw = false
        loading = true
        defer { loading = false }

        do {
            let requested = await relativePath()
            if requested.hasPrefix("/"), let threadId {
                file = try await app.client.hostFile(threadId: threadId, path: requested)
            } else if let environmentId {
                do {
                    file = try await app.client.workspaceFile(environmentId, path: requested)
                } catch where !requested.hasPrefix("/") && Self.isNotFound(error) {
                    let listing = try? await app.client.workspacePaths(environmentId)
                    try Task.checkCancellation()
                    let found = Self.matchingPaths(for: requested, in: listing?.paths ?? [])
                    if found.count == 1, let only = found.first {
                        file = try await app.client.workspaceFile(environmentId, path: only.path)
                        resolvedPath = only.path
                    } else if found.count > 1 {
                        matches = found
                    } else {
                        throw error
                    }
                }
            } else {
                error = "This conversation has no workspace to read the file from."
            }
        } catch where BBClient.isCancellation(error) {
        } catch {
            self.error = BBClient.describe(error, server: app.client.baseURL)
        }
    }

    private func pick(_ entry: WorkspacePath) {
        guard let environmentId else { return }
        pickTask?.cancel()
        loading = true
        error = nil
        pickTask = Task {
            do {
                let loadedFile = try await app.client.workspaceFile(environmentId, path: entry.path)
                guard !Task.isCancelled else { return }
                resolvedPath = entry.path
                file = loadedFile
                loading = false
            } catch where BBClient.isCancellation(error) {
                guard !Task.isCancelled else { return }
                loading = false
            } catch {
                guard !Task.isCancelled else { return }
                self.error = BBClient.describe(error, server: app.client.baseURL)
                loading = false
            }
        }
    }

    /// True when the server answered 404 or a Not Found message for the file.
    static func isNotFound(_ error: Error) -> Bool {
        guard let bbError = error as? BBError else { return false }
        return bbError.status == 404 || bbError.message.localizedCaseInsensitiveContains("not found")
    }

    /// Finds non-directory workspace files whose path equals `query` or ends
    /// with `"/\(query)"`. Tries case-sensitive matching first, falling back
    /// to case-insensitive matching when nothing matched.
    static func matchingPaths(for query: String, in paths: [WorkspacePath]) -> [WorkspacePath] {
        var target = query
        while target.hasPrefix("./") {
            target.removeFirst(2)
        }
        guard !target.isEmpty, !target.hasPrefix("/") else { return [] }
        let files = paths.filter { !$0.isDirectory }
        let suffix = "/" + target
        let exactCase = files.filter { $0.path == target || $0.path.hasSuffix(suffix) }
        if !exactCase.isEmpty {
            return exactCase.sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
        }
        let lowerTarget = target.lowercased()
        let lowerSuffix = "/" + lowerTarget
        return files
            .filter {
                let lower = $0.path.lowercased()
                return lower == lowerTarget || lower.hasSuffix(lowerSuffix)
            }
            .sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
    }

    /// Absolute paths inside the workspace become relative; the server reads
    /// every path from the workspace root. Paths outside it stay absolute.
    private func relativePath() async -> String {
        guard path.hasPrefix("/"), let environmentId, let root = try? await app.client.environmentRoot(environmentId) else { return path }
        let prefix = root.hasSuffix("/") ? root : root + "/"
        return path.hasPrefix(prefix) ? String(path.dropFirst(prefix.count)) : path
    }

    /// Joins hard-wrapped source lines into paragraphs, the way Markdown
    /// reads them; message text keeps its line breaks, so the renderer does too.
    static func unwrap(_ markdown: String) -> String {
        var out: [String] = []
        var fenced = false
        var joinable = false
        for line in markdown.components(separatedBy: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fenced.toggle()
                out.append(line)
                joinable = false
                continue
            }
            let startsBlock = fenced || trimmed.isEmpty || line.hasPrefix("    ") || line.hasPrefix("\t")
                || ["#", ">", "|", "<", "- ", "* ", "+ "].contains { trimmed.hasPrefix($0) }
                || trimmed.range(of: #"^\d+[.)] "#, options: .regularExpression) != nil
            if joinable, !startsBlock, let last = out.last {
                out[out.count - 1] = last + " " + trimmed
            } else {
                out.append(line)
            }
            joinable = !fenced && !trimmed.isEmpty && !trimmed.hasPrefix("#") && !trimmed.hasPrefix("|")
                && !line.hasSuffix("  ") && !line.hasSuffix("\\")
        }
        return out.joined(separator: "\n")
    }

    private var isMarkdown: Bool { displayedPath.lowercased().hasSuffix(".md") || displayedPath.lowercased().hasSuffix(".markdown") }

    @ViewBuilder
    private func content(_ file: WorkspaceFile) -> some View {
        if file.mimeType?.hasPrefix("image/") == true, let data = file.data, let image = UIImage(data: data) {
            // Fit the screen; pinch or double-tap to zoom, drag to pan.
            Zoomable {
                Image(uiImage: image).resizable().scaledToFit()
                    .padding()
                    .accessibilityLabel(URL(fileURLWithPath: displayedPath).lastPathComponent)
            }
        } else if let text = file.text {
            let shown = String(text.prefix(Self.maxCharacters))
            if isMarkdown, !raw {
                ScrollView {
                    MarkdownText(Self.unwrap(shown)).textSelection(.enabled).padding()
                        .frame(maxWidth: 760, alignment: .leading)
                        .frame(maxWidth: .infinity)
                }
            } else {
                ScrollView([.vertical, .horizontal]) {
                    Text(shown + (text.count > shown.count ? "\n\n… file continues" : ""))
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                        .fixedSize()
                        .padding()
                }
            }
        } else {
            ContentUnavailableView("Binary file", systemImage: "doc",
                description: Text(file.sizeBytes.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) } ?? ""))
        }
    }
}

enum FileIcon {
    static func name(_ file: String) -> String {
        switch URL(fileURLWithPath: file).pathExtension.lowercased() {
        case "swift", "ts", "tsx", "js", "jsx", "py", "go", "rs", "rb", "java", "kt", "c", "h", "cpp", "m", "sh":
            "chevron.left.forwardslash.chevron.right"
        case "md", "markdown", "txt": "doc.text"
        case "json", "yml", "yaml", "toml", "plist", "xml": "curlybraces"
        case "png", "jpg", "jpeg", "gif", "webp", "heic", "svg": "photo"
        case "pdf": "doc.richtext"
        default: "doc"
        }
    }
}
