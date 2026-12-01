import SwiftUI

/// What an event and an invite share (the contract's `eventFields`).
struct FeedEventFields {
    var title: String
    var start: Date
    var end: Date
    var allDay: Bool
    var location: String?
    var attendees: [String]
    var conflict: (title: String, start: Date, end: Date)?
    var notes: String?

    init(_ p: Studio.FeedEventPayload) {
        self.init(title: p.title, start: p.start, end: p.end, allDay: p.allDay, location: p.location,
                  attendees: (p.attendees ?? []).compactMap(\.name), conflict: p.conflict.map { ($0.title, $0.start, $0.end) }, notes: p.notes)
    }

    init(_ p: Studio.FeedInvitePayload) {
        self.init(title: p.title, start: p.start, end: p.end, allDay: p.allDay, location: p.location,
                  attendees: (p.attendees ?? []).compactMap(\.name), conflict: p.conflict.map { ($0.title, $0.start, $0.end) }, notes: p.notes)
    }

    private init(title: String?, start: Int?, end: Int?, allDay: Bool?, location: String?, attendees: [String],
                 conflict: (String?, Int?, Int?)?, notes: String?) {
        self.title = title ?? ""
        self.start = FeedTime.date(start) ?? .distantPast
        self.end = FeedTime.date(end) ?? self.start
        self.allDay = allDay ?? false
        self.location = location
        self.attendees = attendees
        if let conflict, let title = conflict.0, let start = FeedTime.date(conflict.1), let end = FeedTime.date(conflict.2) {
            self.conflict = (title, start, end)
        }
        self.notes = notes
    }
}

/// A calendar event (2a): the date block, the time, where, who, what it
/// clashes with, and prep notes (whole; one line on Home's card).
struct FeedEventBody: View {
    let context: FeedContext
    let event: FeedEventFields

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedEventHeader(event: event)
            if let location = event.location, !location.isEmpty {
                Label(location, systemImage: "mappin.and.ellipse").font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            if context.full, !event.attendees.isEmpty {
                Label(event.attendees.joined(separator: ", "), systemImage: "person.2").font(.footnote).foregroundStyle(.secondary)
            }
            if let conflict = event.conflict { FeedConflictLine(conflict: conflict) }
            if let notes = event.notes, !notes.isEmpty {
                FeedSunken {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Prep").font(.footnote.weight(.semibold))
                        FeedMarkdown(markdown: notes).font(.subheadline).lineLimit(context.full ? nil : 2)
                    }
                }
            }
        }
    }
}

/// "Overlaps Dentist from 2:30 PM".
struct FeedConflictLine: View {
    let conflict: (title: String, start: Date, end: Date)
    @Environment(\.look) private var look

    var body: some View {
        Label("Overlaps \(conflict.title) from \(conflict.start.formatted(.dateTime.hour().minute()))", systemImage: "exclamationmark.triangle")
            .font(.footnote).foregroundStyle(look.warningText)
    }
}

/// The date block (DEC 2 / Wed) beside the title and the time.
struct FeedEventHeader: View {
    let event: FeedEventFields

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 0) {
                Text(event.start.formatted(.dateTime.month(.abbreviated)).uppercased()).font(.caption2.weight(.bold)).foregroundStyle(.red)
                Text(event.start.formatted(.dateTime.day())).font(.title2.weight(.semibold)).monospacedDigit()
                Text(event.start.formatted(.dateTime.weekday(.abbreviated))).font(.caption2).foregroundStyle(.secondary)
            }
            .frame(width: 46)
            .padding(.vertical, 4)
            .background(.fill.quaternary, in: .rect(cornerRadius: 9))
            .accessibilityElement(children: .combine)
            VStack(alignment: .leading, spacing: 2) {
                Text(event.title).font(.headline)
                Text(FeedTime.range(start: event.start, end: event.end, allDay: event.allDay))
                    .font(.subheadline).foregroundStyle(.secondary).monospacedDigit()
            }
        }
    }
}

/// An invitation (2b): the event, its organizer, and its conflict drawn on
/// a strip of the afternoon. The publisher's primary is usually Propose.
struct FeedInviteBody: View {
    let context: FeedContext
    let payload: Studio.FeedInvitePayload

    var body: some View {
        let event = FeedEventFields(payload)
        VStack(alignment: .leading, spacing: 8) {
            FeedEventHeader(event: event)
            if let organizer = payload.organizer?.name {
                Text(([organizer + " (organizer)"] + event.attendees.filter { $0 != organizer }).joined(separator: ", "))
                    .font(.footnote).foregroundStyle(.secondary).lineLimit(context.full ? nil : 1)
            }
            if let conflict = event.conflict {
                FeedConflictStrip(event: event, conflict: conflict)
                FeedConflictLine(conflict: conflict)
            }
            if context.full, let notes = event.notes, !notes.isEmpty {
                FeedSunken { FeedMarkdown(markdown: notes).font(.subheadline) }
            }
        }
    }
}

/// The conflict timeline: an hour axis, what's already there, and the new
/// event, the overlap marked.
struct FeedConflictStrip: View {
    let event: FeedEventFields
    let conflict: (title: String, start: Date, end: Date)
    @Environment(\.look) private var look

    private var window: (start: Date, end: Date) { FeedConflictStrip.window(event.start, event.end, conflict.start, conflict.end) }

    /// Whole hours around both, an hour either side.
    static func window(_ a: Date, _ b: Date, _ c: Date, _ d: Date, calendar: Calendar = .current) -> (start: Date, end: Date) {
        let first = min(a, c), last = max(b, d)
        let start = calendar.dateInterval(of: .hour, for: first)?.start.addingTimeInterval(-3600) ?? first
        let endHour = calendar.dateInterval(of: .hour, for: last.addingTimeInterval(-1))?.end ?? last
        return (start, endHour.addingTimeInterval(3600))
    }

    var body: some View {
        let window = window
        let span = max(window.end.timeIntervalSince(window.start), 1)
        GeometryReader { proxy in
            let x = { (date: Date) in CGFloat(date.timeIntervalSince(window.start) / span) * proxy.size.width }
            ZStack(alignment: .topLeading) {
                FeedHourAxis(start: window.start, end: window.end, width: proxy.size.width)
                bar(conflict.title, from: x(conflict.start), to: x(conflict.end), y: 18, fill: Color.secondary.opacity(0.25))
                bar(event.title, from: x(event.start), to: x(event.end), y: 44, fill: look.accent.opacity(0.35))
                let overlapStart = max(event.start, conflict.start), overlapEnd = min(event.end, conflict.end)
                if overlapStart < overlapEnd {
                    Rectangle().fill(look.error.opacity(0.25))
                        .frame(width: max(2, x(overlapEnd) - x(overlapStart)), height: 52)
                        .offset(x: x(overlapStart), y: 18)
                }
            }
        }
        .frame(height: 72)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(event.title) overlaps \(conflict.title)")
        .accessibilityIdentifier("feedConflict")
    }

    private func bar(_ title: String, from: CGFloat, to: CGFloat, y: CGFloat, fill: Color) -> some View {
        Text(title).font(.caption2.weight(.medium)).lineLimit(1).padding(.horizontal, 4)
            .frame(width: max(to - from, 4), height: 22, alignment: .leading)
            .background(fill, in: .rect(cornerRadius: 5))
            .offset(x: from, y: y)
    }
}

struct FeedHourAxis: View {
    let start: Date
    let end: Date
    let width: CGFloat

    var body: some View {
        let hours = Int(end.timeIntervalSince(start) / 3600)
        let step = max(1, hours / 5)
        ForEach(Array(stride(from: 0, through: hours, by: step)), id: \.self) { hour in
            Text(start.addingTimeInterval(Double(hour) * 3600).formatted(.dateTime.hour()))
                .font(.caption2).foregroundStyle(.secondary).fixedSize()
                .offset(x: min(CGFloat(hour) / CGFloat(max(hours, 1)) * width, width - 28))
        }
    }
}

/// Markdown, inline (bold, links, code); a block that doesn't parse shows as plain text.
struct FeedMarkdown: View {
    let markdown: String

    var body: some View {
        Text((try? AttributedString(markdown: markdown, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(markdown))
    }
}
