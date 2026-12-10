import Foundation

/// A grouped persistent emoji or Bufo reaction badge on a thread message (Dots-style tapbacks).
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

/// Reaction pack identifier supported by Studio's `reaction_packs` contract.
public enum ReactionPackId: String, Codable, Hashable, Sendable, CaseIterable, Identifiable {
    case bufo
    case emoji

    public var id: String { rawValue }
}

/// One Bufo entry returned by Studio's `reaction_packs` RPC.
public struct BufoPackEntry: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var shortcode: String
    public var imageUrl: String
    public var tags: [String]

    public init(id: String, shortcode: String, imageUrl: String, tags: [String]) {
        self.id = id
        self.shortcode = shortcode
        self.imageUrl = imageUrl
        self.tags = tags
    }
}

/// A reaction pack entry returned by Studio's `reaction_packs` RPC.
public struct ReactionPack: Codable, Hashable, Sendable, Identifiable {
    public var id: ReactionPackId
    public var label: String
    public var entries: [BufoPackEntry]?

    public init(id: ReactionPackId, label: String, entries: [BufoPackEntry]? = nil) {
        self.id = id
        self.label = label
        self.entries = entries
    }
}

/// Decoded payload of Studio's `reaction_packs` RPC.
public struct ReactionPacksResponse: Codable, Hashable, Sendable {
    public var defaultPack: ReactionPackId
    public var packs: [ReactionPack]

    public init(defaultPack: ReactionPackId, packs: [ReactionPack]) {
        self.defaultPack = defaultPack
        self.packs = packs
    }
}

/// Extracts the Bufo manifest ID from a `:id:` shortcode, or returns `nil` if not a valid shortcode.
/// Matches Studio's `parseBufoShortcode` (`^:([^:\s]{1,126}):$`).
public func parseBufoShortcode(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count >= 3,
          trimmed.hasPrefix(":"),
          trimmed.hasSuffix(":")
    else { return nil }
    let inner = trimmed.dropFirst().dropLast()
    guard !inner.isEmpty, inner.count <= 126 else { return nil }
    for scalar in inner.unicodeScalars {
        if scalar == ":" || CharacterSet.whitespacesAndNewlines.contains(scalar) {
            return nil
        }
    }
    return String(inner)
}

/// Constants and pure helpers for persistent message reactions.
public enum MessageReactions {
    /// Realtime channel where Studio publishes `{ threadId, messageId }` on reaction changes.
    public static let channel = "message-reactions"

    /// Default quick emoji set, matching Desktop (`badges-ui.tsx`).
    public static let quickEmojis: [String] = ["🩷", "👍", "👎", "‼️", "😂", "✅"]

    /// Core quick-react Bufo IDs, matching Desktop (`badges-ui.tsx`).
    public static let coreQuickBufoIds: [String] = [
        "bufo-all-warm-and-fuzzy-inside",
        "bufo+1",
        "bufo-approve",
        "bufo-ack",
        "bufo-amaze",
        "bufo-alarma",
    ]

    /// Actor id representing the human user in `actors`.
    public static let userActor = "user"

    /// Public Studio HTTP path for a cached Bufo image by manifest ID.
    public static func bufoImagePath(id: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        let encoded = id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
        return "/api/v1/plugins/studio/http/emoji-packs/bufo?id=\(encoded)"
    }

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
    public func listReactions(threadId: String) async throws -> [String: [MessageReactionBadge]] {
        let response: MessageReactionsListResponse = try await rpc(
            "studio",
            Studio.Method.reactions_list,
            ["threadId": .string(threadId)]
        )
        return response.reactions
    }

    /// Toggles the user's `emoji` reaction on `messageId` in `threadId`.
    public func toggleReaction(
        threadId: String,
        messageId: String,
        emoji: String
    ) async throws -> MessageReactionsToggleResponse {
        try await rpc(
            "studio",
            Studio.Method.reactions_toggle,
            [
                "threadId": .string(threadId),
                "messageId": .string(messageId),
                "emoji": .string(emoji),
            ]
        )
    }

    /// Loads Studio's configured reaction packs (Bufo + Emoji) and default pack preference.
    public func reactionPacks() async throws -> ReactionPacksResponse {
        try await rpc(
            "studio",
            Studio.Method.reaction_packs,
            [:]
        )
    }

    /// Resolves a server-relative reaction image path (like `/api/v1/plugins/studio/http/emoji-packs/bufo?id=...`)
    /// or absolute HTTP(S) URL against `baseURL`. Rejects scheme-relative `//…` and non-HTTP(S) schemes.
    public func reactionImageURL(for pathOrURL: String) -> URL? {
        let trimmed = pathOrURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.hasPrefix("//") else { return nil }
        let resolved: URL?
        if let direct = URL(string: trimmed), direct.scheme != nil {
            resolved = direct
        } else {
            resolved = URL(string: trimmed, relativeTo: baseURL)?.absoluteURL
        }
        guard let url = resolved,
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https"
        else { return nil }
        return url
    }

    /// Legacy alias for `listReactions(threadId:)`.
    public func messageReactions(threadId: String) async throws -> [String: [MessageReactionBadge]] {
        try await listReactions(threadId: threadId)
    }

    /// Legacy alias for `toggleReaction(threadId:messageId:emoji:)`.
    public func toggleMessageReaction(
        threadId: String,
        messageId: String,
        emoji: String
    ) async throws -> [MessageReactionBadge] {
        try await toggleReaction(threadId: threadId, messageId: messageId, emoji: emoji).reactions
    }
}
