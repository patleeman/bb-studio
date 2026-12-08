import SwiftUI

/// What an action waits on before it runs: Won't do's reason, Forward's
/// recipients, a confirm (the publisher's, naming it, or Forward's, naming
/// the recipients), or a snooze time. One per card, row or screen.
@MainActor @Observable
final class FeedAsks {
    enum Step: Equatable {
        case reason(FeedCardAction)
        case recipients(FeedCardAction)
        case confirm(FeedCardAction, title: String, from: String?, input: FeedActionInput?)
        case snooze
    }
    var step: Step?
}

/// Runs an action, one step at a time: a link opens (pushed, as a deep
/// view; with an outcome it also closes the item), an action that asks or
/// confirms asks first, a close action closes the item at once, and an
/// agent or script action goes to the publisher.
@MainActor
struct FeedActionRunner {
    let item: Studio.FeedItem
    let store: FeedStore
    let app: AppModel
    let asks: FeedAsks
    /// After the publisher has it, or it closed: the pushed screen moves on.
    var sent: () -> Void = {}

    func run(_ action: FeedCardAction) {
        switch action.kind {
        case .snooze:
            asks.step = .snooze
        case .link:
            if let href = action.href { FeedNav.follow(href, app: app) }
            if action.outcome != nil { perform(action, input: nil) }
        default:
            if action.ask == .reason { asks.step = .reason(action); return }
            if action.ask == .recipients { asks.step = .recipients(action); return }
            if let confirm = action.confirm {
                asks.step = .confirm(action, title: confirm, from: item.publisher?.title, input: nil)
                return
            }
            perform(action, input: nil)
        }
    }

    /// Runs it now, with what it asked for.
    func perform(_ action: FeedCardAction, input: FeedActionInput?) {
        asks.step = nil
        if action.closesAtOnce {
            store.close(item, action, input: input)
            sent()
            return
        }
        if action.id == item.cardActions.first?.id, store.primaryBlocked(item) != nil { return }
        // Another action is on its way: this one would be a second run.
        if action.needsPublisher, store.busy(item) { return }
        Task {
            // A second run that lost the race to the first: the first moves the screen on.
            guard await store.act(item, action: action.id, input: input) else { return }
            // It stays while its failure shows: the call's, or the publisher's at once (gone).
            let id = item.id ?? ""
            if store.failures[id] == nil, store.item(id).flatMap(store.failedOutcome) == nil { sent() }
        }
    }

    /// The reason typed (or none): a confirm still asks, if the action has one.
    func reason(_ action: FeedCardAction, _ text: String) {
        let input = FeedActionInput.reason(from: text)
        if let confirm = action.confirm {
            asks.step = .confirm(action, title: confirm, from: item.publisher?.title, input: input)
        } else {
            perform(action, input: input)
        }
    }

    /// Forward's recipients, once its sheet confirmed them by name (inside the
    /// sheet: a dialog shown while the sheet closes would never appear).
    func recipients(_ action: FeedCardAction, to: [FeedRecipient], note: String) {
        perform(action, input: .forward(to: to, note: note))
    }
}

/// The actions row (6c), by the thumb: the primary last, on the right,
/// with the second action and ⋯ to its left (⋯ holds the rest, Studio's
/// Snooze and Won't do last, then 👍/👎). An OK primary (an information
/// card's) shows alone, the rest in ⋯. The order is the server's: the
/// first action is the primary. When the labels don't fit (large text)
/// the second action moves into ⋯; at accessibility sizes, or when even
/// that doesn't fit, the primary takes the full width under ⋯.
struct FeedActionsRow: View {
    let item: Studio.FeedItem
    let store: FeedStore
    /// 👍/👎 in ⋯ (Home's card); a pushed screen shows them in its content.
    var feedbackInMenu = true
    let runner: FeedActionRunner
    let askWhy: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if typeSize.isAccessibilitySize {
            stacked
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    more(buttons: item.rowButtons)
                    if let second = item.secondAction { FeedSecondButton(item: item, store: store, action: second, runner: runner) }
                    primary
                }
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    more(buttons: 1)
                    primary
                }
                stacked
            }
        }
    }

    /// ⋯ (with the second action in it) on its own line, the primary full width under it, by the thumb.
    private var stacked: some View {
        VStack(alignment: .trailing, spacing: 8) {
            more(buttons: 1)
            FeedPrimaryButton(item: item, store: store, runner: runner, fullWidth: true)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private var primary: some View {
        FeedPrimaryButton(item: item, store: store, runner: runner).layoutPriority(1)
    }

    /// ⋯ with the actions after the first `buttons`.
    private func more(buttons: Int) -> some View {
        FeedMoreMenu(item: item, store: store, actions: Array(item.cardActions.dropFirst(buttons)), feedback: feedbackInMenu, runner: runner, askWhy: askWhy)
    }
}

/// The primary's tap target: the row's full height and wide, a step larger
/// on the Duo, whose bigger screens put the corner further from the thumb.
enum FeedPrimarySize {
    static func height(_ posture: ShellPosture) -> CGFloat { posture == .phone ? 48 : 54 }
    static func minWidth(_ posture: ShellPosture) -> CGFloat { posture == .phone ? 124 : 148 }
}

/// The primary: its label, "Try again" after the publisher's failure (a gone
/// publisher too: the try checks again), off while working or with no answer to send.
/// VoiceOver reaches it first in the row.
struct FeedPrimaryButton: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let runner: FeedActionRunner
    var fullWidth = false
    @Environment(\.look) private var look
    @Environment(\.shellPosture) private var posture

    var body: some View {
        if let action = item.cardActions.first {
            Button { runner.run(action) } label: {
                Text(Self.label(action, item: item, store: store)).lineLimit(fullWidth ? 2 : 1)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: fullWidth ? .infinity : nil)
            }
            .buttonStyle(FeedPrimaryStyle(tint: look.accent, height: FeedPrimarySize.height(posture), minWidth: FeedPrimarySize.minWidth(posture)))
            .disabled((action.needsPublisher && store.busy(item)) || store.primaryBlocked(item) != nil)
            .accessibilityHint(store.primaryBlocked(item) ?? "")
            .accessibilitySortPriority(1)
            .accessibilityIdentifier("feedPrimary")
        }
    }

    /// The primary's words: Working… while the publisher has it, Try again after it failed.
    static func label(_ action: FeedCardAction, item: Studio.FeedItem, store: FeedStore) -> String {
        if action.needsPublisher, store.busy(item) { return "Working…" }
        return store.failedOutcome(item) != nil && action.needsPublisher ? "Try again" : action.label
    }
}

/// The primary's look: a filled capsule the size of its tap target. Off,
/// it's a quiet fill with secondary text, readable in light and dark.
struct FeedPrimaryStyle: ButtonStyle {
    let tint: Color
    let height: CGFloat
    let minWidth: CGFloat
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .foregroundStyle(enabled ? AnyShapeStyle(Color.white) : AnyShapeStyle(.secondary))
            .padding(.horizontal, 20)
            .frame(minWidth: minWidth, minHeight: height)
            .background(enabled ? AnyShapeStyle(tint.opacity(configuration.isPressed ? 0.75 : 1)) : AnyShapeStyle(.fill.secondary), in: .capsule)
            .contentShape(.capsule)
    }
}

/// The second action, left of the primary.
struct FeedSecondButton: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let action: FeedCardAction
    let runner: FeedActionRunner

    var body: some View {
        Button { runner.run(action) } label: { Text(action.label).lineLimit(1) }
            .buttonStyle(FeedSecondStyle())
            .disabled(action.needsPublisher && store.busy(item))
            .accessibilityIdentifier("feedAction-\(action.id)")
    }
}

/// The second action's look: a quiet capsule, 44 pt tall, faded when off.
struct FeedSecondStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(enabled ? AnyShapeStyle(.primary) : AnyShapeStyle(.tertiary))
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .background(.fill.tertiary, in: .capsule)
            .opacity(configuration.isPressed ? 0.6 : 1)
            .contentShape(.capsule)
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

/// Shows what the card's open ask needs: Won't do's reason (an alert with
/// one line), Forward's recipients (a sheet), a confirm (naming who asks, or
/// the recipients), or Pick a time for Snooze.
struct FeedAsksModifier: ViewModifier {
    let item: Studio.FeedItem
    let store: FeedStore
    let runner: FeedActionRunner
    @State private var reason = ""

    private var asks: FeedAsks { runner.asks }

    private func showing(_ match: @escaping (FeedAsks.Step) -> Bool) -> Binding<Bool> {
        Binding(get: { asks.step.map(match) ?? false }, set: { if !$0 { asks.step = nil } })
    }

    private var reasonAction: FeedCardAction? { if case .reason(let action)? = asks.step { action } else { nil } }
    private var recipientsAction: FeedCardAction? { if case .recipients(let action)? = asks.step { action } else { nil } }

    func body(content: Content) -> some View {
        content
            .alert(reasonAction?.label ?? "", isPresented: showing { if case .reason = $0 { true } else { false } }) {
                TextField("Why not? (optional)", text: $reason).accessibilityIdentifier("feedReasonField")
                Button("Cancel", role: .cancel) { reason = "" }
                Button(reasonAction?.label ?? "Won't do") {
                    if let action = reasonAction { runner.reason(action, reason) }
                    reason = ""
                }
                .accessibilityIdentifier("feedReasonSend")
            } message: {
                Text("It leaves the feed, and \(item.publisher?.title ?? "its publisher") won't raise it again.")
            }
            .sheet(isPresented: showing { if case .recipients = $0 { true } else { false } }) {
                if let action = recipientsAction {
                    FeedForwardSheet(action: action, suggestions: item.forwardSuggestions, lookup: lookup(action)) { to, note in runner.recipients(action, to: to, note: note) }
                        .presentationDetents([.medium, .large])
                }
            }
            .confirmationDialog(confirmTitle, isPresented: showing { if case .confirm = $0 { true } else { false } }, titleVisibility: .visible) {
                if case .confirm(let action, _, _, let input)? = asks.step {
                    Button(action.label) { runner.perform(action, input: input) }.accessibilityIdentifier("feedConfirm")
                }
            } message: {
                if case .confirm(_, _, let from?, _)? = asks.step { Text("Asked by \(from)") }
            }
            .sheet(isPresented: showing { $0 == .snooze }) {
                FeedSnoozePicker { until in
                    asks.step = nil
                    store.snooze(item, until: until)
                }
                .presentationDetents([.medium, .large])
            }
    }

    private var confirmTitle: String { if case .confirm(_, let title, _, _)? = asks.step { title } else { "" } }

    /// A script action's publisher can look up recipients (Fastmail contacts); an agent's can't.
    private func lookup(_ action: FeedCardAction) -> FeedForwardSheet.Lookup? {
        guard action.kind == .script else { return nil }
        return { [store, item] query in await store.searchRecipients(item, action: action, query: query) }
    }
}

/// Forward's recipients: the publisher's suggestions, then its lookup's
/// (contacts) as you type, or addresses typed in, and an optional note. Next
/// confirms here, naming them, then sends.
struct FeedForwardSheet: View {
    typealias Lookup = @MainActor (String) async -> FeedRecipientLookup?

    let action: FeedCardAction
    let suggestions: [FeedRecipient]
    let lookup: Lookup?
    let next: ([FeedRecipient], String) -> Void
    @State private var chosen: [FeedRecipient] = []
    @State private var typed = ""
    @State private var note = ""
    /// The lookup's last people: listed until new ones come (a busy answer keeps them).
    @State private var found: [FeedRecipient] = []
    /// Set once the publisher says it has no lookup: its note, or "" (then it isn't asked again).
    @State private var lookupOff: String?
    /// Why the typed text isn't an address, shown under it after Return or Next.
    @State private var problem: String?
    /// Who Next is about to send to, while the confirm asks.
    @State private var confirming: [FeedRecipient]?
    @Environment(\.dismiss) private var dismiss

    private var trimmed: String { typed.trimmingCharacters(in: .whitespaces) }

    private var all: [FeedRecipient] {
        let address = typed.trimmingCharacters(in: .whitespaces)
        guard FeedRecipient.valid(address), !chosen.contains(where: { $0.id == address.lowercased() }) else { return chosen }
        return chosen + [FeedRecipient(address: address)]
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("To") {
                    ForEach(chosen) { recipient in
                        Label(recipient.title, systemImage: "person.crop.circle")
                            .swipeActions { Button("Remove", role: .destructive) { chosen.removeAll { $0 == recipient } } }
                    }
                    TextField("Name or address", text: $typed)
                        .keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .onSubmit { if checkTyped() { add(FeedRecipient(address: trimmed)) } }
                        .onChange(of: typed) { problem = nil }
                        .accessibilityIdentifier("feedForwardAddress")
                    if let problem {
                        Text(problem).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("feedForwardAddressProblem")
                    }
                }
                FeedForwardPeople(listed: listed, note: lookupOff.flatMap { $0.isEmpty ? nil : $0 }, add: add)
                Section("Note") {
                    TextField("Add a note (optional)", text: $note, axis: .vertical).accessibilityIdentifier("feedForwardNote")
                }
            }
            .navigationTitle(action.label)
            .navigationBarTitleDisplayMode(.inline)
            .task(id: trimmed) { await look(trimmed) }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Next") { if checkTyped(), checkCount(all.count) { confirming = all } }
                        .disabled(all.isEmpty && trimmed.isEmpty).accessibilityIdentifier("feedForwardNext")
                }
            }
            .confirmationDialog(confirmTitle, isPresented: Binding { confirming != nil } set: { if !$0 { confirming = nil } },
                                titleVisibility: .visible) {
                Button(action.label) { if let to = confirming { next(to, note) } }.accessibilityIdentifier("feedConfirm")
            }
        }
    }

    private var confirmTitle: String { "\(action.label) to \(FeedRecipient.words(confirming ?? []))?" }

    private var listed: (suggested: [FeedRecipient], contacts: [FeedRecipient]) {
        FeedRecipientLookup.listed(suggestions: suggestions, found: trimmed.count >= FeedRecipientLookup.minQuery ? found : [], chosen: chosen, typed: trimmed)
    }

    /// Looks up what's typed after a pause; typing again cancels it (the task restarts with the text).
    private func look(_ query: String) async {
        guard let lookup, lookupOff == nil, query.count >= FeedRecipientLookup.minQuery else { return }
        try? await Task.sleep(for: FeedRecipientLookup.pause)
        guard !Task.isCancelled else { return }
        switch await FeedRecipientLookup.ask(query, lookup) {
        case .found(let people): found = people
        case .off(let note): lookupOff = note ?? ""
        case .keep: break
        }
    }

    /// Whether the typed text can go: empty, or one address the server takes; otherwise says why under it.
    private func checkTyped() -> Bool {
        guard !trimmed.isEmpty, !FeedRecipient.valid(trimmed) else { return true }
        problem = "Type one full address, like name@example.com, or pick a suggestion."
        return false
    }

    /// Whether the server takes this many recipients; otherwise says so under the field.
    private func checkCount(_ count: Int) -> Bool {
        problem = FeedRecipient.countProblem(count)
        return problem == nil
    }

    private func add(_ recipient: FeedRecipient) {
        guard FeedRecipient.valid(recipient.address), !chosen.contains(where: { $0.id == recipient.id }),
              checkCount(chosen.count + 1) else { return }
        chosen.append(recipient)
        typed = ""
    }
}

/// The people under Forward's field: the card's suggestions, then the
/// contacts the lookup found, and why there are none when the publisher can't look up.
struct FeedForwardPeople: View {
    let listed: (suggested: [FeedRecipient], contacts: [FeedRecipient])
    let note: String?
    let add: (FeedRecipient) -> Void

    var body: some View {
        if !listed.suggested.isEmpty {
            Section("Suggested") {
                ForEach(listed.suggested) { suggestion in
                    Button { add(suggestion) } label: { FeedRecipientLabel(recipient: suggestion) }
                        .accessibilityIdentifier("feedForwardSuggestion")
                }
            }
        }
        if !listed.contacts.isEmpty {
            Section("Contacts") {
                ForEach(listed.contacts) { contact in
                    Button { add(contact) } label: { FeedRecipientLabel(recipient: contact) }
                        .accessibilityIdentifier("feedForwardContact")
                }
            }
        }
        if let note {
            Text(note).font(.footnote).foregroundStyle(.secondary).accessibilityIdentifier("feedForwardLookupNote")
        }
    }
}

/// A suggested recipient: their name, and the address under it.
struct FeedRecipientLabel: View {
    let recipient: FeedRecipient

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(recipient.title).foregroundStyle(.primary)
            if recipient.name != nil { Text(recipient.address).font(.footnote).foregroundStyle(.secondary) }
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

/// ⋯: the actions after the row's buttons (the publisher's, then Studio's
/// Snooze, with its times, and Won't do), then Useful / Not useful.
struct FeedMoreMenu: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let actions: [FeedCardAction]
    var feedback = true
    var compact = false
    let runner: FeedActionRunner
    let askWhy: () -> Void

    var body: some View {
        Menu {
            Section {
                ForEach(actions.filter { !$0.isStudio }) { action in menuItem(action) }
            }
            Section {
                ForEach(actions.filter(\.isStudio)) { action in menuItem(action) }
            }
            if feedback {
                Section {
                    Button { Task { await store.feedback(item, up: true) } } label: {
                        Label("Useful", systemImage: item.feedback == .up ? "hand.thumbsup.fill" : "hand.thumbsup")
                    }
                    .accessibilityIdentifier("feedUp")
                    Button(action: askWhy) { Label("Not useful", systemImage: "hand.thumbsdown") }
                        .accessibilityIdentifier("feedDown")
                }
            }
        } label: {
            if compact {
                Image(systemName: "ellipsis")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.secondary)
                    .frame(minWidth: 34, minHeight: 34)
                    .background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    .contentShape(.rect)
            } else {
                FeedRoundLabel(symbol: "ellipsis")
            }
        }
        .menuOrder(.fixed)
        .accessibilityLabel("More")
        .accessibilityIdentifier(compact ? "feedCardMore-\(item.id ?? "")" : "feedMore")
    }

    @ViewBuilder private func menuItem(_ action: FeedCardAction) -> some View {
        if action.kind == .snooze {
            Menu {
                ForEach(FeedSnooze.choices(now: Date())) { choice in
                    Button { store.snooze(item, until: choice.until) } label: {
                        Text(choice.title)
                        Text(FeedSnooze.menuTime(choice.until, now: Date()))
                    }
                    .accessibilityIdentifier("feedSnooze-\(choice.id)")
                }
                Button("Pick a time…") { runner.asks.step = .snooze }.accessibilityIdentifier("feedSnoozePick")
            } label: {
                Label(action.label, systemImage: "moon")
            }
            .accessibilityIdentifier("feedSnooze")
        } else {
            Button { runner.run(action) } label: { Label(action.label, systemImage: FeedKindStyle.actionSymbol(action)) }
                .disabled(action.needsPublisher && store.busy(item))
                .accessibilityIdentifier("feedAction-\(action.id)")
        }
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
                Button("Cancel", action: cancel)
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("feedDownCancel")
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

// MARK: Inline triage card actions

/// Resolved inline actions for a Home triage card: primary button, inline
/// secondary button (second action or Snooze), and remaining actions for ⋯.
struct FeedCardActionSet: Equatable {
    let primary: FeedCardAction?
    let secondary: FeedCardAction?
    let more: [FeedCardAction]

    static func resolve(for item: Studio.FeedItem) -> FeedCardActionSet {
        let actions = item.cardActions
        let primary: FeedCardAction?
        if let first = actions.first {
            primary = first
        } else if let link = item.link, let href = link.href {
            primary = FeedCardAction(id: "open_link", label: link.label?.nilIfEmpty ?? "Open thread", kind: .link, href: href)
        } else {
            primary = nil
        }

        let secondary: FeedCardAction?
        if let second = item.secondAction {
            secondary = second
        } else if let snooze = actions.first(where: { $0.kind == .snooze }), snooze.id != primary?.id {
            secondary = snooze
        } else if primary?.kind != .snooze {
            secondary = FeedCardAction(id: FeedCardAction.snoozeId, label: "Snooze", kind: .snooze)
        } else {
            secondary = nil
        }

        let shownIds = Set([primary?.id, secondary?.id].compactMap(\.self))
        let more = actions.filter { !shownIds.contains($0.id) }
        return FeedCardActionSet(primary: primary, secondary: secondary, more: more)
    }
}

/// Press-feedback button style for inline card buttons inside a List row.
private struct FeedInlinePillButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

/// Compact inline action bar at the bottom of a Home triage card:
/// primary action + secondary/Snooze + trailing ⋯ menu.
struct FeedInlineActionsRow: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let needsAttention: Bool
    let runner: FeedActionRunner
    let askWhy: () -> Void
    @Environment(\.look) private var look

    var body: some View {
        let set = FeedCardActionSet.resolve(for: item)
        let id = item.id ?? ""
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                if let primary = set.primary {
                    primaryButton(primary, id: id).fixedSize(horizontal: true, vertical: false)
                }
                if let secondary = set.secondary {
                    secondaryButton(secondary, id: id).fixedSize(horizontal: true, vertical: false)
                }
                Spacer(minLength: 4)
                moreMenu(actions: set.more)
            }
            HStack(spacing: 8) {
                if let primary = set.primary {
                    primaryButton(primary, id: id).layoutPriority(1)
                }
                Spacer(minLength: 4)
                moreMenu(actions: set.secondary.map { [$0] + set.more } ?? set.more)
            }
        }
    }

    private func moreMenu(actions: [FeedCardAction]) -> some View {
        FeedMoreMenu(item: item, store: store, actions: actions, feedback: true, compact: true, runner: runner, askWhy: askWhy)
            .buttonStyle(.borderless)
            .fixedSize()
            .layoutPriority(2)
    }

    @ViewBuilder
    private func primaryButton(_ action: FeedCardAction, id: String) -> some View {
        let disabled = (action.needsPublisher && store.busy(item)) || store.primaryBlocked(item) != nil
        let tint = needsAttention ? look.needsYou : look.success
        Button { runner.run(action) } label: {
            Text(FeedPrimaryButton.label(action, item: item, store: store))
                .font(.footnote.weight(.semibold))
                .lineLimit(1)
                .foregroundStyle(disabled ? AnyShapeStyle(.secondary) : AnyShapeStyle(tint))
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .frame(minHeight: 34)
                .background(
                    disabled ? AnyShapeStyle(.fill.tertiary) : AnyShapeStyle(tint.opacity(0.18)),
                    in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                )
                .contentShape(.rect)
        }
        .buttonStyle(FeedInlinePillButtonStyle())
        .disabled(disabled)
        .accessibilityHint(store.primaryBlocked(item) ?? "")
        .accessibilityIdentifier("feedCardPrimary-\(id)")
    }

    @ViewBuilder
    private func secondaryButton(_ action: FeedCardAction, id: String) -> some View {
        if action.kind == .snooze {
            Menu {
                ForEach(FeedSnooze.choices(now: Date())) { choice in
                    Button { store.snooze(item, until: choice.until) } label: {
                        Text(choice.title)
                        Text(FeedSnooze.menuTime(choice.until, now: Date()))
                    }
                    .accessibilityIdentifier("feedCardSnooze-\(choice.id)")
                }
                Button("Pick a time…") { runner.asks.step = .snooze }
                    .accessibilityIdentifier("feedCardSnoozePick")
            } label: {
                Text(action.label)
                    .font(.footnote.weight(.medium))
                    .lineLimit(1)
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .frame(minHeight: 34)
                    .background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    .contentShape(.rect)
            }
            .buttonStyle(.borderless)
            .menuOrder(.fixed)
            .accessibilityIdentifier("feedCardSecond-\(id)")
        } else {
            let disabled = action.needsPublisher && store.busy(item)
            Button { runner.run(action) } label: {
                Text(action.label)
                    .font(.footnote.weight(.medium))
                    .lineLimit(1)
                    .foregroundStyle(disabled ? AnyShapeStyle(.tertiary) : AnyShapeStyle(.primary))
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .frame(minHeight: 34)
                    .background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    .contentShape(.rect)
            }
            .buttonStyle(FeedInlinePillButtonStyle())
            .disabled(disabled)
            .accessibilityIdentifier("feedCardSecond-\(id)")
        }
    }
}
