import UIKit
import UserNotifications

/// Lock-screen actions on BB pushes. The relay (packages/bb-studio-mobile/apns.ts) picks the category.
enum NotificationActions {
    static let approve = "BB_APPROVE"
    static let deny = "BB_DENY"
    static let reply = "BB_REPLY_TEXT"
    /// `BB_CHOICE_<index>`: an option button added by the notification extension.
    static let choicePrefix = "BB_CHOICE_"
    /// A Needs-you item's finish (its `handled` action) and Snooze 1 hour.
    static let handled = "BB_FEED_HANDLED"
    static let snooze = "BB_FEED_SNOOZE"
    static let snoozeFor: TimeInterval = 60 * 60

    static func register() {
        let fixed = categories()
        // Keep the extension's option categories, or delivered questions lose their buttons.
        let center = UNUserNotificationCenter.current()
        center.getNotificationCategories { existing in
            center.setNotificationCategories(fixed.union(existing.filter {
                $0.identifier.hasPrefix("BB_CHOICE.")
            }))
        }
    }

    /// The fixed categories the relay names in `aps.category`.
    static func categories() -> Set<UNNotificationCategory> {
        let approve = UNNotificationAction(
            identifier: approve, title: "Approve", options: [.authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "checkmark"))
        let deny = UNNotificationAction(
            identifier: deny, title: "Deny", options: [.destructive, .authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "xmark"))
        let approvePlan = UNNotificationAction(
            identifier: Self.approve, title: "Approve plan", options: [.authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "checkmark"))
        let keepPlanning = UNNotificationAction(
            identifier: Self.deny, title: "Keep planning", options: [.authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "pencil"))
        let answer = UNTextInputNotificationAction(
            identifier: reply, title: "Answer", options: [.authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "text.bubble"), textInputButtonTitle: "Send",
            textInputPlaceholder: "Your answer")
        let replyAction = UNTextInputNotificationAction(
            identifier: reply, title: "Reply", options: [.authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "arrowshape.turn.up.left"), textInputButtonTitle: "Send",
            textInputPlaceholder: "Reply")
        let handled = UNNotificationAction(
            identifier: handled, title: "Handled", options: [.authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "checkmark.circle"))
        let snooze = UNNotificationAction(
            identifier: snooze, title: "Snooze 1 hour", options: [.authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "moon"))
        let fixed: Set = [
            UNNotificationCategory(identifier: "BB_APPROVAL", actions: [approve, deny], intentIdentifiers: []),
            UNNotificationCategory(identifier: "BB_PLAN", actions: [approvePlan, keepPlanning], intentIdentifiers: []),
            UNNotificationCategory(identifier: "BB_QUESTION", actions: [answer], intentIdentifiers: []),
            // A finished turn (the Bot's messages included): the reply is sent to the thread.
            UNNotificationCategory(identifier: "BB_REPLY", actions: [replyAction], intentIdentifiers: []),
            // The extension swaps in a per-options category; this is the fallback if it doesn't run.
            UNNotificationCategory(identifier: "BB_CHOICE", actions: [answer], intentIdentifiers: []),
            // A feed item that needs you (`feedItemId`): close it as handled, or snooze it.
            UNNotificationCategory(identifier: "BB_NEEDS_YOU", actions: [handled, snooze], intentIdentifiers: []),
        ]
        return fixed
    }

    /// Categories that ask something of the user.
    static let askCategories = ["BB_APPROVAL", "BB_PLAN", "BB_QUESTION", "BB_CHOICE"]

    /// How a push shows while the app is open. A plain reply (`turn-finished`
    /// without an ask's category) goes to the list only: the user is already in
    /// the app. Needs-you, asks, approvals, errors and the rest still banner and
    /// sound. `category` is `content.categoryIdentifier`; `aps.category` and the
    /// relay's `category` field count too.
    static func foregroundOptions(_ info: [AnyHashable: Any], category: String?) -> UNNotificationPresentationOptions {
        let kind = info["kind"] as? String
        guard kind == "turn-finished" else { return [.banner, .sound] }
        let categories = [category, (info["aps"] as? [String: Any])?["category"] as? String, info["category"] as? String]
            .compactMap { $0 }
        let asks = categories.contains { name in
            askCategories.contains { name == $0 || name.hasPrefix($0 + ".") }
        }
        return asks ? [.banner, .sound] : [.list]
    }

    /// Runs a lock-screen action. Returns false when the app should open the thread instead.
    static func handle(_ response: UNNotificationResponse) async -> Bool {
        let info = response.notification.request.content.userInfo
        if [handled, snooze].contains(response.actionIdentifier) { return await handleFeed(response.actionIdentifier, info) }
        guard let threadId = info["threadId"] as? String else { return false }
        let interactionId = info["interactionId"] as? String
        guard [approve, deny, reply].contains(response.actionIdentifier) || response.actionIdentifier.hasPrefix(choicePrefix) else { return false }
        let client = BBClient()
        do {
            try await client.validateNotificationOrigin(info["serverId"] as? String)
            switch response.actionIdentifier {
            case approve, deny:
                guard let interactionId else { return false }
                let approving = response.actionIdentifier == approve
                do {
                    try await resolveApproval(info, threadId: threadId, interactionId: interactionId, approve: approving,
                                              plan: response.notification.request.content.categoryIdentifier == "BB_PLAN", client: client)
                } catch {
                    await confirm(threadId, approvalFailure(error, approve: approving), serverId: info["serverId"] as? String)
                }
            case let action where action.hasPrefix(choicePrefix):
                guard let interactionId, let index = Int(action.dropFirst(choicePrefix.count)) else { return false }
                let interaction = try await client.pendingInteraction(threadId: threadId, interactionId: interactionId)
                guard let question = interaction.allQuestions?.first,
                    let options = question.options, options.indices.contains(index)
                else {
                    await confirm(threadId, "That question isn't waiting anymore. Tap to open the thread.", serverId: info["serverId"] as? String)
                    return true
                }
                try await client.settle(interaction, interaction.answer([question.id: InteractionAnswer(selected: [options[index].value])]))
            case reply:
                let text = (response as? UNTextInputNotificationResponse)?.userText
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !text.isEmpty else { return true }
                if let interactionId {
                    let interaction = try await client.pendingInteraction(threadId: threadId, interactionId: interactionId)
                    guard let resolution = interaction.textAnswer(text)
                    else {
                        await confirm(threadId, "Couldn't answer from here. Tap to open the thread.", serverId: info["serverId"] as? String)
                        return true
                    }
                    try await client.settle(interaction, resolution)
                } else {
                    try await client.send(threadId, text: text)
                }
            default:
                return false
            }
        } catch {
            await confirm(threadId, "Didn't go through: \(BBClient.describe(error))", serverId: info["serverId"] as? String)
        }
        return true
    }

    /// Handled or Snooze 1 hour on a Needs-you item; false (open it) without its id. An item
    /// already closed (answered at the desk, on another device) drops the action quietly.
    /// Either way the badge is counted again.
    static func handleFeed(_ action: String, _ info: [AnyHashable: Any], now: Date = Date(), client: BBClient = BBClient()) async -> Bool {
        guard let itemId = info["feedItemId"] as? String else { return false }
        let serverId = info["serverId"] as? String
        let failed = { (error: Error) in
            await confirm(info["threadId"] as? String ?? "", "Didn't go through: \(BBClient.describe(error)) Tap to open it.", serverId: serverId,
                          feedItemId: itemId)
        }
        do {
            try await client.validateNotificationOrigin(serverId)
        } catch {
            await failed(error)
            return true
        }
        if await closed(itemId, client: client) {
            await AppBadge.update(client)
            return true
        }
        do {
            if action == snooze {
                _ = try await client.feedSnooze(itemId, until: now.addingTimeInterval(snoozeFor))
            } else {
                _ = try await client.feedAct(itemId, action: "handled", edits: [:])
            }
        } catch {
            // It may have closed on the way.
            if await !closed(itemId, client: client) { await failed(error) }
        }
        await AppBadge.update(client)
        return true
    }

    /// Whether a lock-screen action on the item still has something to do: it is open or snoozed.
    static func acts(on item: Studio.FeedItem?) -> Bool {
        item?.state == .new || item?.state == .snoozed
    }

    /// The item is gone or closed; false when that can't be told (the server can't be reached).
    private static func closed(_ itemId: String, client: BBClient) async -> Bool {
        do { return !acts(on: try await client.feedItem(itemId)) } catch { return false }
    }

    static func resolveApproval(_ info: [AnyHashable: Any], threadId: String, interactionId: String, approve: Bool,
                                plan: Bool, client: BBClient) async throws {
        if !plan, let worker = try await workerThread(info, threadId: threadId, client: client) {
            _ = try await client.resolveWorkerApproval(workerThreadId: worker, interactionId: interactionId,
                                                       decision: approve ? .allowOnce : .deny)
        } else {
            try await client.resolve(threadId: threadId, interactionId: interactionId, decision: approve ? "allow_once" : "deny")
        }
    }

    static func workerThread(_ info: [AnyHashable: Any], threadId: String, client: BBClient) async throws -> String? {
        if let id = info["workerId"] as? String, !id.isEmpty { return id }
        do {
            return try await client.workerInfo(threadId: threadId, mainThreadId: nil) == nil ? nil : threadId
        } catch where BBClient.isMissingRPC(error) {
            return nil
        }
    }

    static func approvalFailure(_ error: Error, approve: Bool) -> String {
        "\(approve ? "Approve" : "Deny") didn't go through, and nothing was queued. \(BBClient.describe(error)) Tap to open the thread."
    }

    /// Removes delivered notifications for threads that were read or answered,
    /// here or (by the relay's silent push) on another device.
    static func clear(threadIds: Set<String>, serverId: String? = nil, client: BBClient = BBClient()) async {
        let origin: String?
        if let serverId { origin = serverId } else { origin = try? await client.mobileServerIdentity() }
        guard let origin else { return }
        let center = UNUserNotificationCenter.current()
        let identifiers = await center.deliveredNotifications()
            .filter { matchesClear($0.request.content.userInfo, threadIds: threadIds, serverId: origin) }
            .map(\.request.identifier)
        if !identifiers.isEmpty { center.removeDeliveredNotifications(withIdentifiers: identifiers) }
    }

    static func matchesClear(_ info: [AnyHashable: Any], threadIds: Set<String>, serverId: String) -> Bool {
        info["serverId"] as? String == serverId &&
            ((info["threadId"] as? String).map(threadIds.contains) ?? false)
    }

    /// A quiet follow-up notification when an action fails.
    static func confirm(_ threadId: String, _ body: String, serverId: String?, feedItemId: String? = nil) async {
        let content = UNMutableNotificationContent()
        content.title = "BB"
        content.body = body
        content.userInfo = ["threadId": threadId]
        if let serverId { content.userInfo["serverId"] = serverId }
        if let feedItemId { content.userInfo["feedItemId"] = feedItemId }
        content.threadIdentifier = threadId
        try? await UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }
}
