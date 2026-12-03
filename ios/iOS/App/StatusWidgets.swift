import WidgetKit

/// Asks the home and lock screen widgets to redraw when the counts they show change.
@MainActor
enum StatusWidgets {
    private static var lastKey = ""
    private static var nowNextKey = ""

    static func reset() {
        lastKey = ""
        WidgetCenter.shared.reloadAllTimelines()
    }

    static func reloadIfChanged(_ threads: [ThreadEntry], needs: NeedsYouCount? = nil) {
        let summary = ThreadSummary(threads)
        let key = (summary.needsYou + summary.running).map { "\($0.id):\($0.status)" }.joined(separator: ",")
            + "|\(needs?.count ?? -1):\(needs?.reason ?? "")"
        guard key != lastKey else { return }
        lastKey = key
        WidgetCenter.shared.reloadAllTimelines()
    }

    /// Now & next redraws when the head of Home's Now & next changes.
    static func reloadNowNextIfChanged(_ home: Studio.FeedHomeOutput) {
        let key = (home.next ?? []).map { "\($0.item?.id ?? ""):\($0.at ?? 0):\($0.snoozed == true):\($0.item?.title ?? "")" }.joined(separator: ",")
        guard key != nowNextKey else { return }
        nowNextKey = key
        WidgetCenter.shared.reloadTimelines(ofKind: "BBNowNext")
    }
}
