import SwiftUI

/// An action button's meaning: the publisher's (sent with the edits) or a link (opened, never sent).
/// A link primary (only an event's call link) is the action itself: opening it marks the item done.
struct FeedActionSpec: Identifiable, Equatable {
    var id: String
    var label: String
    var href: String?
    var confirm: String?

    init?(id: String?, label: String?, href: String?, confirm: String?) {
        guard let id, let label else { return nil }
        self.id = id
        self.label = label
        self.href = href
        self.confirm = confirm
    }

    /// Opening this link is the item's primary action, so the item is done once it opens.
    func closesOnOpen(_ item: Studio.FeedItem) -> Bool {
        href != nil && id == item.primary?.id
    }

    static func primary(_ item: Studio.FeedItem) -> FeedActionSpec? {
        item.primary.flatMap { FeedActionSpec(id: $0.id, label: $0.label, href: $0.href, confirm: $0.confirm) }
    }

    /// At most two (the contract's cap, held here too). A digest's `undo` is
    /// its entries' Undo, not a button of its own.
    static func secondary(_ item: Studio.FeedItem) -> [FeedActionSpec] {
        (item.secondary ?? []).prefix(2)
            .filter { !(item.kind == .digest && $0.id == "undo") }
            .compactMap { FeedActionSpec(id: $0.id, label: $0.label, href: $0.href, confirm: $0.confirm) }
    }
}

/// Runs an action: a link opens (pushed, as a deep view), a confirm asks first, anything else goes to the publisher.
@MainActor
struct FeedActionRunner {
    let item: Studio.FeedItem
    let store: FeedStore
    let app: AppModel
    /// After the publisher has it: the pushed screen moves on.
    var sent: () -> Void = {}

    func run(_ action: FeedActionSpec) {
        if let href = action.href {
            FeedNav.follow(href, app: app)
            if action.closesOnOpen(item) {
                store.done(item)
                sent()
            }
            return
        }
        if action.id == item.primary?.id, store.primaryBlocked(item) != nil { return }
        Task {
            await store.act(item, action: action.id)
            // It stays while its failure shows: the call's, or the publisher's at once (gone).
            let id = item.id ?? ""
            if store.failures[id] == nil, store.item(id).flatMap(store.failedOutcome) == nil { sent() }
        }
    }
}

/// The actions row (2f): one primary, Snooze, Done (the kind's label) and
/// ⋯ (the secondaries and 👍/👎). On the open Duo's card, a pushed screen's
/// bar and the folded Duo, the primary sits last, by the thumb.
struct FeedActionsRow: View {
    let item: Studio.FeedItem
    let store: FeedStore
    var primaryTrailing = false
    /// ⋯ with the secondaries and 👍/👎 (Home's card); a pushed screen shows them in its content.
    var secondaryInMenu = true
    let runner: FeedActionRunner
    let askWhy: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            if !primaryTrailing { FeedPrimaryButton(item: item, store: store, runner: runner); Spacer(minLength: 4) }
            FeedSnoozeButton(item: item, store: store)
            FeedDoneButton(item: item, store: store)
            // A pushed screen has its secondaries and 👍/👎 in its content: no ⋯ there.
            if secondaryInMenu {
                FeedMoreMenu(item: item, store: store, secondaries: FeedActionSpec.secondary(item), runner: runner, askWhy: askWhy)
            }
            if primaryTrailing { Spacer(minLength: 4); FeedPrimaryButton(item: item, store: store, runner: runner) }
        }
    }
}

/// The primary: its label, "Try again" after the publisher's failure (a gone
/// publisher too: the try checks again), off while working or with no answer to send.
struct FeedPrimaryButton: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let runner: FeedActionRunner
    @State private var confirming = false
    @Environment(\.look) private var look

    var body: some View {
        if let action = FeedActionSpec.primary(item) {
            Button {
                if action.confirm != nil { confirming = true } else { runner.run(action) }
            } label: {
                Text(label(action)).font(.body.weight(.semibold)).lineLimit(1)
                    .padding(.horizontal, 8).frame(minHeight: 34)
            }
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.capsule)
            .tint(look.accent)
            .disabled(item.working != nil || store.primaryBlocked(item) != nil)
            .accessibilityHint(store.primaryBlocked(item) ?? "")
            .accessibilityIdentifier("feedPrimary")
            .confirmationDialog(action.confirm ?? "", isPresented: $confirming, titleVisibility: .visible) {
                Button(action.label) { runner.run(action) }
            }
        }
    }

    private func label(_ action: FeedActionSpec) -> String {
        if item.working != nil { return "Working…" }
        return store.failedOutcome(item) != nil ? "Try again" : action.label
    }
}

/// A round icon button of the row (Snooze, Done, ⋯): 44 pt.
struct FeedRoundLabel: View {
    let symbol: String

    var body: some View {
        Image(systemName: symbol).font(.body.weight(.medium)).foregroundStyle(.secondary)
            .frame(width: 44, height: 44)
            .background(.fill.tertiary, in: .circle)
            .contentShape(.circle)
    }
}

/// Snooze: the menu's times, worked out on the phone each minute, and "Pick a time…".
struct FeedSnoozeButton: View {
    let item: Studio.FeedItem
    let store: FeedStore
    @State private var picking = false

    var body: some View {
        TimelineView(.everyMinute) { timeline in
            Menu {
                ForEach(FeedSnooze.choices(now: timeline.date)) { choice in
                    Button { store.snooze(item, until: choice.until) } label: {
                        Text(choice.title)
                        Text(FeedSnooze.menuTime(choice.until, now: timeline.date))
                    }
                    .accessibilityIdentifier("feedSnooze-\(choice.id)")
                }
                Divider()
                Button("Pick a time…") { picking = true }.accessibilityIdentifier("feedSnoozePick")
            } label: {
                FeedRoundLabel(symbol: "moon")
            }
            .menuOrder(.fixed)
            .accessibilityLabel("Snooze")
            .accessibilityIdentifier("feedSnooze")
        }
        .sheet(isPresented: $picking) {
            FeedSnoozePicker { until in
                picking = false
                store.snooze(item, until: until)
            }
            .presentationDetents([.medium, .large])
        }
    }
}

/// Pick a time…: any time from a minute on.
struct FeedSnoozePicker: View {
    let snooze: (Date) -> Void
    @State private var date = FeedSnooze.choices(now: Date()).first?.until ?? Date().addingTimeInterval(3600)
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            DatePicker("Bring it back", selection: $date, in: Date().addingTimeInterval(60)..., displayedComponents: [.date, .hourAndMinute])
                .datePickerStyle(.graphical)
                .padding(.horizontal)
                .navigationTitle("Snooze until")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Snooze") { snooze(date) }.accessibilityIdentifier("feedSnoozeConfirm")
                    }
                }
        }
    }
}

/// Done, by the kind's name for it (Archive, Complete, Decline). Not a 👎.
struct FeedDoneButton: View {
    let item: Studio.FeedItem
    let store: FeedStore

    var body: some View {
        Button { store.done(item) } label: { FeedRoundLabel(symbol: FeedKindStyle.doneSymbol(item.doneLabel)) }
            .buttonStyle(.plain)
            .accessibilityLabel(item.doneLabel ?? "Done")
            .accessibilityIdentifier("feedDone")
    }
}

/// ⋯: the secondaries, then Useful / Not useful.
struct FeedMoreMenu: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let secondaries: [FeedActionSpec]
    let runner: FeedActionRunner
    let askWhy: () -> Void

    var body: some View {
        Menu {
            ForEach(secondaries) { action in
                Button { runner.run(action) } label: {
                    Label(action.label, systemImage: action.href == nil ? "arrow.up.forward.circle" : "arrow.up.right.square")
                }
                .accessibilityIdentifier("feedSecondary-\(action.id)")
            }
            Section {
                Button { Task { await store.feedback(item, up: true) } } label: {
                    Label("Useful", systemImage: item.feedback == .up ? "hand.thumbsup.fill" : "hand.thumbsup")
                }
                .accessibilityIdentifier("feedUp")
                Button(action: askWhy) { Label("Not useful", systemImage: "hand.thumbsdown") }
                    .accessibilityIdentifier("feedDown")
            }
        } label: {
            FeedRoundLabel(symbol: "ellipsis")
        }
        .menuOrder(.fixed)
        .accessibilityLabel("More")
        .accessibilityIdentifier("feedMore")
    }
}

/// 👍/👎 as a row of their own, on a pushed screen (3b).
struct FeedFeedbackRow: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let askWhy: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Button { Task { await store.feedback(item, up: true) } } label: {
                Label("Useful", systemImage: item.feedback == .up ? "hand.thumbsup.fill" : "hand.thumbsup")
            }
            .accessibilityAddTraits(item.feedback == .up ? .isSelected : [])
            .accessibilityIdentifier("feedUp")
            Button(action: askWhy) { Label("Not useful", systemImage: "hand.thumbsdown") }
                .accessibilityIdentifier("feedDown")
            Spacer(minLength: 0)
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .font(.subheadline)
        .tint(.secondary)
    }
}

/// 👎, step 1 (2e): the actions turn into one question. Step 2 is the toast's line, with Undo.
struct FeedDownPrompt: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let cancel: () -> Void
    var sent: () -> Void = {}
    @State private var reason: FeedDownReason?
    @State private var note = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("What was off?").font(.subheadline.weight(.semibold))
            FlowChips(reasons: [.kind, .draft, .time, .often], chosen: $reason)
            TextField("Anything else? (optional)", text: $note, axis: .vertical)
                .font(.subheadline)
                .padding(10)
                .background(.fill.quaternary, in: .rect(cornerRadius: 10))
                .accessibilityIdentifier("feedDownNote")
            HStack {
                Button("Cancel", action: cancel).accessibilityIdentifier("feedDownCancel")
                Spacer()
                Button("Send") {
                    let why = reason ?? (note.isEmpty ? nil : .other)
                    Task { await store.feedback(item, up: false, reason: why, note: note) }
                    sent()
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .disabled(reason == nil && note.trimmingCharacters(in: .whitespaces).isEmpty)
                .accessibilityIdentifier("feedDownSend")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedDownPrompt")
    }
}

/// The reasons as chips, wrapping.
struct FlowChips: View {
    let reasons: [FeedDownReason]
    @Binding var chosen: FeedDownReason?
    @Environment(\.look) private var look

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { chips }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) { ForEach(reasons.prefix(2)) { chip($0) } }
                HStack(spacing: 6) { ForEach(reasons.dropFirst(2)) { chip($0) } }
            }
        }
    }

    private var chips: some View { ForEach(reasons) { chip($0) } }

    private func chip(_ reason: FeedDownReason) -> some View {
        Button { chosen = chosen == reason ? nil : reason } label: {
            Text(reason.title).font(.footnote.weight(.medium)).lineLimit(1)
                .padding(.horizontal, 10).frame(minHeight: 32)
                .foregroundStyle(chosen == reason ? look.accent : .primary)
                .background(chosen == reason ? look.accent.opacity(0.18) : Color.secondary.opacity(0.12), in: .capsule)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(chosen == reason ? .isSelected : [])
        .accessibilityIdentifier("feedReason-\(reason.rawValue)")
    }
}
