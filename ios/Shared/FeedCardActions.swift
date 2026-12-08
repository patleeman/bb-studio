import Foundation

// MARK: A feed card's actions (plugins/packages/bb-studio/src/feed/actions.ts)

/// One of a card's actions as the phone runs it: the server's list, or, from
/// a server before actions, one made from the older primary / secondary /
/// doneLabel.
public struct FeedCardAction: Identifiable, Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case agent, script, link, close, snooze }
    public enum Ask: Equatable, Sendable { case reason, recipients }

    public var id: String
    public var label: String
    public var kind: Kind
    public var href: String?
    /// How the item ends when this action closes it (archived, wont_do…).
    public var outcome: String?
    public var confirm: String?
    public var ask: Ask?
    /// A server before actions: this closes the item with `feed.done` (its
    /// Done, or an event's call link), since its `feed.act` can't.
    public var viaDone = false

    public init(id: String, label: String, kind: Kind, href: String? = nil, outcome: String? = nil,
                confirm: String? = nil, ask: Ask? = nil, viaDone: Bool = false) {
        self.id = id
        self.label = label
        self.kind = kind
        self.href = href
        self.outcome = outcome
        self.confirm = confirm
        self.ask = ask
        self.viaDone = viaDone
    }

    public static let snoozeId = "snooze"
    public static let wontDoId = "wont_do"

    /// Studio's own (Snooze, Won't do): last in More unless the publisher placed them.
    public var isStudio: Bool { id == Self.snoozeId || id == Self.wontDoId }

    /// Closes the item at once, without the publisher doing anything (a close action, a link with an outcome).
    public var closesAtOnce: Bool { kind == .close || (kind == .link && outcome != nil) }

    /// Sent to the publisher (or its script), so it waits while another action is in flight.
    public var needsPublisher: Bool { kind == .agent || kind == .script }

    /// Only acknowledges: a close action that closes the card read (an
    /// information card's OK, a digest's OK). As the primary it shows alone,
    /// the rest in ⋯ (isOkPrimary in plugins/packages/bb-studio/src/feed/actions.ts).
    public var isOk: Bool { kind == .close && (outcome == "read" || outcome == "kept") }

    /// Actions that send, forward or merge for the user. The publisher's
    /// `irreversible` flag doesn't reach the phone, so these go by id.
    public static let sendingIds: Set<String> = ["send", "reply", "nudge", "respond", "forward", "merge"]

    /// Run by a full swipe, done without looking. An allowlist: actions
    /// that ask or confirm first (a confirm, a reason, recipients, Snooze's
    /// picker); actions that close the item at once, with the phone's Undo
    /// (OK, Done, Complete), unless they send; and Archive and Mark read.
    /// Those two go to the publisher, so the phone has no Undo for them;
    /// they're on the list on purpose (Archive is one flick), and both can
    /// be undone in the mail account. Anything else is only shown by the
    /// swipe, and a tap runs it.
    public var fullSwipeSafe: Bool {
        if confirm != nil || ask != nil || kind == .snooze { return true }
        if id == "archive" || id == "read" { return true }
        return closesAtOnce && !Self.sendingIds.contains(id)
    }
}

extension Studio.FeedItem {
    /// The card's actions in order; the first is the primary. A digest's
    /// `undo` is its entries' Undo, not a button of its own.
    public var cardActions: [FeedCardAction] {
        let all = actions.map { $0.compactMap(FeedCardAction.init) } ?? legacyActions
        return all.filter { !(kind == .digest && $0.id == "undo") }
    }

    /// The actions shown as buttons beside ⋯: the primary and the second,
    /// or the primary alone when it is OK (so OK and Done never sit side by side).
    public var rowButtons: Int { cardActions.first?.isOk == true ? 1 : 2 }

    /// The second button, beside the primary (none beside an OK primary).
    public var secondAction: FeedCardAction? { rowButtons > 1 ? cardActions.dropFirst().first : nil }

    /// An Inbox row's swipes. Right to left: the primary (a full swipe runs
    /// it only when that's safe done blind, `fullSwipeSafe`), then Snooze.
    /// Left to right: the second action, then Won't do. A primary that
    /// can't go yet (`primaryBlocked`) isn't offered, nor an action for the
    /// publisher while one is in flight (`working`, or `acting`: sent from
    /// the phone and not yet answered).
    public func rowSwipes(primaryBlocked: Bool, acting: Bool = false) -> FeedRowSwipes {
        let actions = cardActions
        let busy = { (action: FeedCardAction) in action.needsPublisher && (working != nil || acting) }
        let first = actions.first, second = secondAction
        let shown = [first, second].compactMap(\.self)
        let primary = first.flatMap { primaryBlocked || busy($0) ? nil : $0 }
        return FeedRowSwipes(
            primary: primary,
            primaryFullSwipe: primary?.fullSwipeSafe ?? false,
            snooze: !shown.contains { $0.kind == .snooze },
            second: second.flatMap { busy($0) ? nil : $0 },
            wontDo: wontDoAction.flatMap { wontDo in shown.contains { $0.id == wontDo.id } ? nil : wontDo }
        )
    }

    /// The action the phone's right swipe runs when there is one (Archive, Complete).
    public var finishAction: FeedCardAction? {
        guard let finish = actions == nil ? "done" : finish else { return nil }
        return cardActions.first { $0.id == finish }
    }

    /// What a right swipe offers: the finish, or the kind's equal answers (an invite's Accept and Decline).
    public var swipeRight: [FeedCardAction] {
        let ids = actions == nil ? ["done"] : (swipe ?? [])
        return ids.compactMap { id in cardActions.first { $0.id == id } }
    }

    /// Won't do, when the server has it (not before actions).
    public var wontDoAction: FeedCardAction? { cardActions.first { $0.id == FeedCardAction.wontDoId } }

    /// A server before actions: the primary, the secondaries, then Done.
    private var legacyActions: [FeedCardAction] {
        var list: [FeedCardAction] = []
        if let primary, let id = primary.id, let label = primary.label {
            let link = primary.href != nil
            // An event's call link is the action itself: opening it marks the item done.
            list.append(FeedCardAction(id: id, label: label, kind: link ? .link : .agent, href: primary.href,
                                       outcome: link && kind == .event ? "done" : nil, confirm: primary.confirm, viaDone: link && kind == .event))
        }
        for action in (secondary ?? []).prefix(2) {
            guard let id = action.id, let label = action.label else { continue }
            list.append(FeedCardAction(id: id, label: label, kind: action.href != nil ? .link : .agent, href: action.href, confirm: action.confirm))
        }
        list.append(FeedCardAction(id: "done", label: doneLabel ?? "Done", kind: .close, outcome: "done", viaDone: true))
        list.append(FeedCardAction(id: FeedCardAction.snoozeId, label: "Snooze", kind: .snooze))
        return list
    }
}

/// What an Inbox row's swipes offer (`rowSwipes`).
public struct FeedRowSwipes: Equatable, Sendable {
    /// Right to left, at the edge.
    public var primary: FeedCardAction?
    /// Whether a full swipe runs the primary (`fullSwipeSafe`); else the swipe only shows it.
    public var primaryFullSwipe: Bool
    /// Studio's Snooze beside the primary, unless a button already snoozes.
    public var snooze: Bool
    /// Left to right.
    public var second: FeedCardAction?
    /// Beside the second, unless it is the second.
    public var wontDo: FeedCardAction?
}

extension FeedCardAction {
    init?(_ item: Studio.FeedItemActionsItem) {
        guard let id = item.id, let label = item.label else { return nil }
        let kind: Kind
        switch item.type {
        case .agent: kind = .agent
        case .script: kind = .script
        case .link: kind = .link
        case .close: kind = .close
        case .snooze: kind = .snooze
        // A kind this build doesn't know: left off the card rather than run wrongly.
        case .unknown, nil: return nil
        }
        let ask: Ask?
        switch item.asks {
        case .reason: ask = .reason
        case .recipients: ask = .recipients
        case .unknown, nil: ask = nil
        }
        self.init(id: id, label: label, kind: kind, href: item.href, outcome: item.outcome, confirm: item.confirm, ask: ask)
    }

    /// A closed item's outcome in words, for the toast ("archived" → "Archived"), as the desktop says it.
    public static func outcomeWords(_ outcome: String) -> String {
        switch outcome {
        case "wont_do": return "Won't do"
        case "read": return "Marked read"
        case "tentative": return "Maybe"
        default:
            let words = outcome.replacingOccurrences(of: "_", with: " ")
            return words.prefix(1).uppercased() + words.dropFirst()
        }
    }
}

/// What an action asked the user for (`feedActionInput`): Won't do's reason, Forward's recipients and note.
public enum FeedActionInput: Equatable, Sendable {
    case reason(String)
    case forward(to: [FeedRecipient], note: String)

    /// The reason as the server keeps it: one line, at most 200 characters; nil when empty.
    public static func reason(from text: String) -> FeedActionInput? {
        let line = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return line.isEmpty ? nil : .reason(String(line.prefix(200)))
    }

    public var json: JSONValue {
        switch self {
        case .reason(let text): return ["reason": .string(text)]
        case .forward(let to, let note):
            var forward: [String: JSONValue] = ["to": .array(to.map(\.json))]
            let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { forward["note"] = .string(trimmed) }
            return ["forward": .object(forward)]
        }
    }
}

/// Someone to forward to: a suggestion (`payload.forwardTo`) or a typed address.
public struct FeedRecipient: Identifiable, Equatable, Hashable, Sendable {
    public var name: String?
    public var address: String
    public var id: String { address.lowercased() }

    public init(name: String? = nil, address: String) {
        self.name = name
        self.address = address
    }

    public var title: String { name.flatMap { $0.isEmpty ? nil : $0 } ?? address }

    var json: JSONValue {
        var fields: [String: JSONValue] = ["address": .string(address)]
        if let name, !name.isEmpty { fields["name"] = .string(name) }
        return .object(fields)
    }

    /// The most a Forward takes (feedActionInput's `to`, max 20).
    public static let max = 20

    /// Why a Forward can't take this many recipients, or nil.
    public static func countProblem(_ count: Int) -> String? {
        count > max ? "Forward to at most \(max) people." : nil
    }

    /// A typed address the server takes (feedActionInput): one @, a dot after it, no spaces, and one address (no , or ;),
    /// at most 320 characters as the server counts them (UTF-16).
    public static func valid(_ text: String) -> Bool {
        text.utf16.count <= 320 && text.range(of: #"^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$"#, options: .regularExpression) != nil
    }

    /// "Ines Varga and theo@example.com", for the confirm.
    public static func words(_ list: [FeedRecipient]) -> String {
        let names = list.map(\.title)
        guard names.count > 2, let last = names.last else { return names.joined(separator: " and ") }
        return names.dropLast().joined(separator: ", ") + " and " + last
    }
}

/// What a recipients lookup found (`feed.recipients.search`): people with a
/// full address, once each; `available` false when the card's publisher has
/// no lookup, so the sheet stops asking; `busy` when a newer lookup took its
/// place on the server, so the sheet keeps its last people and asks once more.
public struct FeedRecipientLookup: Equatable, Sendable {
    public var people: [FeedRecipient]
    public var available: Bool
    public var note: String?
    public var busy: Bool

    /// The shortest text looked up, the pause after typing before it is, the longest query, and the most the list shows.
    public static let minQuery = 2
    public static let pause: Duration = .milliseconds(250)
    /// After a busy answer, the one more try's wait.
    public static let retryPause: Duration = .milliseconds(300)
    public static let queryMax = 100
    public static let shown = 8

    public init(people: [FeedRecipient] = [], available: Bool = true, note: String? = nil, busy: Bool = false) {
        self.people = people
        self.available = available
        self.note = note
        self.busy = busy
    }

    public init(_ output: Studio.FeedRecipientsSearchOutput) {
        var seen = Set<String>()
        let people = (output.people ?? []).compactMap { entry -> FeedRecipient? in
            guard let address = entry.address, FeedRecipient.valid(address), seen.insert(address.lowercased()).inserted else { return nil }
            return FeedRecipient(name: entry.name.flatMap { $0.isEmpty ? nil : $0 }, address: address)
        }
        self.init(people: Array(people.prefix(FeedRecipient.max)), available: output.available ?? false, note: output.note.flatMap { $0.isEmpty ? nil : $0 }, busy: output.busy ?? false)
    }

    /// What a lookup means for the sheet: people to list, the publisher's
    /// "none" (stop asking, with its note), or keep the last people (busy
    /// twice, a failed call, or cancelled by more typing).
    public enum Outcome: Equatable, Sendable {
        case found([FeedRecipient])
        case off(String?)
        case keep
    }

    /// Looks `query` up; a busy answer is asked once more after `retryPause`.
    @MainActor
    public static func ask(_ query: String, retryPause: Duration = retryPause, _ lookup: @MainActor (String) async -> FeedRecipientLookup?) async -> Outcome {
        guard var answer = await lookup(query) else { return .keep }
        if answer.busy {
            try? await Task.sleep(for: retryPause)
            guard !Task.isCancelled, let again = await lookup(query) else { return .keep }
            answer = again
        }
        if !answer.available { return .off(answer.note) }
        return answer.busy || Task.isCancelled ? .keep : .found(answer.people)
    }

    /// The list under Forward's field: the card's suggestions that match
    /// what's typed (at most five), then the lookup's people not already
    /// suggested or chosen, at most `shown` in all.
    public static func listed(suggestions: [FeedRecipient], found: [FeedRecipient], chosen: [FeedRecipient], typed: String) -> (suggested: [FeedRecipient], contacts: [FeedRecipient]) {
        let text = typed.trimmingCharacters(in: .whitespaces)
        let taken = Set(chosen.map(\.id))
        let suggested = Array(suggestions.filter { suggestion in
            !taken.contains(suggestion.id) && (text.isEmpty || "\(suggestion.name ?? "") \(suggestion.address)".localizedCaseInsensitiveContains(text))
        }.prefix(5))
        let listed = taken.union(suggested.map(\.id))
        let contacts = found.filter { !listed.contains($0.id) }.prefix(max(0, shown - suggested.count))
        return (suggested, Array(contacts))
    }
}

extension Studio.FeedItem {
    /// The publisher's suggestions for Forward (`payload.forwardTo`).
    public var forwardSuggestions: [FeedRecipient] {
        guard case .array(let list)? = payload?["forwardTo"] else { return [] }
        return list.compactMap { entry in
            guard case .object(let fields) = entry, let address = fields["address"]?.stringValue else { return nil }
            return FeedRecipient(name: fields["name"]?.stringValue, address: address)
        }
    }
}

extension Studio.FeedEmailPayload {
    /// Where Send reply goes when that isn't the sender (`replyTo`), as the desktop card says it: "Reply goes to …".
    public var replyElsewhere: [String] {
        let sender = from?.address?.lowercased()
        return (replyTo ?? []).compactMap(\.address).filter { $0.lowercased() != sender }
    }
}
