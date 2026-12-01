import SwiftUI

extension StudioView {
    // MARK: List

    @ViewBuilder
    func row(_ item: StudioItem) -> some View {
        let itemTags = store.orderedTags(for: item.tags)
        let content = StudioRow(
            item: item, project: project.isEmpty ? projectName(item) : nil,
            tags: itemTags,
            snippet: query.isEmpty ? nil : contentMatches[item.id].flatMap { $0.isEmpty ? nil : $0 },
            highlight: query.trimmingCharacters(in: .whitespaces))
        opener(item, id: "studioItem") { content }
        .swipeActions(edge: .leading) {
            if store.supportsStars { starButton(item) }
        }
        .swipeActions(edge: .trailing) {
            if canDelete(item) {
                Button { deleting = item } label: { Label("Delete", systemImage: "trash") }
                    .tint(.red)
            }
            if store.info(item)?.canArchive == true {
                Button { Task { await archive(item) } } label: {
                    Label(item.archived ? "Restore" : "Archive", systemImage: item.archived ? "tray.and.arrow.up" : "archivebox")
                }
                .tint(.indigo)
            }
        }
        .contextMenu { menu(item) }
    }

    /// Opens the item the way every Studio row does: pushed on the phone,
    /// beside the list on two pages.
    @ViewBuilder
    func opener(_ item: StudioItem, id: String, @ViewBuilder content: () -> some View) -> some View {
        if !selecting, let route = item.route {
            if selectsDetail {
                Button { router.path.append(route) } label: {
                    content().frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .listRowBackground(SidebarSelectionBackground(selected: router.path.last == route))
                .accessibilityIdentifier(id)
            } else {
                NavigationLink(value: route) { content() }
                    .accessibilityIdentifier(id)
            }
        } else {
            content()
        }
    }

    // MARK: Starred

    /// On All, above the days, unless searching, selecting, or in the archive.
    func showsStarred(kind: String?) -> Bool {
        kind == nil && query.isEmpty && !selecting && !showArchived && (!selectsDetail || folder == nil)
            && !starredShown.isEmpty
    }

    /// Starred items in the chosen project.
    var starredShown: [StudioItem] {
        guard store.supportsStars else { return [] }
        return store.starred.filter { entry in
            switch project {
            case "": true
            case "none": entry.projectId == nil
            default: entry.projectId == project
            }
        }
    }

    func starredRow(_ entry: StudioItem) -> some View {
        let item = store.listed(entry)
        return opener(item, id: "studioStarred") { StudioStarredRow(item: item) }
            .swipeActions(edge: .trailing) { starButton(item) }
            .contextMenu { menu(item) }
    }

    private func starButton(_ item: StudioItem) -> some View {
        let starred = store.isStarred(item)
        return Button { Task { await setStarred(item, !starred) } } label: {
            Label(starred ? "Unstar" : "Star", systemImage: starred ? "star.slash" : "star")
        }
        .tint(.yellow)
    }

    @ViewBuilder
    private func menu(_ item: StudioItem) -> some View {
        if let href = item.href {
            Button {
                operation.complete(on: app) { app.open(.compose("[\(item.displayTitle.replacingOccurrences(of: "[", with: "").replacingOccurrences(of: "]", with: ""))](\(href)) ")) }
            } label: { Label("New Thread with This", systemImage: "square.and.pencil") }
        }
        ForEach(store.info(item)?.actions ?? [], id: \.id) { action in
            Button { Task { await run(action, on: item) } } label: {
                Label(action.label.replacingOccurrences(of: "{count}", with: "1"), systemImage: action.result == "copy" ? "doc.on.doc" : "bolt")
            }
        }
        Button { UIPasteboard.general.string = item.displayTitle } label: { Label("Copy Title", systemImage: "textformat") }
        if store.viaStudio {
            Section {
                if store.supportsStars { starButton(item) }
                if store.supportsTags {
                    Menu {
                        ForEach(store.tags) { tag in
                            Button { Task { await toggle(tag, on: item) } } label: {
                                if item.tags?.contains(tag.id) == true { Label(tag.name, systemImage: "checkmark") } else { Text(tag.name) }
                            }
                        }
                        Button { tagging = item } label: { Label("New Tag…", systemImage: "plus") }
                    } label: { Label("Tags", systemImage: "tag") }
                }
                Menu {
                    ForEach(moveChoices, id: \.id) { choice in
                        Button { Task { await move(item, to: choice.id) } } label: {
                            if choice.id == item.projectId { Label(choice.name, systemImage: "checkmark") } else { Text(choice.name) }
                        }
                    }
                } label: { Label("Move to Project", systemImage: "folder") }
                if store.info(item)?.canArchive == true {
                    Button { Task { await archive(item) } } label: {
                        Label(item.archived ? "Restore from Archive" : "Archive", systemImage: item.archived ? "tray.and.arrow.up" : "archivebox")
                    }
                }
            }
        }
        if canDelete(item) {
            Button(role: .destructive) { deleting = item } label: { Label("Delete", systemImage: "trash") }
        }
    }

    /// Every project the phone knows, for Move.
    var moveChoices: [(id: String?, name: String)] {
        [(nil, "No Project")] + store.projectNames
            .sorted { $0.value.localizedStandardCompare($1.value) == .orderedAscending }
            .map { ($0.key, $0.value) }
    }

    var hasArchived: Bool { showArchived || store.items.contains(where: \.archived) }

    private func canDelete(_ item: StudioItem) -> Bool {
        store.viaStudio || ["pages", "talk", "excalidraw"].contains(item.pluginId)
    }

    private func projectName(_ item: StudioItem) -> String? {
        item.projectId.map { store.projectNames[$0] ?? "Project" }
    }

    /// The items on the page shown.
    var visible: [StudioItem] { visible(kind: router.studioKind) }

    func visible(kind: String?) -> [StudioItem] {
        store.items.filter { item in
            if selectsDetail, let folder, item.itemId != folder && item.parentId != folder { return false }
            if item.archived != showArchived { return false }
            if let kind, StudioKind.family(item.kind) != kind { return false }
            if kind == nil, query.isEmpty, store.info(item)?.background == true { return false }
            if let tagFilter, item.tags?.contains(tagFilter) != true { return false }
            switch project {
            case "": break
            case "none": if item.projectId != nil { return false }
            default: if item.projectId != project { return false }
            }
            guard !query.isEmpty else { return true }
            return contentMatches[item.id] != nil
                || item.title.localizedCaseInsensitiveContains(query)
                || (item.preview?.localizedCaseInsensitiveContains(query) ?? false)
        }
    }

    struct DaySection {
        let title: String
        var items: [StudioItem]
    }

    /// Today, Yesterday, Previous 7 Days, then by month.
    func sections(_ visible: [StudioItem]) -> [DaySection] {
        let calendar = Calendar.current
        let now = Date.now
        let week = calendar.date(byAdding: .day, value: -7, to: now)
        func title(_ item: StudioItem) -> String {
            let date = Date(timeIntervalSince1970: item.updatedAt / 1000)
            if calendar.isDateInToday(date) { return "Today" }
            if calendar.isDateInYesterday(date) { return "Yesterday" }
            if let week, date > week { return "Previous 7 Days" }
            return date.formatted(calendar.isDate(date, equalTo: now, toGranularity: .year) ? .dateTime.month(.wide) : .dateTime.month(.wide).year())
        }
        var result: [DaySection] = []
        for item in visible {
            let key = title(item)
            if result.last?.title == key {
                result[result.count - 1].items.append(item)
            } else {
                result.append(DaySection(title: key, items: [item]))
            }
        }
        return result
    }

    func emptyText(_ kind: String?) -> String {
        switch kind {
        case "page": "Pages you and your agents write show up here."
        case "recording", "dictation": "Dictate or record, and Talk keeps the audio and transcript here."
        case "drawing": "Whiteboards live in pages. Make one on BB web with New → Whiteboard or /whiteboard in a page, or ask an agent to sketch one."
        case "app": "Apps agents make show up here: saved files such as reports and images, and interactive tools with their own data."
        case "design": "Ask an agent to design a screen, and its rounds of options show up here."
        default: "Pages, recordings, dictations, whiteboards and apps show up here."
        }
    }

    // MARK: Actions

    func search() async {
        let trimmed = query.trimmingCharacters(in: .whitespaces)
        guard trimmed.count >= 2 else {
            contentMatches = [:]
            externalMatches = []
            return
        }
        try? await Task.sleep(for: .milliseconds(300))
        guard !Task.isCancelled else { return }
        if let results = try? await client.studioSearchAll(trimmed) {
            if !Task.isCancelled {
                externalMatches = results.filter { $0.kind == "thread" }
                contentMatches = Dictionary(results.compactMap { result in
                    guard let ref = result.ref, let pluginId = ref.pluginId, let id = ref.id else { return nil }
                    return ("\(pluginId):\(id)", result.snippet?.text ?? "")
                }, uniquingKeysWith: { first, _ in first })
            }
        } else {
            let matches = await store.search(trimmed, client: client)
            if !Task.isCancelled { contentMatches = matches; externalMatches = [] }
        }
    }

    func createPage(_ text: String) async {
        do {
            let page = try await client.createPage(title: PageTitle.from(text), markdown: text)
            operation.complete(on: app) { router.path.append(.page(id: page.id)) }
            await store.load(client)
        } catch {
            store.error = BBClient.describe(error, server: client.baseURL)
        }
    }

    func create(_ kind: StudioKindInfo) async {
        let projectId = project.isEmpty || project == "none" ? nil : project
        do {
            let item = try await store.create(kind, projectId: projectId, client: client)
            if let route = item.route { operation.complete(on: app) { router.path.append(route) } }
        } catch {
            flash(BBClient.describe(error, server: client.baseURL))
        }
    }

    private func setStarred(_ item: StudioItem, _ on: Bool) async {
        await attempt { try await store.setStarred(item, on, client: client) }
    }

    private func toggle(_ tag: StudioTag, on item: StudioItem) async {
        do {
            try await store.toggle(tag, on: item, client: client)
        } catch {
            flash(BBClient.describe(error, server: client.baseURL))
        }
    }

    func addTag(_ name: String, to item: StudioItem) async {
        do {
            try await store.addTag(named: name, to: item, client: client)
            flash("Tagged \(name)")
        } catch {
            flash(BBClient.describe(error, server: client.baseURL))
        }
    }

    func delete(_ item: StudioItem) async {
        do {
            try await store.delete(item, client: client)
        } catch {
            store.error = BBClient.describe(error, server: client.baseURL)
        }
    }

    private func archive(_ item: StudioItem) async {
        do {
            try await store.archive(item, !item.archived, client: client)
            flash(item.archived ? "Restored" : "Archived")
        } catch {
            flash(BBClient.describe(error, server: client.baseURL))
        }
    }

    private func move(_ item: StudioItem, to projectId: String?) async {
        guard projectId != item.projectId else { return }
        do {
            try await store.move(item, to: projectId, client: client)
            flash(projectId.flatMap { store.projectNames[$0] }.map { "Moved to \($0)" } ?? "Moved out of its project")
        } catch {
            flash(BBClient.describe(error, server: client.baseURL))
        }
    }

    /// An add-on's own action, like Copy Transcript: copies what it returns, or says what it did.
    private func run(_ action: StudioKindInfo.Action, on item: StudioItem) async {
        do {
            let result = try await client.studioAction(pluginId: item.pluginId, action: action.id, ids: [item.itemId])
            if action.result == "copy" {
                guard let text = result.text, !text.isEmpty else {
                    flash(result.message ?? "Nothing to copy")
                    return
                }
                UIPasteboard.general.string = text
                flash(result.message ?? "Copied")
            } else {
                flash(result.message ?? "Done")
            }
        } catch {
            flash(BBClient.describe(error, server: client.baseURL))
        }
    }
}
