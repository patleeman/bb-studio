import Foundation
import UserNotifications

/// Live status snapshot for a single BB thread, used by the Conversations list
/// for running / needs-input / unread / failed indicators.
struct ThreadLiveState: Equatable {
    var unread: Bool
    var running: Bool
    var needsInput: Bool
    var failed: Bool
}

/// Shared observable state for the app badge count and live per-thread indicators.
@MainActor
final class AppBadgeStore: ObservableObject {
    static let shared = AppBadgeStore()

    @Published private(set) var badgeCount: Int = 0
    @Published private(set) var threadStates: [String: ThreadLiveState] = [:]

    func apply(badgeCount: Int, threadStates: [String: ThreadLiveState]?) {
        let clamped = max(0, badgeCount)
        if self.badgeCount != clamped { self.badgeCount = clamped }
        if let threadStates, self.threadStates != threadStates {
            self.threadStates = threadStates
        }
    }
}

/// The app icon's badge: unique threads that need the user's input or have
/// unread activity across all Bots and standalone Threads. A push sets it too;
/// the app recounts when threads or conversations change, on reconnect, and
/// after opening a conversation or handling a notification.
@MainActor
enum AppBadge {
    private static var pending: Task<Void, Never>?

    /// Counts again shortly; calls close together make one.
    static func refresh(_ client: BBClient) {
        pending?.cancel()
        pending = Task {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            await update(client)
        }
    }

    /// Counts again now. Leaves the badge untouched if the server can't be reached.
    static func update(_ client: BBClient) async {
        async let serverNeedsYou = try? await client.needsYouCount()
        async let fetchedThreads = try? await client.threads(limit: 200)
        let (needsYouCount, threads) = await (serverNeedsYou, fetchedThreads)
        guard needsYouCount != nil || threads != nil else { return }

        let views = BotSpacesStore.shared.views
        let states = threads.map(Self.liveStates(from:))
        let total = Self.computeBadgeCount(
            threads: threads ?? [],
            views: views,
            serverNeedsYou: needsYouCount ?? 0
        )
        AppBadgeStore.shared.apply(badgeCount: total, threadStates: states)
        try? await UNUserNotificationCenter.current().setBadgeCount(max(0, total))
    }

    /// Extracts live per-thread states for non-archived threads.
    nonisolated static func liveStates(from threads: [ThreadEntry]) -> [String: ThreadLiveState] {
        var states: [String: ThreadLiveState] = [:]
        states.reserveCapacity(threads.count)
        for thread in threads where thread.archivedAt == nil {
            states[thread.id] = ThreadLiveState(
                unread: thread.isUnread,
                running: thread.isRunning,
                needsInput: thread.hasPendingInteraction == true,
                failed: thread.status == "error"
            )
        }
        return states
    }

    /// Deduplicates threads needing user input or unread across BB threads and
    /// loaded Bot views, taking the max against the server's `needsYou.count`
    /// so Bots whose views aren't loaded yet are still counted.
    /// Worker/automation threads nested under a Bot only count when they need
    /// user input (not merely unread), preventing orphaned badge numbers when
    /// no top-level conversation has an unread dot.
    nonisolated static func computeBadgeCount(
        threads: [ThreadEntry],
        views: [String: BotThreadsView],
        serverNeedsYou: Int
    ) -> Int {
        var attentionIds: Set<String> = []
        var workerIds: Set<String> = []
        for view in views.values {
            for conversation in view.conversations {
                if conversation.needsYou != nil || conversation.unread == true {
                    attentionIds.insert(conversation.threadId)
                }
            }
            for worker in view.workers {
                workerIds.insert(worker.threadId)
                if worker.status == .needsYou {
                    attentionIds.insert(worker.threadId)
                }
            }
        }
        for thread in threads where thread.archivedAt == nil {
            if thread.hasPendingInteraction == true {
                attentionIds.insert(thread.id)
            } else if thread.isUnread
                && thread.parentThreadId == nil
                && thread.lifecycleOwnerThreadId == nil
                && thread.originPluginId != "automations"
                && !workerIds.contains(thread.id)
            {
                attentionIds.insert(thread.id)
            }
        }
        return max(attentionIds.count, max(0, serverNeedsYou))
    }
}
