import Foundation

// MARK: Needs you (plugins/packages/bb-studio/src/needs-you/contract.ts)
//
// A conversation that waits on the user carries a mark: its row in
// Conversations shows it, the tab's badge and the app icon count the
// conversations, and one push goes out. Nothing about it is in the feed.

extension BBClient {
    /// How many conversations need the user across all their Bots: the app's
    /// badge. A server from before `needsYou.count` answers `feed.badge`.
    public func needsYouCount() async throws -> Int {
        do {
            let output: Studio.NeedsYouCountOutput = try await rpc("studio", Studio.Method.needsYou_count, .object([:]))
            return output.count ?? 0
        } catch where Self.isMissingRPC(error) {
            return try await feedBadge()
        }
    }

    /// The lock screen's Handled: the conversation's mark clears; its questions stay in the thread.
    /// `askRef` (the push's data) names the area item the push was about: only that one is handled.
    public func needsYouHandled(threadId: String, askRef: String? = nil) async throws {
        var input: [String: JSONValue] = ["threadId": .string(threadId)]
        if let askRef, !askRef.isEmpty { input["askRef"] = .string(askRef) }
        let _: Studio.NeedsYouHandledOutput = try await rpc("studio", Studio.Method.needsYou_handled, .object(input))
    }

    /// Clears a conversation's "Needs you" mark (`needsYou.handled` with `{ threadId }`).
    public func clearNeedsYou(threadId: String) async throws {
        try await needsYouHandled(threadId: threadId)
    }

    /// The lock screen's Snooze: the push about the conversation comes again at `until` if it still needs the user.
    public func needsYouSnooze(threadId: String, until: Date) async throws {
        let _: Studio.NeedsYouSnoozeOutput = try await rpc("studio", Studio.Method.needsYou_snooze,
                                                           ["threadId": .string(threadId), "until": .number((until.timeIntervalSince1970 * 1000).rounded())])
    }
}
