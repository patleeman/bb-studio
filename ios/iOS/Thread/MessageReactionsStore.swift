import Foundation
import Observation
import BBShared

/// Thread-level store for persistent emoji reactions (`reactions.list` / `reactions.toggle`).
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
                list: { try await client.messageReactions(threadId: $0) },
                toggle: { try await client.toggleMessageReaction(threadId: $0, messageId: $1, emoji: $2) }
            )
        }
    }

    let threadId: String

    /// Grouped reactions keyed by `messageId`. Empty arrays are omitted.
    private(set) var reactionsByMessage: [String: [MessageReactionBadge]] = [:]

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
        guard Self.refreshes(event, threadId: threadId) else { return }
        if case .connected = event, !loaded { return }
        scheduleCoalescedRefresh()
    }

    // MARK: - Loading & Refresh

    func load(force: Bool = false) async {
        guard api != nil else { return }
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
                    self.applyFetched(fetched, startedGenerations: startedGenerations)
                    self.loaded = true
                } catch {
                    // Older servers without `reactions.list` or transient network errors
                    // keep the current badges untouched.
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
        guard coalesceTask == nil else { return }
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
        guard !messageId.isEmpty, !emoji.isEmpty, let api else { return false }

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
