import Foundation
import SwiftUI

/// A Bot's feed on the phone: the overview (`feed.overview`), reloaded on
/// `feed-changed` and on reconnect, and every action on an item. Snooze, a
/// close action (Done, Complete, Won't do) and 👎 take the item off at once
/// and say so in a toast with Undo
/// (`feed.reopen`). Edits typed here are kept per item, saved with
/// `feed.edit` once typing pauses, and travel with the primary action.
@MainActor @Observable
final class FeedStore {
    let botId: String
    private let client: BBClient

    private(set) var overview: Studio.FeedOverviewOutput?
    private(set) var error: String?
    /// Items taken off by hand until the server agrees (Snooze, Done, 👎).
    private(set) var hidden: Set<String> = []
    /// Items fetched one by one (a pushed item not in the overview: snoozed, or opened from a link).
    private(set) var extra: [String: Studio.FeedItem] = [:]
    /// Edits typed on this device, by item, then field path.
    private(set) var drafts: [String: [String: JSONValue]] = [:]
    /// The last thing taken off, with its Undo.
    var toast: FeedToast?
    /// An action that failed to reach the server, shown on the item.
    private(set) var failures: [String: String] = [:]
    /// A failed outcome (by its time) the user has since changed the answer for:
    /// its note is stale. The server drops it with the edit's save.
    private var movedPast: [String: Int] = [:]

    private var listener: UUID?
    private weak var realtime: BBRealtime?
    private var reload: Task<Void, Never>?
    private var saves: [String: Task<Void, Never>] = [:]
    /// Hides sent but not yet answered: a reload in between mustn't bring them back.
    private var pendingHides: Set<String> = []

    private static var stores: [String: FeedStore] = [:]

    /// One store per Bot and server: Home, the open Duo's column and a pushed item share it.
    static func shared(botId: String, client: BBClient) -> FeedStore {
        let key = client.baseURL.absoluteString + "|" + botId
        if let store = stores[key], store.client === client { return store }
        let store = FeedStore(botId: botId, client: client)
        stores[key] = store
        return store
    }

    init(botId: String, client: BBClient) {
        self.botId = botId
        self.client = client
    }

    // MARK: What shows

    var loaded: Bool { overview != nil }

    /// Open items, in the server's order, less those taken off here.
    var items: [Studio.FeedItem] {
        (overview?.items ?? []).filter { !hidden.contains($0.id ?? "") }
    }

    /// Publishers on probation: their items, folded under their names at the bottom.
    var held: [Studio.FeedOverviewOutputHeldItem] {
        (overview?.held ?? []).compactMap { group in
            var group = group
            group.items = group.items?.filter { !hidden.contains($0.id ?? "") }
            return group.items?.isEmpty == false ? group : nil
        }
    }

    var snoozed: [Studio.FeedItem] { overview?.snoozed ?? [] }
    var doneToday: Int { overview?.doneToday ?? 0 }

    func item(_ id: String) -> Studio.FeedItem? {
        let all = (overview?.items ?? []) + (overview?.held ?? []).flatMap { $0.items ?? [] } + (overview?.snoozed ?? [])
        return all.first { $0.id == id } ?? extra[id]
    }

    /// Where an item sits among the open ones ("2 of 6"), when it's open.
    func position(_ id: String) -> (index: Int, count: Int)? {
        let open = items
        return open.firstIndex { $0.id == id }.map { ($0 + 1, open.count) }
    }

    // MARK: Loading

    /// Listens for `feed-changed` (this Bot's) and reconnects.
    func attach(_ realtime: BBRealtime) {
        guard self.realtime !== realtime else { return }
        if let listener { self.realtime?.removeListener(listener) }
        self.realtime = realtime
        let botId = botId
        listener = realtime.listen { [weak self] event in
            switch event {
            case .pluginSignal("studio", Studio.Channel.feed_changed, let payload):
                if let changed = payload["botId"]?.stringValue, changed != botId { return }
                self?.scheduleReload()
            case .connected:
                self?.scheduleReload()
            default:
                break
            }
        }
    }

    func load() async {
        do {
            let next = try await client.feedOverview(botId: botId)
            overview = next
            error = nil
            // Hidden only while its call is on the way: after that the server's list is the truth
            // (gone once it's done; back if it was reopened elsewhere).
            hidden.formIntersection(pendingHides)
            let open = Set((next.items ?? []).compactMap(\.id) + (next.held ?? []).flatMap { $0.items ?? [] }.compactMap(\.id))
            for id in extra.keys where open.contains(id) { extra[id] = nil }
        } catch {
            if overview == nil { self.error = BBClient.describe(error, server: client.baseURL) }
        }
    }

    /// One item, for a pushed screen that isn't in the overview (snoozed, done, from a link).
    func fetch(_ id: String) async {
        guard let item = try? await client.feedItem(id) else { return }
        replace(item)
        if item.state != .new || !(overview?.items ?? []).contains(where: { $0.id == id }) { extra[id] = item }
    }

    /// Bursts of `feed-changed` (a publisher writing several items) load once.
    private func scheduleReload() {
        reload?.cancel()
        reload = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            await self?.load()
        }
    }

    /// An item the server sent back, wherever it's shown: open, held, snoozed, or fetched alone.
    private func replace(_ item: Studio.FeedItem) {
        guard let id = item.id else { return }
        if extra[id] != nil { extra[id] = item }
        guard var overview else { return }
        if let at = overview.items?.firstIndex(where: { $0.id == id }) { overview.items?[at] = item }
        for group in (overview.held ?? []).indices {
            if let at = overview.held?[group].items?.firstIndex(where: { $0.id == id }) { overview.held?[group].items?[at] = item }
        }
        if let at = overview.snoozed?.firstIndex(where: { $0.id == id }) {
            // Reopened or done elsewhere: no longer counted as snoozed.
            if item.state == .snoozed { overview.snoozed?[at] = item } else { overview.snoozed?.remove(at: at) }
        }
        self.overview = overview
    }

    // MARK: Edits

    /// A field's value: typed here, else saved on the item (from any device),
    /// else what the card shows chosen untouched (a decision's recommended option).
    func edit(_ item: Studio.FeedItem, _ key: String) -> JSONValue? {
        drafts[item.id ?? ""]?[key] ?? item.edit(key)?.json ?? item.defaultEdits[key]?.json
    }

    func editText(_ item: Studio.FeedItem, _ key: String) -> String? {
        edit(item, key)?.stringValue
    }

    /// Sets a field; saved with `feed.edit` once typing pauses for a second.
    func setEdit(_ item: Studio.FeedItem, _ key: String, _ value: JSONValue) {
        guard let id = item.id else { return }
        drafts[id, default: [:]][key] = value
        if let outcome = item.outcome, outcome.ok == false, let at = outcome.at { movedPast[id] = at }
        saves[id]?.cancel()
        saves[id] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            await self?.saveEdits(id)
        }
    }

    private func saveEdits(_ id: String) async {
        guard let edits = drafts[id], !edits.isEmpty else { return }
        if let item = try? await client.feedEdit(id, edits: edits) { replace(item) }
    }

    /// Everything edited: what's saved on the item, then what's typed here.
    private func allEdits(_ item: Studio.FeedItem) -> [String: JSONValue] {
        var edits = (item.edits ?? [:]).mapValues(\.json)
        for (key, value) in drafts[item.id ?? ""] ?? [:] { edits[key] = value }
        return edits
    }

    /// What an action sends: on the primary, what the card shows chosen
    /// untouched first, so what's shown selected is exactly what's sent.
    func sendEdits(_ item: Studio.FeedItem, action: String) -> [String: JSONValue] {
        var edits = action == item.cardActions.first?.id ? item.defaultEdits.mapValues(\.json) : [:]
        for (key, value) in allEdits(item) { edits[key] = value }
        return edits
    }

    /// Why the primary can't go yet (a decision with no choice), or nil.
    func primaryBlocked(_ item: Studio.FeedItem) -> String? {
        item.primaryBlocked(sendEdits(item, action: item.cardActions.first?.id ?? ""))
    }

    /// The publisher's failure note, unless the user has changed the answer since.
    func failedOutcome(_ item: Studio.FeedItem) -> Studio.FeedItemOutcome? {
        guard let outcome = item.outcome, outcome.ok == false else { return nil }
        if let at = outcome.at, movedPast[item.id ?? ""] == at { return nil }
        return outcome
    }

    // MARK: Actions

    /// Sends an action (with the edits) to the publisher; the item shows Working… until it resolves.
    /// `extra` adds edits for this action only (a digest entry's Undo).
    func act(_ item: Studio.FeedItem, action: String, extra: [String: JSONValue] = [:], input: FeedActionInput? = nil) async {
        guard let id = item.id else { return }
        saves[id]?.cancel()
        failures[id] = nil
        var edits = sendEdits(item, action: action)
        for (key, value) in extra { edits[key] = value }
        do {
            if let next = try await client.feedAct(id, action: action, edits: edits, input: input) { replace(next) }
            if extra.isEmpty { drafts[id] = nil }
        } catch {
            failures[id] = BBClient.describe(error, server: client.baseURL)
        }
    }

    /// Forward's recipients for what's typed (`feed.recipients.search`); nil when the call failed (the typed address still works).
    func searchRecipients(_ item: Studio.FeedItem, action: FeedCardAction, query: String) async -> FeedRecipientLookup? {
        guard let id = item.id else { return nil }
        return try? await client.feedRecipientsSearch(id, action: action.id, query: query)
    }

    func snooze(_ item: Studio.FeedItem, until: Date, now: Date = Date()) {
        takeOff(item, message: FeedSnooze.toast(until, now: now)) { client, id in try await client.feedSnooze(id, until: until) }
    }

    /// A close action (Done, Complete, Won't do, an event's call link once
    /// open): off at once, with its outcome and Undo. A server before actions closes it with `feed.done`.
    func close(_ item: Studio.FeedItem, _ action: FeedCardAction, input: FeedActionInput? = nil) {
        let message = action.viaDone ? Self.doneMessage(action.label) : FeedCardAction.outcomeWords(action.outcome ?? "done")
        let edits = sendEdits(item, action: action.id)
        takeOff(item, message: message) { client, id in
            action.viaDone ? try await client.feedDone(id) : try await client.feedAct(id, action: action.id, edits: edits, input: input)
        }
    }

    /// "Archived", "Completed", "Declined"; "Done" for Done.
    nonisolated static func doneMessage(_ label: String?) -> String {
        guard let label, !label.isEmpty, label.lowercased() != "done" else { return "Done" }
        return label.hasSuffix("e") ? label + "d" : label + "ed"
    }

    /// 👍 (stays), or 👎 with what was off: the card folds into the toast's line, and Undo clears the 👎.
    func feedback(_ item: Studio.FeedItem, up: Bool, reason: FeedDownReason? = nil, note: String? = nil) async {
        guard let id = item.id else { return }
        if up {
            if let output = try? await client.feedFeedback(id, up: item.feedback == .up ? nil : true), let next = output.item { replace(next) }
            return
        }
        let publisher = item.publisher?.title ?? "The publisher"
        takeOff(item, message: "Got it. \(publisher) will hear what was off.", undoFeedback: true) { client, id in
            _ = try await client.feedFeedback(id, up: false, reason: reason?.rawValue, note: note)
            return try await client.feedDismiss(id)
        }
    }

    /// Back in the feed: Undo, or "Bring back" on a snoozed item.
    func reopen(_ id: String, clearFeedback: Bool = false) async {
        toast = nil
        do {
            if clearFeedback { _ = try await client.feedFeedback(id, up: nil) }
            if let item = try await client.feedReopen(id) { replace(item) }
            hidden.remove(id)
            await load()
        } catch {
            failures[id] = BBClient.describe(error, server: client.baseURL)
        }
    }

    private func takeOff(_ item: Studio.FeedItem, message: String, undoFeedback: Bool = false,
                         _ call: @escaping (BBClient, String) async throws -> Studio.FeedItem?) {
        guard let id = item.id else { return }
        withAnimation(.snappy) { _ = hidden.insert(id) }
        pendingHides.insert(id)
        toast = FeedToast(itemId: id, message: message, undoFeedback: undoFeedback)
        let client = client
        Task {
            defer { pendingHides.remove(id) }
            do {
                if let next = try await call(client, id) { replace(next) }
            } catch {
                withAnimation(.snappy) { _ = hidden.remove(id) }
                if toast?.itemId == id { toast = nil }
                failures[id] = BBClient.describe(error, server: client.baseURL)
            }
        }
    }

    func clearFailure(_ id: String) { failures[id] = nil }
}

/// The toast after taking an item off: what happened, and Undo.
struct FeedToast: Equatable, Identifiable {
    var itemId: String
    var message: String
    var undoFeedback = false
    var id: String { itemId + message }
}

/// What a 👎 says was off (the contract's `feedDownReason`).
enum FeedDownReason: String, CaseIterable, Identifiable {
    case kind, draft, time, often, other
    var id: String { rawValue }

    var title: String {
        switch self {
        case .kind: "Don't propose this kind"
        case .draft: "Wrong draft"
        case .time: "Wrong time"
        case .often: "Too often"
        case .other: "Something else"
        }
    }
}
