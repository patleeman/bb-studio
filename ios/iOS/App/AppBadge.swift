import Foundation
import UserNotifications

/// The app icon's badge: how many conversations need the user across all
/// their Bots (`needsYou.count`). A needs-you push sets it too; the app
/// counts again when the conversations change, on reconnect and after a
/// lock-screen Handled or Snooze.
@MainActor
enum AppBadge {
    private static var pending: Task<Void, Never>?

    /// Counts again shortly; calls close together make one.
    static func refresh(_ client: BBClient) {
        pending?.cancel()
        pending = Task {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            await update(client)
        }
    }

    /// Counts again now. A server that can't count, or can't be reached, leaves the badge as it is.
    static func update(_ client: BBClient) async {
        guard let count = try? await client.needsYouCount() else { return }
        try? await UNUserNotificationCenter.current().setBadgeCount(max(0, count))
    }
}
