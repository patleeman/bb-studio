import Foundation

/// A grouped persistent emoji reaction badge on a thread message (Dots-style tapbacks).
/// Matches Studio's `reactions.list` / `reactions.toggle` contract.
public struct MessageReactionBadge: Codable, Hashable, Sendable, Identifiable {
    public var emoji: String
    public var count: Int
    public var actors: [String]
    public var userReacted: Bool

    public var id: String { emoji }

    public init(emoji: String, count: Int, actors: [String], userReacted: Bool) {
        self.emoji = emoji
        self.count = count
        self.actors = actors
        self.userReacted = userReacted
    }
}

/// Constants and pure helpers for persistent message reactions.
public enum MessageReactions {
    /// Realtime channel where Studio publishes `{ threadId, messageId }` on reaction changes.
    public static let channel = "message-reactions"

    /// Default quick emoji set, matching Desktop (`badges-ui.tsx`).
    public static let quickEmojis: [String] = ["🩷", "👍", "👎", "‼️", "😂", "✅"]

    /// Actor id representing the human user in `actors`.
    public static let userActor = "user"

    /// Pure optimistic toggle of the user's reaction on a message's badge list.
    public static func applyOptimisticToggle(
        to current: [MessageReactionBadge],
        emoji rawEmoji: String
    ) -> [MessageReactionBadge] {
        let emoji = rawEmoji.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !emoji.isEmpty else { return current }

        guard let index = current.firstIndex(where: { $0.emoji == emoji }) else {
            return current + [
                MessageReactionBadge(
                    emoji: emoji,
                    count: 1,
                    actors: [userActor],
                    userReacted: true
                ),
            ]
        }

        var next = current
        let existing = next[index]
        if existing.userReacted {
            let actors = existing.actors.filter { $0 != userActor }
            if actors.isEmpty {
                next.remove(at: index)
            } else {
                next[index] = MessageReactionBadge(
                    emoji: existing.emoji,
                    count: actors.count,
                    actors: actors,
                    userReacted: false
                )
            }
        } else {
            let actors = existing.actors.contains(userActor)
                ? existing.actors
                : existing.actors + [userActor]
            next[index] = MessageReactionBadge(
                emoji: existing.emoji,
                count: actors.count,
                actors: actors,
                userReacted: true
            )
        }
        return next
    }
}

/// Decoded payload of `reactions.list`.
public struct MessageReactionsListResponse: Decodable, Sendable, Equatable {
    public var reactions: [String: [MessageReactionBadge]]

    public init(reactions: [String: [MessageReactionBadge]]) {
        self.reactions = reactions
    }
}

/// Decoded payload of `reactions.toggle`.
public struct MessageReactionsToggleResponse: Decodable, Sendable, Equatable {
    public var messageId: String
    public var added: Bool?
    public var reactions: [MessageReactionBadge]

    public init(messageId: String, added: Bool? = nil, reactions: [MessageReactionBadge]) {
        self.messageId = messageId
        self.added = added
        self.reactions = reactions
    }
}

extension BBClient {
    /// Grouped persistent reactions for every reacted message in `threadId`, keyed by message id.
    public func messageReactions(threadId: String) async throws -> [String: [MessageReactionBadge]] {
        let response: MessageReactionsListResponse = try await rpc(
            "studio",
            "reactions.list",
            ["threadId": .string(threadId)]
        )
        return response.reactions
    }

    /// Toggles the user's `emoji` reaction on `messageId` in `threadId` and returns the updated badges.
    public func toggleMessageReaction(
        threadId: String,
        messageId: String,
        emoji: String
    ) async throws -> [MessageReactionBadge] {
        let response: MessageReactionsToggleResponse = try await rpc(
            "studio",
            "reactions.toggle",
            [
                "threadId": .string(threadId),
                "messageId": .string(messageId),
                "emoji": .string(emoji),
            ]
        )
        return response.reactions
    }
}
