import Foundation

// MARK: The Studio feed (plugins/packages/bb-studio/src/feed/contract.ts)

extension Studio.FeedItem {
    /// The kind's payload in its generated shape (`Studio.FeedEmailPayload`…);
    /// nil when it doesn't decode. The renderers check the fields they need.
    public func payload<T: Decodable>(as type: T.Type) -> T? {
        guard let payload else { return nil }
        return Self.decode(type, from: .object(payload))
    }

    /// One edit the user made (field path → value), kept across devices.
    public func edit(_ key: String) -> StudioJSONValue? { edits?[key] }

    /// A string edit, if there is one.
    public func editText(_ key: String) -> String? {
        if case .string(let text)? = edits?[key] { return text }
        return nil
    }

    /// What the card shows chosen before the user touches it, so it is what the
    /// primary action sends: a decision's recommended option. Saved and typed
    /// edits go on top (the plugin's `defaultEdits`).
    public var defaultEdits: [String: StudioJSONValue] {
        guard kind == .decision, let recommended = payload?["recommended"]?.stringValue, !recommended.isEmpty else { return [:] }
        return ["choice": .string(recommended)]
    }

    /// Why the primary action can't go yet with these edits (defaults included),
    /// or nil: a decision needs a choice, and "Something else" its words (the plugin's `primaryBlocked`).
    public func primaryBlocked(_ edits: [String: JSONValue]) -> String? {
        guard kind == .decision else { return nil }
        guard case .string(let choice)? = edits["choice"], !choice.isEmpty else { return "Pick an option first." }
        if choice == "other" {
            guard case .string(let note)? = edits["note"], !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return "Write your answer first."
            }
        }
        return nil
    }

    /// Decodes a JSON value as a generated type (whole-number doubles as Ints).
    public static func decode<T: Decodable>(_ type: T.Type, from value: StudioJSONValue) -> T? {
        guard let data = try? JSONEncoder().encode(value) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }
}

extension StudioJSONValue {
    public var stringValue: String? {
        if case .string(let text) = self { return text }
        return nil
    }

    public var objectValue: [String: StudioJSONValue]? {
        if case .object(let fields) = self { return fields }
        return nil
    }

    public var arrayValue: [StudioJSONValue]? {
        if case .array(let items) = self { return items }
        return nil
    }

    public static func from(_ value: JSONValue) -> StudioJSONValue {
        switch value {
        case .null: .null
        case .bool(let bool): .bool(bool)
        case .number(let number): .number(number)
        case .string(let text): .string(text)
        case .array(let items): .array(items.map(from))
        case .object(let fields): .object(fields.mapValues(from))
        }
    }

    public var json: JSONValue {
        switch self {
        case .null: .null
        case .bool(let bool): .bool(bool)
        case .number(let number): .number(number)
        case .string(let text): .string(text)
        case .array(let items): .array(items.map(\.json))
        case .object(let fields): .object(fields.mapValues(\.json))
        }
    }
}

/// The feed's client RPCs (`feed.*` on the Studio plugin).
extension BBClient {
    public func feedOverview(botId: String?) async throws -> Studio.FeedOverviewOutput {
        try await rpc("studio", Studio.Method.feed_overview, botId.map { ["botId": .string($0)] } ?? .object([:]))
    }

    public func feedItem(_ id: String) async throws -> Studio.FeedItem? {
        let output: Studio.FeedItemGetOutput = try await rpc("studio", Studio.Method.feed_item_get, ["id": .string(id)])
        return output.item
    }

    /// Runs one of the item's actions, with the edits and what the action asked for (`input`).
    public func feedAct(_ id: String, action: String, edits: [String: JSONValue], input: FeedActionInput? = nil) async throws -> Studio.FeedItem? {
        var body: [String: JSONValue] = ["id": .string(id), "actionId": .string(action)]
        if !edits.isEmpty { body["edits"] = .object(edits) }
        if let input { body["input"] = input.json }
        return try await feedItemCall(Studio.Method.feed_act, .object(body))
    }

    /// Forward's recipients as the user types: the people the card's publisher finds (Fastmail contacts, through Signals).
    public func feedRecipientsSearch(_ id: String, action: String, query: String) async throws -> FeedRecipientLookup {
        let output: Studio.FeedRecipientsSearchOutput = try await rpc("studio", Studio.Method.feed_recipients_search, [
            "id": .string(id), "actionId": .string(action), "query": .string(String(query.prefix(FeedRecipientLookup.queryMax))),
        ])
        return FeedRecipientLookup(output)
    }

    public func feedEdit(_ id: String, edits: [String: JSONValue]) async throws -> Studio.FeedItem? {
        try await feedItemCall(Studio.Method.feed_edit, ["id": .string(id), "edits": .object(edits)])
    }

    public func feedSnooze(_ id: String, until: Date) async throws -> Studio.FeedItem? {
        try await feedItemCall(Studio.Method.feed_snooze, ["id": .string(id), "until": .number((until.timeIntervalSince1970 * 1000).rounded())])
    }

    public func feedDone(_ id: String) async throws -> Studio.FeedItem? {
        try await feedItemCall(Studio.Method.feed_done, ["id": .string(id)])
    }

    public func feedDismiss(_ id: String) async throws -> Studio.FeedItem? {
        try await feedItemCall(Studio.Method.feed_dismiss, ["id": .string(id)])
    }

    public func feedReopen(_ id: String) async throws -> Studio.FeedItem? {
        try await feedItemCall(Studio.Method.feed_reopen, ["id": .string(id)])
    }

    /// 👍 or 👎 (nil clears it); a 👎 may say what was off.
    public func feedFeedback(_ id: String, up: Bool?, reason: String? = nil, note: String? = nil) async throws -> Studio.FeedFeedbackOutput {
        var input: [String: JSONValue] = ["id": .string(id), "value": up.map { .string($0 ? "up" : "down") } ?? .null]
        if let reason { input["reason"] = .string(reason) }
        if let note, !note.isEmpty { input["note"] = .string(note) }
        return try await rpc("studio", Studio.Method.feed_feedback, .object(input))
    }

    // MARK: Home (one list: Now & next, the Inbox, Handled for you)

    /// Home's list for the user's day in `timeZone`.
    public func feedHome(botId: String?, timeZone: String = TimeZone.current.identifier) async throws -> Studio.FeedHomeOutput {
        var input: [String: JSONValue] = ["timeZone": .string(timeZone)]
        if let botId { input["botId"] = .string(botId) }
        return try await rpc("studio", Studio.Method.feed_home, .object(input))
    }

    /// How many items need the user across all their Bots: the app's badge.
    public func feedBadge() async throws -> Int {
        let output: Studio.FeedBadgeOutput = try await rpc("studio", Studio.Method.feed_badge, .object([:]))
        return output.count ?? 0
    }

    /// Marks an item read (open long enough to be read).
    public func feedRead(_ id: String) async throws -> Studio.FeedItem? {
        try await feedItemCall(Studio.Method.feed_read, ["id": .string(id)])
    }

    /// Undoes a Handled row: its publisher hears it first.
    public func feedHandledUndo(_ id: String) async throws {
        let _: Studio.FeedHandledUndoOutput = try await rpc("studio", Studio.Method.feed_handled_undo, ["id": .string(id)])
    }

    /// Hides today's Handled rows; the ids bring them back (`feedHandledRestore`).
    public func feedHandledClear(botId: String?, timeZone: String = TimeZone.current.identifier) async throws -> [String] {
        var input: [String: JSONValue] = ["timeZone": .string(timeZone)]
        if let botId { input["botId"] = .string(botId) }
        let output: Studio.FeedHandledClearOutput = try await rpc("studio", Studio.Method.feed_handled_clear, .object(input))
        return output.ids ?? []
    }

    public func feedHandledRestore(botId: String?, ids: [String]) async throws {
        var input: [String: JSONValue] = ["ids": .array(ids.map { .string($0) })]
        if let botId { input["botId"] = .string(botId) }
        let _: Studio.FeedHandledRestoreOutput = try await rpc("studio", Studio.Method.feed_handled_restore, .object(input))
    }

    // MARK: Ask about this

    /// Who Ask goes to by default for an item, and the conversations it may go to instead.
    public func feedAskThreads(_ id: String) async throws -> Studio.FeedAskThreadsOutput {
        try await rpc("studio", Studio.Method.feed_ask_threads, ["id": .string(id)])
    }

    /// Asks about an item: to `threadId`, "new" for a new conversation, or nil for the default.
    public func feedAsk(_ id: String, question: String, threadId: String?) async throws -> Studio.FeedAskOutput {
        var input: [String: JSONValue] = ["id": .string(id), "question": .string(question)]
        if let threadId { input["threadId"] = .string(threadId) }
        return try await rpc("studio", Studio.Method.feed_ask, .object(input))
    }

    /// The answer so far, and whether its turn is over.
    public func feedAskReply(threadId: String, askId: String) async throws -> Studio.FeedAskReplyOutput {
        try await rpc("studio", Studio.Method.feed_ask_reply, ["threadId": .string(threadId), "askId": .string(askId)])
    }

    private func feedItemCall(_ method: String, _ input: JSONValue) async throws -> Studio.FeedItem? {
        struct Output: Decodable { var item: Studio.FeedItem? }
        let output: Output = try await rpc("studio", method, input)
        return output.item
    }
}

extension JSONValue {
    public var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }
}
