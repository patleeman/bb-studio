import SwiftUI

/// Where feed items open: pushed on Home's stack (the open Duo's right page).
@MainActor
enum FeedNav {
    /// Opens an item; one item replaces another on top, so J/K-style moves don't pile up a stack.
    static func open(_ id: String) {
        let router = Router.shared
        router.tab = .home
        if case .feedItem? = router.path.last {
            router.path[router.path.count - 1] = .feedItem(id: id)
        } else {
            router.push(.feedItem(id: id))
        }
    }

    /// The item was acted on, snoozed or done: back to Home, or beside
    /// two pages, on to the next one.
    static func leave(_ id: String, next: String?, splits: Bool) {
        let router = Router.shared
        guard case .feedItem(let shown)? = router.path.last, shown == id else { return }
        if splits, let next {
            router.path[router.path.count - 1] = .feedItem(id: next)
        } else {
            router.path.removeLast()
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

/// An item opened whole (3b): its card at full size, its link and
/// secondaries, 👍/👎, and the actions in a bottom bar. While its draft has
/// the keyboard the bar is Done and the primary, kept above the keyboard.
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

    private var open: Bool { item.state == .new || item.state == .snoozed }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if item.state != .new { FeedStateBanner(item: item, store: store) }
                FeedCardContent(context: FeedContext(item: item, store: store, full: true))
                FeedLinks(item: item, store: store, sent: leave)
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
            if open, !askingWhy { FeedItemBar(item: item, store: store, editing: $editing, sent: leave) }
        }
    }
}

/// The deep view (`link`) and the secondaries, under the card.
struct FeedLinks: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let sent: () -> Void
    @EnvironmentObject private var app: AppModel

    var body: some View {
        let secondaries = FeedActionSpec.secondary(item)
        if item.link?.href != nil || !secondaries.isEmpty {
            HStack(spacing: 8) {
                if let link = item.link, let href = link.href {
                    Button { FeedNav.follow(href, app: app) } label: { Label(link.label ?? "Open", systemImage: "arrow.up.right") }
                        .accessibilityIdentifier("feedLink")
                }
                ForEach(secondaries) { action in
                    Button(action.label) { FeedActionRunner(item: item, store: store, app: app, sent: sent).run(action) }
                        .accessibilityIdentifier("feedSecondary-\(action.id)")
                }
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .font(.subheadline)
            .disabled(item.working != nil)
        }
    }
}

/// The bottom bar: Snooze, Done, ⋯ and the primary last; while editing, Done (the keyboard) and the primary.
struct FeedItemBar: View {
    let item: Studio.FeedItem
    let store: FeedStore
    @Binding var editing: Bool
    let sent: () -> Void
    @EnvironmentObject private var app: AppModel

    var body: some View {
        let runner = FeedActionRunner(item: item, store: store, app: app, sent: sent)
        Group {
            if editing {
                HStack {
                    Button("Done") { editing = false }.font(.body.weight(.medium)).accessibilityIdentifier("feedEditDone")
                    Spacer()
                    FeedPrimaryButton(item: item, store: store, runner: runner)
                }
            } else {
                FeedActionsRow(item: item, store: store, primaryTrailing: true, secondaryInMenu: false, runner: runner, askWhy: {})
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(.bar)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedItemBar")
    }
}

/// A snoozed or finished item, opened: what state it's in, and Bring back.
struct FeedStateBanner: View {
    let item: Studio.FeedItem
    let store: FeedStore

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: item.state == .snoozed ? "moon" : "checkmark.circle")
            Text(text).font(.subheadline)
            Spacer(minLength: 4)
            if item.state == .snoozed || item.state == .done || item.state == .dismissed {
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
        case .done: "Done"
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
