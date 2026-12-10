import Combine
import Foundation

@MainActor
final class BotSpacesStore: ObservableObject {
    static var shared = BotSpacesStore()

    let serverURL: URL
    @Published private(set) var support: BotSpacesSupport
    @Published private(set) var spaces: BotSpaces?
    @Published private(set) var views: [String: BotThreadsView] = [:]
    @Published private(set) var archivedBots: [BotInfo] = []
    @Published private(set) var botRoles: [String: String] = [:]
    @Published private(set) var archivedBotsLoading = false
    @Published private(set) var archivedBotsError: String?
    @Published private(set) var error: String?
    /// The Bot the shell shows; "Talk to Bot" and the Live Activity follow it.
    var shownBotId: String?

    var coalesceDelay: Duration = .milliseconds(300)
    /// The last flush, for the energy gate's gap between flushes while the phone is idle.
    private var lastFlush = ContinuousClock.now - .seconds(600)
    /// Something waits that mustn't be paced: a first load, a watch, a reconnect, a retry.
    private var unpaced = false
    var retryDelays: [Duration] = StudioLaunch.retries

    private(set) var watched: Set<String> = []
    private var client: BBClient?
    private weak var realtime: BBRealtime?
    private var listener: UUID?
    private var restored = false

    private var spacesDirty = false
    private var dirtyViews: Set<String> = []
    private var flushTask: Task<Void, Never>?
    private var waitTask: Task<Void, Never>?
    private var idleWatch: AnyCancellable?
    private var spacesGeneration = 0
    private var viewGeneration: [String: Int] = [:]
    private var archivedBotsGeneration: UInt64 = 0
    private var retryTask: Task<Void, Never>?
    private(set) var retries = 0

    /// What paces change signals' refreshes while the phone is idle.
    private let gate: EnergyGate

    /// `gate`: the app's, unless a test brings one that isn't idle from what ran before.
    init(serverURL: URL = ServerScope.selectedURL, gate: EnergyGate = .shared) {
        self.serverURL = serverURL
        self.gate = gate
        support = BotSpacesSupport.stored(serverURL: serverURL)
        idleWatch = gate.$idle.removeDuplicates().sink { [weak self] idle in
            if !idle { self?.wakePacedWait() }
        }
    }

    private func wakePacedWait() {
        waitTask?.cancel()
        waitTask = nil
    }

    var useSpaces: Bool { support == .available }

    func attach(client: BBClient, realtime: BBRealtime?) {
        guard client.baseURL == serverURL else { return }
        self.client = client
        restore()
        guard let realtime, realtime !== self.realtime else { return }
        if let listener { self.realtime?.removeListener(listener) }
        self.realtime = realtime
        listener = realtime.listen { [weak self] event in self?.handle(event) }
    }

    func restore() {
        guard !restored else { return }
        restored = true
        guard let cached = BotSpacesCache.loadSpaces(serverURL: serverURL) else { return }
        spaces = cached
        if let botId = cached.current?.id { watch(botId, fetch: false) }
    }

    func view(for botId: String) -> BotThreadsView? { views[botId] }

    func role(for botId: String) -> String? { botRoles[botId] }

    /// Which Bot owns `threadId` (Main, a conversation, or a worker), if known.
    func botId(forThreadId threadId: String) -> String? {
        if let match = spaces?.bots.first(where: { $0.mainThreadId == threadId }) { return match.id }
        for (botId, view) in views {
            if view.conversations.contains(where: { $0.threadId == threadId }) || view.workers.contains(where: { $0.threadId == threadId }) {
                return botId
            }
        }
        return nil
    }

    /// Watches every expanded Bot so the unified Conversations list stays live,
    /// and unwatches collapsed or removed Bots to avoid unnecessary refreshes.
    func syncWatched(bots: [BotSpace], collapsed: Set<String>) {
        guard !bots.isEmpty else { return }
        let expanded = Set(bots.map(\.id)).subtracting(collapsed)
        for id in expanded { watch(id) }
        for id in watched.subtracting(expanded) { unwatch(id) }
    }

    /// Whether a thread is one of the Bots' conversations or workers: nil while
    /// nothing is loaded to tell.
    func knows(threadId: String) -> Bool? {
        guard spaces != nil || !views.isEmpty else { return nil }
        if spaces?.bots.contains(where: { $0.mainThreadId == threadId }) == true { return true }
        if views.values.contains(where: { view in
            view.conversations.contains { $0.threadId == threadId } || view.workers.contains { $0.threadId == threadId }
        }) { return true }
        return views.isEmpty ? nil : false
    }

    func watch(_ botId: String, fetch: Bool = true) {
        let added = watched.insert(botId).inserted
        if views[botId] == nil, let cached = BotSpacesCache.loadView(botId, serverURL: serverURL) {
            views[botId] = cached
        }
        if fetch, added || views[botId] == nil { schedule(views: [botId]) }
    }

    func unwatch(_ botId: String) {
        watched.remove(botId)
        dirtyViews.remove(botId)
    }

    func handle(_ event: RealtimeEvent) {
        switch event {
        case .connected:
            schedule(spaces: true, views: watched)
        case .pluginSignal:
            guard support != .unavailable, let signal = Studio.BotThreadsChangedEvent(signal: event),
                let botId = signal.botId
            else { return }
            schedule(spaces: true, views: watched.contains(botId) ? [botId] : [], paced: true)
        default:
            break
        }
    }

    var configured: Bool { serverURL != ServerScope.unconfiguredURL }

    /// The server answered `bot_spaces` with an error last time: the root
    /// shows Studio unreachable at once instead of loading.
    var answeredWithError: Bool { support == .unknown && BotSpacesSupport.answeredWithError(serverURL: serverURL) }

    func askIfUnknown() {
        guard support == .unknown, client != nil, configured else { return }
        retryTask?.cancel()
        retryTask = nil
        retries = 0
        schedule(spaces: true)
    }

    /// Try Again on the unreachable screen: ask now, whatever was answered.
    func retryNow() {
        guard client != nil, configured else { return }
        stopRetrying()
        BotSpacesSupport.rememberErrorAnswer(false, serverURL: serverURL)
        if support == .unavailable { support = .unknown }
        schedule(spaces: true)
    }

    func refresh() async {
        wakePacedWait()
        flushTask?.cancel()
        flushTask = nil
        spacesDirty = true
        dirtyViews.formUnion(watched)
        await flush()
    }

    /// Optimistically reorders Bots in the sidebar, persists via `bot_reorder`, refreshes on success,
    /// and rolls back to the previous order on failure.
    func reorderBots(to botIds: [String]) async throws {
        guard let previous = spaces, previous.bots.count > 1 else { return }
        let reordered = BotReorder.applying(order: botIds, to: previous.bots)
        let nextOrder = reordered.map(\.id)
        guard nextOrder != previous.bots.map(\.id) else { return }

        var optimistic = previous
        optimistic.bots = reordered
        spaces = optimistic
        BotSpacesCache.saveSpaces(optimistic, serverURL: serverURL)

        guard let client, client.baseURL == serverURL else { return }
        do {
            try await client.reorderBots(nextOrder)
            await refresh()
        } catch {
            if spaces?.bots.map(\.id) == nextOrder {
                spaces = previous
                BotSpacesCache.saveSpaces(previous, serverURL: serverURL)
            }
            throw error
        }
    }

    /// Loads archived Bots via `bot_list` (`includeArchived: true`) and filters to `archivedAt != nil`.
    func loadArchivedBots() async {
        guard let client, client.baseURL == serverURL else { return }
        archivedBotsGeneration &+= 1
        let generation = archivedBotsGeneration
        archivedBotsLoading = true
        defer {
            if generation == archivedBotsGeneration {
                archivedBotsLoading = false
            }
        }
        do {
            let all = try await client.listBots(includeArchived: true)
            guard generation == archivedBotsGeneration else { return }
            var roles: [String: String] = [:]
            let primaryId = spaces?.bots.first(where: \.primary)?.id
            for info in all {
                if let botId = info.id ?? (info.primary ? primaryId : nil), let trimmed = info.trimmedRole {
                    roles[botId] = trimmed
                }
            }
            botRoles = roles
            archivedBots = all
                .filter { $0.archivedAt != nil }
                .sorted { lhs, rhs in
                    let lAt = lhs.archivedAt ?? 0
                    let rAt = rhs.archivedAt ?? 0
                    if lAt != rAt { return lAt > rAt }
                    return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
                }
            archivedBotsError = nil
        } catch where BBClient.isUnknownRPC(error) {
            guard generation == archivedBotsGeneration else { return }
            archivedBots = []
            archivedBotsError = nil
        } catch where BBClient.isCancellation(error) {
        } catch {
            guard generation == archivedBotsGeneration else { return }
            archivedBotsError = BBClient.describe(error, plugin: "Studio", server: serverURL)
        }
    }

    /// Archives a non-primary Bot (`bot_archive`), removes it immediately from active
    /// local state and cache, adds it to `archivedBots`, and refreshes from the server.
    @discardableResult
    func archiveBot(botId: String) async throws -> BotInfo? {
        if let existing = spaces?.bots.first(where: { $0.id == botId }), existing.primary {
            throw BBError(status: 400, message: "The primary Bot cannot be archived.")
        }
        guard let client, client.baseURL == serverURL else {
            throw BBError(status: 0, message: "No active Studio client.")
        }
        let archived = try await client.archiveBot(botId: botId)
        unwatch(botId)
        views.removeValue(forKey: botId)
        BotSpacesCache.removeView(botId, serverURL: serverURL)
        if var current = spaces {
            current.bots.removeAll { $0.id == botId }
            if current.currentBotId == botId {
                current.currentBotId = current.bots.first(where: \.primary)?.id ?? current.bots.first?.id
            }
            spaces = current
            BotSpacesCache.saveSpaces(current, serverURL: serverURL)
        }
        archivedBotsGeneration &+= 1
        if let archived, archived.isArchived {
            archivedBots.removeAll { $0.id == botId }
            archivedBots.insert(archived, at: 0)
        }
        await refresh()
        await loadArchivedBots()
        return archived
    }

    /// Restores an archived Bot (`bot_unarchive`) back into active spaces,
    /// removes it from `archivedBots`, and refreshes from the server.
    @discardableResult
    func unarchiveBot(botId: String) async throws -> BotInfo? {
        guard let client, client.baseURL == serverURL else {
            throw BBError(status: 0, message: "No active Studio client.")
        }
        let restored = try await client.unarchiveBot(botId: botId)
        archivedBotsGeneration &+= 1
        archivedBots.removeAll { $0.id == botId }
        await refresh()
        await loadArchivedBots()
        return restored
    }

    /// Permanently removes a non-primary Bot (`bot_remove`), removes it immediately from
    /// local state and cache, and refreshes spaces from the server.
    @discardableResult
    func removeBot(botId: String) async throws -> BotRemoveResult {
        if let existing = spaces?.bots.first(where: { $0.id == botId }), existing.primary {
            throw BBError(status: 400, message: "The primary Bot cannot be deleted.")
        }
        guard let client, client.baseURL == serverURL else {
            throw BBError(status: 0, message: "No active Studio client.")
        }
        let result = try await client.removeBot(botId: botId)
        unwatch(botId)
        views.removeValue(forKey: botId)
        BotSpacesCache.removeView(botId, serverURL: serverURL)
        archivedBotsGeneration &+= 1
        archivedBots.removeAll { $0.id == botId }
        if var current = spaces {
            current.bots.removeAll { $0.id == botId }
            if current.currentBotId == botId {
                current.currentBotId = current.bots.first(where: \.primary)?.id ?? current.bots.first?.id
            }
            spaces = current
            BotSpacesCache.saveSpaces(current, serverURL: serverURL)
        }
        await refresh()
        return result
    }

    /// `paced`: a change signal's refresh, which the energy gate may hold while the phone is idle.
    private func schedule(spaces: Bool = false, views: Set<String> = [], paced: Bool = false) {
        spacesDirty = spacesDirty || spaces
        dirtyViews.formUnion(views)
        if !paced {
            unpaced = true
            wakePacedWait()
        }
        guard flushTask == nil, spacesDirty || !dirtyViews.isEmpty else { return }
        flushTask = Task { [weak self] in
            guard let delay = self?.coalesceDelay else { return }
            try? await Task.sleep(for: delay)
            // Signals only, while idle: sleep for the full gap (30 s, or 5 min
            // at rest) with zero timer wakeups, waking immediately on a touch
            // (EnergyGate.$idle -> false) or an unpaced request.
            while let self, !Task.isCancelled, !self.unpaced {
                let wait = self.lastFlush + self.gate.changeGap(.zero) - ContinuousClock.now
                if wait <= .zero { break }
                let sleeper = Task<Void, Never> { _ = try? await Task.sleep(for: wait) }
                self.waitTask = sleeper
                await withTaskCancellationHandler {
                    await sleeper.value
                } onCancel: {
                    sleeper.cancel()
                }
                self.waitTask = nil
            }
            guard !Task.isCancelled, let self else { return }
            while spacesDirty || !dirtyViews.isEmpty {
                lastFlush = .now
                unpaced = false
                await flush()
                if Task.isCancelled { return }
            }
            flushTask = nil
        }
    }

    private func flush() async {
        guard let client, client.baseURL == serverURL else {
            spacesDirty = false
            dirtyViews = []
            return
        }
        let wantsSpaces = spacesDirty || support != .available
        spacesDirty = false
        if wantsSpaces {
            await loadSpaces(client)
        }
        guard support == .available else {
            dirtyViews = []
            return
        }
        let botIds = dirtyViews.intersection(watched)
        dirtyViews = []
        await withTaskGroup(of: Void.self) { group in
            for botId in botIds {
                group.addTask { await self.loadView(botId, client) }
            }
        }
    }

    private func loadView(_ botId: String, _ client: BBClient) async {
        viewGeneration[botId, default: 0] += 1
        let generation = viewGeneration[botId]
        do {
            let view = try await client.botThreadsView(botId: botId)
            guard generation == viewGeneration[botId], watched.contains(botId) else { return }
            views[botId] = view
            BotSpacesCache.saveView(view, botId: botId, serverURL: serverURL)
        } catch where BBClient.isCancellation(error) {
        } catch {
            guard generation == viewGeneration[botId] else { return }
            self.error = BBClient.describe(error, plugin: "Studio", server: serverURL)
        }
    }

    private func loadSpaces(_ client: BBClient) async {
        spacesGeneration += 1
        let generation = spacesGeneration
        do {
            let loaded = try await client.botSpaces()
            guard generation == spacesGeneration else { return }
            stopRetrying()
            setSupport(.available)
            spaces = loaded
            error = nil
            BotSpacesCache.saveSpaces(loaded, serverURL: serverURL)
            if let botId = loaded.current?.id, !watched.contains(botId) {
                watched.insert(botId)
                if views[botId] == nil, let cached = BotSpacesCache.loadView(botId, serverURL: serverURL) {
                    views[botId] = cached
                }
                dirtyViews.insert(botId)
            }
        } catch where BBClient.isUnknownRPC(error) {
            guard generation == spacesGeneration else { return }
            stopRetrying()
            setSupport(.unavailable)
            let botIds = Array(views.keys)
            spaces = nil
            views = [:]
            BotSpacesCache.clear(botIds: botIds, serverURL: serverURL)
        } catch where BBClient.isCancellation(error) {
        } catch {
            guard generation == spacesGeneration else { return }
            self.error = BBClient.describe(error, plugin: "Studio", server: serverURL)
            if (error as? BBError).map({ $0.status > 0 }) == true { BotSpacesSupport.rememberErrorAnswer(true, serverURL: serverURL) }
            if support == .unknown { retryLater() }
        }
    }

    private func retryLater() {
        guard retryTask == nil, configured else { return }
        let delay = StudioLaunch.retryDelay(retries, delays: retryDelays)
        retries += 1
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self else { return }
            retryTask = nil
            guard support == .unknown else { return }
            schedule(spaces: true)
        }
    }

    private func stopRetrying() {
        retryTask?.cancel()
        retryTask = nil
        retries = 0
    }

    private func setSupport(_ value: BotSpacesSupport) {
        BotSpacesSupport.rememberErrorAnswer(false, serverURL: serverURL)
        guard support != value else { return }
        support = value
        BotSpacesSupport.store(value, serverURL: serverURL)
    }
}

#if DEBUG
extension BotSpacesStore {
    func seedForDemo(_ spaces: BotSpaces, views: [String: BotThreadsView]) {
        restored = true
        stopRetrying()
        support = .available
        self.spaces = spaces
        self.views = views
        if let botId = spaces.current?.id { watched.insert(botId) }
    }

    func seedUnknownForDemo() {
        restored = true
        support = .unknown
        spaces = nil
        views = [:]
    }
}
#endif

/// Collapsed bot section IDs for the unified Conversations list, persisted per server in UserDefaults.
@MainActor
final class BotCollapseStore: ObservableObject {
    static var shared = BotCollapseStore()

    @Published private(set) var collapsed: Set<String>
    private let defaults: UserDefaults
    private var key: String

    init(serverURL: URL = ServerScope.selectedURL, defaults: UserDefaults = AppGroup.defaults) {
        self.defaults = defaults
        self.key = ServerScope.key("collapsedBots", serverURL: serverURL)
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-qaExpandAllBots") {
            defaults.removeObject(forKey: self.key)
        }
        #endif
        self.collapsed = Set(defaults.stringArray(forKey: self.key) ?? [])
    }

    func isCollapsed(_ botId: String) -> Bool { collapsed.contains(botId) }

    func toggle(_ botId: String) {
        setCollapsed(botId, !collapsed.contains(botId))
    }

    func setCollapsed(_ botId: String, _ isCollapsed: Bool) {
        if isCollapsed {
            collapsed.insert(botId)
        } else {
            collapsed.remove(botId)
        }
        defaults.set(Array(collapsed).sorted(), forKey: key)
    }

    func reload(serverURL: URL) {
        key = ServerScope.key("collapsedBots", serverURL: serverURL)
        collapsed = Set(defaults.stringArray(forKey: key) ?? [])
    }
}
