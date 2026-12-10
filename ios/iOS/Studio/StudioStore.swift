import SwiftUI

/// Everything the Studio add-ons made, in one list: pages, Talk recordings and
/// dictations, drawings, artifacts. Reads the Studio plugin when it's running
/// and the add-ons directly when it isn't.
@MainActor
final class StudioStore: ObservableObject {
    let serverURL = ServerScope.selectedURL
    static var shared = StudioStore()

    /// Archived ones too; the list shows them on request.
    @Published private(set) var items: [StudioItem] = []
    /// What each add-on says its kinds can do, from the Studio plugin.
    @Published private(set) var kindInfo: [StudioKindInfo] = [] {
        didSet {
            infoByKey = Dictionary(kindInfo.map { ("\($0.pluginId):\($0.id)", $0) }, uniquingKeysWith: { first, _ in first })
        }
    }
    /// Studio's tags, in name order.
    @Published private(set) var tags: [StudioTag] = [] {
        didSet {
            tagOrderById = Dictionary(tags.enumerated().map { ($1.id, ($0, $1)) }, uniquingKeysWith: { first, _ in first })
        }
    }
    @Published private(set) var supportsTags = false
    /// Starred items, newest-starred first.
    @Published private(set) var starred: [StudioItem] = [] {
        didSet { starredIds = Set(starred.map(\.id)) }
    }
    private var infoByKey: [String: StudioKindInfo] = [:]
    private var tagOrderById: [String: (rank: Int, tag: StudioTag)] = [:]
    private var starredIds: Set<String> = []

    /// Tags for an item, deduplicated and in `tags` name order.
    func orderedTags(for ids: [String]?) -> [StudioTag] {
        guard let ids, !ids.isEmpty else { return [] }
        var seen = Set<String>()
        var matches: [(rank: Int, tag: StudioTag)] = []
        matches.reserveCapacity(ids.count)
        for id in ids where seen.insert(id).inserted {
            if let entry = tagOrderById[id] { matches.append(entry) }
        }
        matches.sort { $0.rank < $1.rank }
        return matches.map(\.tag)
    }
    private static let cacheQueue = DispatchQueue(label: "nyc.plee.bbgo.studio-cache", qos: .utility)
    @Published private(set) var supportsStars = false
    @Published private(set) var projectNames: [String: String] = [:]
    @Published private(set) var plugins: Set<String> = []
    /// Recording and dictation are built into Studio.
    var hasTalk: Bool { plugins.contains("studio") }
    /// Pages are built into Studio.
    var hasPages: Bool { plugins.contains("studio") }
    /// Listed by the Studio plugin, which can also search content and delete anything.
    @Published private(set) var viaStudio = false
    @Published var error: String?
    @Published private(set) var loaded = false

    private var listener: UUID?
    private weak var realtime: BBRealtime?
    private var reloadTask: Task<Void, Never>?
    /// Studio lists on screen. Signals reload only while one shows; off
    /// screen they mark the list stale, and it reloads when Studio shows
    /// again. (Attached once, the store heard every Studio signal for good:
    /// each turn of any Bot reloaded all of Studio, about ten requests.)
    private var showing = 0
    private var stale = false

    func attach(_ app: AppModel) {
        guard app.serverURL == serverURL else { return }
        let client = app.client
        guard realtime !== app.realtime else { return }
        if let listener { realtime?.removeListener(listener) }
        realtime = app.realtime
        listener = app.realtime.listen { [weak self] event in
            guard let self else { return }
            switch event {
            // Studio's open-tabs channel and the Bots' turns change nothing listed here.
            case .pluginSignal("studio", "studio-tabs", _), .pluginSignal("studio", Studio.Channel.bot_threads_changed, _): break
            case .pluginSignal("studio", _, _), .connected:
                if showing > 0 { scheduleReload(client) } else { stale = true }
            default: break
            }
        }
    }

    /// A Studio list came on screen: reload if signals came while none showed.
    func appeared(_ client: BBClient) {
        showing += 1
        guard stale else { return }
        stale = false
        scheduleReload(client)
    }

    func disappeared() { showing = max(0, showing - 1) }

    /// Pages signal on every save and Talk on every segment; coalesce them.
    private func scheduleReload(_ client: BBClient) {
        reloadTask?.cancel()
        reloadTask = Task {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            await load(client)
        }
    }

    func restore() {
        guard !loaded else { return }
        if let snapshot = DiskCache.load(StudioSnapshot.self, key: StudioSnapshot.cacheKey, serverURL: serverURL) {
            items = snapshot.items
            kindInfo = snapshot.kinds ?? []
            tags = snapshot.tags ?? []
            supportsTags = snapshot.tags != nil
            starred = snapshot.starred ?? []
            supportsStars = snapshot.starred != nil
            loaded = true
        }
        if let inbox = DiskCache.load(InboxSnapshot.self, key: InboxSnapshot.cacheKey, serverURL: serverURL) {
            projectNames.merge(inbox.projectNames) { current, _ in current }
        }
        plugins = Set(UserDefaults.standard.string(forKey: ServerScope.key("runningPlugins", serverURL: serverURL))?.split(separator: ",").map(String.init) ?? [])
    }

    /// Loads overlap (pull to refresh, signals, a sheet closing); only the newest one may land.
    private var loadGeneration = 0

    func load(_ client: BBClient) async {
        guard client.baseURL == serverURL else { return }
        loadGeneration += 1
        let generation = loadGeneration
        async let projects = try? client.projects()
        if let running = try? await client.runningPlugins(), generation == loadGeneration {
            if plugins != running { plugins = running }
            let joined = running.sorted().joined(separator: ",")
            let key = ServerScope.key("runningPlugins", serverURL: serverURL)
            if UserDefaults.standard.string(forKey: key) != joined {
                UserDefaults.standard.set(joined, forKey: key)
            }
        }
        do {
            let listing = try await fetch(client)
            guard generation == loadGeneration else { return }
            viaStudio = listing.viaStudio
            kindInfo = listing.kinds
            tags = listing.tags ?? []
            supportsTags = listing.tags != nil
            starred = listing.starred ?? []
            supportsStars = listing.starred != nil
            self.items = listing.items.sorted { $0.updatedAt > $1.updatedAt }
            Spotlight.indexStudio(self.items, serverURL: serverURL)
            error = nil
            let snapshot = StudioSnapshot(
                items: self.items, kinds: kindInfo, tags: supportsTags ? tags : nil,
                starred: supportsStars ? starred : nil)
            let serverURL = self.serverURL
            Self.cacheQueue.async {
                DiskCache.save(snapshot, as: StudioSnapshot.cacheKey, serverURL: serverURL)
            }
        } catch where BBClient.isCancellation(error) {
        } catch {
            guard generation == loadGeneration else { return }
            self.error = BBClient.describe(error, server: client.baseURL)
        }
        for project in await projects ?? [] { projectNames[project.id] = project.name }
        loaded = true
    }

    /// What one load found. Nil tags or stars: the source doesn't have them.
    private struct Listing {
        var items: [StudioItem]
        var viaStudio = false
        var kinds: [StudioKindInfo] = []
        var tags: [StudioTag]?
        var starred: [StudioItem]?
    }

    private func fetch(_ client: BBClient) async throws -> Listing {
        if plugins.contains("studio") {
            do {
                // A Studio without stars fails this one alone.
                async let starred = try? client.studioStarred()
                let overview = try await client.studioOverview()
                return Listing(
                    items: overview.items, viaStudio: true, kinds: overview.kinds, tags: overview.tags,
                    starred: await starred)
            } catch where BBClient.isCancellation(error) {
                // A superseded reload: keep Studio's tags and kinds rather than falling back.
                throw error
            } catch {
                // Studio failed; list the add-ons directly below.
            }
        }
        async let pages = Self.attempt(hasPages) { try await client.pages() }
        async let recordings = Self.attempt(hasTalk) { try await client.recordings(limit: 200) }
        let hasDrawings = plugins.contains("studio")
        async let drawings = Self.attempt(hasDrawings) { try await client.drawings() }
        let (p, r, d) = await (pages, recordings, drawings)
        let lists: [Result<[StudioItem], Error>] = [
            p.map { $0.map { $0.map(StudioItem.init(page:)) } },
            r.map { $0.map { $0.map(StudioItem.init(recording:)) } },
            d.map { $0.map { $0.map(StudioItem.init(drawing:)) } },
        ].compactMap { $0 }
        // One add-on failing shouldn't hide the others.
        let loaded = lists.compactMap { try? $0.get() }
        if loaded.isEmpty, case .failure(let error)? = lists.first { throw error }
        return Listing(items: loaded.flatMap { $0 })
    }

    private nonisolated static func attempt<T>(_ running: Bool, _ fetch: @Sendable () async throws -> T) async -> Result<T, Error>? {
        guard running else { return nil }
        do { return .success(try await fetch()) } catch { return .failure(error) }
    }

    /// Keys of items whose content matches, with the matching text when there is one.
    func search(_ query: String, client: BBClient) async -> [String: String] {
        if viaStudio { return (try? await client.studioSearch(query)) ?? [:] }
        guard hasPages, let pages = try? await client.searchPages(query) else { return [:] }
        return Dictionary(pages.map { ("pages:\($0.id)", "") }, uniquingKeysWith: { a, _ in a })
    }

    func delete(_ item: StudioItem, client: BBClient) async throws {
        if viaStudio {
            try await client.studioRemove(pluginId: item.pluginId, ids: [item.itemId])
        } else {
            switch item.pluginId {
            case "talk": try await client.deleteRecording(item.itemId)
            case "excalidraw": try await client.deleteDrawing(item.itemId)
            case "pages": try await client.deletePage(item.itemId)
            default: return
            }
        }
        removed(pluginId: item.pluginId, id: item.itemId)
    }

    func removed(pluginId: String, id: String) {
        items.removeAll { $0.pluginId == pluginId && $0.itemId == id }
        starred.removeAll { $0.pluginId == pluginId && $0.itemId == id }
    }

    func info(_ item: StudioItem) -> StudioKindInfo? {
        infoByKey["\(item.pluginId):\(item.kind)"]
    }

    func archive(_ item: StudioItem, _ archived: Bool, client: BBClient) async throws {
        let results = try await client.studioArchive(pluginId: item.pluginId, ids: [item.itemId], archived: archived)
        if let failure = results.failed.first { throw BBError(status: 0, message: failure.error) }
        update(item) { $0.archived = archived }
    }

    func move(_ item: StudioItem, to projectId: String?, client: BBClient) async throws {
        let results = try await client.studioMove(pluginId: item.pluginId, ids: [item.itemId], projectId: projectId)
        if let failure = results.failed.first { throw BBError(status: 0, message: failure.error) }
        update(item) { $0.projectId = projectId }
    }

    /// Kinds Studio's New can make, like pages. (Whiteboards have no create mode: pages make them.)
    var creatable: [StudioKindInfo] { kindInfo.filter { $0.createMode == "rpc" } }

    func create(_ kind: StudioKindInfo, projectId: String?, client: BBClient) async throws -> StudioItem {
        let item = try await client.studioCreate(pluginId: kind.pluginId, kind: kind.id, projectId: projectId)
        items.insert(item, at: 0)
        return item
    }

    /// Puts the tag on the item, or takes it off.
    func toggle(_ tag: StudioTag, on item: StudioItem, client: BBClient) async throws {
        let has = item.tags?.contains(tag.id) == true
        try await client.tagStudioItems([item], add: has ? [] : [tag.id], remove: has ? [tag.id] : [])
        update(item) { item in
            var ids = item.tags ?? []
            if has { ids.removeAll { $0 == tag.id } } else { ids.append(tag.id) }
            item.tags = ids
        }
    }

    func isStarred(_ item: StudioItem) -> Bool { starredIds.contains(item.id) }

    /// The item a route opens, for its star.
    func item(for route: Route) -> StudioItem? {
        items.first { $0.route == route } ?? starred.first { $0.route == route }
    }

    /// The listed item, which has more to show and act on than its starred entry.
    func listed(_ entry: StudioItem) -> StudioItem {
        items.first { $0.id == entry.id } ?? entry
    }

    /// Stars or unstars it at once, and puts it back if Studio says no.
    func setStarred(_ item: StudioItem, _ on: Bool, client: BBClient) async throws {
        let before = starred
        let now = Date.now.timeIntervalSince1970 * 1000
        starred = StudioStars.toggled(starred, item, on: on, now: now)
        update(item) { $0.starredAt = on ? $0.starredAt ?? now : nil }
        do {
            try await client.starStudioItems([item], starred: on)
        } catch {
            starred = before
            update(item) { $0.starredAt = before.first { $0.id == item.id }?.starredAt }
            throw error
        }
    }

    /// Makes a tag (or finds the one with this name) and puts it on the item.
    func addTag(named name: String, to item: StudioItem, client: BBClient) async throws {
        let tag = try await client.createStudioTag(name)
        if !tags.contains(where: { $0.id == tag.id }) {
            tags.append(tag)
            tags.sort { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        }
        if item.tags?.contains(tag.id) != true { try await toggle(tag, on: item, client: client) }
    }

    // MARK: Many at once

    /// Runs `change` once per add-on, since Studio takes one add-on's ids at a
    /// time. Returns what couldn't be changed, as "title: why".
    private func perPlugin(
        _ items: [StudioItem], _ change: (String, [String]) async throws -> BBClient.StudioResults
    ) async -> (done: Set<String>, failures: [String]) {
        var done: Set<String> = []
        var failures: [String] = []
        for (pluginId, group) in Dictionary(grouping: items, by: \.pluginId) {
            do {
                let results = try await change(pluginId, group.map(\.itemId))
                done.formUnion(results.done.map { "\(pluginId):\($0)" })
                for failure in results.failed {
                    let title = group.first { $0.itemId == failure.id }?.displayTitle ?? failure.id
                    failures.append("\(title): \(failure.error)")
                }
            } catch {
                failures.append((error as? BBError)?.message ?? error.localizedDescription)
            }
        }
        return (done, failures)
    }

    func archive(_ items: [StudioItem], _ archived: Bool, client: BBClient) async -> [String] {
        let result = await perPlugin(items) { try await client.studioArchive(pluginId: $0, ids: $1, archived: archived) }
        for index in self.items.indices where result.done.contains(self.items[index].id) { self.items[index].archived = archived }
        return result.failures
    }

    func move(_ items: [StudioItem], to projectId: String?, client: BBClient) async -> [String] {
        let result = await perPlugin(items) { try await client.studioMove(pluginId: $0, ids: $1, projectId: projectId) }
        for index in self.items.indices where result.done.contains(self.items[index].id) { self.items[index].projectId = projectId }
        return result.failures
    }

    func delete(_ items: [StudioItem], client: BBClient) async -> [String] {
        let result = await perPlugin(items) { try await client.studioRemove(pluginId: $0, ids: $1) }
        self.items.removeAll { result.done.contains($0.id) }
        starred.removeAll { result.done.contains($0.id) }
        return result.failures
    }

    /// Puts the tag on all of them, or takes it off all of them when they all have it.
    func toggle(_ tag: StudioTag, on items: [StudioItem], client: BBClient) async throws {
        let all = items.allSatisfy { $0.tags?.contains(tag.id) == true }
        try await client.tagStudioItems(items, add: all ? [] : [tag.id], remove: all ? [tag.id] : [])
        let keys = Set(items.map(\.id))
        for index in self.items.indices where keys.contains(self.items[index].id) {
            var ids = self.items[index].tags ?? []
            ids.removeAll { $0 == tag.id }
            if !all { ids.append(tag.id) }
            self.items[index].tags = ids
        }
    }

    func renameTag(_ tag: StudioTag, to name: String, client: BBClient) async throws {
        let renamed = try await client.renameStudioTag(tag.id, name: name)
        tags = (tags.filter { $0.id != tag.id } + [renamed]).sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    func deleteTag(_ tag: StudioTag, client: BBClient) async throws {
        try await client.deleteStudioTag(tag.id)
        tags.removeAll { $0.id == tag.id }
        for index in items.indices { items[index].tags?.removeAll { $0 == tag.id } }
    }

    private func update(_ item: StudioItem, _ change: (inout StudioItem) -> Void) {
        guard let index = items.firstIndex(where: { $0.id == item.id }) else { return }
        change(&items[index])
    }

    /// Kinds in the order the filter shows them.
    var kinds: [StudioKind] {
        let present = Set(items.filter { !$0.archived }.map { StudioKind.family($0.kind) })
        let known = StudioKind.known.filter { present.contains($0.id) }
        let others = present.subtracting(StudioKind.known.map(\.id)).sorted().map(StudioKind.other)
        return known + others
    }
}

extension StudioItem {
    /// The screen that opens it.
    var route: Route? {
        switch pluginId {
        case "pages": .page(id: itemId)
        case "talk": .recording(id: itemId)
        case "excalidraw": .drawing(id: itemId)
        case "artifacts": .artifact(id: itemId)
        case "design": .design(id: itemId)
        case "minis": .mini(id: itemId)
        case "reviews", "dataset-review", "dataset_review": .datasetReview(id: itemId)
        default: href.flatMap(Route.init(href:))
        }
    }

    /// Its id in the Starred section, apart from its row below.
    var starredKey: String { "starred:" + id }
}

struct StudioKind: Identifiable, Hashable {
    let id: String
    let label: String
    let plural: String
    let symbol: String
    let tint: Color

    static let known = [
        StudioKind(id: "page", label: "Page", plural: "Pages", symbol: "doc.richtext", tint: .blue),
        StudioKind(id: "recording", label: "Recording", plural: "Recordings", symbol: "waveform", tint: .red),
        StudioKind(id: "dictation", label: "Dictation", plural: "Dictations", symbol: "mic", tint: .pink),
        StudioKind(id: "drawing", label: "Whiteboard", plural: "Whiteboards", symbol: "scribble.variable", tint: .purple),
        StudioKind(id: "app", label: "App", plural: "Apps", symbol: "macwindow", tint: .teal),
        StudioKind(id: "design", label: "Design", plural: "Designs", symbol: "rectangle.on.rectangle.angled", tint: .pink),
        StudioKind(id: "review", label: "Review", plural: "Reviews", symbol: "checklist", tint: .indigo),
    ]

    private static let apps = [
        StudioKind(id: "artifact", label: "App", plural: "Apps", symbol: "doc.text.image", tint: .teal),
        StudioKind(id: "mini", label: "App", plural: "Apps", symbol: "macwindow", tint: .mint),
    ]

    static func family(_ kind: String) -> String {
        kind == "artifact" || kind == "mini" ? "app" : kind
    }

    static func other(_ id: String) -> StudioKind {
        StudioKind(id: id, label: id.capitalized, plural: id.capitalized, symbol: "square.dashed", tint: .gray)
    }

    static func of(_ id: String) -> StudioKind { known.first { $0.id == id } ?? apps.first { $0.id == id } ?? other(id) }
}
