import SwiftUI

/// Home: the feed alone. The day, the filter chips, Now & next (today's
/// timed rows with the now-line, four before "N more today", then "Tomorrow
/// N"), the Inbox (who it's from, by priority, then newest) and Handled for
/// you today, folded. Rows open the item and swipe: an Inbox row right to
/// left for its primary, left to right for its second action; a timed row
/// right for the finish, left to snooze or say Won't do. As the open Duo's list column the row
/// that's open on the right page shows selected. Information only: what
/// waits on the user is marked on its conversation (Conversations).
struct FeedHomeView: View {
    let botId: String
    @ObservedObject private var spaces = BotSpacesStore.shared
    @ObservedObject private var router = Router.shared
    @EnvironmentObject private var app: AppModel

    private var bots: [BotSpace] { spaces.spaces?.bots ?? [] }
    private var effectiveBotId: String {
        BotScope.defaultAll(chosen: router.feedScope, bots: bots, fallback: botId)
    }
    private var scopeBinding: Binding<String> {
        Binding(get: { effectiveBotId }, set: { router.feedScope = $0 })
    }
    private var feed: FeedStore { FeedStore.shared(botId: effectiveBotId, client: app.client) }

    var body: some View {
        List {
            Section {
                HomeNewConversationBar()
            }
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            HomeFeedSection(store: feed, bots: bots, scope: scopeBinding)
        }
        .modifier(ShellListStyle())
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 44)
        .refreshable { await feed.load() }
        .modifier(FeedLoader(store: feed))
        .overlay(alignment: .bottom) { FeedToastView(store: feed) }
        .shellTitle("Home")
        .accessibilityIdentifier("feedHome")
    }
}

/// Inline new-conversation composer bar at the top of Home: type or dictate
/// right from launch to start a Fluid Thread, or tap `+` to open the full
/// New Thread screen with attachments, Bot, and model pickers.
struct HomeNewConversationBar: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.look) private var look
    @ObservedObject private var router = Router.shared
    @AppStorage(ServerScope.key("newThreadProjectId"), store: AppGroup.defaults) private var savedProjectId = ""
    @State private var text = ""
    @State private var sending = false
    @State private var error: String?
    @StateObject private var talk = HoldToTalk(threadId: nil)
    @State private var talkTyped: String?
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 6) {
                Button {
                    let draft = trimmed
                    focused = false
                    text = ""
                    router.newConversation(botId: nil, text: draft)
                } label: {
                    Image(systemName: "plus")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 30, height: 30)
                        .background(.fill.tertiary, in: .circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New conversation options")
                .accessibilityIdentifier("homeComposerExpand")

                TextField(TalkIndicator.placeholder(talk) ?? "Ask anything…", text: $text, axis: .vertical)
                    .font(.body)
                    .lineLimit(1...4)
                    .focused($focused)
                    .padding(.vertical, 5)
                    .accessibilityIdentifier("homeComposerInput")

                Button {
                    if talk.isActive {
                        talk.end()
                    } else {
                        talk.startDictation()
                    }
                } label: {
                    Image(systemName: talk.isActive ? "stop.circle.fill" : "mic.fill")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(talk.isActive ? Color.red : look.micTint)
                        .frame(width: 30, height: 30)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(talk.isActive ? "Stop dictation" : "Dictate")
                .accessibilityIdentifier("homeComposerMic")

                if !trimmed.isEmpty || sending {
                    Button(action: start) {
                        Group {
                            if sending {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "arrow.up.circle.fill")
                                    .font(.system(size: 26))
                            }
                        }
                        .frame(width: 30, height: 30)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending || trimmed.isEmpty)
                    .accessibilityLabel("Send")
                    .accessibilityIdentifier("homeComposerSend")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .modifier(BotComposerGlass(active: true))

            if let error {
                HStack(spacing: 8) {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    Button("Open composer") {
                        let draft = trimmed
                        self.error = nil
                        router.newConversation(botId: nil, text: draft)
                    }
                    .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 6)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("homeNewConversationBar")
        .onAppear {
            let insert: (String) -> Void = { spoken in
                text = TalkDraft.finished(spoken, typed: &talkTyped, draft: text)
            }
            talk.insert = insert
            talk.send = insert
        }
        .modifier(TalkDraft(talk: talk, draft: $text, typed: $talkTyped))
        .modifier(TalkLifecycle(talk: talk))
        .onChange(of: talk.error) { _, next in if let next { error = next } }
    }

    private func start() {
        let prompt = trimmed
        guard !prompt.isEmpty, !sending else { return }
        sending = true
        error = nil
        focused = false
        Task {
            do {
                let client = app.client
                let projects = (try? await client.projects()) ?? []
                let projectId = NewThreadProject.resolve(saved: savedProjectId, projects: projects)
                var choice = (try? await client.projectDefaults(projectId)) ?? ExecutionChoice()
                if choice.model == nil || choice.model?.isEmpty == true {
                    if let opts = try? await client.executionOptions(providerId: choice.providerId),
                       let firstModel = opts.models.first {
                        choice = ExecutionChoice(
                            providerId: choice.providerId ?? opts.providers.first { $0.available != false }?.id,
                            model: firstModel.id,
                            reasoningLevel: choice.reasoningLevel,
                            permissionMode: choice.permissionMode)
                    }
                }
                let threadId: String
                if let model = choice.model, !model.isEmpty {
                    threadId = try await client.startConversation(
                        botId: nil,
                        projectId: projectId,
                        text: prompt,
                        choice: choice,
                        explicit: [])
                } else {
                    threadId = try await client.createThread(
                        projectId: projectId,
                        text: prompt,
                        attachments: [],
                        options: ExecutionChoice(),
                        workspace: .projectDefault).id
                }
                text = ""
                sending = false
                app.open(.conversation(threadId))
            } catch {
                sending = false
                self.error = BBClient.describe(error, server: app.client.baseURL)
            }
        }
    }
}

/// The feed's sections, in Home's list. A server without the feed shows none of it.
struct HomeFeedSection: View {
    let store: FeedStore
    var bots: [BotSpace] = []
    @Binding var scope: String
    @State private var filter: String?
    @State private var nextOpen = false
    @State private var tomorrowOpen = false
    @State private var now = Date()

    private var botNames: [String: String] {
        guard bots.count > 1, scope == BotScope.all else { return [:] }
        return Dictionary(uniqueKeysWithValues: bots.map { ($0.id, $0.name) })
    }

    var body: some View {
        Group {
            if store.loaded {
                let sections = FeedHomeSections.make(next: store.next, later: store.later, inbox: store.inbox, tomorrowEnd: store.day?.tomorrowEnd,
                                                     filter: filter, nextOpen: nextOpen, tomorrowOpen: tomorrowOpen)
                FeedHomeHeader(store: store, bots: bots, scope: $scope, filter: $filter, now: $now)
                if !sections.next.isEmpty || sections.moreToday > 0 || sections.tomorrowCount > 0 {
                    FeedNextSection(store: store, sections: sections, botNames: botNames, now: now, nextOpen: $nextOpen, tomorrowOpen: $tomorrowOpen)
                }
                FeedInboxSection(store: store, rows: sections.inbox, botNames: botNames, filtered: filter != nil, now: now)
                if !store.handled.isEmpty { FeedHandledSection(store: store) }
            } else if bots.count > 1 {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        BotScopePills(bots: bots, selection: $scope, includeAll: true, showNeedsYou: true)
                        if let error = store.error {
                            HStack(spacing: 10) {
                                Text(error).font(.footnote).foregroundStyle(.secondary)
                                Spacer(minLength: 4)
                                Button("Retry") { Task { await store.load() } }
                                    .font(.footnote.weight(.semibold))
                                    .accessibilityIdentifier("feedScopeRetry")
                            }
                        } else {
                            ProgressView()
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 4, trailing: 4))
                    .listRowBackground(Color.clear)
                }
            }
        }
        .onChange(of: store.botId) { _, _ in reconcileFilter() }
        .onChange(of: store.filters.map(\.id)) { _, _ in reconcileFilter() }
    }

    private func reconcileFilter() {
        filter = Self.reconcileFilter(current: filter, available: store.filters.compactMap(\.id))
    }

    /// Drops `current` when it is no longer present in `available` publisher filters.
    static func reconcileFilter(current: String?, available: [String]) -> String? {
        guard let current else { return nil }
        return available.contains(current) ? current : nil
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

/// "Wednesday, Dec 2", optional bot scope pills, and the publisher filter chips.
struct FeedHomeHeader: View {
    let store: FeedStore
    var bots: [BotSpace] = []
    @Binding var scope: String
    @Binding var filter: String?
    @Binding var now: Date

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                Text(FeedHomeFormat.dayTitle(Int(now.timeIntervalSince1970 * 1000), timeZone: store.day?.zone ?? .current))
                    .font(.subheadline).foregroundStyle(.secondary)
                    .accessibilityIdentifier("feedDay")
                BotScopePills(bots: bots, selection: $scope, includeAll: true, showNeedsYou: true)
                FeedChips(store: store, filter: $filter)
            }
            .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 4, trailing: 4))
            .listRowBackground(Color.clear)
            .task {
                // The now-line and "in 12m" move with the clock.
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(30))
                    now = Date()
                }
            }
        }
    }
}

/// All, then the publisher's filters with what each holds.
struct FeedChips: View {
    let store: FeedStore
    @Binding var filter: String?

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                FeedChip(title: "All", count: store.next.count + store.inbox.count, on: filter == nil) { filter = nil }
                ForEach(store.filters, id: \.id) { each in
                    FeedChip(title: each.name ?? "", count: each.count ?? 0, on: filter == each.id) {
                        filter = filter == each.id ? nil : each.id
                    }
                    .accessibilityIdentifier("feedChip-\(each.id ?? "")")
                }
            }
        }
        .scrollClipDisabled()
        .accessibilityIdentifier("feedChips")
    }
}

struct FeedChip: View {
    let title: String
    let count: Int
    let on: Bool
    let tap: () -> Void

    var body: some View {
        Button(action: tap) {
            HStack(spacing: 4) {
                Text(title).fontWeight(on ? .semibold : .regular)
                if count > 0 { Text("\(count)").foregroundStyle(.secondary) }
            }
            .font(.footnote)
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background(on ? AnyShapeStyle(.fill.secondary) : AnyShapeStyle(.clear), in: .capsule)
            .overlay { Capsule().strokeBorder(.separator, lineWidth: on ? 0 : 0.5) }
        }
        .tint(.primary)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// NOW & NEXT: today's timed cards, the now-line among them, "N more today", then "Tomorrow N".
struct FeedNextSection: View {
    let store: FeedStore
    let sections: FeedHomeSections
    var botNames: [String: String] = [:]
    let now: Date
    @Binding var nextOpen: Bool
    @Binding var tomorrowOpen: Bool

    var body: some View {
        let nowMs = Int(now.timeIntervalSince1970 * 1000)
        let line = FeedHomeFormat.nowLineIndex(sections.next, now: nowMs)
        Section {
            ForEach(Array(sections.next.enumerated()), id: \.element.id) { index, row in
                FeedTimedRow(
                    store: store,
                    row: row,
                    botName: row.item.botId.flatMap { botNames[$0] },
                    now: nowMs,
                    nowLine: index == line ? .above : line == sections.next.count && index == line - 1 ? .below : nil
                )
            }
            if sections.tomorrowCount > 0 {
                FeedFoldRow(title: "Tomorrow \(sections.tomorrowCount)", open: tomorrowOpen, id: "feedTomorrow") { tomorrowOpen.toggle() }
                ForEach(sections.tomorrow) { row in
                    FeedTimedRow(
                        store: store,
                        row: row,
                        botName: row.item.botId.flatMap { botNames[$0] },
                        now: nowMs,
                        nowLine: nil
                    )
                }
            }
        } header: {
            HStack {
                Text("Now & next")
                Spacer()
                if sections.moreToday > 0 || nextOpen {
                    Button(nextOpen ? "Show less" : "\(sections.moreToday) more today") { withAnimation(.snappy) { nextOpen.toggle() } }
                        .font(.footnote).textCase(nil)
                        .accessibilityIdentifier("feedMoreToday")
                }
            }
            .accessibilityIdentifier("feedNowNext")
        }
    }
}

/// "Tomorrow 3 ›", and the like: a quiet row that opens a fold.
struct FeedFoldRow: View {
    let title: String
    let open: Bool
    let id: String
    let tap: () -> Void

    var body: some View {
        Button { withAnimation(.snappy) { tap() } } label: {
            HStack {
                Text(title)
                Spacer()
                Image(systemName: open ? "chevron.down" : "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .font(.subheadline).foregroundStyle(.secondary)
            .contentShape(.rect)
        }
        .tint(.primary)
        .accessibilityIdentifier(id)
    }
}

/// Where the now-line sits on a row: above it, or below the last when everything's past.
enum FeedNowLine { case above, below }

/// A timed triage card: time (or Overdue) with "in 12m", title, detail preview, and inline actions.
struct FeedTimedRow: View {
    let store: FeedStore
    let row: FeedHomeRow
    var botName: String? = nil
    let now: Int
    let nowLine: FeedNowLine?
    @State private var asks = FeedAsks()
    @ObservedObject private var router = Router.shared
    @Environment(\.shellColumn) private var column

    var body: some View {
        let zone = store.day?.zone ?? .current
        VStack(spacing: 8) {
            if nowLine == .above { FeedNowLineView(now: now, zone: zone) }
            FeedTriageCard(
                store: store,
                row: row,
                asks: asks,
                botName: botName,
                timedWhen: (
                    when: FeedHomeFormat.when(row, timeZone: zone),
                    soon: FeedHomeFormat.soon(row, now: now),
                    overdue: row.overdue
                ),
                detail: FeedHomeFormat.detail(row, dayStart: store.day?.start ?? 0, timeZone: zone),
                selected: selected,
                faint: row.snoozed
            )
            if nowLine == .below { FeedNowLineView(now: now, zone: zone) }
        }
        .listRowInsets(EdgeInsets(top: 5, leading: column ? 12 : 0, bottom: 5, trailing: column ? 12 : 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .modifier(FeedSwipes(item: row.item, store: store, asks: asks))
    }

    private var selected: Bool { router.feedPath.last == .feedItem(id: row.id) }
}

/// The green line at the current time, with the time on its left.
struct FeedNowLineView: View {
    let now: Int
    let zone: TimeZone

    var body: some View {
        HStack(spacing: 12) {
            Text(FeedHomeFormat.clock(now, timeZone: zone)).font(.caption2.weight(.semibold).monospacedDigit()).frame(width: 50)
            Rectangle().frame(height: 1.5)
        }
        .foregroundStyle(.green)
        .accessibilityLabel("Now, \(FeedHomeFormat.timeOfDay(now, timeZone: zone))")
        .accessibilityIdentifier("feedNowLine")
    }
}

/// A quiet tag after a row's first line.
struct FeedRowTag: View {
    let text: String

    var body: some View {
        Text(text).font(.caption2.weight(.medium)).foregroundStyle(.secondary)
            .padding(.horizontal, 5).padding(.vertical, 1)
            .background(.fill.tertiary, in: .rect(cornerRadius: 4))
    }
}

/// INBOX: what has no time, compact triage cards; held publishers and the snoozed link under it.
struct FeedInboxSection: View {
    let store: FeedStore
    let rows: [FeedHomeRow]
    var botNames: [String: String] = [:]
    let filtered: Bool
    let now: Date

    var body: some View {
        Section {
            if rows.isEmpty {
                if filtered { Text("Nothing here under this filter.").font(.subheadline).foregroundStyle(.secondary) }
                else if store.next.isEmpty && store.held.isEmpty { FeedEmptyState() }
                else { Text("Nothing else waiting.").font(.subheadline).foregroundStyle(.secondary) }
            }
            ForEach(rows) { row in
                FeedInboxRow(store: store, row: row, botName: row.item.botId.flatMap { botNames[$0] }, now: now)
            }
            FeedHeldGroups(store: store)
            FeedSnoozedLink(store: store)
        } header: {
            HStack {
                Text("Inbox")
                Spacer()
                if !rows.isEmpty { Text("\(rows.count)").monospacedDigit() }
            }
            .accessibilityIdentifier("feedInbox")
        }
    }
}

/// An Inbox triage card: source/meta line, title, 2-3 line preview, draft/brief pills, and inline actions.
struct FeedInboxRow: View {
    let store: FeedStore
    let row: FeedHomeRow
    var botName: String? = nil
    let now: Date
    @State private var asks = FeedAsks()
    @ObservedObject private var router = Router.shared
    @Environment(\.shellColumn) private var column

    var body: some View {
        let item = row.item
        FeedTriageCard(
            store: store,
            row: row,
            asks: asks,
            botName: botName,
            age: age,
            selected: selected
        )
        .listRowInsets(EdgeInsets(top: 5, leading: column ? 12 : 0, bottom: 5, trailing: column ? 12 : 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .modifier(FeedInboxSwipes(item: item, store: store, asks: asks))
    }

    private var selected: Bool { router.feedPath.last == .feedItem(id: row.id) }

    private var age: String {
        let at = row.item.surfacedAt ?? row.item.createdAt ?? 0
        return FeedHomeFormat.ago(at, now: Int(now.timeIntervalSince1970 * 1000), dayStart: store.day?.start ?? 0, timeZone: store.day?.zone ?? .current)
    }
}

/// HANDLED FOR YOU TODAY, folded: what publishers did on their own, each with Undo and where to see it; Clear hides them.
struct FeedHandledSection: View {
    let store: FeedStore
    @State private var open = false

    var body: some View {
        Section {
            FeedFoldRow(title: "Handled for you today · \(store.handled.count)", open: open, id: "feedHandled") { open.toggle() }
            if open {
                ForEach(store.handled, id: \.id) { entry in FeedHandledRow(store: store, entry: entry) }
                Button("Clear") { Task { await store.clearHandled() } }
                    .font(.subheadline)
                    .accessibilityIdentifier("feedHandledClear")
            }
        }
    }
}

struct FeedHandledRow: View {
    let store: FeedStore
    let entry: Studio.FeedHomeOutputHandledItem
    @EnvironmentObject private var app: AppModel

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.text ?? "").font(.subheadline).strikethrough(entry.undone == true)
                Text(line).font(.footnote).foregroundStyle(.secondary)
            }
            Spacer(minLength: 6)
            if let href = entry.link?.href {
                Button(entry.link?.label ?? "Open") { FeedNav.follow(href, app: app) }.buttonStyle(.borderless).font(.footnote)
            }
            if entry.undo == true, entry.undone != true, let id = entry.id {
                Button("Undo") { Task { await store.undoHandled(id) } }
                    .buttonStyle(.borderless).font(.footnote.weight(.semibold))
                    .accessibilityIdentifier("feedHandledUndo-\(id)")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedHandledRow-\(entry.id ?? "")")
    }

    private var line: String {
        let who = entry.who ?? entry.publisher?.title
        let when = entry.at.map { FeedHomeFormat.timeOfDay($0, timeZone: store.day?.zone ?? .current) }
        return [who, when, entry.undone == true ? "Undone" : nil].compactMap(\.self).joined(separator: " · ")
    }
}

/// An Inbox row's swipes, by the thumb (`rowSwipes`): right to left shows
/// the primary, with Snooze beside it, and a full swipe runs it when that's
/// safe done blind (`fullSwipeSafe`: it asks first, closes at once with
/// Undo, or is Archive or Mark read; never Send reply);
/// left to right shows the second action, with Won't do. They run as the
/// card's buttons do (`FeedActionRunner`), so a confirm or a reason still
/// asks first; a primary that can't go yet isn't offered. Every Snooze
/// here snoozes to the menu's first time, as the timed rows' does.
struct FeedInboxSwipes: ViewModifier {
    let item: Studio.FeedItem
    let store: FeedStore
    let asks: FeedAsks
    @EnvironmentObject private var app: AppModel
    @Environment(\.look) private var look

    func body(content: Content) -> some View {
        let runner = FeedActionRunner(item: item, store: store, app: app, asks: asks)
        let swipes = item.rowSwipes(primaryBlocked: store.primaryBlocked(item) != nil, acting: store.acting.contains(item.id ?? ""))
        content
            .swipeActions(edge: .trailing, allowsFullSwipe: swipes.primaryFullSwipe) {
                if let primary = swipes.primary {
                    Button { runner.run(primary) } label: {
                        Label(FeedPrimaryButton.label(primary, item: item, store: store), systemImage: FeedKindStyle.actionSymbol(primary))
                    }
                    .tint(look.accent)
                    .accessibilityIdentifier("feedSwipe-\(primary.id)")
                }
                if swipes.snooze {
                    Button { snooze() } label: { Label("Snooze", systemImage: "moon") }
                        .tint(.indigo)
                        .accessibilityIdentifier("feedSwipeSnooze")
                }
            }
            .swipeActions(edge: .leading, allowsFullSwipe: false) {
                if let second = swipes.second {
                    Button { second.kind == .snooze ? snooze() : runner.run(second) } label: {
                        Label(second.label, systemImage: second.kind == .snooze ? "moon" : FeedKindStyle.actionSymbol(second))
                    }
                    .tint(second.kind == .snooze ? .indigo : .orange)
                    .accessibilityIdentifier("feedSwipe-\(second.id)")
                }
                if let wontDo = swipes.wontDo {
                    Button { runner.run(wontDo) } label: { Label(wontDo.label, systemImage: "nosign") }
                        .tint(.gray)
                        .accessibilityIdentifier("feedSwipeWontDo")
                }
            }
            .modifier(FeedAsksModifier(item: item, store: store, runner: runner))
    }

    /// Snooze's first time (Later today, or the menu's first).
    private func snooze() {
        if let first = FeedSnooze.choices(now: Date()).first { store.snooze(item, until: first.until) }
    }
}

/// A timed row's swipes: right for the finish (Archive, Complete), or both
/// of an invite's answers; left to snooze (Later today, or the menu's first
/// time) or say Won't do, which asks its reason. A full right swipe runs
/// the finish only when that's safe done blind (`fullSwipeSafe`).
struct FeedSwipes: ViewModifier {
    let item: Studio.FeedItem
    let store: FeedStore
    let asks: FeedAsks
    @EnvironmentObject private var app: AppModel

    func body(content: Content) -> some View {
        let runner = FeedActionRunner(item: item, store: store, app: app, asks: asks)
        let right = item.swipeRight
        content
            .swipeActions(edge: .leading, allowsFullSwipe: right.count == 1 && right[0].fullSwipeSafe) {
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
struct FeedRowLabel: View {
    let item: Studio.FeedItem
    var detail: String?
    var faint = false

    var body: some View {
        HStack(spacing: 12) {
            FeedRowIcon(item: item)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title ?? "").font(.subheadline.weight(.medium)).lineLimit(2)
                if let line = detail ?? Optional(FeedHomeFormat.line(item)), !line.isEmpty {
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

/// Nothing open (5a): "Inbox clear".
struct FeedEmptyState: View {
    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: "checkmark.circle").font(.title2).foregroundStyle(.secondary)
            Text("Inbox clear").font(.headline)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("feedEmpty")
    }
}

/// The toast after Snooze, Done, 👎 or Clear (5a): what happened, and Undo
/// (`feed.reopen`, or `feed.handled.restore`). Always in the hierarchy, its content swapped: a view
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
            Button("Undo") { Task { await store.undo(toast) } }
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
