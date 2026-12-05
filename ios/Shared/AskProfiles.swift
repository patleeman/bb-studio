import Foundation

// Profiles and Instant chats (Studio's Ask, `plugins/packages/bb-studio/src/ask`).
// Every chat on the desktop starts on the New page with a profile: Instant (a
// read-only, hidden chat in Studio's ask lockdown) or Work (a conversation of
// the Bot), and any others from Settings › Profiles. The phone reads the same
// profiles (`profiles.get`), starts an Instant chat through the same server
// path (`ask.start`: Studio sets up its sandbox and tools, the phone sets
// nothing), lists Instant chats (`ask.list`), asks what a thread is to Ask
// (`ask.isAsk`) and hands one off (`ask.handOff`). Handwritten shapes, so an
// older or newer Studio decodes: every field past the ids is optional.

/// One profile, as Settings › Profiles keeps it.
public struct AskProfile: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    /// One or two characters drawn before the name ("ϟ").
    public var icon: String
    public var description: String
    public var model: Model
    /// "off" (read only: an Instant chat), "default" (as BB starts it), "accept-edits", "auto", "full".
    public var changes: String
    /// "none", "primary" (the shown Bot), or a Bot's id.
    public var bot: String
    public var handOffTo: String?

    /// The model a chat starts on: `auto` (Instant's routing, the server picks per question), `bot` (the Bot's default) or `fixed`.
    public struct Model: Codable, Hashable, Sendable {
        public var kind: String
        public var fast: String?
        public var strong: String?
        public var providerId: String?
        public var model: String?
        public var reasoningLevel: String?

        public init(kind: String, fast: String? = nil, strong: String? = nil, providerId: String? = nil, model: String? = nil, reasoningLevel: String? = nil) {
            self.kind = kind
            self.fast = fast
            self.strong = strong
            self.providerId = providerId
            self.model = model
            self.reasoningLevel = reasoningLevel
        }
    }

    /// Defaults as Studio's `checkProfiles` fills them (src/ask/profiles.ts): no Bot unless named.
    public init(id: String, name: String, icon: String = "•", description: String = "", model: Model = Model(kind: "bot"),
                changes: String = "default", bot: String = "none", handOffTo: String? = nil) {
        self.id = id
        self.name = name
        self.icon = icon
        self.description = description
        self.model = model
        self.changes = changes
        self.bot = bot
        self.handOffTo = handOffTo
    }

    enum CodingKeys: String, CodingKey { case id, name, icon, description, model, changes, bot, handOffTo }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = (try? c.decode(String.self, forKey: .name)) ?? id
        icon = (try? c.decode(String.self, forKey: .icon)) ?? "•"
        description = (try? c.decode(String.self, forKey: .description)) ?? ""
        model = (try? c.decode(Model.self, forKey: .model)) ?? Model(kind: "bot")
        changes = (try? c.decode(String.self, forKey: .changes)) ?? "default"
        // As Studio checks them: no Bot unless named, and never one for a read-only profile.
        let named = (try? c.decode(String.self, forKey: .bot))?.trimmingCharacters(in: .whitespaces) ?? ""
        bot = changes == "off" || named.isEmpty ? "none" : named
        handOffTo = try? c.decodeIfPresent(String.self, forKey: .handOffTo)
    }

    /// Read only: its chats are Instant chats, which Studio starts hidden, in its lockdown.
    public var readOnly: Bool { changes == "off" }

    /// The permission mode a chat of this profile starts in, when it names one ("default" leaves it to BB).
    public var permissionMode: String? {
        ["accept-edits", "auto", "full"].contains(changes) ? changes : nil
    }

    /// The mark as text, as the desktop draws it: a character iOS would draw as an
    /// emoji by default ("✳" as a green tile) gets the text variation selector;
    /// an icon written as an emoji (with U+FE0F, or emoji by default) stays one.
    public var glyph: String {
        guard !icon.isEmpty else { return "•" }
        if icon.unicodeScalars.contains(where: { $0.value == 0xFE0F || $0.value == 0xFE0E }) { return icon }
        var out = String.UnicodeScalarView()
        for scalar in icon.unicodeScalars {
            out.append(scalar)
            if scalar.properties.isEmoji && !scalar.properties.isEmojiPresentation && scalar.value > 0x7F { out.append("\u{FE0E}") }
        }
        return String(out)
    }

    /// "ϟ Instant".
    public var label: String { "\(glyph) \(name)" }
}

/// Settings › Profiles: the profiles, in their order, and the one New opens with.
public struct AskProfileSettings: Codable, Hashable, Sendable {
    public var profiles: [AskProfile]
    public var newDefault: String

    public init(profiles: [AskProfile], newDefault: String) {
        self.profiles = profiles
        self.newDefault = newDefault
    }

    public func profile(_ id: String?) -> AskProfile? {
        guard let id else { return nil }
        return profiles.first { $0.id == id }
    }

    /// The profile New opens with: the default, else the first.
    public var defaultProfile: AskProfile? { profile(newDefault) ?? profiles.first }

    /// What New shows for `picked`: that profile, else the default.
    public func shown(_ picked: String?) -> AskProfile? { profile(picked) ?? defaultProfile }

    /// The profile after `id`, wrapping (before it for `step` -1); nil with fewer than two. Shift+Tab on New, as on the desktop.
    public func next(after id: String?, step: Int = 1) -> String? {
        guard profiles.count > 1 else { return nil }
        guard let at = profiles.firstIndex(where: { $0.id == id }) else { return profiles.first?.id }
        return profiles[(at + step % profiles.count + profiles.count) % profiles.count].id
    }

    /// The profile an Instant chat of `profileId` becomes on Hand off: its own, else the first that can change things.
    public func handOffTarget(_ profileId: String?) -> AskProfile? {
        if let named = profile(profileId)?.handOffTo.flatMap(profile), !named.readOnly { return named }
        return profiles.first { !$0.readOnly }
    }

    /// The desktop's defaults (src/ask/profiles.ts), for a Studio that answers none.
    public static let fallback = AskProfileSettings(profiles: [
        AskProfile(id: "instant", name: "Instant", icon: "ϟ", description: "Quick answers with web search. Reads, never changes.",
                   model: .init(kind: "auto", fast: "", strong: ""), changes: "off", bot: "none", handOffTo: "work"),
        AskProfile(id: "work", name: "Work", icon: "✳", description: "A conversation with your Bot. Can change things.",
                   model: .init(kind: "bot"), changes: "default", bot: "primary"),
    ], newDefault: "instant")
}

/// One Instant chat, as `ask.list` and `ask.start` give it (Studio's `askView`).
public struct AskChat: Codable, Hashable, Sendable, Identifiable {
    /// The chat's thread.
    public var id: String
    public var title: String
    public var question: String
    /// One line of the latest answer; empty until it answers.
    public var summary: String
    public var origin: String?
    /// Handed off: it opens as `keptThreadId` (its own thread, or a new one).
    public var kept: Bool
    public var keptThreadId: String?
    public var profileId: String?
    /// "approval" or "question" while its agent waits on you.
    public var waiting: String?
    public var updatedAt: Double

    enum CodingKeys: String, CodingKey { case id, title, question, summary, origin, kept, keptThreadId, profileId, waiting, updatedAt }

    public init(id: String, title: String, question: String = "", summary: String = "", origin: String? = "new", kept: Bool = false,
                keptThreadId: String? = nil, profileId: String? = nil, waiting: String? = nil, updatedAt: Double) {
        self.id = id
        self.title = title
        self.question = question
        self.summary = summary
        self.origin = origin
        self.kept = kept
        self.keptThreadId = keptThreadId
        self.profileId = profileId
        self.waiting = waiting
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        question = (try? c.decode(String.self, forKey: .question)) ?? ""
        title = (try? c.decode(String.self, forKey: .title)) ?? question
        summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        origin = try? c.decodeIfPresent(String.self, forKey: .origin)
        kept = (try? c.decode(Bool.self, forKey: .kept)) ?? false
        keptThreadId = try? c.decodeIfPresent(String.self, forKey: .keptThreadId)
        profileId = try? c.decodeIfPresent(String.self, forKey: .profileId)
        waiting = try? c.decodeIfPresent(String.self, forKey: .waiting)
        updatedAt = (try? c.decode(Double.self, forKey: .updatedAt)) ?? 0
    }

    /// The thread its row opens: once handed off, the thread it became.
    public var opens: String { kept ? keptThreadId ?? id : id }

    /// The row's title, as the desktop's New page shows it.
    public var rowTitle: String { origin == "btw" ? "btw: \(title)" : title }

    /// The row's second line: handed off, waiting on you, else the answer's summary.
    public var detail: String {
        if kept { return "Handed off →" }
        switch waiting {
        case "approval": return "Waiting for approval"
        case "question": return "Waiting for your answer"
        default: return summary
        }
    }
}

/// What a thread is to Ask (`ask.isAsk`): an Instant chat's, still Instant, its chat's id, and once handed off its divider.
public struct AskInfo: Codable, Hashable, Sendable {
    public var ask: Bool
    public var instant: Bool
    public var id: String?
    public var handoff: HandoffMark?

    public init(ask: Bool, instant: Bool = false, id: String? = nil, handoff: HandoffMark? = nil) {
        self.ask = ask
        self.instant = instant
        self.id = id
        self.handoff = handoff
    }

    enum CodingKeys: String, CodingKey { case ask, instant, id, handoff }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ask = (try? c.decode(Bool.self, forKey: .ask)) ?? false
        instant = (try? c.decode(Bool.self, forKey: .instant)) ?? false
        id = try? c.decodeIfPresent(String.self, forKey: .id)
        handoff = try? c.decodeIfPresent(HandoffMark.self, forKey: .handoff)
    }

    public static let none = AskInfo(ask: false)

    /// An Instant chat the phone can hand off.
    public var handsOff: Bool { instant && id != nil }
}

/// The divider a handed-off thread shows above the message that continued it.
public struct HandoffMark: Codable, Hashable, Sendable {
    /// The event sequence of the message it sits above.
    public var seq: Double
    public var profile: Profile?
    /// The Bot it's a conversation of now.
    public var bot: String?
    /// The chat itself became the thread (its earlier exchanges show open); false: a new thread (they show folded).
    public var inPlace: Bool
    public var earlier: [Exchange]

    public struct Profile: Codable, Hashable, Sendable {
        public var name: String
        public var icon: String?
        public init(name: String, icon: String? = nil) {
            self.name = name
            self.icon = icon
        }
    }

    public struct Exchange: Codable, Hashable, Sendable {
        public var question: String
        public var answer: String
        public init(question: String, answer: String) {
            self.question = question
            self.answer = answer
        }
    }

    public init(seq: Double, profile: Profile? = nil, bot: String? = nil, inPlace: Bool = true, earlier: [Exchange] = []) {
        self.seq = seq
        self.profile = profile
        self.bot = bot
        self.inPlace = inPlace
        self.earlier = earlier
    }

    enum CodingKeys: String, CodingKey { case seq, profile, bot, inPlace, earlier }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        seq = try c.decode(Double.self, forKey: .seq)
        profile = try? c.decodeIfPresent(Profile.self, forKey: .profile)
        bot = try? c.decodeIfPresent(String.self, forKey: .bot)
        inPlace = (try? c.decode(Bool.self, forKey: .inPlace)) ?? true
        earlier = (try? c.decode([Exchange].self, forKey: .earlier)) ?? []
    }

    /// "Handed off to Work · now a conversation with Juniper", as the desktop's divider.
    public var text: String {
        let to = profile.map { "Handed off to \($0.name)" } ?? "Handed off"
        guard let bot, !bot.isEmpty else { return to }
        return "\(to) · now a conversation with \(bot)"
    }

    /// The message it sits above: the one with its sequence; with no sequences
    /// (an older BB), the first of yours once the thread's start is loaded,
    /// which is the hand-off's (BB's timeline starts at the move's clear).
    public func anchor(in rows: [TimelineRow], startLoaded: Bool) -> String? {
        let mine = rows.filter { $0.isConversation && $0.isUser }
        if let hit = mine.first(where: { $0.messageSeq == seq }) { return hit.id }
        guard startLoaded, !rows.contains(where: { $0.messageSeq != nil }) else { return nil }
        return mine.first?.id
    }
}

/// What New starts a chat on, from its profile.
public enum NewConversationProfile {
    /// The Bot a profile's chat is with on New: the shown Bot for "primary", none for "none".
    public static func botId(_ profile: AskProfile, shown: String) -> String {
        switch profile.bot {
        case "primary": shown
        case "none": ""
        default: profile.bot
        }
    }

    /// The model a profile names, over the Bot's default: a fixed model, else the Bot's (nil for Instant's routing).
    public static func preset(_ profile: AskProfile?, bot: ExecutionChoice?) -> ExecutionChoice? {
        guard let profile else { return bot }
        var preset: ExecutionChoice?
        if profile.model.kind == "fixed", let provider = profile.model.providerId, let model = profile.model.model {
            preset = ExecutionChoice(providerId: provider, model: model, reasoningLevel: profile.model.reasoningLevel)
        } else {
            preset = bot
        }
        if let mode = profile.permissionMode {
            preset = preset ?? ExecutionChoice()
            preset?.permissionMode = mode
        }
        return preset
    }

    /// The model button's label for a read-only profile: Instant's routing reads "Auto", a fixed model its id.
    public static func instantLabel(_ profile: AskProfile) -> String {
        if profile.model.kind == "fixed", let model = profile.model.model {
            return [model, profile.model.reasoningLevel].compactMap { $0 }.joined(separator: " · ")
        }
        return "Auto"
    }
}

/// Studio's limits on what `ask.*` takes (src/ask/contract.ts), counted as
/// JavaScript counts a string's length: UTF-16 code units.
public enum AskLimits {
    /// `ask.start`'s text, once trimmed.
    public static let startText = 20_000
    /// `ask.list`'s query.
    public static let listQuery = 200

    /// Why a message can't start a chat: too long for Studio. Nil when it fits.
    public static func startProblem(_ text: String) -> String? {
        let count = text.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count
        guard count > startText else { return nil }
        return "Too long for a chat: \(count.formatted()) characters, and Studio takes up to \(startText.formatted()). Shorten it to start."
    }
}

public struct AskStartTooLong: LocalizedError, Equatable {
    public let message: String
    public var errorDescription: String? { message }
}

extension String {
    /// At most `limit` UTF-16 code units (JavaScript's length), never cutting a character in two.
    public func prefix(utf16 limit: Int) -> String {
        guard utf16.count > limit else { return self }
        var out = ""
        var used = 0
        for character in self {
            let size = character.utf16.count
            guard used + size <= limit else { break }
            out.append(character)
            used += size
        }
        return out
    }
}

/// Studio's channel for Instant chat changes (`ASK_CHANGED_CHANNEL`): `{ id }` when one starts, answers or is handed off.
public enum AskChannel {
    public static let changed = "studio-ask"
}

extension BBClient {
    /// Settings › Profiles.
    public func askProfiles() async throws -> AskProfileSettings {
        try await rpc("studio", Studio.Method.profiles_get, [:])
    }

    /// Starts a chat with a profile through Studio, which decides how it runs (an Instant chat's sandbox and tools).
    /// Longer than Studio takes: `AskStartTooLong`, never cut.
    public func askStart(text: String, profileId: String) async throws -> (ask: AskChat?, threadId: String) {
        if let problem = AskLimits.startProblem(text) { throw AskStartTooLong(message: problem) }
        struct Output: Decodable { var ask: AskChat?; var threadId: String }
        let output: Output = try await rpc("studio", Studio.Method.ask_start, [
            "text": .string(text), "profileId": .string(profileId), "origin": "new",
        ])
        return (output.ask, output.threadId)
    }

    /// Instant chats, newest first; `query` matches every word.
    public func askList(query: String = "", limit: Int = 20) async throws -> [AskChat] {
        struct Output: Decodable { var asks: [AskChat] }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let output: Output = try await rpc("studio", Studio.Method.ask_list, .object(omittingNil: [
            "query": trimmed.isEmpty ? nil : .string(trimmed.prefix(utf16: AskLimits.listQuery)),
            "limit": .number(Double(limit)),
        ]))
        return output.asks
    }

    /// What a thread is to Ask; `.none` for a thread that isn't a chat.
    public func askInfo(threadId: String) async throws -> AskInfo {
        try await rpc("studio", Studio.Method.ask_isAsk, ["threadId": .string(threadId)])
    }

    /// Hand off to thread: the chat becomes a thread of its hand-off profile, in place when it can.
    public func askHandOff(id: String) async throws -> (threadId: String, inPlace: Bool) {
        struct Output: Decodable { var threadId: String; var inPlace: Bool? }
        let output: Output = try await rpc("studio", Studio.Method.ask_handOff, ["id": .string(id)])
        return (output.threadId, output.inPlace ?? true)
    }
}
