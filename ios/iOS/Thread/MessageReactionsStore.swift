import Foundation
import Observation
import BBShared

/// Thread-level store for persistent Bufo & emoji reactions (`reactions.list` / `reactions.toggle`).
///
/// Loads `reactions.list` once per thread (never per message), subscribes to
/// Studio's `message-reactions` realtime channel with coalesced refreshes, and
/// applies optimistic toggles with per-message serialization and error rollback.
@Observable
@MainActor
final class MessageReactionsStore {
    struct API: Sendable {
        var list: @Sendable (_ threadId: String) async throws -> [String: [MessageReactionBadge]]
        var toggle: @Sendable (_ threadId: String, _ messageId: String, _ emoji: String) async throws -> [MessageReactionBadge]

        static func live(_ client: BBClient) -> API {
            API(
                list: { try await client.listReactions(threadId: $0) },
                toggle: { try await client.toggleReaction(threadId: $0, messageId: $1, emoji: $2).reactions }
            )
        }
    }

    let threadId: String

    /// Grouped reactions keyed by `messageId`. Empty arrays are omitted.
    private(set) var reactionsByMessage: [String: [MessageReactionBadge]] = [:]

    /// True when the server returned 404 (`isUnknownRPC`) for `reactions.list` / `reactions.toggle`.
    private(set) var unsupported = false

    @ObservationIgnored private var api: API?
    @ObservationIgnored private let coalesceDelay: Duration
    @ObservationIgnored private var attached = false
    @ObservationIgnored private var attachTask: Task<Void, Never>?
    @ObservationIgnored private var loaded = false
    @ObservationIgnored private var listRun = 0
    @ObservationIgnored private var inflightList: Task<Void, Never>?
    @ObservationIgnored private var refetchAgain = false
    @ObservationIgnored private var coalesceTask: Task<Void, Never>?
    @ObservationIgnored private var toggleTail: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var pendingToggleCounts: [String: Int] = [:]
    /// Monotonic per-message generation bumped whenever a toggle starts or completes,
    /// so a slower `reactions.list` started earlier cannot clobber newer toggle state.
    @ObservationIgnored private var messageGenerations: [String: Int] = [:]
    /// Server-confirmed badges captured before the first pending toggle on a message,
    /// used to roll back immediately if a toggle RPC fails.
    @ObservationIgnored private var rollbackSnapshots: [String: [MessageReactionBadge]] = [:]
    @ObservationIgnored private var listener: UUID?
    @ObservationIgnored private weak var realtime: BBRealtime?

    init(
        threadId: String,
        api: API? = nil,
        coalesceDelay: Duration = .milliseconds(16)
    ) {
        self.threadId = threadId
        self.api = api
        self.coalesceDelay = coalesceDelay
    }

    func badges(for messageId: String) -> [MessageReactionBadge] {
        reactionsByMessage[messageId] ?? []
    }

    /// Whether a realtime event should trigger a coalesced refresh for `threadId`.
    static func refreshes(_ event: RealtimeEvent, threadId: String) -> Bool {
        switch event {
        case .connected:
            return true
        case .pluginSignal("studio", MessageReactions.channel, let payload):
            let eventThreadId = payload["threadId"]?.stringValue
            return eventThreadId == nil || eventThreadId == threadId
        default:
            return false
        }
    }

    // MARK: - Lifecycle

    func attach(client: BBClient, realtime: BBRealtime) {
        api = .live(client)
        attached = true
        unsupported = false
        attachTask?.cancel()
        attachTask = nil
        if let listener {
            self.realtime?.removeListener(listener)
            self.listener = nil
        }
        self.realtime = realtime
        listener = realtime.listen { [weak self] event in
            self?.handleRealtime(event)
        }
        Task { await ReactionPacksStore.shared.load(using: client) }
        if loaded {
            scheduleCoalescedRefresh()
        } else {
            attachTask = Task { [weak self] in
                guard let self, self.attached, !Task.isCancelled else { return }
                await self.load(force: false)
            }
        }
    }

    func detach() {
        attached = false
        attachTask?.cancel()
        attachTask = nil
        if let listener {
            realtime?.removeListener(listener)
            self.listener = nil
        }
        coalesceTask?.cancel()
        coalesceTask = nil
        refetchAgain = false
        listRun += 1
        inflightList?.cancel()
        inflightList = nil
    }

    func handleRealtime(_ event: RealtimeEvent) {
        guard !unsupported else { return }
        guard Self.refreshes(event, threadId: threadId) else { return }
        if case .connected = event, !loaded { return }
        scheduleCoalescedRefresh()
    }

    // MARK: - Loading & Refresh

    func load(force: Bool = false) async {
        guard api != nil else { return }
        if unsupported && !force { return }
        if let inflightList {
            if force { refetchAgain = true }
            await inflightList.value
            return
        }
        if loaded && !force { return }

        listRun += 1
        let run = listRun
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            repeat {
                self.refetchAgain = false
                guard let api = self.api, self.listRun == run, !Task.isCancelled else { break }
                let startedGenerations = self.messageGenerations
                do {
                    let fetched = try await api.list(self.threadId)
                    guard !Task.isCancelled, self.listRun == run else { break }
                    self.unsupported = false
                    self.applyFetched(fetched, startedGenerations: startedGenerations)
                    self.loaded = true
                } catch where BBClient.isUnknownRPC(error) {
                    // Older servers without `reactions.list` degrade silently to empty reactions.
                    guard !Task.isCancelled, self.listRun == run else { break }
                    self.unsupported = true
                    self.loaded = true
                    if !self.reactionsByMessage.isEmpty {
                        self.reactionsByMessage = [:]
                    }
                    break
                } catch {
                    // Transient network errors keep the current badges untouched.
                }
            } while self.refetchAgain && self.listRun == run && !Task.isCancelled
            if self.listRun == run {
                self.inflightList = nil
            }
        }
        inflightList = task
        await task.value
    }

    func scheduleCoalescedRefresh() {
        guard !unsupported, coalesceTask == nil else { return }
        coalesceTask = Task { @MainActor [weak self] in
            guard let self else { return }
            try? await Task.sleep(for: self.coalesceDelay)
            guard !Task.isCancelled else { return }
            self.coalesceTask = nil
            await self.load(force: true)
        }
    }

    // MARK: - Toggling

    @discardableResult
    func toggle(messageId: String, emoji rawEmoji: String) async -> Bool {
        let emoji = rawEmoji.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !messageId.isEmpty, !emoji.isEmpty, let api, !unsupported else { return false }

        let current = reactionsByMessage[messageId] ?? []
        if pendingToggleCounts[messageId, default: 0] == 0 {
            rollbackSnapshots[messageId] = current
        }
        pendingToggleCounts[messageId, default: 0] += 1
        messageGenerations[messageId, default: 0] &+= 1

        let optimistic = MessageReactions.applyOptimisticToggle(to: current, emoji: emoji)
        setBadges(optimistic, for: messageId)

        let previous = toggleTail[messageId]
        let task = Task<Bool, Never> { @MainActor [weak self] in
            await previous?.value
            guard let self else { return false }
            if self.unsupported {
                let remaining = self.decrementPending(for: messageId)
                if remaining == 0 {
                    if let snapshot = self.rollbackSnapshots.removeValue(forKey: messageId) {
                        self.setBadges(snapshot, for: messageId)
                    }
                }
                return false
            }
            do {
                let serverBadges = try await api.toggle(self.threadId, messageId, emoji)
                self.messageGenerations[messageId, default: 0] &+= 1
                self.rollbackSnapshots[messageId] = serverBadges
                let remaining = self.decrementPending(for: messageId)
                if remaining == 0 {
                    self.rollbackSnapshots.removeValue(forKey: messageId)
                    self.setBadges(serverBadges, for: messageId)
                }
                return true
            } catch where BBClient.isUnknownRPC(error) {
                self.unsupported = true
                let remaining = self.decrementPending(for: messageId)
                if remaining == 0 {
                    if let snapshot = self.rollbackSnapshots.removeValue(forKey: messageId) {
                        self.setBadges(snapshot, for: messageId)
                    }
                }
                return false
            } catch {
                let remaining = self.decrementPending(for: messageId)
                if remaining == 0 {
                    if let snapshot = self.rollbackSnapshots.removeValue(forKey: messageId) {
                        self.setBadges(snapshot, for: messageId)
                    }
                    await self.load(force: true)
                }
                return false
            }
        }
        let eraser = Task<Void, Never> { _ = await task.value }
        toggleTail[messageId] = eraser
        let succeeded = await task.value
        if toggleTail[messageId] == eraser {
            toggleTail.removeValue(forKey: messageId)
        }
        return succeeded
    }

    // MARK: - Helpers

    private func applyFetched(
        _ fetched: [String: [MessageReactionBadge]],
        startedGenerations: [String: Int]
    ) {
        var next = fetched.filter { !$0.value.isEmpty }
        // Preserve any message whose generation advanced since this `list` started
        // (whether a toggle is still in flight or already completed with newer server state).
        let protectedIds = Set(pendingToggleCounts.keys).union(messageGenerations.keys)
        for messageId in protectedIds {
            let hasPending = pendingToggleCounts[messageId, default: 0] > 0
            let advanced = messageGenerations[messageId, default: 0] != startedGenerations[messageId, default: 0]
            guard hasPending || advanced else { continue }
            if hasPending && !advanced {
                rollbackSnapshots[messageId] = next[messageId] ?? []
            }
            if let existing = reactionsByMessage[messageId], !existing.isEmpty {
                next[messageId] = existing
            } else {
                next.removeValue(forKey: messageId)
            }
        }
        if reactionsByMessage != next {
            reactionsByMessage = next
        }
    }

    private func setBadges(_ badges: [MessageReactionBadge], for messageId: String) {
        if badges.isEmpty {
            if reactionsByMessage[messageId] != nil {
                reactionsByMessage.removeValue(forKey: messageId)
            }
        } else if reactionsByMessage[messageId] != badges {
            reactionsByMessage[messageId] = badges
        }
    }

    private func decrementPending(for messageId: String) -> Int {
        let next = (pendingToggleCounts[messageId] ?? 1) - 1
        if next <= 0 {
            pendingToggleCounts.removeValue(forKey: messageId)
            return 0
        }
        pendingToggleCounts[messageId] = next
        return next
    }
}

/// Shared cached store for Studio's `reaction_packs` (Bufos + Emojis) and recent picks.
@Observable
@MainActor
final class ReactionPacksStore {
    static let shared = ReactionPacksStore()

    static let recentBufosKey = "bb-studio.reactions.recent-bufos.v1"
    static let recentEmojisKey = "bb-studio.reactions.recent-emojis.v1"
    static let maxStoredRecents = 12
    static let maxQuickRowItems = 8

    struct API: Sendable {
        var fetch: @Sendable () async throws -> ReactionPacksResponse

        static func live(_ client: BBClient) -> API {
            API(fetch: { try await client.reactionPacks() })
        }
    }

    private(set) var defaultPack: ReactionPackId = .bufo
    private(set) var bufoEntries: [BufoPackEntry] = []
    private(set) var bufoById: [String: BufoPackEntry] = [:]
    private(set) var bufoByShortcode: [String: BufoPackEntry] = [:]
    private(set) var loaded = false
    private(set) var isLoading = false
    private(set) var unsupported = false
    private(set) var recentBufos: [String] = []
    private(set) var recentEmojis: [String] = []

    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var api: API?
    @ObservationIgnored private var loadedServerKey: String?
    @ObservationIgnored private var loadRun: UInt64 = 0
    @ObservationIgnored private var inflight: Task<Void, Never>?

    init(api: API? = nil, defaults: UserDefaults = .standard) {
        self.api = api
        self.defaults = defaults
        self.recentBufos = Self.readRecents(key: Self.recentBufosKey, defaults: defaults)
        self.recentEmojis = Self.readRecents(key: Self.recentEmojisKey, defaults: defaults)
    }

    func load(using client: BBClient, force: Bool = false) async {
        let serverKey = client.baseURL.absoluteString
        if loadedServerKey != serverKey {
            resetForServerChange(serverKey: serverKey)
        }
        api = .live(client)
        await load(force: force)
    }

    func load(force: Bool = false) async {
        guard let api else { return }
        if let inflight {
            await inflight.value
            return
        }
        if loaded && !force { return }

        loadRun &+= 1
        let run = loadRun
        isLoading = true
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.loadRun == run {
                    self.isLoading = false
                    self.inflight = nil
                }
            }
            do {
                let response = try await api.fetch()
                guard !Task.isCancelled, self.loadRun == run else { return }
                self.apply(response)
            } catch where BBClient.isUnknownRPC(error) {
                guard !Task.isCancelled, self.loadRun == run else { return }
                self.unsupported = true
                self.defaultPack = .emoji
                self.bufoEntries = []
                self.bufoById = [:]
                self.bufoByShortcode = [:]
                self.loaded = true
            } catch {
                // Keep any cached entries on transient network errors.
            }
        }
        inflight = task
        await task.value
    }

    func entry(forShortcode raw: String) -> BufoPackEntry? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let direct = bufoByShortcode[trimmed] { return direct }
        if let id = parseBufoShortcode(trimmed) { return bufoById[id] }
        return nil
    }

    /// Resolves the image URL for a `:bufo-id:` shortcode, falling back to the
    /// canonical Studio HTTP path if `reaction_packs` has not finished loading yet.
    func imageURL(forShortcode raw: String, client: BBClient) -> URL? {
        if let entry = entry(forShortcode: raw) {
            return client.reactionImageURL(for: entry.imageUrl)
        }
        guard let id = parseBufoShortcode(raw) else { return nil }
        return client.reactionImageURL(for: MessageReactions.bufoImagePath(id: id))
    }

    func recordRecent(_ rawEmoji: String) {
        let trimmed = rawEmoji.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if parseBufoShortcode(trimmed) != nil {
            let next = Self.prepend(trimmed, to: recentBufos)
            recentBufos = next
            defaults.set(next, forKey: Self.recentBufosKey)
        } else {
            let next = Self.prepend(trimmed, to: recentEmojis)
            recentEmojis = next
            defaults.set(next, forKey: Self.recentEmojisKey)
        }
    }

    /// Combines the 6 core Bufos with recent Bufos, deduplicated and capped to `limit`.
    func quickBufoEntries(limit: Int = maxQuickRowItems) -> [BufoPackEntry] {
        var seen = Set<String>()
        var result: [BufoPackEntry] = []

        for id in MessageReactions.coreQuickBufoIds {
            guard result.count < limit else { break }
            if let entry = bufoById[id], seen.insert(entry.id).inserted {
                result.append(entry)
            }
        }
        for shortcode in recentBufos {
            guard result.count < limit else { break }
            if let entry = entry(forShortcode: shortcode), seen.insert(entry.id).inserted {
                result.append(entry)
            }
        }
        if result.isEmpty {
            for entry in bufoEntries.prefix(min(6, limit)) where seen.insert(entry.id).inserted {
                result.append(entry)
            }
        }
        return result
    }

    /// Combines the 6 default emojis with recent emojis, deduplicated and capped to `limit`.
    func quickEmojis(limit: Int = maxQuickRowItems) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for emoji in MessageReactions.quickEmojis {
            guard result.count < limit else { break }
            if seen.insert(emoji).inserted {
                result.append(emoji)
            }
        }
        for emoji in recentEmojis {
            guard result.count < limit else { break }
            if seen.insert(emoji).inserted {
                result.append(emoji)
            }
        }
        return result
    }

    // MARK: - Helpers

    private func apply(_ response: ReactionPacksResponse) {
        let entries = response.packs.first(where: { $0.id == .bufo })?.entries ?? []
        var byId: [String: BufoPackEntry] = [:]
        var byShortcode: [String: BufoPackEntry] = [:]
        byId.reserveCapacity(entries.count)
        byShortcode.reserveCapacity(entries.count)
        for entry in entries {
            byId[entry.id] = entry
            byShortcode[entry.shortcode] = entry
        }
        unsupported = false
        defaultPack = response.defaultPack
        bufoEntries = entries
        bufoById = byId
        bufoByShortcode = byShortcode
        loaded = true
    }

    private func resetForServerChange(serverKey: String) {
        loadRun &+= 1
        inflight?.cancel()
        inflight = nil
        isLoading = false
        loadedServerKey = serverKey
        loaded = false
        unsupported = false
        bufoEntries = []
        bufoById = [:]
        bufoByShortcode = [:]
        defaultPack = .bufo
    }

    private static func readRecents(key: String, defaults: UserDefaults) -> [String] {
        guard let stored = defaults.stringArray(forKey: key) else { return [] }
        var seen = Set<String>()
        var result: [String] = []
        for item in stored {
            let trimmed = item.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            result.append(trimmed)
            if result.count >= maxStoredRecents { break }
        }
        return result
    }

    private static func prepend(_ item: String, to existing: [String]) -> [String] {
        Array(([item] + existing.filter { $0 != item }).prefix(maxStoredRecents))
    }
}
