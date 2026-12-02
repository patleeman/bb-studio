#if DEBUG || BBSTUDIO_WIDGET_EXTENSION
import AppIntents
import SwiftUI
import WidgetKit

/// One row of the Now & next widget: a timed item of today's, or an untimed one that needs you.
struct NowNextRow: Codable, Hashable, Identifiable {
    var id: String
    var title: String
    var at: Int?
    var end: Int?
    var overdue = false
    var snoozed = false
    var needsYou = false

    init(id: String, title: String, at: Int? = nil, end: Int? = nil, overdue: Bool = false, snoozed: Bool = false, needsYou: Bool = false) {
        self.id = id
        self.title = title
        self.at = at
        self.end = end
        self.overdue = overdue
        self.snoozed = snoozed
        self.needsYou = needsYou
    }

    init(_ row: FeedHomeRow) {
        self.init(id: row.id, title: row.item.title ?? "", at: row.at, end: row.end, overdue: row.overdue, snoozed: row.snoozed, needsYou: row.needsYou)
    }
}

/// What the widget shows, and what it caches: Home's head, as the title-bar line's popover lists it.
struct NowNextFacts: Codable, Hashable {
    /// Today's timed rows, from the top.
    var timed: [NowNextRow]
    /// Untimed items that need you.
    var needing: [NowNextRow]
    var needsYou: Int
    var timeZone: String?

    static let empty = NowNextFacts(timed: [], needing: [], needsYou: 0)

    init(timed: [NowNextRow], needing: [NowNextRow], needsYou: Int, timeZone: String? = nil) {
        self.timed = timed
        self.needing = needing
        self.needsYou = needsYou
        self.timeZone = timeZone
    }

    init(_ home: Studio.FeedHomeOutput) {
        let next = (home.next ?? []).compactMap(FeedHomeRow.init)
        let inbox = (home.inbox ?? []).compactMap(FeedHomeRow.init)
        self.init(timed: next.prefix(8).map(NowNextRow.init), needing: inbox.filter(\.needsYou).prefix(8).map(NowNextRow.init),
                  needsYou: home.needsYou ?? 0, timeZone: home.day?.timeZone)
    }

    var zone: TimeZone { timeZone.flatMap(TimeZone.init(identifier:)) ?? .current }

    /// What a locked phone shows in place of the titles: "2 need you · next 2:00", "Next 2:00"
    /// (the first timed row still to start), "2 need you", or nil when there's neither.
    func lockedSummary(at now: Date) -> String? {
        let ms = Int(now.timeIntervalSince1970 * 1000)
        let next = timed.first { !$0.overdue && ($0.at ?? 0) > ms }?.at
        let parts = [needsYou > 0 ? FeedHomeFormat.needsYouText(needsYou) : nil, next.map { "next \(FeedHomeFormat.clock($0, timeZone: zone))" }]
            .compactMap(\.self)
        guard !parts.isEmpty else { return nil }
        let summary = parts.joined(separator: " · ")
        return summary.prefix(1).uppercased() + summary.dropFirst()
    }

    /// Timed rows still to come or running at `now` (overdue ones stay), then what needs you, up to `limit`.
    func rows(at now: Date, limit: Int) -> [NowNextRow] {
        let ms = Int(now.timeIntervalSince1970 * 1000)
        let timed = timed.filter { $0.overdue || max($0.at ?? 0, $0.end ?? 0) > ms }
        return Array((timed + needing).prefix(limit))
    }
}

struct NowNextEntry: TimelineEntry {
    var serverURL: URL = ServerScope.selectedURL
    var date: Date
    var facts: NowNextFacts
    var stale = false
    /// The Bot it shows, when picked; nil follows the server's.
    var botId: String? = nil

    static let placeholder = NowNextEntry(date: .now, facts: .empty)

    /// Made-up rows for the gallery and the redacted placeholder.
    static func sample(now: Date = .now) -> NowNextEntry {
        let ms = Int(now.timeIntervalSince1970 * 1000)
        let minute = 60_000
        let facts = NowNextFacts(timed: [
            NowNextRow(id: "fd_w1", title: "Forward the tax voucher", at: ms - 20 * 60 * minute, overdue: true),
            NowNextRow(id: "fd_w2", title: "Design sync", at: ms + 12 * minute, end: ms + 42 * minute),
            NowNextRow(id: "fd_w3", title: "Dentist: move to 4:30?", at: ms + 42 * minute, needsYou: true),
            NowNextRow(id: "fd_w4", title: "Contract redlines", at: ms + 132 * minute, snoozed: true),
        ], needing: [NowNextRow(id: "fd_w5", title: "Pick a hotel: A or B?", needsYou: true)], needsYou: 2)
        return NowNextEntry(date: now, facts: facts)
    }
}

struct NowNextProvider: AppIntentTimelineProvider {
    static let cacheKey = "now-next-widget"

    func placeholder(in context: Context) -> NowNextEntry { .sample() }

    func snapshot(for configuration: BotWidgetIntent, in context: Context) async -> NowNextEntry {
        cached(botId: configuration.bot?.id) ?? (context.isPreview ? .sample() : .placeholder)
    }

    func timeline(for configuration: BotWidgetIntent, in context: Context) async -> Timeline<NowNextEntry> {
        let client = BBClient()
        let botId = configuration.bot?.id
        var entry: NowNextEntry
        do {
            let facts = NowNextFacts(try await client.feedHome(botId: botId))
            DiskCache.save(facts, as: Self.key(botId), serverURL: client.baseURL)
            entry = NowNextEntry(date: .now, facts: facts, botId: botId)
        } catch {
            entry = cached(botId: botId) ?? .placeholder
            entry.stale = true
        }
        entry.serverURL = client.baseURL
        if client.baseURL != ServerScope.selectedURL { entry = .placeholder }
        return Timeline(entries: Self.entries(entry), policy: .after(.now + 15 * 60))
    }

    /// The same facts every five minutes for half an hour, so "in 12m" and what's past move on.
    static func entries(_ entry: NowNextEntry, now: Date = .now) -> [NowNextEntry] {
        (0..<6).map { step in
            var each = entry
            each.date = now + Double(step) * 5 * 60
            return each
        }
    }

    static func key(_ botId: String?) -> String { cacheKey + (botId.map { "-" + $0 } ?? "") }

    private func cached(botId: String?) -> NowNextEntry? {
        guard let facts = DiskCache.load(NowNextFacts.self, key: Self.key(botId)) else { return nil }
        return NowNextEntry(date: .now, facts: facts, botId: botId)
    }
}

struct NowNextWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "BBNowNext", intent: BotWidgetIntent.self, provider: NowNextProvider()) { entry in
            NowNextWidgetView(entry: entry).containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Now & next")
        .description("What's next today, and what needs you.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
    }
}

struct NowNextWidgetView: View {
    @Environment(\.widgetFamily) private var widgetFamily
    private let snapshot: NowNextEntry
    /// Set only by the app's `-qaStateDemo widgets-nownext` screenshots; WidgetKit sets the family.
    private let shownFamily: WidgetFamily?

    init(entry: NowNextEntry, family: WidgetFamily? = nil) {
        snapshot = entry
        shownFamily = family
    }

    private var family: WidgetFamily { shownFamily ?? widgetFamily }
    private var entry: NowNextEntry { snapshot.serverURL == ServerScope.selectedURL ? snapshot : .placeholder }

    var body: some View {
        switch family {
        case .accessoryRectangular: NowNextLockView(entry: entry)
        default:
            let limit = family == .systemLarge ? 8 : family == .systemMedium ? 3 : 2
            VStack(alignment: .leading, spacing: family == .systemSmall ? 6 : 8) {
                NowNextHeader(entry: entry, compact: family == .systemSmall)
                let rows = entry.facts.rows(at: entry.date, limit: limit)
                ForEach(rows) { row in NowNextRowView(row: row, entry: entry, compact: family == .systemSmall) }
                if rows.isEmpty {
                    Text("Nothing's next today.").font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .padding(2)
        }
    }
}

/// "Now & next" and "2 need you" (the small size: a dot and the count).
struct NowNextHeader: View {
    let entry: NowNextEntry
    var compact = false

    var body: some View {
        Link(destination: WidgetText.link("feed", serverURL: entry.serverURL)) {
            HStack(spacing: 6) {
                Text("Now & next").font(.caption.weight(.semibold)).lineLimit(1)
                Spacer(minLength: 4)
                if entry.stale { Image(systemName: "wifi.slash").font(.caption2).foregroundStyle(.secondary) }
                if entry.facts.needsYou > 0 {
                    HStack(spacing: 3) {
                        if compact { Circle().frame(width: 5, height: 5) }
                        Text(compact ? "\(entry.facts.needsYou)" : FeedHomeFormat.needsYouText(entry.facts.needsYou))
                    }
                    .font(.caption2.weight(.semibold)).foregroundStyle(.blue)
                    .lineLimit(1)
                    .accessibilityLabel(FeedHomeFormat.needsYouText(entry.facts.needsYou))
                }
            }
        }
    }
}

/// "2:00 Design sync in 12m", "Overdue Forward the tax voucher", "• Pick a hotel" (needs you, no time).
struct NowNextRowView: View {
    let row: NowNextRow
    let entry: NowNextEntry
    var compact = false

    var body: some View {
        Link(destination: WidgetText.link("feed/\(row.id)", serverURL: entry.serverURL)) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(when)
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(row.overdue ? AnyShapeStyle(.red) : row.at == nil ? AnyShapeStyle(.blue) : AnyShapeStyle(.secondary))
                    .frame(width: compact ? 34 : 44, alignment: .leading)
                VStack(alignment: .leading, spacing: 0) {
                    Text(row.title).font(.caption).lineLimit(compact ? 2 : 1)
                    if let soon { Text(soon).font(.caption2.weight(.semibold)).foregroundStyle(.green) }
                }
                Spacer(minLength: 0)
            }
            .opacity(row.snoozed ? 0.6 : 1)
        }
    }

    private var when: String {
        if row.overdue { return "Late" }
        guard let at = row.at else { return "Needs" }
        return FeedHomeFormat.clock(at, timeZone: entry.facts.zone)
    }

    private var soon: String? {
        FeedHomeFormat.soon(at: row.at, end: row.end, overdue: row.overdue, snoozed: row.snoozed,
                            now: Int(entry.date.timeIntervalSince1970 * 1000))
    }
}

/// The Lock Screen: the next thing and when, or how many need you. Its titles are private:
/// while the phone is locked it shows only the counts and the time ("2 need you · next 2:00").
struct NowNextLockView: View {
    let entry: NowNextEntry
    @Environment(\.redactionReasons) private var redaction

    var body: some View {
        let next = entry.facts.rows(at: entry.date, limit: 1).first
        Group {
            if redaction.contains(.privacy) {
                NowNextLockedView(summary: entry.facts.lockedSummary(at: entry.date))
            } else {
                VStack(alignment: .leading, spacing: 1) {
                    Text(entry.facts.needsYou > 0 ? "Next · \(FeedHomeFormat.needsYouText(entry.facts.needsYou))" : "Next")
                        .font(.caption2.weight(.semibold))
                    if let next {
                        Text(next.title).font(.headline).lineLimit(1)
                        if let at = next.at { Text(next.overdue ? "Overdue" : FeedHomeFormat.timeOfDay(at, timeZone: entry.facts.zone)).font(.caption2) }
                    } else {
                        Text("Nothing's next today").font(.caption)
                    }
                }
                .privacySensitive()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(WidgetText.link(next.map { "feed/\($0.id)" } ?? "feed", serverURL: entry.serverURL))
    }
}

/// The locked Lock Screen widget: "Now & next" and the summary, no titles.
struct NowNextLockedView: View {
    let summary: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("Now & next").font(.caption2.weight(.semibold))
            Text(summary ?? "Nothing's next today").font(.subheadline.weight(.semibold)).lineLimit(2)
        }
    }
}
#endif
