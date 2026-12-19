import Foundation

public enum BotPresenceState: String, Codable, Hashable, Sendable {
    case idle, thinking, working, needs
}

public struct BotSpace: Codable, Hashable, Sendable, Identifiable {
    public struct Presence: Codable, Hashable, Sendable {
        public var form: String
        public var customColor: String?
        public var motion: Double
    }

    public struct Activity: Codable, Hashable, Sendable {
        public var turn: Bool
        public var workers: Int
    }

    public var id: String
    public var name: String
    public var avatar: String
    public var shape: String?
    public var color: String?
    public var primary: Bool
    public var mainThreadId: String?
    public var needsYou: Bool
    public var appearance: Studio.BotSpacesOutputBotsItemAppearance?
    public var presence: Presence?
    public var activity: Activity
    /// Paused or stopped (`bot_pause`, `bot_stop`): it takes no new work until resumed. Nil on an older Studio.
    public var state: String?
    /// Single-thread (Main only) mode, e.g. ChatGPT Dot Bots: no extra conversations. Nil on an older Studio.
    public var singleThread: Bool?

    public var paused: Bool { state == "paused" || state == "stopped" }
    public var isSingleThread: Bool { singleThread == true }

    public init?(_ wire: Studio.BotSpacesOutputBotsItem) {
        guard let id = wire.id, !id.isEmpty else { return nil }
        self.id = id
        name = wire.name ?? BotInfo.defaultName
        avatar = wire.avatar ?? ""
        shape = wire.shape
        color = wire.color
        primary = wire.primary ?? false
        mainThreadId = wire.mainThreadId
        needsYou = wire.needsYou ?? false
        appearance = wire.appearance
        presence = wire.presence.flatMap { presence in
            presence.form.map { form in
                var hex: String?
                if case .object(let color)? = presence.color, case .string("custom")? = color["source"],
                    case .string(let value)? = color["hex"]
                {
                    hex = value
                }
                return Presence(form: form, customColor: hex, motion: presence.motion ?? 1)
            }
        }
        activity = Activity(turn: wire.activity?.turn ?? false, workers: max(0, wire.activity?.workers ?? 0))
        state = switch wire.state {
        case .active: "active"
        case .paused: "paused"
        case .stopped: "stopped"
        case .unknown(let value): value
        case nil: nil
        }
        singleThread = wire.singleThread
    }

    public func presenceState(live view: BotThreadsView? = nil) -> BotPresenceState {
        var needs = needsYou
        var turn = activity.turn
        var workers = activity.workers
        if let view, view.botId == id {
            needs = needsYou || view.conversations.contains { $0.needsYou != nil } || view.workers.contains { $0.status == .needsYou }
            turn = view.conversations.contains(where: \.running)
            workers = view.workers.filter { $0.status == .running }.count
        }
        if needs { return .needs }
        if workers > 0 { return .working }
        if turn { return .thinking }
        return .idle
    }
}

public struct BotSpaces: Codable, Hashable, Sendable {
    public var bots: [BotSpace]
    public var currentBotId: String?

    public init(_ wire: Studio.BotSpacesOutput) {
        bots = (wire.bots ?? []).compactMap(BotSpace.init)
        currentBotId = wire.currentBotId
    }

    public var current: BotSpace? {
        bots.first { $0.id == currentBotId } ?? bots.first(where: \.primary) ?? bots.first
    }

    /// Bots that support starting additional conversations (excludes `singleThread == true` Bots).
    public static func multiThreadBots(in bots: [BotSpace]) -> [BotSpace] {
        bots.filter { !$0.isSingleThread }
    }

    /// Resolves the initial Bot ID for New Conversation so a `singleThread` Bot is never pre-selected.
    /// Falls back to the first multi-thread Bot, or `""` (Plain thread) when all Bots are single-thread.
    public static func initialNewConversationBotId(requested: String?, shown: String?, bots: [BotSpace]) -> String {
        let candidate = requested ?? shown ?? ""
        guard !candidate.isEmpty else { return "" }
        if let match = bots.first(where: { $0.id == candidate }), match.isSingleThread {
            return multiThreadBots(in: bots).first?.id ?? ""
        }
        return candidate
    }
}

public enum BotReorder {
    /// Reorders `bots` using SwiftUI `List`/`ForEach` `onMove` semantics (`fromOffsets`, `toOffset`).
    public static func moved(_ bots: [BotSpace], fromOffsets source: IndexSet, toOffset destination: Int) -> [BotSpace] {
        let validSource = source.filter { $0 >= 0 && $0 < bots.count }
        guard !validSource.isEmpty else { return bots }
        let moving = validSource.map { bots[$0] }
        let removedBeforeDestination = validSource.filter { $0 < destination }.count
        var remaining: [BotSpace] = []
        remaining.reserveCapacity(bots.count - moving.count)
        for (index, bot) in bots.enumerated() where !source.contains(index) {
            remaining.append(bot)
        }
        let insertionIndex = min(max(0, destination - removedBeforeDestination), remaining.count)
        remaining.insert(contentsOf: moving, at: insertionIndex)
        return remaining
    }

    /// Reorders `bots` to match `botIds`; unknown or duplicate IDs are ignored and omitted Bots follow in their previous order.
    public static func applying(order botIds: [String], to bots: [BotSpace]) -> [BotSpace] {
        let byId = Dictionary(uniqueKeysWithValues: bots.map { ($0.id, $0) })
        var ordered: [BotSpace] = []
        var seen: Set<String> = []
        ordered.reserveCapacity(bots.count)
        for id in botIds {
            guard let bot = byId[id], seen.insert(id).inserted else { continue }
            ordered.append(bot)
        }
        for bot in bots where seen.insert(bot.id).inserted {
            ordered.append(bot)
        }
        return ordered
    }
}

public struct BotReorderResponse: Codable, Hashable, Sendable {
    public var ok: Bool

    public init(ok: Bool) {
        self.ok = ok
    }
}

public struct BotRemoveResult: Codable, Hashable, Sendable {
    public var deleted: Bool
    public var botId: String
    public var archivedThreads: Int

    public init(deleted: Bool, botId: String, archivedThreads: Int) {
        self.deleted = deleted
        self.botId = botId
        self.archivedThreads = archivedThreads
    }

    public init(_ wire: Studio.BotRemoveOutput) {
        deleted = wire.deleted ?? false
        botId = wire.botId ?? ""
        archivedThreads = Int(wire.archivedThreads ?? 0)
    }
}

public struct BotConversation: Codable, Hashable, Sendable, Identifiable {
    public struct Parent: Codable, Hashable, Sendable {
        public var threadId: String
        public var messageId: String?
        public var turnId: String?
        public var title: String
    }

    public struct NeedsYou: Codable, Hashable, Sendable {
        public var reason: String
        public var at: Double
    }

    public var id: String { threadId }
    public var threadId: String
    public var title: String
    public var isMain: Bool
    public var forkedFrom: Parent?
    public var projectId: String?
    public var updatedAt: Double
    public var latest: String?
    public var running: Bool
    public var unread: Bool? = nil
    public var needsYou: NeedsYou?
    public var mirrored: Bool
    /// The agent provider it runs on (BB's provider id, e.g. `claude-code`), and its model's name.
    public var providerId: String?
    public var modelName: String?

    init?(_ wire: Studio.BotThreadsViewOutputConversationsItem) {
        guard let threadId = wire.threadId, !threadId.isEmpty else { return nil }
        self.threadId = threadId
        title = wire.title ?? ""
        isMain = wire.isMain ?? false
        forkedFrom = wire.forkedFrom.flatMap { parent in
            parent.threadId.map {
                Parent(threadId: $0, messageId: parent.messageId, turnId: parent.turnId, title: parent.title ?? "")
            }
        }
        projectId = wire.projectId
        updatedAt = wire.updatedAt ?? 0
        latest = wire.latest
        running = wire.running ?? false
        unread = wire.unread
        needsYou = wire.needsYou.map { NeedsYou(reason: $0.reason ?? "", at: $0.at ?? 0) }
        mirrored = wire.mirrored ?? false
        providerId = wire.providerId
        modelName = wire.modelName
    }

    public var updated: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
}

public struct BotWorker: Codable, Hashable, Sendable, Identifiable {
    public enum Status: Codable, Hashable, Sendable {
        case running, needsYou, failed, done
        case other(String)

        init(rawValue: String) {
            switch rawValue {
            case "running": self = .running
            case "needs-you": self = .needsYou
            case "failed": self = .failed
            case "done": self = .done
            default: self = .other(rawValue)
            }
        }

        init(_ wire: Studio.BotThreadsViewOutputWorkersItemStatus?) {
            switch wire {
            case .running: self = .running
            case .needs_you: self = .needsYou
            case .failed: self = .failed
            case .done, nil: self = .done
            case .unknown(let value): self = .other(value)
            }
        }

        public var rawValue: String {
            switch self {
            case .running: "running"
            case .needsYou: "needs-you"
            case .failed: "failed"
            case .done: "done"
            case .other(let value): value
            }
        }

        public init(from decoder: Decoder) throws {
            self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
        }

        public func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            try container.encode(rawValue)
        }
    }

    public var id: String { threadId }
    public var threadId: String
    public var title: String
    public var status: Status
    public var unread: Bool? = nil
    public var ownerConversationId: String?
    public var ownerTitle: String?
    public var projectId: String?
    public var updatedAt: Double
    public var tag: String?
    public var branch: String?
    public var mirrored: Bool
    public var sameTitle: Int
    public var providerId: String?
    public var modelName: String?
    /// The worker of this Bot that started it (a worker of a worker); nil when a conversation did.
    public var spawnedBy: String?
    /// The conversation row it nests under (its owner, or the row a fork made at a message folds into).
    public var nestUnder: String?
    /// The schedule that wakes its thread, when one does: its badge and next run.
    public var schedule: Schedule?

    /// A schedule as the row shows it: "weekly", "daily 1 PM", "every 2h", and when it runs next.
    public struct Schedule: Codable, Hashable, Sendable {
        public var label: String
        /// Milliseconds; nil when Studio doesn't know it yet.
        public var nextRunAt: Double?

        public init(label: String, nextRunAt: Double?) {
            self.label = label
            self.nextRunAt = nextRunAt
        }

        public var nextRun: Date? { nextRunAt.map { Date(timeIntervalSince1970: $0 / 1000) } }

        /// "Next run today 1:00 PM", "Next run tomorrow 9:00 AM", "Next run Thu 9:00 AM", "Next run Dec 12, 9:00 AM".
        public func nextRunText(now: Date = Date(), calendar: Calendar = .current) -> String {
            guard let at = nextRun else { return "Next run not known yet" }
            let time = at.formatted(date: .omitted, time: .shortened)
            let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: at)).day ?? 0
            let day = days <= 0 ? "today" : days == 1 ? "tomorrow" : days < 7 ? at.formatted(.dateTime.weekday(.abbreviated)) : at.formatted(.dateTime.month(.abbreviated).day()) + ","
            return "Next run \(day) \(time)"
        }
    }

    init?(_ wire: Studio.BotThreadsViewOutputWorkersItem) {
        guard let threadId = wire.threadId, !threadId.isEmpty else { return nil }
        self.threadId = threadId
        title = wire.title ?? ""
        status = Status(wire.status)
        unread = wire.unread
        ownerConversationId = wire.ownerConversationId
        ownerTitle = wire.ownerTitle
        projectId = wire.projectId
        updatedAt = wire.updatedAt ?? 0
        tag = wire.tag
        branch = wire.branch
        mirrored = wire.mirrored ?? false
        sameTitle = max(1, wire.sameTitle ?? 1)
        providerId = wire.providerId
        modelName = wire.modelName
        spawnedBy = wire.spawnedBy
        nestUnder = wire.nestUnder
        schedule = wire.schedule.flatMap { wire in wire.label.map { Schedule(label: $0, nextRunAt: wire.nextRunAt) } }
    }

    /// Running or waiting on the user.
    public var working: Bool { status == .running || status == .needsYou }

    /// Done: not working and no next run (Studio's `src/worker-order.ts`). A scheduled worker between runs isn't.
    public var isDone: Bool { !working && schedule?.nextRunAt == nil }

    /// Needs you, then running, then the most recent activity first; a next run never reorders.
    public static func listOrder(_ a: BotWorker, _ b: BotWorker) -> Bool {
        func rank(_ status: Status) -> Int { status == .needsYou ? 0 : status == .running ? 1 : 2 }
        if rank(a.status) != rank(b.status) { return rank(a.status) < rank(b.status) }
        return a.updatedAt > b.updatedAt
    }

    /// The conversation row it belongs under: Studio's `nestUnder`, else its owner (an older Studio).
    public var home: String? { nestUnder ?? ownerConversationId }

    public var updated: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
}

public struct BotThreadsView: Codable, Hashable, Sendable {
    public var botId: String?
    public var conversations: [BotConversation]
    public var workers: [BotWorker]
    public var hiddenWorkers: Int
    public var hiddenToday: Int
    public var olderConversations: Int

    public init(_ wire: Studio.BotThreadsViewOutput) {
        botId = wire.botId
        conversations = (wire.conversations ?? []).compactMap(BotConversation.init)
        workers = (wire.workers ?? []).compactMap(BotWorker.init)
        hiddenWorkers = Int(wire.hiddenWorkers ?? 0)
        hiddenToday = Int(wire.hiddenToday ?? 0)
        olderConversations = Int(wire.olderConversations ?? 0)
    }

    public var main: BotConversation? { conversations.first(where: \.isMain) }

    public var topLevel: [BotConversation] {
        let listed = Set(conversations.map(\.threadId))
        return conversations.filter { conversation in
            guard let parent = conversation.forkedFrom?.threadId else { return true }
            return !listed.contains(parent) || parent == conversation.threadId
        }
    }

    public func threads(of conversationId: String) -> [BotConversation] {
        conversations.filter { $0.forkedFrom?.threadId == conversationId && $0.threadId != conversationId }
    }

    /// The workers under a conversation's row, a fork made at a message's included (Studio's `nestUnder`).
    public func workers(of conversationId: String) -> [BotWorker] {
        workers.filter { $0.home == conversationId }
    }
}

public enum BotSpacesSupport: String, Codable, Sendable {
    case unknown, available, unavailable

    static func key(_ serverURL: URL) -> String { ServerScope.key("botSpacesSupport", serverURL: serverURL) }

    public static func stored(serverURL: URL = ServerScope.selectedURL) -> BotSpacesSupport {
        AppGroup.defaults.string(forKey: key(serverURL)).flatMap(BotSpacesSupport.init(rawValue:)) ?? .unknown
    }

    static func errorKey(_ serverURL: URL) -> String { ServerScope.key("botSpacesErrorAnswer", serverURL: serverURL) }

    public static func answeredWithError(serverURL: URL) -> Bool {
        AppGroup.defaults.bool(forKey: errorKey(serverURL))
    }

    public static func rememberErrorAnswer(_ value: Bool, serverURL: URL) {
        if value {
            AppGroup.defaults.set(true, forKey: errorKey(serverURL))
        } else {
            AppGroup.defaults.removeObject(forKey: errorKey(serverURL))
        }
    }

    public static func store(_ value: BotSpacesSupport, serverURL: URL) {
        if value == .unknown {
            AppGroup.defaults.removeObject(forKey: key(serverURL))
        } else {
            AppGroup.defaults.set(value.rawValue, forKey: key(serverURL))
        }
    }
}

public enum BotSpacesCache {
    static let spacesKey = "bot-spaces"
    static func viewKey(_ botId: String) -> String { "bot-threads-view-\(botId)" }
    private static let queue = DispatchQueue(label: "nyc.plee.bbgo.bot-spaces-cache", qos: .utility)

    public static func loadSpaces(serverURL: URL) -> BotSpaces? {
        queue.sync { DiskCache.load(BotSpaces.self, key: spacesKey, serverURL: serverURL) }
    }

    public static func saveSpaces(_ spaces: BotSpaces, serverURL: URL) {
        queue.async { DiskCache.save(spaces, as: spacesKey, serverURL: serverURL) }
    }

    public static func loadView(_ botId: String, serverURL: URL) -> BotThreadsView? {
        queue.sync { DiskCache.load(BotThreadsView.self, key: viewKey(botId), serverURL: serverURL) }
    }

    public static func saveView(_ view: BotThreadsView, botId: String, serverURL: URL) {
        let key = viewKey(botId)
        queue.async { DiskCache.save(view, as: key, serverURL: serverURL) }
    }

    public static func removeView(_ botId: String, serverURL: URL) {
        let key = viewKey(botId)
        queue.async { DiskCache.remove(key, serverURL: serverURL) }
    }

    public static func clear(botIds: [String], serverURL: URL) {
        let keys = botIds.map(viewKey)
        queue.async {
            DiskCache.remove(spacesKey, serverURL: serverURL)
            for key in keys { DiskCache.remove(key, serverURL: serverURL) }
        }
    }

    /// Waits for any queued writes to finish (for tests).
    public static func flush() { queue.sync {} }
}

extension BBClient {
    public func botSpaces() async throws -> BotSpaces {
        let output: Studio.BotSpacesOutput = try await rpc("studio", Studio.Method.bot_spaces, .object([:]))
        return BotSpaces(output)
    }

    public func botThreadsView(botId: String?) async throws -> BotThreadsView {
        let output: Studio.BotThreadsViewOutput = try await rpc("studio", Studio.Method.bot_threads_view, Self.scoped(botId))
        return BotThreadsView(output)
    }

    /// Persists a custom sidebar order for Bots (`bot_reorder`).
    public func reorderBots(_ botIds: [String]) async throws {
        let output: BotReorderResponse = try await rpc(
            "studio",
            "bot_reorder",
            .object(["botIds": .array(botIds.map(JSONValue.string))])
        )
        guard output.ok else {
            throw BBError(status: 0, message: "Server did not confirm Bot reorder.")
        }
    }

    /// Archives a non-primary Bot (`bot_archive`): stops it and hides it from active
    /// surfaces while keeping all its data so it can be restored anytime.
    @discardableResult
    public func archiveBot(botId: String) async throws -> BotInfo? {
        let output: BotWire = try await rpc(
            "studio",
            Studio.Method.bot_archive,
            ["botId": .string(botId)]
        )
        return output.info
    }

    /// Restores an archived Bot (`bot_unarchive`) back into active surfaces (kept stopped until resumed).
    @discardableResult
    public func unarchiveBot(botId: String) async throws -> BotInfo? {
        let output: BotWire = try await rpc(
            "studio",
            Studio.Method.bot_unarchive,
            ["botId": .string(botId)]
        )
        return output.info
    }

    /// Permanently removes a non-primary Bot (`bot_remove`): stops it, archives its
    /// conversations in BB, and keeps Library items.
    @discardableResult
    public func removeBot(botId: String) async throws -> BotRemoveResult {
        let output: Studio.BotRemoveOutput = try await rpc(
            "studio",
            Studio.Method.bot_remove,
            ["botId": .string(botId)]
        )
        let result = BotRemoveResult(output)
        guard result.deleted else {
            throw BBError(status: 0, message: "Server did not confirm Bot removal.")
        }
        return result
    }

    /// Lists unencumbered threads (no Bot assigned), newest first, with parentThreadId for nesting.
    public func unassignedThreads(limit: Int? = nil) async throws -> UnassignedThreadsPage {
        var params: [String: JSONValue] = [:]
        if let limit { params["limit"] = .number(Double(limit)) }
        return try await rpc("studio", Studio.Method.threads_unassigned, .object(params))
    }

    /// Moves a thread to a Bot, or detaches it back to Threads when `botId` is nil.
    public func assignThreadBot(threadId: String, botId: String?) async throws {
        try await rpcVoid(
            "studio",
            Studio.Method.thread_assign_bot,
            .object([
                "threadId": .string(threadId),
                "botId": botId.map(JSONValue.string) ?? .null
            ])
        )
    }

    /// Nests a thread under another thread, or promotes it to top-level when `parentThreadId` is nil.
    public func reparentThread(threadId: String, parentThreadId: String?) async throws {
        try await rpcVoid(
            "studio",
            Studio.Method.thread_reparent,
            .object([
                "threadId": .string(threadId),
                "parentThreadId": parentThreadId.map(JSONValue.string) ?? .null
            ])
        )
    }
}

public struct UnassignedThread: Codable, Identifiable, Hashable, Sendable {
    public let threadId: String
    public let title: String
    public let status: String
    public let running: Bool
    public let updatedAt: Double
    public let createdAt: Double
    public let parentThreadId: String?
    public let projectId: String?
    public let hostId: String?
    public let hostName: String?
    public let repoName: String?
    public let branch: String?
    public let providerId: String?
    public let model: String?

    public var id: String { threadId }
}

public struct UnassignedThreadsPage: Codable, Sendable {
    public let threads: [UnassignedThread]
    public let multiHost: Bool?
}

extension Studio.BotThreadsChangedEvent {
    public init?(signal event: RealtimeEvent) {
        guard case .pluginSignal("studio", Studio.Channel.bot_threads_changed, let payload) = event,
            let botId = payload["botId"]?.stringValue, !botId.isEmpty
        else { return nil }
        let changes: [Studio.BotThreadsChangedEventChangesItem]? = payload["changes"]?.arrayValue?.compactMap { item in
            guard let raw = item.stringValue else { return nil }
            switch raw {
            case "conversations": return .conversations
            case "workers": return .workers
            case "needs-you": return .needs_you
            case "presence": return .presence
            default: return .unknown(raw)
            }
        }
        self.init(botId: botId, changes: changes)
    }
}

extension BotSpace {
    /// Main's thread: from the Bot's threads view when it's this Bot's, else the Bot's own record.
    public func mainThreadId(in view: BotThreadsView?) -> String? {
        if let view, view.botId == nil || view.botId == id, let main = view.main { return main.threadId }
        return mainThreadId
    }
}
