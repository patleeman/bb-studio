import Foundation

/// Each conversation's reading spot, and whether its transcript is on
/// screen, so a transcript made while another for the same conversation
/// still shows, or just went, opens where that one was. Opening a
/// conversation afresh still lands at its end.
@MainActor
enum TranscriptReadingSpots {
    struct Spot: Equatable {
        /// Nil: at the end.
        var row: AnyHashable?
        var distance: CGFloat = 0
        var unseen = 0
    }

    /// How soon after the last one went a new transcript counts as its rebuild.
    static let rebuildWindow: TimeInterval = 1.5
    private static var spots: [String: Spot] = [:]
    private static var shown: [String: Int] = [:]
    private static var wentAt: [String: TimeInterval] = [:]

    static func save(_ spot: Spot?, for key: String) { spots[key] = spot ?? Spot() }

    /// Rows that came in below a saved spot since it was saved.
    static func update(unseen: Int, for key: String) {
        guard spots[key]?.row != nil else { return }
        spots[key]?.unseen = unseen
    }

    /// The spot to open at when this appearance rebuilds one that's showing or just went.
    static func rebuilt(_ key: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Spot? {
        let showing = shown[key, default: 0] > 0
        let recent = wentAt[key].map { now - $0 < rebuildWindow } ?? false
        guard showing || recent, let spot = spots[key], spot.row != nil else { return nil }
        return spot
    }

    static func appeared(_ key: String) { shown[key, default: 0] += 1 }

    static func disappeared(_ key: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        shown[key] = max(0, shown[key, default: 0] - 1)
        wentAt[key] = now
    }
}
