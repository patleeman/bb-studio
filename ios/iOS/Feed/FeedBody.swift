import Foundation

/// An item's body, decoded for its kind's renderer. A payload that doesn't
/// decode, or lacks what its renderer needs, is `.fallback`: the card still
/// reads, from the item's plain title and summary.
enum FeedBody {
    case email(Studio.FeedEmailPayload)
    case event(Studio.FeedEventPayload)
    case invite(Studio.FeedInvitePayload)
    case task(Studio.FeedTaskPayload)
    case waiting(Studio.FeedWaitingPayload)
    case digest(Studio.FeedDigestPayload)
    case githubPR(Studio.FeedGithubPrPayload)
    case diff(Studio.FeedDiffPayload)
    case schedule(Studio.FeedSuggestedSchedulePayload)
    case decision(Studio.FeedDecisionPayload)
    /// A note's Markdown, and an update's cleaned HTML body when it has one.
    case text(markdown: String, html: String?)
    case brief(Studio.FeedBriefPayload)
    /// A custom HTML card, rebuilt from the allowlist off the main thread; `key` is the item's version.
    case custom(key: String, html: String)
    /// A mini app card: the title and summary with Open.
    case mini(String)
    case fallback

    init(_ item: Studio.FeedItem) {
        self = Self.decode(item) ?? .fallback
    }

    private static func decode(_ item: Studio.FeedItem) -> FeedBody? {
        switch item.kind {
        case .email:
            guard let p = item.payload(as: Studio.FeedEmailPayload.self), p.from?.name != nil, p.subject != nil else { return nil }
            return .email(p)
        case .event:
            guard let p = item.payload(as: Studio.FeedEventPayload.self), p.title != nil, p.start != nil, p.end != nil else { return nil }
            return .event(p)
        case .invite:
            guard let p = item.payload(as: Studio.FeedInvitePayload.self), p.title != nil, p.start != nil, p.end != nil else { return nil }
            return .invite(p)
        case .task:
            guard let p = item.payload(as: Studio.FeedTaskPayload.self), p.text != nil else { return nil }
            return .task(p)
        case .waiting:
            guard let p = item.payload(as: Studio.FeedWaitingPayload.self), p.who?.name != nil, p.what != nil else { return nil }
            return .waiting(p)
        case .digest:
            guard let p = item.payload(as: Studio.FeedDigestPayload.self), p.entries?.isEmpty == false else { return nil }
            return .digest(p)
        case .github_pr:
            guard let p = item.payload(as: Studio.FeedGithubPrPayload.self), p.repo != nil, p.number != nil, p.title != nil else { return nil }
            return .githubPR(p)
        case .diff:
            guard let p = item.payload(as: Studio.FeedDiffPayload.self), p.target?.label != nil, p.changes?.isEmpty == false else { return nil }
            return .diff(p)
        case .suggested_schedule:
            guard let p = item.payload(as: Studio.FeedSuggestedSchedulePayload.self), p.pattern != nil, p.schedule != nil else { return nil }
            return .schedule(p)
        case .decision:
            guard let p = item.payload(as: Studio.FeedDecisionPayload.self), (p.options?.count ?? 0) >= 2, p.question != nil else { return nil }
            return .decision(p)
        case .text:
            guard let p = item.payload(as: Studio.FeedTextPayload.self), let markdown = p.markdown, !markdown.isEmpty else { return nil }
            return .text(markdown: markdown, html: p.html.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 })
        case .brief:
            guard let p = item.payload(as: Studio.FeedBriefPayload.self), p.sections?.contains(where: { $0.items?.isEmpty == false }) == true else { return nil }
            return .brief(p)
        case .custom:
            guard let p = item.payload(as: Studio.FeedCustomPayload.self), case .object(let card)? = p.card else { return nil }
            if card["type"]?.stringValue == "mini", let id = card["miniId"]?.stringValue { return .mini(id) }
            guard card["type"]?.stringValue == "html", let html = card["html"]?.stringValue, !html.isEmpty else { return nil }
            return .custom(key: "\(item.id ?? "")|\(item.updatedAt ?? 0)", html: html)
        case .unknown, nil:
            return nil
        }
    }

    /// The field a kind's draft lives in, edited in place (`edits[key]`).
    static func draftKey(_ item: Studio.FeedItem) -> String? {
        switch item.kind {
        case .email, .waiting, .github_pr: "draft.body"
        case .suggested_schedule: "schedule"
        default: nil
        }
    }
}

/// How the kinds read on a row and in the source line: a glyph, and the done verb.
enum FeedKindStyle {
    static func symbol(_ kind: Studio.FeedItemKind?) -> String {
        switch kind {
        case .email: "envelope"
        case .event: "calendar"
        case .invite: "calendar.badge.checkmark"
        case .task: "checklist"
        case .waiting: "hourglass"
        case .digest: "sun.horizon"
        case .github_pr: "arrow.triangle.pull"
        case .diff: "arrow.left.arrow.right"
        case .suggested_schedule: "clock.arrow.circlepath"
        case .decision: "questionmark.circle"
        case .text: "text.alignleft"
        case .brief: "newspaper"
        case .custom, .unknown, nil: "square.on.square"
        }
    }

    /// An action's glyph in ⋯ and on a swipe, by what it does.
    static func actionSymbol(_ action: FeedCardAction) -> String {
        if action.id == FeedCardAction.wontDoId { return "nosign" }
        switch action.outcome ?? action.id {
        case "archived", "archive": return "archivebox"
        case "forwarded", "forward": return "arrowshape.turn.up.right"
        case "read": return "envelope.open"
        case "accepted", "accept": return "checkmark.circle"
        case "declined", "decline": return "xmark.circle"
        case "tentative", "maybe": return "questionmark.circle"
        default: break
        }
        switch action.kind {
        case .link: return "arrow.up.right.square"
        case .close: return doneSymbol(action.label)
        default: return "arrow.up.forward.circle"
        }
    }

    /// Done's glyph: Archive files it away; anything else checks it off.
    static func doneSymbol(_ label: String?) -> String {
        switch label?.lowercased() {
        case "archive": "archivebox"
        case "decline": "xmark.circle"
        default: "checkmark.circle"
        }
    }
}

/// Dates as the cards say them.
enum FeedTime {
    static func date(_ ms: Int?) -> Date? { ms.map { Date(timeIntervalSince1970: Double($0) / 1000) } }

    /// "4:12 PM" today, "Yesterday", "Mon", then "Nov 27".
    static func short(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return date.formatted(.dateTime.hour().minute()) }
        if calendar.isDateInYesterday(date) { return "Yesterday" }
        if let days = calendar.dateComponents([.day], from: date, to: now).day, days < 7 { return date.formatted(.dateTime.weekday(.abbreviated)) }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    /// "10:00 – 10:30 AM · 30 min", or "All day".
    static func range(start: Date, end: Date, allDay: Bool) -> String {
        guard !allDay else { return "All day" }
        let minutes = Int(end.timeIntervalSince(start) / 60)
        let length = minutes >= 60 && minutes % 60 == 0 ? "\(minutes / 60) h" : minutes > 60 ? "\(minutes / 60) h \(minutes % 60) min" : "\(minutes) min"
        return "\(start.formatted(.dateTime.hour().minute())) – \(end.formatted(.dateTime.hour().minute())) · \(length)"
    }

    /// Initials for an avatar: "Ines Varga" → "IV".
    static func initials(_ name: String) -> String {
        let words = name.split(whereSeparator: { $0 == " " || $0 == "." || $0 == "@" }).prefix(2)
        return words.compactMap(\.first).map(String.init).joined().uppercased()
    }
}
