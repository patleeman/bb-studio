import Foundation

// Shapes mirror BB's public API (`/api/v1`) and the Talk plugin
// RPC contracts. Only the fields the app reads are decoded.

public struct ThreadEntry: Codable, Identifiable, Hashable, Sendable {
    public struct Runtime: Codable, Hashable, Sendable {
        public var displayStatus: String?
    }

    public var id: String
    public var projectId: String
    public var providerId: String?
    public var title: String?
    public var titleFallback: String?
    public var status: String
    public var parentThreadId: String?
    /// The thread this one was spawned from, and the one that owns its lifecycle.
    public var sourceThreadId: String?
    public var lifecycleOwnerThreadId: String?
    public var originPluginId: String? = nil
    public var visibility: String?
    public var archivedAt: Double?
    public var pinnedAt: Double?
    public var lastReadAt: Double?
    public var latestAttentionAt: Double?
    public var createdAt: Double
    public var updatedAt: Double
    public var hasPendingInteraction: Bool?
    public var queuedWork: String?
    public var sectionId: String?
    public var pinSortKey: String?
    public var environmentBranchName: String?
    public var environmentPath: String?
    public var environmentId: String?
    public var queuedMessageCount: Int?
    public var runtime: Runtime?

    public init(
        id: String,
        projectId: String,
        providerId: String? = nil,
        title: String? = nil,
        titleFallback: String? = nil,
        status: String,
        parentThreadId: String? = nil,
        sourceThreadId: String? = nil,
        lifecycleOwnerThreadId: String? = nil,
        visibility: String? = nil,
        archivedAt: Double? = nil,
        pinnedAt: Double? = nil,
        lastReadAt: Double? = nil,
        latestAttentionAt: Double? = nil,
        createdAt: Double,
        updatedAt: Double,
        hasPendingInteraction: Bool? = nil,
        queuedWork: String? = nil,
        sectionId: String? = nil,
        pinSortKey: String? = nil,
        environmentBranchName: String? = nil,
        environmentPath: String? = nil,
        environmentId: String? = nil,
        queuedMessageCount: Int? = nil,
        runtime: Runtime? = nil
    ) {
        self.id = id
        self.projectId = projectId
        self.providerId = providerId
        self.title = title
        self.titleFallback = titleFallback
        self.status = status
        self.parentThreadId = parentThreadId
        self.sourceThreadId = sourceThreadId
        self.lifecycleOwnerThreadId = lifecycleOwnerThreadId
        self.visibility = visibility
        self.archivedAt = archivedAt
        self.pinnedAt = pinnedAt
        self.lastReadAt = lastReadAt
        self.latestAttentionAt = latestAttentionAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.hasPendingInteraction = hasPendingInteraction
        self.queuedWork = queuedWork
        self.sectionId = sectionId
        self.pinSortKey = pinSortKey
        self.environmentBranchName = environmentBranchName
        self.environmentPath = environmentPath
        self.environmentId = environmentId
        self.queuedMessageCount = queuedMessageCount
        self.runtime = runtime
    }

    public var displayTitle: String {
        if let title, !title.isEmpty { return title }
        if let titleFallback, !titleFallback.isEmpty { return titleFallback }
        return "Thread \(id.prefix(8))"
    }

    public var isUnread: Bool {
        guard let latestAttentionAt else { return false }
        return (lastReadAt ?? 0) < latestAttentionAt
    }

    public var isRunning: Bool {
        // Pending with nothing set up and a message queued: it's waiting on a scheduled first send.
        if status == "pending", environmentId == nil, (queuedMessageCount ?? 0) > 0 { return false }
        return ["pending", "starting", "active", "stopping"].contains(status)
    }
    public var needsAttention: Bool { hasPendingInteraction == true || status == "error" }

    public var projectName: String? {
        environmentPath.map { URL(fileURLWithPath: $0).lastPathComponent }
    }
}

public struct TimelineRow: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var kind: String
    public var role: String?
    public var text: String?
    public var title: String?
    public var detail: String?
    public var systemKind: String?
    /// A `system` row's operation: `deprecation`, `warning`, `thread-interrupted`, `reasoning`, …
    public var operationKind: String?
    public var workKind: String?
    public var command: String?
    public var query: String?
    public var url: String?
    public var status: String?
    public var createdAt: Double?
    public var startedAt: Double?
    public var completedAt: Double?
    public var toolName: String?
    public var path: String?
    public var output: String?
    public var attachments: Attachments?
    public var presentation: Presentation?
    public var change: FileChange?
    /// A `turn` row's identity, step count, range, and optional hydrated child rows.
    public var turnId: String?
    public var summaryCount: Int?
    public var sourceSeqStart: Double?
    public var children: [TimelineRow]?
    /// The last event of the turn this row came from.
    public var sourceSeqEnd: Double?
    /// The message's own event sequence (a hand-off's divider sits above the one it names).
    public var messageSeq: Double?
    /// Who sent a user message: "user", or "system"/"agent" for BB's own messages.
    public var initiator: String?
    public var senderThreadId: String?
    /// BB's own messages: `child-completed`, `child-failed`, … and what they are about.
    public var systemMessageKind: String?
    public var systemMessageSubject: SystemMessageSubject?

    public init(
        id: String,
        kind: String,
        role: String? = nil,
        text: String? = nil,
        title: String? = nil,
        detail: String? = nil,
        systemKind: String? = nil,
        operationKind: String? = nil,
        workKind: String? = nil,
        command: String? = nil,
        query: String? = nil,
        url: String? = nil,
        status: String? = nil,
        createdAt: Double? = nil,
        startedAt: Double? = nil,
        completedAt: Double? = nil,
        toolName: String? = nil,
        path: String? = nil,
        output: String? = nil,
        attachments: Attachments? = nil,
        presentation: Presentation? = nil,
        change: FileChange? = nil,
        turnId: String? = nil,
        summaryCount: Int? = nil,
        sourceSeqStart: Double? = nil,
        children: [TimelineRow]? = nil,
        sourceSeqEnd: Double? = nil,
        messageSeq: Double? = nil,
        initiator: String? = nil,
        senderThreadId: String? = nil,
        systemMessageKind: String? = nil,
        systemMessageSubject: SystemMessageSubject? = nil
    ) {
        self.id = id
        self.kind = kind
        self.role = role
        self.text = text
        self.title = title
        self.detail = detail
        self.systemKind = systemKind
        self.operationKind = operationKind
        self.workKind = workKind
        self.command = command
        self.query = query
        self.url = url
        self.status = status
        self.createdAt = createdAt
        self.startedAt = startedAt
        self.completedAt = completedAt
        self.toolName = toolName
        self.path = path
        self.output = output
        self.attachments = attachments
        self.presentation = presentation
        self.change = change
        self.turnId = turnId
        self.summaryCount = summaryCount
        self.sourceSeqStart = sourceSeqStart
        self.children = children
        self.sourceSeqEnd = sourceSeqEnd
        self.messageSeq = messageSeq
        self.initiator = initiator
        self.senderThreadId = senderThreadId
        self.systemMessageKind = systemMessageKind
        self.systemMessageSubject = systemMessageSubject
    }

    public struct SystemMessageSubject: Codable, Hashable, Sendable {
        public struct Outcome: Codable, Hashable, Sendable { public var threadId: String?; public var status: String? }
        public var kind: String?
        public var threadId: String?
        public var threadName: String?
        public var count: Int?
        public var outcomes: [Outcome]?
    }

    /// An edited file: `diff` is unified-diff hunks, sometimes with `---`/`+++` headers.
    public struct FileChange: Codable, Hashable, Sendable {
        public struct Stats: Codable, Hashable, Sendable {
            public var added: Int
            public var removed: Int

            public init(added: Int, removed: Int) {
                self.added = added
                self.removed = removed
            }
        }

        public var path: String?
        /// `add`, `update`, `delete` or `move`.
        public var kind: String?
        public var movePath: String?
        public var diff: String?
        public var diffStats: Stats?
    }

    public struct Attachments: Codable, Hashable, Sendable {
        public var imageUrls: [String]?
        public var localImagePaths: [String]?
        public var localFilePaths: [String]?
    }

    public struct Presentation: Codable, Hashable, Sendable {
        public struct Label: Codable, Hashable, Sendable {
            public var pending: String?
            public var completed: String?
        }

        public var label: Label?
        public var title: String?
    }

    public var isConversation: Bool { kind == "conversation" }
    public var hasAttachments: Bool {
        guard let attachments else { return false }
        return !(attachments.imageUrls ?? []).isEmpty || !(attachments.localImagePaths ?? []).isEmpty
            || !(attachments.localFilePaths ?? []).isEmpty
    }
    public var isUser: Bool { role == "user" }
    /// A provider's deprecation notice (Codex sends one when BB forks a thread):
    /// plumbing for BB's maintainers, nothing a reader can act on. Errors and
    /// other warnings aren't this.
    public var isDeprecationNotice: Bool { kind == "system" && systemKind == "operation" && operationKind == "deprecation" }
}

public struct TimelineCursor: Codable, Hashable, Sendable {
    public var anchorSeq: Int
    public var anchorId: String
}

public struct TimelinePage: Codable, Sendable {
    public static let codexGoalExtensionKind = "provider-codex/goal"

    public struct PageInfo: Codable, Sendable {
        public var hasOlderRows: Bool?
        public var olderCursor: TimelineCursor?

        public init(hasOlderRows: Bool? = nil, olderCursor: TimelineCursor? = nil) {
            self.hasOlderRows = hasOlderRows
            self.olderCursor = olderCursor
        }

        /// Newer bb servers omit `hasOlderRows` and signal older history via a non-nil `olderCursor`.
        public var hasOlder: Bool {
            hasOlderRows ?? (olderCursor != nil)
        }
    }

    /// An entry in `delta.rowOrder`: either a row id string (for an upserted row)
    /// or a `[startIndex, count]` run-length slice referencing the previous window's rows.
    public enum RowOrderEntry: Codable, Hashable, Sendable {
        case id(String)
        case run(start: Int, count: Int)

        public init(from decoder: Decoder) throws {
            let single = try decoder.singleValueContainer()
            if let id = try? single.decode(String.self) {
                self = .id(id)
                return
            }
            let tuple = try single.decode([Int].self)
            guard tuple.count == 2 else {
                throw DecodingError.dataCorruptedError(
                    in: single,
                    debugDescription: "Expected [start, count] run-length tuple in rowOrder, got \(tuple.count) elements"
                )
            }
            self = .run(start: tuple[0], count: tuple[1])
        }

        public func encode(to encoder: Encoder) throws {
            var single = encoder.singleValueContainer()
            switch self {
            case .id(let id):
                try single.encode(id)
            case .run(let start, let count):
                try single.encode([start, count])
            }
        }
    }

    /// A JSON path segment inside `delta.patchRows[].ops[]`: object key or array index.
    public enum RowPatchPathSegment: Codable, Hashable, Sendable {
        case key(String)
        case index(Int)

        public init(from decoder: Decoder) throws {
            let single = try decoder.singleValueContainer()
            if let key = try? single.decode(String.self) {
                self = .key(key)
            } else {
                self = .index(try single.decode(Int.self))
            }
        }

        public func encode(to encoder: Encoder) throws {
            var single = encoder.singleValueContainer()
            switch self {
            case .key(let key): try single.encode(key)
            case .index(let index): try single.encode(index)
            }
        }
    }

    /// One operation in `delta.patchRows[].ops[]`:
    /// `["append", path, string]`, `["set", path, value]`, or `["delete", path]`.
    public enum RowPatchOperation: Codable, Hashable, Sendable {
        case append(path: [RowPatchPathSegment], value: String)
        case set(path: [RowPatchPathSegment], value: JSONValue)
        case delete(path: [RowPatchPathSegment])

        public init(from decoder: Decoder) throws {
            var container = try decoder.unkeyedContainer()
            let op = try container.decode(String.self)
            let path = try container.decode([RowPatchPathSegment].self)
            switch op {
            case "append":
                let value = try container.decode(String.self)
                self = .append(path: path, value: value)
            case "set":
                let value = try container.decode(JSONValue.self)
                self = .set(path: path, value: value)
            case "delete":
                self = .delete(path: path)
            default:
                throw DecodingError.dataCorruptedError(
                    in: container,
                    debugDescription: "Unknown timeline row patch operation: \(op)"
                )
            }
        }

        public func encode(to encoder: Encoder) throws {
            var container = encoder.unkeyedContainer()
            switch self {
            case .append(let path, let value):
                try container.encode("append")
                try container.encode(path)
                try container.encode(value)
            case .set(let path, let value):
                try container.encode("set")
                try container.encode(path)
                try container.encode(value)
            case .delete(let path):
                try container.encode("delete")
                try container.encode(path)
            }
        }
    }

    public struct RowPatch: Codable, Hashable, Sendable {
        public var id: String
        public var ops: [RowPatchOperation]

        public init(id: String, ops: [RowPatchOperation]) {
            self.id = id
            self.ops = ops
        }
    }

    /// Only the rows and window fields that changed since `afterTag`, when the server still has that snapshot.
    public struct Delta: Codable, Sendable {
        public var afterTag: String?
        public var upsertRows: [TimelineRow]
        public var patchRows: [RowPatch]?
        public var rowOrder: [RowOrderEntry]?
        public var fields: [String: JSONValue]?

        public init(
            afterTag: String? = nil,
            upsertRows: [TimelineRow] = [],
            patchRows: [RowPatch]? = nil,
            rowOrder: [RowOrderEntry]? = nil,
            fields: [String: JSONValue]? = nil
        ) {
            self.afterTag = afterTag
            self.upsertRows = upsertRows
            self.patchRows = patchRows
            self.rowOrder = rowOrder
            self.fields = fields
        }
    }

    public var rows: [TimelineRow]
    public var maxSeq: Int?
    public var tag: String?
    public var timelinePage: PageInfo?
    public var delta: Delta?
    public var activeThinking: Thinking?
    public var pendingTodos: Todos?
    public var extensionStates: [String: JSONValue]?
    public var activePromptMode: PromptMode?
    public var activeBackgroundCommands: [BackgroundWork]?
    public var activeWorkflows: [BackgroundWork]?
    public var modelFallback: ModelFallback?
    public var contextWindowUsage: ContextUsage?

    /// Durable goal extracted from `extensionStates["provider-codex/goal"]`.
    public var goal: Goal? {
        extensionStates?[Self.codexGoalExtensionKind]?.decoded(as: Goal.self)
    }

    private enum CodingKeys: String, CodingKey {
        case rows, maxSeq, tag, timelinePage, delta, activeThinking, pendingTodos, extensionStates,
             activePromptMode, activeBackgroundCommands, activeWorkflows, modelFallback, contextWindowUsage
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        // `threadTimelineDeltaResponseSchema` omits `rows` and sends changes in `delta`.
        rows = try container.decodeIfPresent([TimelineRow].self, forKey: .rows) ?? []
        maxSeq = try container.decodeIfPresent(Int.self, forKey: .maxSeq)
        tag = try container.decodeIfPresent(String.self, forKey: .tag)
        timelinePage = try container.decodeIfPresent(PageInfo.self, forKey: .timelinePage)
        delta = try container.decodeIfPresent(Delta.self, forKey: .delta)
        activeThinking = try container.decodeIfPresent(Thinking.self, forKey: .activeThinking)
        pendingTodos = try container.decodeIfPresent(Todos.self, forKey: .pendingTodos)
        extensionStates = try container.decodeIfPresent([String: JSONValue].self, forKey: .extensionStates)
        activePromptMode = try container.decodeIfPresent(PromptMode.self, forKey: .activePromptMode)
        activeBackgroundCommands = try container.decodeIfPresent([BackgroundWork].self, forKey: .activeBackgroundCommands)
        activeWorkflows = try container.decodeIfPresent([BackgroundWork].self, forKey: .activeWorkflows)
        modelFallback = try container.decodeIfPresent(ModelFallback.self, forKey: .modelFallback)
        contextWindowUsage = try container.decodeIfPresent(ContextUsage.self, forKey: .contextWindowUsage)
    }
}

// The thread state BB shows in the shelf above the composer. Timeline top-level fields.

public struct Thinking: Codable, Hashable, Sendable {
    public var text: String?

    public init(text: String? = nil) {
        self.text = text
    }
}

public struct Todos: Codable, Hashable, Sendable {
    public struct Item: Codable, Hashable, Identifiable, Sendable {
        public var id: String
        public var text: String
        /// `pending`, `in_progress` or `completed`.
        public var status: String

        public init(id: String, text: String, status: String) {
            self.id = id
            self.text = text
            self.status = status
        }
    }

    public var items: [Item]

    public init(items: [Item]) {
        self.items = items
    }
}

public struct Goal: Codable, Hashable, Sendable {
    public var objective: String
    /// `active`, `paused`, `blocked`, `usageLimited`, `budgetLimited` or `complete`.
    public var status: String
    public var tokenBudget: Double?
    public var tokensUsed: Double?
    public var timeUsedSeconds: Double?

    public init(
        objective: String,
        status: String,
        tokenBudget: Double? = nil,
        tokensUsed: Double? = nil,
        timeUsedSeconds: Double? = nil
    ) {
        self.objective = objective
        self.status = status
        self.tokenBudget = tokenBudget
        self.tokensUsed = tokensUsed
        self.timeUsedSeconds = timeUsedSeconds
    }
}

public struct PromptMode: Codable, Hashable, Sendable {
    public var mode: String
    public var prompt: String?
}

/// A background command, background agent or workflow still running after its turn.
public struct BackgroundWork: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var taskType: String?
    public var workflowName: String?
    public var description: String?
    public var status: String?
    /// When it started (ms).
    public var startedAt: Double?

    public init(id: String, taskType: String? = nil, workflowName: String? = nil, description: String? = nil, status: String? = nil, startedAt: Double? = nil) {
        self.id = id
        self.taskType = taskType
        self.workflowName = workflowName
        self.description = description
        self.status = status
        self.startedAt = startedAt
    }

    /// What it is, for a person: the workflow's name, else what it does.
    public var name: String {
        for text in [workflowName, description] { if let text, !text.isEmpty { return text } }
        return "Background task"
    }
}

public struct ModelFallback: Codable, Hashable, Sendable {
    public var sourceSeq: Double?
    public var originalModel: String
    public var fallbackModel: String
    public var message: String?

    public init(sourceSeq: Double? = nil, originalModel: String, fallbackModel: String, message: String? = nil) {
        self.sourceSeq = sourceSeq
        self.originalModel = originalModel
        self.fallbackModel = fallbackModel
        self.message = message
    }
}

public struct ContextUsage: Codable, Hashable, Sendable {
    public var usedTokens: Double
    public var modelContextWindow: Double?
    public var estimated: Bool?
}

/// A message waiting behind the running turn (`GET /threads/:id/queued-messages`).
public struct QueuedMessage: Decodable, Identifiable, Hashable, Sendable {
    public struct Input: Decodable, Hashable, Sendable {
        public var type: String
        public var text: String?
    }

    /// What the message is waiting for: `thread-busy`, `time`, `host-offline`, …
    public struct WaitingOn: Decodable, Hashable, Sendable {
        public var kind: String
        public var hostName: String?
        public var pluginId: String?
        /// Why a plugin is holding it, e.g. Smart Queue's follow-up decision.
        public var reason: String?
    }

    /// `inline` for a message the user wrote; `retry` for an automatic retry.
    public struct Payload: Decodable, Hashable, Sendable {
        public var kind: String
        public var attempt: Int?
        public var reason: String?
    }

    public var id: String
    public var threadId: String?
    public var content: [Input]
    public var sendAt: Double?
    public var editable: Bool?
    public var waitingOn: WaitingOn?
    public var payload: Payload?
    public var initiator: String?
    public var createdAt: Double?

    public var isRetry: Bool { payload?.kind == "retry" }
    /// Held by the drafts plugin until you send it yourself.
    public var isDraft: Bool { waitingOn?.kind == "plugin" && waitingOn?.pluginId == "drafts" }

    /// Why it hasn't gone yet, in a few words.
    public var status: String {
        let due = sendAt.map { Date(timeIntervalSince1970: $0 / 1000) }
        let when = due.map { $0 < .now ? "overdue since \(Self.time($0).replacingOccurrences(of: "at ", with: ""))" : Self.time($0) }
        if isRetry {
            let reason = payload?.reason ?? "Retry"
            return when.map { "\(reason) · retries \($0)" } ?? reason
        }
        switch waitingOn?.kind {
        case "time": return when.map { "Sends \($0)" } ?? "Scheduled"
        case "plugin" where isDraft: return "Draft · send it when you're ready"
        case "plugin" where waitingOn?.reason?.isEmpty == false: return waitingOn!.reason!
        case "host-offline": return "Waiting for \(waitingOn?.hostName ?? "the host") to come online"
        case "thread-busy", nil: return "Queued"
        case let kind?: return "Waiting · \(kind.replacingOccurrences(of: "-", with: " "))"
        }
    }

    private static func time(_ date: Date) -> String {
        Calendar.current.isDateInToday(date)
            ? "at " + date.formatted(date: .omitted, time: .shortened)
            : date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day().hour().minute())
    }

    public var text: String {
        content.compactMap { $0.type == "text" ? $0.text : nil }.joined(separator: "\n")
    }

    public var attachmentCount: Int { content.filter { $0.type != "text" }.count }
}

public struct SendResult: Decodable, Sendable {
    public var ok: Bool
    public var delivery: String?
}

public struct ThreadSearchResults: Decodable, Sendable {
    public struct Match: Decodable, Hashable, Sendable {
        public var sourceKind: String
        public var text: String
    }

    public struct Hit: Decodable, Identifiable, Hashable, Sendable {
        public var thread: ThreadEntry
        public var matches: [Match]
        public var id: String { thread.id }

        /// The first message match, for a snippet under the title.
        public var snippet: String? {
            matches.first { $0.sourceKind.hasSuffix("_message") }?.text
        }
    }

    public struct Group: Decodable, Sendable {
        public var total: Int
        public var results: [Hit]
    }

    public var active: Group
    public var archived: Group
}

/// What a new thread runs on. Every field is optional: nil means the project default.
public struct ExecutionChoice: Codable, Hashable, Sendable {
    public var providerId: String?
    public var model: String?
    public var reasoningLevel: String?
    public var permissionMode: String?

    public init(providerId: String? = nil, model: String? = nil, reasoningLevel: String? = nil, permissionMode: String? = nil) {
        self.providerId = providerId
        self.model = model
        self.reasoningLevel = reasoningLevel
        self.permissionMode = permissionMode
    }
}

public struct ExecutionOptions: Decodable, Sendable {
    public struct Provider: Decodable, Identifiable, Hashable, Sendable {
        public struct Capabilities: Decodable, Hashable, Sendable {
            public var permissionModes: [String]?
        }

        public var id: String
        public var displayName: String
        public var available: Bool?
        public var capabilities: Capabilities?
    }

    public struct Model: Decodable, Identifiable, Hashable, Sendable {
        public struct Effort: Decodable, Hashable, Sendable {
            public var reasoningEffort: String
        }

        public var id: String
        public var model: String
        public var displayName: String
        public var supportedReasoningEfforts: [Effort]?
        public var defaultReasoningEffort: String?
        public var isDefault: Bool?
    }

    public var providers: [Provider]
    public var models: [Model]
    /// The most any thread may get, set per machine.
    public var permissionCeiling: String?
}

/// A field of a new thread's execution. BB takes the ones a request marks
/// explicit as asked and resolves the rest from the project's defaults
/// (falling back when a stored one is gone), so only what was chosen, by the
/// user or as a Bot's default model, is marked.
public enum ExecutionField: String, CaseIterable, Sendable {
    case providerId, model, reasoningLevel, permissionMode
}

/// BB's reasoning ladder, the only levels Studio's requests take
/// (`kit/reasoning.ts`). Providers name their efforts as they like.
public enum ReasoningLevel {
    public static let ladder = ["none", "low", "medium", "high", "xhigh", "max", "ultra", "ultracode"]

    /// Other names providers use, by the nearest rung (`toReasoningLevel`'s aliases).
    private static let aliases = [
        "off": "none", "minimal": "low", "min": "low", "normal": "medium", "default": "medium",
        "extra-high": "xhigh", "extra_high": "xhigh", "x-high": "xhigh", "maximum": "max",
    ]

    /// `value` on the ladder: as is, by alias, else nil (no rung: the provider's own default).
    public static func onLadder(_ value: String) -> String? {
        let key = value.trimmingCharacters(in: .whitespaces).lowercased()
        return ladder.contains(key) ? key : aliases[key]
    }
}

/// How much an agent may do without asking: accept-edits, auto or full.
public enum PermissionMode {
    public static let all = ["accept-edits", "auto", "full"]

    public static func label(_ mode: String) -> String {
        switch mode {
        case "accept-edits": "Accept edits"
        case "auto": "Auto"
        case "full": "Full access"
        default: mode
        }
    }

    /// The provider's modes, up to the ceiling.
    public static func allowed(_ modes: [String], ceiling: String?) -> [String] {
        guard let ceiling, let top = all.firstIndex(of: ceiling) else { return modes }
        return modes.filter { (all.firstIndex(of: $0) ?? 0) <= top }
    }

    /// A mode picked for a thread on this phone, sent with its next message:
    /// BB takes permissions per message, and the thread keeps the last one.
    public static func pending(_ threadId: String, serverURL: URL = ServerScope.selectedURL) -> String? {
        AppGroup.defaults.string(forKey: ServerScope.key("permissionMode.\(threadId)", serverURL: serverURL))
    }

    public static func setPending(_ mode: String?, for threadId: String, serverURL: URL = ServerScope.selectedURL) {
        AppGroup.defaults.set(mode, forKey: ServerScope.key("permissionMode.\(threadId)", serverURL: serverURL))
    }
}

public struct Project: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
}

/// `GET /api/v1/sidebar-bootstrap`: what the web sidebar lists, grouped by project.
public struct SidebarBootstrap: Codable, Sendable {
    public struct Section: Codable, Hashable, Identifiable, Sendable {
        public var id: String
        public var name: String
    }

    public struct ProjectThreads: Codable, Hashable, Identifiable, Sendable {
        public var id: String
        public var name: String
        public var threads: [ThreadEntry]
    }

    public var sections: [Section]
    public var projects: [ProjectThreads]
    public var personalProject: ProjectThreads
}

/// The web sidebar's layout choices (`listPreferences` of BB's Thread List).
public struct SidebarPreferences: Codable, Hashable, Sendable {
    /// `chronological`, `project` or `machine`.
    public var organizationMode: String?
    /// `pinned`, `project:<id>` and `threads`, in the user's order.
    public var sectionOrder: [String]?
    public var collapsedProjects: [String]?

    public init(organizationMode: String? = nil, sectionOrder: [String]? = nil, collapsedProjects: [String]? = nil) {
        self.organizationMode = organizationMode
        self.sectionOrder = sectionOrder
        self.collapsedProjects = collapsedProjects
    }
}

// MARK: Talk

public struct Recording: Decodable, Identifiable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var kind: String
    public var status: String
    public var threadId: String?
    public var createdAt: Double
    public var durationMs: Double
    public var segmentCount: Int
    public var pendingCount: Int
    public var failedCount: Int
    public var preview: String
    public var projectId: String?
    public var updatedAt: Double?
    public var wordCount: Int?
    /// A dictation whose audio expired; only the transcript is left.
    public var audioRemoved: Bool?
}

public struct Segment: Decodable, Identifiable, Hashable, Sendable {
    public var id: String
    public var sessionId: String
    public var status: String
    public var text: String?
    /// Where the segment starts in recorded time: every earlier segment's duration added up.
    public var offsetMs: Double?
    public var durationMs: Double?
    public var mimeType: String?
    public var error: String?
}

public struct RecordingDetail: Decodable, Sendable {
    public var recording: Recording
    public var segments: [Segment]

    /// Same joining rule as Talk's `joinTranscript`: sessions become paragraphs.
    public var transcript: String {
        var out = ""
        var session: String?
        for segment in segments {
            guard let text = segment.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { continue }
            if out.isEmpty { out = text } else { out += (segment.sessionId == session ? " " : "\n\n") + text }
            session = segment.sessionId
        }
        return out
    }
}
