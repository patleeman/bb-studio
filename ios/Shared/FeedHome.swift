import Foundation

// MARK: Home's rows (plugins/packages/bb-studio/src/feed/home.ts, ui/home-format.ts)

/// One row of Home's list: the item and how the list places it.
public struct FeedHomeRow: Identifiable, Hashable, Sendable {
    public var item: Studio.FeedItem
    public var id: String
    /// When it happens or is due, in ms; nil in the Inbox.
    public var at: Int?
    public var end: Int?
    public var overdue: Bool
    public var snoozed: Bool
    /// An invite still to answer.
    public var toAnswer: Bool
    public var needsYou: Bool
    /// The chips it shows under.
    public var filters: [String]

    public init?(_ row: Studio.FeedHomeOutputNextItem) {
        guard let item = row.item, let id = item.id else { return nil }
        self.init(item: item, id: id, at: row.at, end: row.end, overdue: row.overdue ?? false, snoozed: row.snoozed ?? false,
                  toAnswer: row.toAnswer ?? false, needsYou: row.needsYou ?? false, filters: row.filters ?? [])
    }

    public init(item: Studio.FeedItem, id: String, at: Int? = nil, end: Int? = nil, overdue: Bool = false, snoozed: Bool = false,
                toAnswer: Bool = false, needsYou: Bool = false, filters: [String] = []) {
        self.item = item
        self.id = id
        self.at = at
        self.end = end
        self.overdue = overdue
        self.snoozed = snoozed
        self.toAnswer = toAnswer
        self.needsYou = needsYou
        self.filters = filters
    }

    /// A server before Home: its open items as the Inbox, nothing timed.
    public static func home(fromOverview overview: Studio.FeedOverviewOutput) -> Studio.FeedHomeOutput {
        Studio.FeedHomeOutput(
            botId: overview.botId, next: [], later: [], tomorrow: 0,
            inbox: (overview.items ?? []).map { Studio.FeedHomeOutputNextItem(item: $0, filters: $0.filters ?? []) },
            handled: [], held: (overview.held ?? []).map { Studio.FeedHomeOutputHeldItem(publisher: $0.publisher, items: $0.items) },
            filters: [], needsYou: 0)
    }
}

/// What the list shows under a chip (nil: All): Now & next to its cap unless
/// opened, tomorrow's rows when "Tomorrow N" is open, and the Inbox.
public struct FeedHomeSections: Equatable, Sendable {
    public var next: [FeedHomeRow]
    /// Today's rows past the cap, while folded.
    public var moreToday: Int
    public var tomorrow: [FeedHomeRow]
    public var tomorrowCount: Int
    public var inbox: [FeedHomeRow]

    public static func make(next: [FeedHomeRow], later: [FeedHomeRow], inbox: [FeedHomeRow], tomorrowEnd: Int?,
                            filter: String?, nextOpen: Bool, tomorrowOpen: Bool) -> FeedHomeSections {
        let keep = { (row: FeedHomeRow) in filter == nil || row.filters.contains(filter!) }
        let today = next.filter(keep)
        let shown = nextOpen ? today : Array(today.prefix(FeedHomeFormat.nextCap))
        let tomorrow = later.filter { row in keep(row) && (tomorrowEnd == nil || (row.at ?? .max) < tomorrowEnd!) }
        return FeedHomeSections(next: shown, moreToday: today.count - shown.count, tomorrow: tomorrowOpen ? tomorrow : [],
                                tomorrowCount: tomorrow.count, inbox: inbox.filter(keep))
    }

    /// Everything under the chip, in the list's order.
    public var rows: [FeedHomeRow] { next + tomorrow + inbox }
}

/// What Home's rows say, the same on the phone, the Duo and the widget.
public enum FeedHomeFormat {
    static let minute = 60_000
    /// Now & next shows this many rows before "N more today".
    public static let nextCap = 4

    /// "2:00", "11:30": the time without AM/PM, as the left column shows it.
    public static func clock(_ at: Int, timeZone: TimeZone = .current) -> String {
        format(at, "h:mm", timeZone)
    }

    /// "1:48 PM".
    public static func timeOfDay(_ at: Int, timeZone: TimeZone = .current) -> String {
        format(at, "h:mm a", timeZone)
    }

    /// "Wednesday, Dec 2".
    public static func dayTitle(_ at: Int, timeZone: TimeZone = .current) -> String {
        format(at, "EEEE, MMM d", timeZone)
    }

    /// "in 12m" inside 30 minutes, "now" while it runs; nil otherwise.
    public static func soon(_ row: FeedHomeRow, now: Int) -> String? {
        soon(at: row.at, end: row.end, overdue: row.overdue, snoozed: row.snoozed, now: now)
    }

    public static func soon(at: Int?, end: Int?, overdue: Bool, snoozed: Bool, now: Int) -> String? {
        guard let at, !overdue, !snoozed else { return nil }
        if at <= now { return (end ?? 0) > now ? "now" : nil }
        let minutes = Int((Double(at - now) / Double(minute)).rounded(.up))
        return minutes <= 30 ? "in \(minutes)m" : nil
    }

    /// An Inbox row's right side: "20m" within the hour, "9:12" earlier today, else "Mon" or "Nov 28".
    public static func ago(_ at: Int, now: Int, dayStart: Int, timeZone: TimeZone = .current) -> String {
        let minutes = max(0, (now - at) / minute)
        if minutes < 1 { return "now" }
        if minutes < 60 { return "\(minutes)m" }
        if at >= dayStart { return clock(at, timeZone: timeZone) }
        let days = Double(dayStart - at) / Double(24 * 60 * minute)
        return format(at, days < 6 ? "EEE" : "MMM d", timeZone)
    }

    /// The left column of a timed row: "Overdue", "Snoozed", else the clock.
    public static func when(_ row: FeedHomeRow, timeZone: TimeZone = .current) -> String {
        if row.overdue { return "Overdue" }
        guard let at = row.at else { return "" }
        return clock(at, timeZone: timeZone)
    }

    /// A timed row's second line: where and with whom for a meeting, the publisher's reason for the rest.
    public static func detail(_ row: FeedHomeRow, dayStart: Int, timeZone: TimeZone = .current) -> String {
        let item = row.item
        if row.toAnswer {
            let conflict = item.payload?["conflict"]?.objectValue?["title"]?.stringValue
            return ["To answer", conflict.map { "clashes with \($0)" }].compactMap(\.self).joined(separator: " · ")
        }
        if row.snoozed { return "Back from snooze" }
        if item.kind == .event || item.kind == .invite {
            let people = (item.payload?["attendees"]?.arrayValue ?? []).compactMap { $0.objectValue?["name"]?.stringValue }
                .prefix(3).map { String($0.split(separator: " ").first ?? "") }.joined(separator: ", ")
            let parts = [item.payload?["location"]?.stringValue, people].compactMap { $0?.isEmpty == false ? $0 : nil }
            if !parts.isEmpty { return parts.joined(separator: " · ") }
        }
        if row.overdue, let at = row.at {
            let days = Int((Double(dayStart - at) / Double(24 * 60 * minute)).rounded(.up))
            let when = at >= dayStart ? "was due at \(clock(at, timeZone: timeZone))" : days <= 1 ? "was due yesterday" : "was due \(days) days ago"
            return "\(publisher(item)) · \(when)"
        }
        return item.reason ?? item.summary ?? ""
    }

    /// Who an Inbox row is from: an email's sender, a waiting item's person, else the publisher.
    public static func sender(_ item: Studio.FeedItem) -> String {
        let key = item.kind == .email ? "from" : item.kind == .waiting ? "who" : nil
        if let key, let name = item.payload?[key]?.objectValue?["name"]?.stringValue, !name.isEmpty { return name }
        return publisher(item)
    }

    public static func publisher(_ item: Studio.FeedItem) -> String { item.publisher?.title ?? "" }

    /// The neutral marker on a row: what's ready ("Reply drafted", "Nudge drafted").
    public static func marker(_ item: Studio.FeedItem) -> String? {
        let draft = item.payload?["draft"]?.objectValue?["body"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !draft.isEmpty, [.email, .waiting, .github_pr].contains(item.kind) else { return nil }
        return item.kind == .waiting ? "Nudge drafted" : "Reply drafted"
    }

    /// An action on its way, or one that failed: shown on every row, over Needs you.
    public static func progress(_ item: Studio.FeedItem) -> String? {
        if item.working != nil { return "Working…" }
        if item.outcome?.ok == false { return "Didn't go through" }
        return nil
    }

    /// Where the now-line goes among today's timed rows: before the first that hasn't started.
    public static func nowLineIndex(_ rows: [FeedHomeRow], now: Int) -> Int {
        rows.firstIndex { !$0.overdue && ($0.at ?? 0) > now } ?? rows.count
    }

    /// The row the widget and the title line lead with: the next within the hour, else the first overdue.
    public static func headsUp(_ next: [FeedHomeRow], now: Int, withinMs: Int = 60 * 60_000) -> FeedHomeRow? {
        let timed = next.filter { !$0.snoozed && !$0.toAnswer && $0.at != nil && ($0.end == nil || $0.end! > now) }
        return timed.first { !$0.overdue && $0.at! - now <= withinMs } ?? timed.first(where: \.overdue)
    }

    /// "1 needs you", "3 need you".
    public static func needsYouText(_ count: Int) -> String {
        "\(count) need\(count == 1 ? "s" : "") you"
    }

    private static func format(_ at: Int, _ pattern: String, _ timeZone: TimeZone) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = pattern
        return formatter.string(from: Date(timeIntervalSince1970: Double(at) / 1000))
    }
}

extension Studio.FeedHomeOutputDay {
    /// The zone Home drew the day in, else the phone's.
    public var zone: TimeZone { timeZone.flatMap(TimeZone.init(identifier:)) ?? .current }
}
