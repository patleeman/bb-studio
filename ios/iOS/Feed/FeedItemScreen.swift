import SwiftUI

/// Where feed items open: pushed on Home's stack (the open Duo's right page).
@MainActor
enum FeedNav {
    /// Opens an item; one item replaces another on top, so J/K-style moves don't pile up a stack.
    static func open(_ id: String) {
        Router.shared.feed(id)
    }

    /// The item was acted on, snoozed or done: back to Home, or beside
    /// two pages, on to the next one.
    static func leave(_ id: String, next: String?, splits: Bool) {
        let router = Router.shared
        guard case .feedItem(let shown)? = router.feedPath.last, shown == id else { return }
        if splits, let next {
            router.feedPath[router.feedPath.count - 1] = .feedItem(id: next)
        } else {
            router.feedPath.removeLast()
        }
    }

    /// A deep view (`link.href`, a link action): pushed when it's something the app shows, else wherever it opens.
    static func follow(_ href: String, app: AppModel) {
        guard let target = Links.parse(href, origin: app.client.baseURL) else { return app.flash("That link doesn't open on the phone.") }
        app.openLink(target) { route in
            Router.shared.tab = .home
            Router.shared.push(route)
        }
    }

    /// The open item after `id` (or before it, when it's last).
    static func next(after id: String, in items: [Studio.FeedItem]) -> String? {
        guard let at = items.firstIndex(where: { $0.id == id }) else { return items.first?.id }
        let rest = items.filter { $0.id != id }
        guard !rest.isEmpty else { return nil }
        return rest[min(at, rest.count - 1)].id
    }
}

/// An item opened whole (12c): its card at full size, its link and 👍/👎,
/// and Ask about this and the actions at the foot (⋯ and the first two,
/// the primary on the right): pinned there on an iPhone and the Duo in
/// one column (folded, or open with the hinge across), by the thumb, with the item scrolling above; under the card on the
/// open Duo's right page. While Ask has the keyboard (or its answer is
/// coming) the pinned actions step aside; while its draft has the keyboard
/// the foot is Done and the primary, kept above the keyboard. Open a moment, it's marked read.
struct FeedItemScreen: View {
    let itemId: String
    let store: FeedStore
    @EnvironmentObject private var app: AppModel
    @Environment(\.shellPosture) private var posture
    @State private var editing = false
    @State private var fetched = false

    var body: some View {
        Group {
            if let item = store.item(itemId) {
                FeedItemPage(item: item, store: store, editing: $editing, leave: leave)
            } else if fetched {
                ContentUnavailableView("It's gone", systemImage: "tray", description: Text("Its publisher resolved it, or it expired."))
            } else {
                ProgressView()
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("feedItemScreen")
        .task(id: itemId) {
            store.attach(app.realtime)
            if store.item(itemId) == nil || !store.loaded { await store.fetch(itemId) }
            fetched = true
        }
        .onChange(of: store.hidden.contains(itemId)) { _, hidden in if hidden { leave() } }
    }

    private var title: String {
        if editing { return "Editing" }
        guard let position = store.position(itemId) else { return "" }
        return "\(position.index) of \(position.count)"
    }

    private func leave() {
        editing = false
        FeedNav.leave(itemId, next: FeedNav.next(after: itemId, in: store.items), splits: posture.splitsWorkbench)
    }
}

/// The page itself: one level of the screen's type.
struct FeedItemPage: View {
    let item: Studio.FeedItem
    let store: FeedStore
    @Binding var editing: Bool
    let leave: () -> Void
    @State private var askingWhy = false
    @State private var chat: FeedAskAbout?
    @FocusState private var asking: Bool
    @EnvironmentObject private var app: AppModel
    @Environment(\.shellPosture) private var posture

    static let readAfter: Duration = .milliseconds(800)

    private var open: Bool { item.state == .new || item.state == .snoozed }
    private var actionsShown: Bool { open && !editing && !askingWhy }
    /// On an iPhone and the Duo in one column (folded, or open with the
    /// hinge across) the actions stay pinned at the foot, by the thumb,
    /// however long the item; the open Duo's right page keeps them under the card.
    private var barAtFoot: Bool { posture == .phone || posture == .folded || posture == .vertical }
    /// Ask has the keyboard, or its answer is still coming: the pinned
    /// actions step aside, so they never sit between Ask and the keyboard.
    private var askBusy: Bool { asking || chat?.exchange.map { !$0.done } == true }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if item.state != .new { FeedStateBanner(item: item, store: store) }
                FeedCardContent(context: FeedContext(item: item, store: store, full: true))
                if actionsShown, !barAtFoot { FeedItemBar(item: item, store: store, editing: $editing, sent: leave, inline: true) }
                FeedLinks(item: item)
                if open {
                    if askingWhy {
                        FeedDownPrompt(item: item, store: store, cancel: { askingWhy = false })
                    } else {
                        FeedFeedbackRow(item: item, store: store) { askingWhy = true }
                    }
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .frame(maxWidth: 720, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .environment(\.feedEditing, $editing)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if editing, open {
                FeedItemBar(item: item, store: store, editing: $editing, sent: leave)
            } else {
                VStack(spacing: 0) {
                    if let chat { FeedAskPanel(item: item, store: store, chat: chat, focused: $asking) }
                    if actionsShown, barAtFoot, !askBusy { FeedItemBar(item: item, store: store, editing: $editing, sent: leave) }
                }
            }
        }
        .task(id: item.id) {
            chat?.stop()
            let id = item.id ?? ""
            let next = FeedAskAbout(itemId: id, client: app.client)
            next.refresh = { [store] in await store.fetch(id) }
            next.current = { [store] in store.item(id).flatMap { FeedAskAbout.draft($0, store: store) } }
            chat = next
            await next.load()
        }
        .task(id: item.id) {
            guard (try? await Task.sleep(for: Self.readAfter)) != nil else { return }
            await store.markRead(item)
        }
        .onChange(of: FeedAskAbout.draft(item, store: store)) { _, draft in chat?.observe(draft) }
        .onDisappear { chat?.stop() }
    }
}

/// The deep view (`link`), under the card.
struct FeedLinks: View {
    let item: Studio.FeedItem
    @EnvironmentObject private var app: AppModel

    var body: some View {
        if let link = item.link, let href = link.href {
            Button { FeedNav.follow(href, app: app) } label: { Label(link.label ?? "Open", systemImage: "arrow.up.right") }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .font(.subheadline)
                .accessibilityIdentifier("feedLink")
        }
    }
}

/// The bottom bar: ⋯, the second action and the primary last, by the thumb; while editing, Done (the keyboard) and the primary.
struct FeedItemBar: View {
    let item: Studio.FeedItem
    let store: FeedStore
    @Binding var editing: Bool
    let sent: () -> Void
    /// Under the card, not a bar: no fill or margins of its own.
    var inline = false
    @State private var asks = FeedAsks()
    @EnvironmentObject private var app: AppModel

    var body: some View {
        let runner = FeedActionRunner(item: item, store: store, app: app, asks: asks, sent: sent)
        Group {
            if editing {
                // Large text: the primary under Done, full width, when the two don't fit side by side.
                ViewThatFits(in: .horizontal) {
                    HStack {
                        editDone
                        Spacer()
                        FeedPrimaryButton(item: item, store: store, runner: runner)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        editDone
                        FeedPrimaryButton(item: item, store: store, runner: runner, fullWidth: true)
                    }
                }
            } else {
                FeedActionsRow(item: item, store: store, feedbackInMenu: false, runner: runner, askWhy: {})
            }
        }
        .padding(.horizontal, inline ? 0 : 16)
        .padding(.vertical, inline ? 0 : 8)
        .background(inline ? AnyShapeStyle(.clear) : AnyShapeStyle(.bar))
        .modifier(FeedAsksModifier(item: item, store: store, runner: runner))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedItemBar")
    }
}

extension FeedItemBar {
    /// Done: the keyboard away, the draft kept.
    fileprivate var editDone: some View {
        Button("Done") { editing = false }.font(.body.weight(.medium)).frame(minHeight: 44).accessibilityIdentifier("feedEditDone")
    }
}

/// A snoozed or finished item, opened: what state it's in, and Bring back.
struct FeedStateBanner: View {
    let item: Studio.FeedItem
    let store: FeedStore

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: item.state == .snoozed ? "moon" : item.state == .wont_do ? "nosign" : "checkmark.circle")
            Text(text).font(.subheadline)
            Spacer(minLength: 4)
            if item.state == .snoozed || item.state == .done || item.state == .dismissed || item.state == .wont_do {
                Button("Bring back") { Task { await store.reopen(item.id ?? "") } }
                    .font(.subheadline.weight(.medium))
                    .accessibilityIdentifier("feedBringBack")
            }
        }
        .foregroundStyle(.secondary)
        .padding(10)
        .background(.fill.quaternary, in: .rect(cornerRadius: 10))
    }

    private var text: String {
        switch item.state {
        case .snoozed: FeedTime.date(item.snoozeUntil).map { "Snoozed · " + FeedSnooze.toast($0, now: Date()) } ?? "Snoozed"
        case .done: FeedCardAction.outcomeWords(item.closedAs ?? "done")
        case .wont_do: item.closeReason.map { "Won't do · \($0)" } ?? "Won't do"
        case .dismissed: "Dismissed"
        case .expired: "Expired"
        default: ""
        }
    }
}

/// "N snoozed": each with when it comes back, and Bring back.
struct FeedSnoozedScreen: View {
    let store: FeedStore

    var body: some View {
        List {
            ForEach(store.snoozed, id: \.id) { item in
                FeedSnoozedRow(item: item, store: store)
            }
        }
        .overlay {
            if store.snoozed.isEmpty { ContentUnavailableView("Nothing snoozed", systemImage: "moon") }
        }
        .navigationTitle("Snoozed")
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("feedSnoozedScreen")
    }
}

struct FeedSnoozedRow: View {
    let item: Studio.FeedItem
    let store: FeedStore

    var body: some View {
        Button { FeedNav.open(item.id ?? "") } label: {
            FeedRowLabel(item: item, detail: FeedTime.date(item.snoozeUntil).map { FeedSnooze.toast($0, now: Date()) })
        }
        .tint(.primary)
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button("Bring back") { Task { await store.reopen(item.id ?? "") } }.tint(.indigo)
        }
        .accessibilityIdentifier("feedSnoozed-\(item.id ?? "")")
    }
}
