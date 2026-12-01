import Foundation

/// One Snooze menu choice: its name, when the item comes back, and that time as the menu shows it.
struct FeedSnoozeChoice: Identifiable, Equatable {
    enum Kind: String { case laterToday, thisEvening, tomorrow, nextWeek }
    var kind: Kind
    var until: Date
    var id: String { kind.rawValue }

    var title: String {
        switch kind {
        case .laterToday: "Later today"
        case .thisEvening: "This evening"
        case .tomorrow: "Tomorrow"
        case .nextWeek: "Next week"
        }
    }
}

/// The Snooze menu's times, computed on the phone in its own time zone
/// (feed PLAN: Later today / This evening, hidden after 6 PM / Tomorrow /
/// Next week / Pick a time…), the same as the desktop's
/// (plugins/packages/bb-studio/src/feed/ui/snooze.ts).
///
/// - Later today: three hours on, at the next whole hour; not past 10 PM.
/// - This evening: 7 PM, until 6 PM (after that Later today covers it).
/// - Tomorrow: 9 AM the next day.
/// - Next week: 9 AM next Monday (a week on, on a Monday).
enum FeedSnooze {
    static let eveningHour = 19
    /// "This evening" is hidden from this hour on.
    static let eveningCutoff = 18
    static let morningHour = 9
    /// "Later today" never lands later than this.
    static let lateLimitHour = 22

    static func choices(now: Date, calendar: Calendar = .current) -> [FeedSnoozeChoice] {
        var choices: [FeedSnoozeChoice] = []
        let today = calendar.startOfDay(for: now)
        let hour = calendar.component(.hour, from: now)
        if let later = laterToday(now: now, calendar: calendar) {
            choices.append(FeedSnoozeChoice(kind: .laterToday, until: later))
        }
        if hour < eveningCutoff, let evening = calendar.date(bySettingHour: eveningHour, minute: 0, second: 0, of: today) {
            choices.append(FeedSnoozeChoice(kind: .thisEvening, until: evening))
        }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: today),
           let morning = calendar.date(bySettingHour: morningHour, minute: 0, second: 0, of: tomorrow) {
            choices.append(FeedSnoozeChoice(kind: .tomorrow, until: morning))
        }
        if let monday = nextMonday(after: today, calendar: calendar),
           let morning = calendar.date(bySettingHour: morningHour, minute: 0, second: 0, of: monday) {
            choices.append(FeedSnoozeChoice(kind: .nextWeek, until: morning))
        }
        return choices
    }

    /// Three hours on, rounded up to the hour; nil when that's past 10 PM or tomorrow.
    static func laterToday(now: Date, calendar: Calendar = .current) -> Date? {
        guard let later = calendar.date(byAdding: .hour, value: 3, to: now) else { return nil }
        var parts = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: later)
        let whole = parts.minute == 0 && parts.second == 0
        parts.minute = 0
        parts.second = 0
        guard var rounded = calendar.date(from: parts) else { return nil }
        if !whole, let next = calendar.date(byAdding: .hour, value: 1, to: rounded) { rounded = next }
        guard calendar.isDate(rounded, inSameDayAs: now),
              let limit = calendar.date(bySettingHour: lateLimitHour, minute: 0, second: 0, of: now), rounded <= limit
        else { return nil }
        return rounded
    }

    /// The first Monday after `day` (a week on when `day` is a Monday).
    static func nextMonday(after day: Date, calendar: Calendar = .current) -> Date? {
        let weekday = calendar.component(.weekday, from: day)  // 1 = Sunday, 2 = Monday
        let ahead = (2 - weekday + 7) % 7
        return calendar.date(byAdding: .day, value: ahead == 0 ? 7 : ahead, to: calendar.startOfDay(for: day))
    }

    /// The menu's time beside a choice: "9:00 PM", "Wed 9:00 AM".
    static func menuTime(_ date: Date, now: Date, calendar: Calendar = .current) -> String {
        let time = date.formatted(.dateTime.hour().minute())
        return calendar.isDate(date, inSameDayAs: now) ? time : date.formatted(.dateTime.weekday(.abbreviated)) + " " + time
    }

    /// The toast after snoozing: "Back at 9:00 PM", "Back tomorrow at 9:00 AM", "Back Mon, Dec 7 at 9:00 AM".
    static func toast(_ date: Date, now: Date, calendar: Calendar = .current) -> String {
        let time = date.formatted(.dateTime.hour().minute())
        if calendar.isDate(date, inSameDayAs: now) { return "Back at \(time)" }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(date, inSameDayAs: tomorrow) {
            return "Back tomorrow at \(time)"
        }
        return "Back \(date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())) at \(time)"
    }
}
