import WidgetKit

/// Asks the home and lock screen widgets to redraw.
@MainActor
enum StatusWidgets {
    static func reset() {
        WidgetCenter.shared.reloadAllTimelines()
    }
}
