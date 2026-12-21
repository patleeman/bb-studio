import SwiftUI

/// Conversations (8a): the Conversations tab's root, the desktop's sidebar
/// on one screen. The Bot, then its conversations with their workers nested
/// under them (one that needs the user marked), BB's other threads by
/// project, and Archive. Memory is in the Bot's menus, with its usage.
/// Everything opens pushed over it; Home (the feed), Library and Search are
/// tabs of their own.
struct ConversationsView: View {
    let bot: BotSpace
    @ObservedObject var store: BotSpacesStore
    /// Narrow (the open Duo's list column, 9e): a plain list, the Bot on one small row.
    var column = false
    @ObservedObject private var router = Router.shared
    @ObservedObject private var badge = AppBadgeStore.shared
    @EnvironmentObject private var app: AppModel
    @StateObject private var unassigned = UnassignedThreadsStore()
    @StateObject private var councils = CouncilsStore()
    @State private var archivedBotsOpen = false
    @State private var reorderingBots = false
    @State private var expandedProjects: Set<String> = []
    @State private var deletingConversation: ConversationDeletion?
    @StateObject private var studioProjects = StudioProjectsStore()

    private var bots: [BotSpace] { store.spaces?.bots ?? [bot] }
    private var assignableBots: [BotSpace] { BotSpaces.multiThreadBots(in: bots) }
    private var multiBot: Bool { bots.count > 1 }

    private var unattachedBotThreads: [(bot: BotSpace, line: BotConversationLine)] {
        let attachedThreadIds = studioProjects.attachedThreadIds
        return bots.flatMap { b -> [(bot: BotSpace, line: BotConversationLine)] in
            let sectionView = store.view(for: b.id)
            let mainId = BotShell.mainThreadId(b, view: sectionView)
            return BotShell.lines(sectionView)
                .filter { $0.threadId != mainId && !attachedThreadIds.contains($0.threadId) }
                .map { (bot: b, line: $0) }
        }.sorted { $0.line.updatedAt > $1.line.updatedAt }
    }

    @ViewBuilder
    private var botsSection: some View {
        Section("Bots") {
            ForEach(bots) { sectionBot in
                botRow(sectionBot)
            }
        }
    }

    @ViewBuilder
    private func botRow(_ sectionBot: BotSpace) -> some View {
        let sectionView = store.view(for: sectionBot.id)
        let mainConversation = sectionView?.conversations.first(where: \.isMain)
        let mainThreadId = mainConversation?.threadId ?? sectionBot.mainThreadId
        Button {
            if let mainThreadId {
                router.openConversation(mainThreadId)
            } else {
                router.open(.place(.memory, botId: sectionBot.id))
            }
        } label: {
            HStack(spacing: 10) {
                Text(sectionBot.avatar)
                    .font(.body)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(sectionBot.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                        if sectionBot.paused {
                            Text(sectionBot.state == "stopped" ? "Stopped" : "Paused")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    if let latest = mainConversation?.latest, !latest.isEmpty {
                        Text(latest)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                if sectionBot.needsYou {
                    Circle().fill(Color.orange).frame(width: 7, height: 7)
                }
            }
            .contentShape(Rectangle())
        }
        .contextMenu {
            Button {
                router.shownBotId = sectionBot.id
                router.show(.memory)
            } label: {
                Label("Memory", systemImage: BotPage.memory.symbol)
            }
            .accessibilityIdentifier(sectionBot.id == bot.id ? "homeMenuMemory" : "homeMenuMemory-\(sectionBot.id)")
            Button {
                router.shownBotId = sectionBot.id
                router.path = [.place(.automations)]
            } label: {
                Label("Schedules", systemImage: BotPage.automations.symbol)
            }
            .accessibilityIdentifier(sectionBot.id == bot.id ? "homeSchedules" : "homeSchedules-\(sectionBot.id)")
            Button {
                router.shownBotId = sectionBot.id
                router.path = [.theme]
            } label: {
                Label("Theme", systemImage: "paintpalette")
            }
            .accessibilityIdentifier(sectionBot.id == bot.id ? "homeTheme" : "homeTheme-\(sectionBot.id)")
            Button {
                router.path = [.settings]
            } label: {
                Label("Settings", systemImage: "gearshape")
            }
            .accessibilityIdentifier(sectionBot.id == bot.id ? "homeSettings" : "homeSettings-\(sectionBot.id)")
            if multiBot {
                Button {
                    reorderingBots = true
                } label: {
                    Label("Reorder Bots", systemImage: "arrow.up.arrow.down")
                }
                .accessibilityIdentifier(sectionBot.id == bot.id ? "homeReorderBots" : "homeReorderBots-\(sectionBot.id)")
            }
            Divider()
            if sectionBot.paused {
                Button {
                    setBotState(.resume, bot: sectionBot)
                } label: {
                    Label("Resume \(sectionBot.name)", systemImage: "play")
                }
                .accessibilityIdentifier("botResume")
            } else {
                Button {
                    setBotState(.pause, bot: sectionBot)
                } label: {
                    Label("Pause \(sectionBot.name)", systemImage: "pause")
                }
                .accessibilityIdentifier("botPause")
            }
        }
        .accessibilityIdentifier("botRow-\(sectionBot.id)")
    }

    @ViewBuilder
    private var projectsSection: some View {
        if !studioProjects.projects.isEmpty {
            Section("Projects") {
                ForEach(studioProjects.projects) { project in
                    projectRows(project)
                }
            }
        }
    }

    @ViewBuilder
    private func projectRows(_ project: StudioProjectSummary) -> some View {
        let activeThreads = project.threads.filter { !$0.isArchived }
        let isExpanded = expandedProjects.contains(project.id)
        let isSelected = router.path.first == .studioProject(id: project.id)

        HStack(spacing: 8) {
            Button {
                router.openProject(project.id)
            } label: {
                HStack(spacing: 8) {
                    Circle()
                        .fill(project.needsYouCount > 0 ? Color.orange : (project.runningCount > 0 ? Color.green : Color.secondary.opacity(0.45)))
                        .frame(width: 7, height: 7)
                    Text(project.name)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if !activeThreads.isEmpty {
                Button {
                    withAnimation(.snappy) {
                        if isExpanded {
                            expandedProjects.remove(project.id)
                        } else {
                            expandedProjects.insert(project.id)
                        }
                    }
                } label: {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 26, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isExpanded ? "Collapse \(project.name)" : "Expand \(project.name)")
            }
        }
        .listRowBackground(isSelected ? Color.accentColor.opacity(0.14) : nil)
        .accessibilityIdentifier("projectRow-\(project.id)")

        if isExpanded {
            ForEach(activeThreads) { thread in
                Button {
                    router.openConversation(thread.threadId)
                } label: {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(thread.status == "needs-you" ? Color.orange : (thread.status == "running" ? Color.green : Color.secondary.opacity(0.4)))
                            .frame(width: 6, height: 6)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(thread.title)
                                .font(.subheadline)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if let latest = thread.latest, !latest.isEmpty {
                                Text(thread.status == "needs-you" ? "Needs you · \(latest)" : (thread.status == "running" ? "Working · \(latest)" : latest))
                                    .font(.caption)
                                    .foregroundStyle(thread.status == "needs-you" ? .orange : (thread.status == "running" ? .green : .secondary))
                                    .lineLimit(1)
                            }
                        }
                    }
                    .padding(.leading, 14)
                }
            }
        }
    }

    var body: some View {
        List {
            botsSection
            projectsSection
            HomeThreadsSection(
                store: unassigned,
                councils: councils,
                bots: assignableBots,
                unattachedBotThreads: unattachedBotThreads,
                projects: studioProjects.projects,
                attachedGroupIds: studioProjects.attachedGroupIds,
                currentThreadId: router.conversation,
                threadStates: badge.threadStates,
                onNew: { router.newConversation(botId: nil) },
                onOpen: { router.path = [.thread(id: $0)] },
                onOpenBotThread: { router.openConversation($0) },
                onArchiveBotThread: { archiveBotThread($0) },
                onDeleteBotThread: { threadId, title in
                    deletingConversation = ConversationDeletion(threadId: threadId, title: title)
                },
                onAttachToProject: { projectId, threadId in attachThread(threadId, toProject: projectId) },
                onOpenCouncil: { router.path = [.council(id: $0)] },
                onArchiveCouncil: { id in Task { await councils.archive(id, client: app.client) } },
                onDeleteCouncil: { id in Task { await councils.delete(id, client: app.client) } },
                onAssignBot: { threadId, targetBotId in assignBot(threadId, to: targetBotId) },
                onReparent: { threadId, parentId in reparent(threadId, under: parentId) },
                onArchive: { archiveUnassigned($0) }
            )
            if !store.archivedBots.isEmpty {
                ArchivedBotsSection(store: store, open: $archivedBotsOpen)
            }
            Section {
                HomePlaceRow(title: "Archive", symbol: "archivebox", id: "homeArchive") { router.path = [.place(.archive)] }
            }
        }
        .modifier(ShellListStyle(column: column))
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 24)
        .refreshable {
            MemoryStore.shared(botId: bot.id, client: app.client).loadSummary(force: true)
            await store.refresh()
            await store.loadArchivedBots()
            await unassigned.load(client: app.client)
            await councils.load(client: app.client)
            await studioProjects.load(client: app.client)
            await AppBadge.update(app.client)
        }
        .onAppear { syncWatched() }
        .task {
            await store.loadArchivedBots()
            await unassigned.load(client: app.client)
            await councils.load(client: app.client)
            await studioProjects.load(client: app.client)
            await AppBadge.update(app.client)
        }
        .onChange(of: bots.map(\.id)) { _, _ in syncWatched() }
        .task(id: archivedBotsOpen) {
            if archivedBotsOpen { await store.loadArchivedBots() }
        }
        .sheet(isPresented: $reorderingBots) {
            BotReorderSheet(store: store)
        }
        .deleteConversationSheet($deletingConversation) { deletion, plan in
            deleteBotThread(deletion.threadId, plan: plan)
        }
        .accessibilityIdentifier("conversationsList")
    }

    private func syncWatched() {
        if multiBot {
            store.syncWatched(bots: bots, collapsed: [])
        } else {
            store.watch(bot.id)
        }
    }

    private func setBotState(_ action: BotInfo.Action, bot targetBot: BotSpace) {
        let client = app.client
        Task {
            do {
                try await client.setBotSpaceState(action, botId: targetBot.id)
                await store.refresh()
            } catch {
                let verb = action == .resume ? "resume" : "pause"
                app.flash("It didn't \(verb) \(targetBot.name): " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    private func archiveBotThread(_ threadId: String) {
        let client = app.client
        Task {
            do {
                try await client.finishConversation(threadId: threadId)
                await store.refresh()
            } catch {
                app.flash("It didn't archive: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    private func deleteBotThread(_ threadId: String, plan: ConversationDeletePlan) {
        let client = app.client
        Task {
            do {
                try await client.deleteConversation(threadId, plan: plan)
                await store.refresh()
            } catch {
                app.flash("It didn't delete: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    private func attachThread(_ threadId: String, toProject projectId: String) {
        let client = app.client
        Task {
            do {
                try await client.studioProjectAttachThread(projectId: projectId, threadId: threadId)
                await studioProjects.load(client: client)
                await store.refresh()
            } catch {
                app.flash("It didn't move to project: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    private func assignBot(_ threadId: String, to targetBotId: String?) {
        let client = app.client
        Task {
            do {
                try await client.assignThreadBot(threadId: threadId, botId: targetBotId)
                await store.refresh()
                await unassigned.load(client: client)
            } catch {
                app.flash("It didn't move: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    private func reparent(_ threadId: String, under parentThreadId: String?) {
        let client = app.client
        Task {
            do {
                try await client.reparentThread(threadId: threadId, parentThreadId: parentThreadId)
                await store.refresh()
                await unassigned.load(client: client)
            } catch {
                app.flash("It didn't nest: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    private func archiveUnassigned(_ threadId: String) {
        let client = app.client
        Task {
            do {
                try await client.archive(threadId)
                await unassigned.load(client: client)
            } catch {
                app.flash("It didn't archive: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }
}

/// A place of the Bot's in Conversations (Archive): its glyph, its name and a
/// chevron: it pushes.
struct HomePlaceRow: View {
    let title: String
    let symbol: String
    let id: String
    let action: () -> Void
    @Environment(\.look) private var look

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(look.accent)
                    .frame(width: 30, height: 30)
                    .background(look.accent.opacity(0.14), in: .rect(cornerRadius: 7))
                Text(title)
                Spacer(minLength: 4)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .contentShape(.rect)
        }
        .tint(.primary)
        .accessibilityIdentifier(id)
    }
}

/// A tab's list (Home's feed, Conversations) is an inset list on its own
/// page and a plain one as the open Duo's column. There a plain list's rows
/// get no trailing margin (its stack is handed the window's trailing inset,
/// a screen away, and the column ignores it): times and chevrons would touch
/// the divider. Without `column`, the shell's column environment decides.
struct ShellListStyle: ViewModifier {
    var column: Bool? = nil
    @Environment(\.shellColumn) private var shellColumn

    func body(content: Content) -> some View {
        let column = column ?? shellColumn
        if column {
            content.listStyle(.plain).safeAreaPadding(.trailing, 12)
        } else {
            content.listStyle(.insetGrouped)
        }
    }
}

/// Matches desktop's 12-hour idle fade: threads idle >12h with no open ask,
/// running work, failure, unread badge, or active selection dim to low contrast
/// and collapse their preview line while keeping their fixed spatial slot.
enum ThreadIdleFade {
    static let thresholdMs: Double = 12 * 3_600_000
    static let opacity: Double = 0.45

    static func isIdle(
        updatedAt: Double,
        needsYou: Bool,
        running: Bool,
        selected: Bool,
        failed: Bool = false,
        unread: Bool = false,
        now: Date = .now
    ) -> Bool {
        guard !needsYou, !running, !selected, !failed, !unread, updatedAt > 0 else { return false }
        return now.timeIntervalSince1970 * 1000 - updatedAt > thresholdMs
    }
}

/// A conversation (8a): its title and time, one line of preview. Running
/// adds a glyph before the time. One that needs the user is marked: an amber
/// dot before its title and its reason in place of the preview, the
/// desktop sidebar's marker. Failed or unread conversations get a leading
/// status dot. Threads idle >12h fade to low contrast and hide their preview.
/// Its workers follow as HomeWorkerLines.
struct HomeConversationRow: View {
    let line: BotConversationLine
    var liveState: ThreadLiveState? = nil
    let current: Bool
    var workerSummary: WorkerNestSummary? = nil
    var workersExpanded: Bool = false
    var onToggleWorkers: (() -> Void)? = nil
    let open: (BotShellItem) -> Void
    @Environment(\.look) private var look

    private var isNeedsYou: Bool { line.needsYou != nil || liveState?.needsInput == true }
    private var isRunning: Bool { line.running || liveState?.running == true }
    private var isFailed: Bool { liveState?.failed == true }
    private var isUnread: Bool { (line.unread || liveState?.unread == true) && !current }
    private var hasActiveWorkers: Bool {
        guard let workerSummary else { return false }
        return workerSummary.running > 0 || workerSummary.needsYou > 0 || workerSummary.failed > 0 || workerSummary.unread > 0
    }
    private var isIdle: Bool {
        ThreadIdleFade.isIdle(
            updatedAt: line.updatedAt,
            needsYou: isNeedsYou,
            running: isRunning || hasActiveWorkers,
            selected: current,
            failed: isFailed,
            unread: isUnread
        )
    }

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Button { open(.conversation(line.threadId)) } label: {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .center, spacing: 8) {
                        if isNeedsYou {
                            NeedsYouDot()
                        } else if isFailed {
                            ThreadStatusDot(color: look.error)
                        } else if isUnread {
                            ThreadStatusDot(color: look.accent)
                        }
                        Text(line.title)
                            .font(isIdle ? .body.weight(.medium) : .body.weight(.semibold))
                            .lineLimit(1)
                            .layoutPriority(1)
                        Spacer(minLength: 4)
                        HomeRowStatus(running: isRunning, age: BotShell.shortAge(line.updatedAt))
                    }
                    if !isIdle {
                        HStack(alignment: .center, spacing: 6) {
                            ConversationRowPreview(line: line, needsInput: liveState?.needsInput == true)
                            Spacer(minLength: 0)
                        }
                    }
                }
                .padding(.vertical, isIdle ? 0 : 2)
                .opacity(isIdle ? ThreadIdleFade.opacity : 1)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .tint(.primary)

            if let workerSummary, workerSummary.total > 0, let onToggleWorkers, !isIdle || hasActiveWorkers || workersExpanded {
                Button(action: onToggleWorkers) {
                    HStack(spacing: 3) {
                        if workerSummary.running > 0 {
                            RunningGlyph()
                        } else if workerSummary.needsYou > 0 {
                            NeedsYouDot()
                        } else if workerSummary.failed > 0 {
                            ThreadStatusDot(color: look.error)
                        } else if workerSummary.unread > 0 {
                            ThreadStatusDot(color: look.accent)
                        }
                        Text("\(workerSummary.total)")
                            .font(.caption2.monospacedDigit())
                        Image(systemName: workersExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 8, weight: .semibold))
                    }
                    .foregroundStyle(hasActiveWorkers || workersExpanded ? .primary : .secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(Color.secondary.opacity(workersExpanded ? 0.2 : 0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(workerSummary.label), \(workersExpanded ? "expanded" : "collapsed")")
                .accessibilityIdentifier("homeWorkersToggle-\(line.threadId)")
            }
        }
        .listRowSeparator(workersExpanded ? .hidden : .visible, edges: .bottom)
        .listRowBackground(current ? Rectangle().fill(.fill.secondary) : nil)
        .accessibilityAddTraits(current ? .isSelected : [])
        .accessibilityValue(accessibilityStatus)
        .accessibilityIdentifier("homeConversation-\(line.threadId)")
    }

    private var accessibilityStatus: String {
        if let reason = line.needsYou { return "Needs you: \(reason)" }
        if liveState?.needsInput == true { return "Needs input" }
        if isRunning { return "Running" }
        if isFailed { return "Failed" }
        if isUnread { return "Unread" }
        return ""
    }
}

/// A conversation row's second line: why it needs the user, in amber, else its latest reply.
private struct ConversationRowPreview: View {
    let line: BotConversationLine
    var needsInput: Bool = false
    @Environment(\.look) private var look

    var body: some View {
        if let reason = line.needsYou {
            Text("Needs you: \(reason)").font(.subheadline).foregroundStyle(look.warningText).lineLimit(1)
                .accessibilityIdentifier("conversationNeedsYou-\(line.threadId)")
        } else if needsInput {
            Text("Waiting for your input").font(.subheadline).foregroundStyle(look.warningText).lineLimit(1)
                .accessibilityIdentifier("conversationNeedsYou-\(line.threadId)")
        } else if !line.text.isEmpty {
            Text(line.text).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
        }
    }
}

/// The needs-you marker: an amber dot.
struct NeedsYouDot: View {
    @Environment(\.look) private var look

    var body: some View {
        ThreadStatusDot(color: look.needsYou)
    }
}

/// A small status indicator dot (needs you, unread, failed).
struct ThreadStatusDot: View {
    let color: Color

    var body: some View {
        Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
    }
}

/// Summary of a worker/runner nest for its collapsed disclosure row.
struct WorkerNestSummary: Equatable {
    var total: Int
    var scheduled: Int
    var running: Int
    var needsYou: Int
    var failed: Int
    var unread: Int = 0

    var label: String {
        let noun = scheduled > 0
            ? (total == 1 ? "runner" : "runners")
            : (total == 1 ? "worker" : "workers")
        return "\(total) \(noun)"
    }

    static func from(_ nodes: [BotWorkerNode]) -> WorkerNestSummary {
        let all = nodes.flatMap(\.subtree)
        var scheduled = 0
        var running = 0
        var needsYou = 0
        var failed = 0
        var unread = 0
        for worker in all {
            if worker.schedule != nil { scheduled += 1 }
            switch worker.status {
            case .running: running += 1
            case .needsYou: needsYou += 1
            case .failed: failed += 1
            case .done, .other:
                if worker.unread == true { unread += 1 }
            }
        }
        return WorkerNestSummary(
            total: all.count,
            scheduled: scheduled,
            running: running,
            needsYou: needsYou,
            failed: failed,
            unread: unread
        )
    }
}

struct HomeWorkerRow: View {
    let worker: BotWorker
    let depth: Int
    let open: (BotShellItem) -> Void
    @Environment(\.look) private var look

    static func indent(_ depth: Int) -> CGFloat { 14 + CGFloat(depth) * 16 }

    var body: some View {
        Button { open(.worker(worker.threadId)) } label: {
            HStack(spacing: 10) {
                BotWorkerGlyph(status: worker.status).frame(width: 16)
                if worker.unread == true && worker.status == .done {
                    ThreadStatusDot(color: look.accent)
                }
                Text(worker.title.isEmpty ? "Worker" : worker.title).lineLimit(1)
                Spacer(minLength: 8)
                if let schedule = worker.schedule { WorkerScheduleBadge(schedule: schedule) }
                Text(worker.status == .done && worker.schedule == nil ? "Done" : BotShell.shortAge(worker.updatedAt))
                    .font(.footnote).monospacedDigit().foregroundStyle(.secondary)
            }
            .font(.subheadline)
            .padding(.leading, Self.indent(depth))
            .overlay(alignment: .leading) {
                Rectangle().fill(.separator).frame(width: 1).padding(.leading, Self.indent(depth) - 12).padding(.vertical, -6)
            }
            .contentShape(.rect)
        }
        .tint(.primary)
        .modifier(WorkerNextRunMenu(schedule: worker.schedule))
        .accessibilityIdentifier("homeWorker-\(worker.threadId)")
    }
}

/// A scheduled worker's quiet badge: "weekly", "daily 1 PM", "every 2h".
struct WorkerScheduleBadge: View {
    let schedule: BotWorker.Schedule

    var body: some View {
        Text(schedule.label)
            .font(.caption).foregroundStyle(.secondary).lineLimit(1).fixedSize()
            .accessibilityLabel("\(schedule.label), \(schedule.nextRunText())")
            .accessibilityIdentifier("homeWorkerSchedule")
    }
}

/// Long-press on a scheduled worker says when it runs next.
struct WorkerNextRunMenu: ViewModifier {
    let schedule: BotWorker.Schedule?

    func body(content: Content) -> some View {
        if let schedule {
            content.contextMenu {
                Label(schedule.nextRunText(), systemImage: "clock")
                Text(schedule.label.prefix(1).uppercased() + schedule.label.dropFirst())
            }
        } else {
            content
        }
    }
}

/// A worker's state, by shape and word: a spinner while it runs, a pause
/// while it waits on an answer, ✓ done, ✕ failed.
struct BotWorkerGlyph: View {
    let status: BotWorker.Status
    @Environment(\.look) private var look

    var body: some View {
        switch status {
        case .running:
            RunningGlyph().accessibilityLabel("Running")
        case .needsYou:
            Image(systemName: "exclamationmark.circle.fill").font(.footnote).foregroundStyle(look.needsYou).accessibilityLabel("Needs you")
        case .failed:
            Image(systemName: "xmark.circle.fill").foregroundStyle(look.error).accessibilityLabel("Failed")
        case .done, .other:
            Image(systemName: "checkmark").font(.footnote.weight(.semibold)).foregroundStyle(look.success).accessibilityLabel("Done")
        }
    }
}

/// Quiet, collapsed-by-default disclosure for archived secondary Bots, matching
/// the desktop sidebar: Restore brings a Bot back into the active list, Delete
/// removes it after confirmation.
private struct ArchivedBotsSection: View {
    @ObservedObject var store: BotSpacesStore
    @Binding var open: Bool
    @EnvironmentObject private var app: AppModel
    @State private var busyBotId: String?
    @State private var deletingBot: BotInfo?
    @State private var actionError: (title: String, message: String)?

    var body: some View {
        Section {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(spacing: 8) {
                    Image(systemName: open ? "chevron.down" : "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 14)
                    Text("Archived bots (\(store.archivedBots.count))")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 4)
                    if store.archivedBotsLoading { ProgressView().controlSize(.small) }
                }
                .contentShape(.rect)
            }
            .tint(.primary)
            .accessibilityLabel(open ? "Archived bots (\(store.archivedBots.count)), open" : "Archived bots (\(store.archivedBots.count))")
            .accessibilityIdentifier("archivedBotsToggle")
            if open {
                if let error = store.archivedBotsError {
                    Text(error).font(.footnote).foregroundStyle(.red)
                        .accessibilityIdentifier("archivedBotsError")
                }
                ForEach(store.archivedBots, id: \.archivedListKey) { archived in
                    if let botId = archived.id {
                        let isBusy = busyBotId == botId
                        HStack(spacing: 10) {
                            BotAvatar(archived.look, size: 24)
                                .opacity(0.75)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(archived.name)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                if let role = archived.trimmedRole {
                                    Text(role)
                                        .font(.caption)
                                        .foregroundStyle(.tertiary)
                                        .lineLimit(1)
                                        .accessibilityIdentifier("archivedBotRole-\(botId)")
                                }
                            }
                            Spacer(minLength: 8)
                            Button("Restore") { restore(botId: botId, name: archived.name) }
                                .font(.footnote.weight(.medium))
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(busyBotId != nil)
                                .accessibilityIdentifier("archivedBotRestore-\(botId)")
                            Button(role: .destructive) { deletingBot = archived } label: {
                                Image(systemName: "trash")
                                    .font(.footnote)
                            }
                            .buttonStyle(.borderless)
                            .disabled(busyBotId != nil)
                            .accessibilityLabel("Delete \(archived.name)")
                            .accessibilityIdentifier("archivedBotDelete-\(botId)")
                            if isBusy {
                                ProgressView().controlSize(.small)
                            }
                        }
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("archivedBotRow-\(botId)")
                    }
                }
            }
        }
        .alert(
            deletingBot.map { "Delete \($0.name)?" } ?? "Delete Bot?",
            isPresented: Binding(get: { deletingBot != nil }, set: { if !$0 { deletingBot = nil } })
        ) {
            Button("Cancel", role: .cancel) { deletingBot = nil }
            Button("Delete Bot", role: .destructive) {
                if let target = deletingBot, let botId = target.id {
                    deletingBot = nil
                    remove(botId: botId, name: target.name)
                }
            }
            .accessibilityIdentifier("archivedBotDeleteConfirm")
        } message: {
            let name = deletingBot?.name ?? "this Bot"
            Text("Stops \(name), archives its conversations in BB, and removes it from your Bot list. Library items are kept.")
        }
        .alert(
            actionError?.title ?? "Couldn't complete action",
            isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } })
        ) {
            Button("OK", role: .cancel) { actionError = nil }
        } message: {
            Text(actionError?.message ?? "")
        }
    }

    private func restore(botId: String, name: String) {
        guard busyBotId == nil else { return }
        busyBotId = botId
        let serverURL = app.client.baseURL
        Task {
            do {
                _ = try await store.unarchiveBot(botId: botId)
                if store.archivedBots.isEmpty { open = false }
            } catch {
                let message = BBClient.describe(error, server: serverURL)
                actionError = ("Couldn't restore \(name)", message)
                app.flash("It didn't restore \(name): \(message)")
            }
            busyBotId = nil
        }
    }

    private func remove(botId: String, name: String) {
        guard busyBotId == nil else { return }
        busyBotId = botId
        let serverURL = app.client.baseURL
        Task {
            do {
                _ = try await store.removeBot(botId: botId)
                Router.shared.didRemoveBot(botId, store: store)
                BotCollapseStore.shared.setCollapsed(botId, false)
                if store.archivedBots.isEmpty { open = false }
            } catch {
                let message = BBClient.describe(error, server: serverURL)
                actionError = ("Couldn't delete \(name)", message)
                app.flash("It didn't delete \(name): \(message)")
            }
            busyBotId = nil
        }
    }
}

private extension BotInfo {
    var archivedListKey: String { id ?? "\(name)-\(archivedAt ?? 0)" }
}

struct HomeProjectThread: View {
    let line: ProjectThreads.Line
    let project: String?
    let open: () -> Void
    @Environment(\.look) private var look

    var body: some View {
        Button(action: open) {
            HStack(spacing: 8) {
                if line.thread.isUnread { Circle().fill(look.accent).frame(width: 7, height: 7) }
                VStack(alignment: .leading, spacing: 1) {
                    Text(line.thread.displayTitle).font(.subheadline).lineLimit(1)
                    if let project { Text(project).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                }
                Spacer(minLength: 6)
                Text(BotShell.shortAge(line.thread.updatedAt)).font(.footnote).monospacedDigit().foregroundStyle(.secondary)
            }
            .padding(.leading, 30 + CGFloat(line.depth) * 16)
            .contentShape(.rect)
        }
        .tint(.primary)
        .accessibilityIdentifier("projectThread-\(line.thread.id)")
    }
}

/// Home's Projects: BB's thread list and which threads are the Bots', loaded when Projects opens or a search starts.
@MainActor
final class HomeProjects: ObservableObject {
    @Published private(set) var sidebar: SidebarBootstrap?
    @Published private(set) var botThreads: Set<String> = []
    @Published private(set) var loading = false
    @Published private(set) var error: String?
    var loaded: Bool { sidebar != nil }

    func groups(query: String) -> [ProjectThreads.Group] {
        guard let sidebar else { return [] }
        return ProjectThreads.groups(sidebar, botThreads: botThreads, query: query)
    }

    func load(client: BBClient, bots: [BotSpace]) async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        async let owned = client.botThreadIds(bots: bots)
        do {
            let next = try await client.sidebar()
            botThreads = await owned
            sidebar = next
            error = nil
        } catch {
            _ = await owned
            if sidebar == nil { self.error = BBClient.describe(error, server: client.baseURL) }
        }
    }
}

/// Something running for as long as it takes (a worker, the Bot's turn,
/// background work): the design's ◌, still. A spinner here would animate for
/// hours, keeping the render server busy and the phone warm, and the app
/// never idle.
/// A row's trailing status: a glyph while it runs, then the time. Never a
/// word that could wrap: the title has the room (Patrick, round 7 Duo).
struct HomeRowStatus: View {
    let running: Bool
    let age: String

    var body: some View {
        HStack(spacing: 4) {
            if running { RunningGlyph() }
            Text(age).monospacedDigit()
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(running ? "Working, \(age)" : age)
    }
}

struct RunningGlyph: View {
    @Environment(\.look) private var look

    var body: some View {
        Image(systemName: "circle.dotted")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(look.accent)
    }
}

/// Native iOS drag-to-reorder sheet for Bots when 2+ Bots exist.
/// Applies optimistic order immediately through `BotSpacesStore.reorderBots(to:)`,
/// persists via `bot_reorder`, and rolls back with an error message on failure.
struct BotReorderSheet: View {
    @ObservedObject var store: BotSpacesStore
    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var error: String?

    private var bots: [BotSpace] { store.spaces?.bots ?? [] }

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .accessibilityIdentifier("botReorderError")
                    }
                }
                Section {
                    ForEach(bots) { bot in
                        HStack(spacing: 12) {
                            BotAvatar(BotLook(shape: bot.shape, color: bot.color, emoji: bot.avatar), size: 28)
                            Text(bot.name)
                                .font(.body.weight(.medium))
                                .lineLimit(1)
                        }
                        .deleteDisabled(true)
                        .accessibilityIdentifier("botReorderRow-\(bot.id)")
                    }
                    .onMove(perform: move)
                } footer: {
                    Text("Drag Bots to change their order in Conversations.")
                }
            }
            .listStyle(.insetGrouped)
            .environment(\.editMode, .constant(.active))
            .navigationTitle("Reorder Bots")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("botReorderDone")
                }
            }
            .accessibilityIdentifier("botReorderSheet")
        }
        .presentationDetents([.medium, .large])
    }

    private func move(from source: IndexSet, to destination: Int) {
        let reordered = BotReorder.moved(bots, fromOffsets: source, toOffset: destination)
        let newOrder = reordered.map(\.id)
        guard newOrder != bots.map(\.id) else { return }
        error = nil
        let clientURL = app.client.baseURL
        Task {
            do {
                try await store.reorderBots(to: newOrder)
            } catch {
                let message = "It didn't reorder Bots: " + BBClient.describe(error, server: clientURL)
                self.error = message
                app.flash(message)
            }
        }
    }
}

@MainActor
final class UnassignedThreadsStore: ObservableObject {
    @Published private(set) var threads: [UnassignedThread] = []
    @Published private(set) var multiHost = false
    @Published private(set) var loaded = false

    func load(client: BBClient) async {
        do {
            let page = try await client.unassignedThreads(limit: 100)
            threads = page.threads
            multiHost = page.multiHost ?? false
            loaded = true
        } catch {
            loaded = true
        }
    }
}

private struct HomeThreadsSection: View {
    @ObservedObject var store: UnassignedThreadsStore
    @ObservedObject var councils: CouncilsStore
    let bots: [BotSpace]
    let unattachedBotThreads: [(bot: BotSpace, line: BotConversationLine)]
    let projects: [StudioProjectSummary]
    let attachedGroupIds: Set<String>
    let currentThreadId: String?
    var threadStates: [String: ThreadLiveState] = [:]
    let onNew: () -> Void
    let onOpen: (String) -> Void
    let onOpenBotThread: (String) -> Void
    let onArchiveBotThread: (String) -> Void
    let onDeleteBotThread: (String, String) -> Void
    let onAttachToProject: (String, String) -> Void
    let onOpenCouncil: (String) -> Void
    let onArchiveCouncil: (String) -> Void
    let onDeleteCouncil: (String) -> Void
    let onAssignBot: (String, String?) -> Void
    let onReparent: (String, String?) -> Void
    let onArchive: (String) -> Void
    @Environment(\.look) private var look

    private var visibleCouncils: [CouncilSummary] {
        councils.councils.filter { !attachedGroupIds.contains($0.id) }
    }

    private var orderedRows: [(thread: UnassignedThread, depth: Int)] {
        let byId = Dictionary(uniqueKeysWithValues: store.threads.map { ($0.threadId, $0) })
        var childrenByParent: [String: [UnassignedThread]] = [:]
        var roots: [UnassignedThread] = []
        for thread in store.threads {
            if let parentId = thread.parentThreadId, parentId != thread.threadId, byId[parentId] != nil {
                childrenByParent[parentId, default: []].append(thread)
            } else {
                roots.append(thread)
            }
        }
        var result: [(UnassignedThread, Int)] = []
        var visited: Set<String> = []
        func walk(_ node: UnassignedThread, depth: Int) {
            guard visited.insert(node.threadId).inserted else { return }
            result.append((node, depth))
            for child in childrenByParent[node.threadId] ?? [] {
                walk(child, depth: min(depth + 1, 3))
            }
        }
        for root in roots { walk(root, depth: 0) }
        return result
    }

    var body: some View {
        Section {
            ForEach(unattachedBotThreads, id: \.line.threadId) { item in
                let isCurrent = item.line.threadId == currentThreadId
                Button {
                    onOpenBotThread(item.line.threadId)
                } label: {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(item.line.needsYou != nil ? Color.orange : (item.line.running ? Color.green : Color.secondary.opacity(0.4)))
                            .frame(width: 7, height: 7)
                        Text(item.line.title)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer()
                        Text(item.bot.name.split(separator: " ").first.map(String.init) ?? item.bot.name)
                            .font(.caption2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.secondary.opacity(0.15), in: Capsule())
                            .foregroundStyle(.secondary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .listRowBackground(isCurrent ? Color.accentColor.opacity(0.14) : nil)
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button {
                        onArchiveBotThread(item.line.threadId)
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                    .tint(.indigo)
                }
                .contextMenu {
                    if !projects.isEmpty {
                        Menu {
                            ForEach(projects) { project in
                                Button {
                                    onAttachToProject(project.id, item.line.threadId)
                                } label: {
                                    Text(project.name)
                                }
                            }
                        } label: {
                            Label("Move to Project…", systemImage: "folder")
                        }
                    }
                    Button {
                        onArchiveBotThread(item.line.threadId)
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                    Button(role: .destructive) {
                        onDeleteBotThread(item.line.threadId, item.line.title)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
                .accessibilityIdentifier("homeConversation-\(item.line.threadId)")
            }
            ForEach(visibleCouncils) { council in
                let isIdle = ThreadIdleFade.isIdle(
                    updatedAt: council.updatedAt,
                    needsYou: council.needsInputCount > 0,
                    running: council.runningCount > 0,
                    selected: false
                )
                Button {
                    onOpenCouncil(council.id)
                } label: {
                    HStack(spacing: 8) {
                        if council.needsInputCount > 0 {
                            NeedsYouDot()
                        } else {
                            Image(systemName: "person.2")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Text(council.title)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if council.runningCount > 0 {
                            RunningGlyph()
                        }
                    }
                    .opacity(isIdle ? ThreadIdleFade.opacity : 1)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button {
                        onArchiveCouncil(council.id)
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                    .tint(.orange)
                }
                .contextMenu {
                    Button {
                        onArchiveCouncil(council.id)
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                    Button(role: .destructive) {
                        onDeleteCouncil(council.id)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
            ForEach(orderedRows, id: \.thread.threadId) { item in
                let thread = item.thread
                let state = threadStates[thread.threadId]
                let isCurrent = thread.threadId == currentThreadId
                let isRunning = thread.running || state?.running == true
                let isNeedsInput = state?.needsInput == true
                let isFailed = state?.failed == true
                let isUnread = state?.unread == true && !isCurrent
                let isIdle = ThreadIdleFade.isIdle(
                    updatedAt: thread.updatedAt,
                    needsYou: isNeedsInput,
                    running: isRunning,
                    selected: isCurrent,
                    failed: isFailed,
                    unread: isUnread
                )
                Button {
                    onOpen(thread.threadId)
                } label: {
                    HStack(spacing: 8) {
                        if item.depth > 0 {
                            Color.clear.frame(width: CGFloat(item.depth) * 14, height: 1)
                        }
                        if isNeedsInput {
                            NeedsYouDot()
                        } else if isFailed {
                            ThreadStatusDot(color: look.error)
                        } else if isUnread {
                            ThreadStatusDot(color: look.accent)
                        }
                        Text(thread.title)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if isRunning {
                            RunningGlyph()
                        }
                        if let repo = thread.repoName, !repo.isEmpty {
                            Text(repo)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Color.secondary.opacity(0.12), in: Capsule())
                                .lineLimit(1)
                        }
                        if store.multiHost, let host = thread.hostName, !host.isEmpty {
                            Text(host)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Color.secondary.opacity(0.12), in: Capsule())
                                .lineLimit(1)
                        }
                    }
                    .opacity(isIdle ? ThreadIdleFade.opacity : 1)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .listRowBackground(thread.threadId == currentThreadId ? Color.accentColor.opacity(0.14) : nil)
                .draggable(thread.threadId)
                .dropDestination(for: String.self) { items, _ in
                    guard let draggedId = items.first, draggedId != thread.threadId else { return false }
                    onReparent(draggedId, thread.threadId)
                    return true
                }
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button {
                        onArchive(thread.threadId)
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                    .tint(.indigo)
                }
                .contextMenu {
                    if !bots.isEmpty {
                        Menu {
                            ForEach(bots) { target in
                                Button {
                                    onAssignBot(thread.threadId, target.id)
                                } label: {
                                    Text("\(target.avatar) \(target.name)")
                                }
                            }
                        } label: {
                            Label("Move to Bot…", systemImage: "arrow.right.arrow.left")
                        }
                    }
                    if thread.parentThreadId != nil {
                        Button {
                            onReparent(thread.threadId, nil)
                        } label: {
                            Label("Move to top level", systemImage: "arrow.up.left")
                        }
                    }
                    Button {
                        onArchive(thread.threadId)
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                }
                .accessibilityIdentifier("homeThreadRow-\(thread.threadId)")
            }
        } header: {
            HStack {
                Text("Threads")
                    .accessibilityIdentifier("homeThreadsHeader")
                Spacer()
                Button {
                    onNew()
                } label: {
                    Image(systemName: "plus")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New thread")
                .accessibilityIdentifier("homeThreadsNew")
            }
            .dropDestination(for: String.self) { items, _ in
                guard let draggedId = items.first else { return false }
                onAssignBot(draggedId, nil)
                return true
            }
        }
    }
}
