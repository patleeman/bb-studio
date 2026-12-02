import SwiftUI

/// The feed on Home (3a, option A), above the conversations: "N things are
/// ready", the top item as a card on a stack (swipe right for its finish,
/// left to snooze or say Won't do, tap to open), then "N snoozed". The folded Duo lists the next
/// items under the card (4a). As the open Duo's Home column, the items are
/// rows and the one tapped opens on the right page. With nothing open it's
/// "Nothing needs you". A server without the feed shows none of it.
struct HomeFeedSection: View {
    let store: FeedStore
    var column = false
    @Environment(\.shellPosture) private var posture

    var body: some View {
        if store.loaded {
            if store.items.isEmpty && store.held.isEmpty {
                Section { FeedEmptyState(store: store) }
            } else if column {
                FeedColumnSection(store: store)
            } else {
                FeedStackSection(store: store, folded: posture == .folded)
            }
        }
    }
}

/// Loads the feed and keeps it live, on a view that's always there (an
/// empty section in a List never runs its tasks).
struct FeedLoader: ViewModifier {
    let store: FeedStore
    @EnvironmentObject private var app: AppModel

    func body(content: Content) -> some View {
        content.task(id: store.botId) {
            store.attach(app.realtime)
            await store.load()
            #if DEBUG
            if let id = FeedDemo.openOnLaunch() { FeedNav.open(id) }
            #endif
        }
    }
}

/// "Good evening. 6 things are ready."
struct FeedLead: View {
    let count: Int
    var now = Date()

    var body: some View {
        (Text(Self.greeting(now)).fontWeight(.semibold).foregroundStyle(.primary) + Text(" " + Self.ready(count)))
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .accessibilityIdentifier("feedLead")
    }

    nonisolated static func greeting(_ now: Date, calendar: Calendar = .current) -> String {
        switch calendar.component(.hour, from: now) {
        case 5..<12: "Good morning."
        case 12..<18: "Good afternoon."
        default: "Good evening."
        }
    }

    static func ready(_ count: Int) -> String {
        count == 1 ? "1 thing is ready." : "\(count) things are ready."
    }
}

/// iPhone and the folded Duo: the lead, the top card, the next ones (folded), held publishers, snoozed.
struct FeedStackSection: View {
    let store: FeedStore
    let folded: Bool

    var body: some View {
        let items = store.items
        Section {
            if let top = items.first {
                FeedHomeCard(item: top, store: store, position: (1, items.count), primaryTrailing: folded, stacked: items.count > 1)
                    // A new top card starts fresh (no 👎 question left open from the last one).
                    .id(top.id)
            }
            if folded {
                ForEach(items.dropFirst().prefix(4), id: \.id) { item in FeedRow(item: item) }
            } else if !items.isEmpty {
                Text("Swipe right to finish, left to snooze, tap to open")
                    .font(.footnote).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            FeedHeldGroups(store: store)
            FeedSnoozedLink(store: store)
        } header: {
            FeedLead(count: items.count).textCase(nil)
        }
    }
}

/// The open Duo's Home column (4a): every item a row; the one tapped opens on the right page.
struct FeedColumnSection: View {
    let store: FeedStore
    @ObservedObject private var router = Router.shared

    var body: some View {
        let items = store.items
        Section {
            ForEach(items, id: \.id) { item in
                FeedRow(item: item, selected: router.path.last == .feedItem(id: item.id ?? ""))
                    .modifier(FeedSwipes(item: item, store: store))
            }
            FeedHeldGroups(store: store)
            FeedSnoozedLink(store: store)
        } header: {
            FeedLead(count: items.count).textCase(nil)
        }
    }
}

/// Home's card: the frame, compact, on a stack of the ones behind it.
struct FeedHomeCard: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let position: (Int, Int)
    let primaryTrailing: Bool
    let stacked: Bool
    @State private var askingWhy = false
    @State private var asks = FeedAsks()
    @EnvironmentObject private var app: AppModel

    var body: some View {
        let runner = FeedActionRunner(item: item, store: store, app: app, asks: asks)
        VStack(alignment: .leading, spacing: 12) {
            Button { FeedNav.open(item.id ?? "") } label: {
                FeedCardContent(context: FeedContext(item: item, store: store, full: false), position: position)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("feedCard-\(item.id ?? "")")
            if askingWhy {
                FeedDownPrompt(item: item, store: store, cancel: { askingWhy = false }, sent: { askingWhy = false })
            } else {
                FeedActionsRow(item: item, store: store, primaryTrailing: primaryTrailing, runner: runner) { askingWhy = true }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 12)
        .background(FeedStackBackground(stacked: stacked))
        .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: stacked ? 14 : 4, trailing: 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .modifier(FeedSwipes(item: item, store: store))
        .modifier(FeedAsksModifier(item: item, store: store, runner: runner))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedTopCard")
    }
}

/// The card's own fill, with the edges of the cards behind it under it.
struct FeedStackBackground: View {
    let stacked: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        shape.fill(Color(.secondarySystemGroupedBackground))
            .overlay { shape.strokeBorder(.separator.opacity(0.6), lineWidth: 0.5) }
            .background(alignment: .bottom) {
                if stacked {
                    ZStack(alignment: .bottom) {
                        RoundedRectangle(cornerRadius: 14).fill(Color(.tertiarySystemGroupedBackground)).frame(height: 20).padding(.horizontal, 26).offset(y: 12)
                        RoundedRectangle(cornerRadius: 14).fill(Color(.secondarySystemGroupedBackground).opacity(0.8)).frame(height: 20).padding(.horizontal, 14).offset(y: 6)
                    }
                    .accessibilityHidden(true)
                }
            }
    }
}

/// Swipe right for the finish (Archive, Complete), or both of an invite's
/// answers; left to snooze (Later today, or the menu's first time) or say
/// Won't do, which asks its reason.
struct FeedSwipes: ViewModifier {
    let item: Studio.FeedItem
    let store: FeedStore
    @State private var asks = FeedAsks()
    @EnvironmentObject private var app: AppModel

    func body(content: Content) -> some View {
        let runner = FeedActionRunner(item: item, store: store, app: app, asks: asks)
        let right = item.swipeRight
        content
            .swipeActions(edge: .leading, allowsFullSwipe: right.count == 1) {
                ForEach(right) { action in
                    Button { runner.run(action) } label: { Label(action.label, systemImage: FeedKindStyle.actionSymbol(action)) }
                        .tint(action.id == right.first?.id ? .green : .orange)
                        .accessibilityIdentifier("feedSwipe-\(action.id)")
                }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                if let first = FeedSnooze.choices(now: Date()).first {
                    Button { store.snooze(item, until: first.until) } label: { Label("Snooze", systemImage: "moon") }
                        .tint(.indigo)
                        .accessibilityIdentifier("feedSwipeSnooze")
                }
                if let wontDo = item.wontDoAction {
                    Button { runner.run(wontDo) } label: { Label(wontDo.label, systemImage: "nosign") }
                        .tint(.gray)
                        .accessibilityIdentifier("feedSwipeWontDo")
                }
            }
            .modifier(FeedAsksModifier(item: item, store: store, runner: runner))
    }
}

/// An item as one row: its glyph (or who it's from), its title, and a quiet line.
struct FeedRow: View {
    let item: Studio.FeedItem
    var selected = false

    var body: some View {
        Button { FeedNav.open(item.id ?? "") } label: { FeedRowLabel(item: item) }
            .tint(.primary)
            .listRowBackground(selected ? Rectangle().fill(.fill.secondary) : nil)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("feedRow-\(item.id ?? "")")
    }
}

struct FeedRowLabel: View {
    let item: Studio.FeedItem
    var detail: String?
    var faint = false

    var body: some View {
        HStack(spacing: 12) {
            FeedRowIcon(item: item)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title ?? "").font(.subheadline.weight(.medium)).lineLimit(2)
                if let line = detail ?? item.summary, !line.isEmpty {
                    Text(line).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if item.working != nil { ProgressView().controlSize(.small) }
        }
        .opacity(faint ? 0.6 : 1)
        .padding(.vertical, 2)
        .contentShape(.rect)
    }
}

struct FeedRowIcon: View {
    let item: Studio.FeedItem

    var body: some View {
        if let name = person {
            FeedAvatar(name: name, size: 30)
        } else {
            Image(systemName: FeedKindStyle.symbol(item.kind))
                .font(.footnote.weight(.medium)).foregroundStyle(.secondary)
                .frame(width: 30, height: 30)
                .background(.fill.tertiary, in: .rect(cornerRadius: 8))
        }
    }

    private var person: String? {
        switch item.kind {
        case .email: item.payload?["from"].flatMap { if case .object(let from) = $0 { from["name"]?.stringValue } else { nil } }
        case .waiting: item.payload?["who"].flatMap { if case .object(let who) = $0 { who["name"]?.stringValue } else { nil } }
        default: nil
        }
    }
}

/// Publishers on probation (2e): their items at the bottom, folded under the name, no count in the header.
struct FeedHeldGroups: View {
    let store: FeedStore
    @State private var open: Set<String> = []

    var body: some View {
        ForEach(store.held, id: \.publisher?.id) { group in
            let id = group.publisher?.id ?? ""
            Button {
                withAnimation(.snappy) { if open.contains(id) { open.remove(id) } else { open.insert(id) } }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: open.contains(id) ? "chevron.down" : "chevron.right").font(.caption2.weight(.semibold))
                    Text("\(group.publisher?.title ?? "A publisher") · \(group.items?.count ?? 0) held")
                    Spacer()
                }
                .font(.subheadline).foregroundStyle(.secondary)
                .contentShape(.rect)
            }
            .tint(.primary)
            .accessibilityIdentifier("feedHeld-\(id)")
            if open.contains(id) {
                ForEach(group.items ?? [], id: \.id) { item in
                    Button { FeedNav.open(item.id ?? "") } label: { FeedRowLabel(item: item, faint: true) }
                        .tint(.primary)
                        .accessibilityIdentifier("feedRow-\(item.id ?? "")")
                }
            }
        }
    }
}

/// "2 snoozed": the quiet link to the snoozed list.
struct FeedSnoozedLink: View {
    let store: FeedStore

    var body: some View {
        if !store.snoozed.isEmpty {
            Button { Router.shared.push(.feedSnoozed) } label: {
                HStack(spacing: 6) {
                    Image(systemName: "moon").font(.footnote)
                    Text("\(store.snoozed.count) snoozed")
                    Spacer()
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .font(.subheadline).foregroundStyle(.secondary)
                .contentShape(.rect)
            }
            .tint(.primary)
            .accessibilityIdentifier("feedSnoozedLink")
        }
    }
}

/// Nothing open (5a): "Nothing needs you", what was cleared today, and the snoozed link.
struct FeedEmptyState: View {
    let store: FeedStore

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: "checkmark.circle").font(.title2).foregroundStyle(.secondary)
            Text("Nothing needs you").font(.headline)
            if store.doneToday > 0 {
                Text(store.doneToday == 1 ? "You cleared 1 today." : "You cleared \(store.doneToday) today.")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
        .listRowBackground(Color.clear)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("feedEmpty")
        FeedSnoozedLink(store: store)
    }
}

/// The toast after Snooze, Done or 👎 (5a): what happened, and Undo
/// (`feed.reopen`). Always in the hierarchy, its content swapped: a view
/// inserted while a menu closed (Snooze's) never drew.
struct FeedToastView: View {
    let store: FeedStore

    var body: some View {
        ZStack {
            if let toast = store.toast { FeedToastBar(store: store, toast: toast) }
        }
        .frame(maxWidth: .infinity)
        .animation(.snappy, value: store.toast)
    }
}

struct FeedToastBar: View {
    let store: FeedStore
    let toast: FeedToast
    @Environment(\.look) private var look

    var body: some View {
        HStack(spacing: 12) {
            Text(toast.message).font(.subheadline).lineLimit(2)
            Spacer(minLength: 4)
            Button("Undo") { Task { await store.reopen(toast.itemId, clearFeedback: toast.undoFeedback) } }
                .font(.subheadline.weight(.semibold)).tint(look.accent)
                .frame(minHeight: 44)
                .accessibilityIdentifier("feedToastUndo")
            Button { store.toast = nil } label: { Image(systemName: "xmark").font(.footnote.weight(.semibold)) }
                .tint(.secondary)
                .frame(minWidth: 32, minHeight: 44)
                .accessibilityLabel("Close")
        }
        .padding(.leading, 16).padding(.trailing, 8)
        .background(.regularMaterial, in: .capsule)
        .shadow(color: .black.opacity(0.2), radius: 10, y: 4)
        .padding(.horizontal, 16).padding(.bottom, 8)
        .transition(.move(edge: .bottom).combined(with: .opacity))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedToast")
        .task(id: toast.id) {
            // Cancelled (redrawn): the toast stays; only time ends it.
            guard (try? await Task.sleep(for: .seconds(6))) != nil else { return }
            if store.toast?.id == toast.id { store.toast = nil }
        }
    }
}
