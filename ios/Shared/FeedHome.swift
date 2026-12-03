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
    /// The chips it shows under.
    public var filters: [String]

    public init?(_ row: Studio.FeedHomeOutputNextItem) {
        guard let item = row.item, let id = item.id else { return nil }
        self.init(item: item, id: id, at: row.at, end: row.end, overdue: row.overdue ?? false, snoozed: row.snoozed ?? false,
                  toAnswer: row.toAnswer ?? false, filters: row.filters ?? [])
    }

    public init(item: Studio.FeedItem, id: String, at: Int? = nil, end: Int? = nil, overdue: Bool = false, snoozed: Bool = false,
                toAnswer: Bool = false, filters: [String] = []) {
        self.item = item
        self.id = id
        self.at = at
        self.end = end
        self.overdue = overdue
        self.snoozed = snoozed
        self.toAnswer = toAnswer
        self.filters = filters
    }

    /// A server before Home: its open items as the Inbox, nothing timed.
    public static func home(fromOverview overview: Studio.FeedOverviewOutput) -> Studio.FeedHomeOutput {
        Studio.FeedHomeOutput(
            botId: overview.botId, next: [], later: [], tomorrow: 0,
            inbox: (overview.items ?? []).map { Studio.FeedHomeOutputNextItem(item: $0, filters: $0.filters ?? []) },
            handled: [], held: (overview.held ?? []).map { Studio.FeedHomeOutputHeldItem(publisher: $0.publisher, items: $0.items) },
            filters: [])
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
        return briefLine(item) ?? plain(item.reason ?? item.summary ?? "")
    }

    /// A brief's quiet line, never its Markdown: "8 items across 3 sections"; nil for other kinds.
    public static func briefLine(_ item: Studio.FeedItem) -> String? {
        guard item.kind == .brief, let sections = item.payload?["sections"]?.arrayValue else { return nil }
        let items = sections.reduce(0) { $0 + ($1.objectValue?["items"]?.arrayValue?.count ?? 0) }
        let words = { (n: Int, one: String) in "\(n) \(one)\(n == 1 ? "" : "s")" }
        return "\(words(items, "item")) \(sections.count == 1 ? "in" : "across") \(words(sections.count, "section"))"
    }

    /// The line after an item's title on a row: a brief's count, else its summary as plain text.
    public static func line(_ item: Studio.FeedItem) -> String {
        briefLine(item) ?? plain(item.summary ?? "")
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

    /// An action on its way, or one that failed: shown on every row, over what's ready.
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

    /// Markdown as a row's plain line: no heading, list or quote marks, no
    /// `**` or backticks, links as their text; fences, rules, tables' dividers
    /// and `::directive` lines left out. Lines join with a space.
    public static func plain(_ markdown: String) -> String {
        var fenced = false
        var parts: [String] = []
        for raw in markdown.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") || line.hasPrefix("~~~") { fenced.toggle(); continue }
            if fenced { parts.append(line); continue }
            if line.isEmpty || line.hasPrefix("::") || isRule(line) { continue }
            let text = inlinePlain(String(dropBlockMarks(Substring(line))))
            if !text.isEmpty { parts.append(text) }
        }
        return parts.joined(separator: " ")
    }

    /// `---`, `***`, `___`, and a table's `|---|:--|` divider.
    private static func isRule(_ line: String) -> Bool {
        let marks = line.filter { !$0.isWhitespace }
        guard let first = marks.first else { return false }
        if "-*_".contains(first), marks.count >= 3, marks.allSatisfy({ $0 == first }) { return true }
        return marks.contains("-") && marks.allSatisfy { "|-:".contains($0) }
    }

    /// The marks a block starts with: `#`s, `>`s, a bullet or number, a task box.
    private static func dropBlockMarks(_ line: Substring) -> Substring {
        var rest = line
        while true {
            let before = rest
            if rest.first == ">" {
                rest = rest.dropFirst()
            } else if rest.first == "#" {
                let hashes = rest.prefix { $0 == "#" }
                if hashes.count <= 6, rest.dropFirst(hashes.count).first?.isWhitespace ?? true { rest = rest.dropFirst(hashes.count) }
            } else if let first = rest.first, "-*+".contains(first), rest.dropFirst().first?.isWhitespace == true {
                rest = rest.dropFirst()
            } else if let first = rest.first, first.isASCII, first.isNumber {
                let digits = rest.prefix { $0.isASCII && $0.isNumber }
                let after = rest.dropFirst(digits.count)
                if digits.count <= 9, let dot = after.first, dot == "." || dot == ")", after.dropFirst().first?.isWhitespace ?? true {
                    rest = after.dropFirst()
                }
            } else if rest.hasPrefix("[ ]") || rest.hasPrefix("[x]") || rest.hasPrefix("[X]") {
                rest = rest.dropFirst(3)
            }
            rest = rest.drop(while: \.isWhitespace)
            if rest == before { return rest }
        }
    }

    /// Bold, code and links as their text, by Foundation's inline parser.
    private static func inlinePlain(_ text: String) -> String {
        guard text.contains(where: { "*_`[]!~\\<&".contains($0) }),
              let parsed = try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
        else { return text }
        return String(parsed.characters)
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
