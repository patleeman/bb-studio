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
    @ObservedObject private var collapse = BotCollapseStore.shared
    @ObservedObject private var badge = AppBadgeStore.shared
    @EnvironmentObject private var app: AppModel
    @State private var removed: Set<String> = []
    @StateObject private var unassigned = UnassignedThreadsStore()
    @StateObject private var councils = CouncilsStore()
    @State private var archivedBotsOpen = false
    @State private var reorderingBots = false
    @State private var expandedWorkers: Set<String> = []
    @State private var expandedProjects: Set<String> = []
    @State private var selectedProject: StudioProjectSummary?
    @StateObject private var studioProjects = StudioProjectsStore()

    private func toggleWorkers(_ threadId: String) {
        withAnimation(.snappy) {
            if expandedWorkers.contains(threadId) {
                expandedWorkers.remove(threadId)
            } else {
                expandedWorkers.insert(threadId)
            }
        }
    }

    private var bots: [BotSpace] { store.spaces?.bots ?? [bot] }
    private var assignableBots: [BotSpace] { BotSpaces.multiThreadBots(in: bots) }
    private var multiBot: Bool { bots.count > 1 }
    private var view: BotThreadsView? { store.view(for: bot.id) }

    private var unattachedBotThreads: [(bot: BotSpace, line: BotConversationLine)] {
        let attachedThreadIds = Set(studioProjects.projects.flatMap { $0.threads.map(\.threadId) })
        return bots.flatMap { b -> [(bot: BotSpace, line: BotConversationLine)] in
            let sectionView = store.view(for: b.id)
            let mainId = BotShell.mainThreadId(b, view: sectionView)
            return BotShell.lines(sectionView)
                .filter { $0.threadId != mainId && !removed.contains($0.threadId) && !attachedThreadIds.contains($0.threadId) }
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
                    Text(sectionBot.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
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
        }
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

        HStack(spacing: 8) {
            Button {
                selectedProject = project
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

    @ViewBuilder
    private var unattachedThreadsSection: some View {
        let items = unattachedBotThreads
        if !items.isEmpty {
            Section("Threads") {
                ForEach(items, id: \.line.threadId) { item in
                    Button {
                        router.openConversation(item.line.threadId)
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
                    }
                }
            }
        }
    }

    var body: some View {
        List {
            botsSection
            projectsSection
            unattachedThreadsSection
            HomeThreadsSection(
                store: unassigned,
                councils: councils,
                bots: assignableBots,
                currentThreadId: router.conversation,
                threadStates: badge.threadStates,
                onNew: { router.newConversation(botId: nil) },
                onOpen: { router.path = [.thread(id: $0)] },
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
        .navigationDestination(item: $selectedProject) { project in
            ProjectDetailView(projectId: project.id, bot: bot, store: store)
        }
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
        .onChange(of: collapse.collapsed) { _, _ in syncWatched() }
        .task(id: archivedBotsOpen) {
            if archivedBotsOpen { await store.loadArchivedBots() }
        }
        .onChange(of: allConversationIds) { _, ids in removed.formIntersection(ids) }
        .sheet(isPresented: $reorderingBots) {
            BotReorderSheet(store: store)
        }
        .accessibilityIdentifier("conversationsList")
    }

    private var allConversationIds: [String] {
        bots.flatMap { store.view(for: $0.id)?.conversations.map(\.threadId) ?? [] }
    }

    private func syncWatched() {
        if multiBot {
            store.syncWatched(bots: bots, collapsed: collapse.collapsed)
        } else {
            store.watch(bot.id)
        }
    }

    @ViewBuilder private func botSection(for sectionBot: BotSpace) -> some View {
        let sectionView = store.view(for: sectionBot.id)
        let isCollapsed = collapse.isCollapsed(sectionBot.id)
        let lines = BotShell.lines(sectionView).filter { !removed.contains($0.threadId) }
        let nests = BotWorkerNests.make(conversations: lines.map(\.threadId), workers: sectionView?.workers ?? [])
        let conversationsById = Dictionary(
            (sectionView?.conversations ?? []).map { ($0.threadId, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        Section {
            BotGroupHeaderRow(
                bot: sectionBot,
                isPrimaryShown: sectionBot.id == bot.id,
                view: sectionView,
                store: store,
                role: store.role(for: sectionBot.id),
                threadStates: badge.threadStates,
                compact: column,
                collapsed: isCollapsed,
                onToggle: { withAnimation(.snappy) { collapse.toggle(sectionBot.id) } },
                onNew: { router.newConversation(botId: sectionBot.id) },
                onReorder: multiBot ? { reorderingBots = true } : nil,
                refresh: { await store.refresh() }
            )
            .dropDestination(for: String.self) { items, _ in
                guard !sectionBot.isSingleThread, let threadId = items.first else { return false }
                assignBot(threadId, to: sectionBot.id)
                return true
            }
            if !isCollapsed {
                ForEach(lines) { line in
                    let conversation = conversationsById[line.threadId]
                    let nest = nests.nests[line.threadId]
                    let summary = nest.map { WorkerNestSummary.from($0.nodes) }
                    let isExpanded = nest != nil && expandedWorkers.contains(line.threadId)
                    HomeConversationRow(
                        line: line,
                        liveState: badge.threadStates[line.threadId],
                        current: line.threadId == router.conversation,
                        workerSummary: summary?.total ?? 0 > 0 ? summary : nil,
                        workersExpanded: isExpanded,
                        onToggleWorkers: nest != nil ? { toggleWorkers(line.threadId) } : nil
                    ) { open($0, botId: sectionBot.id) }
                        .draggable(line.threadId)
                        .dropDestination(for: String.self) { items, _ in
                            guard let draggedId = items.first, draggedId != line.threadId else { return false }
                            reparent(draggedId, under: line.threadId)
                            return true
                        }
                        .swipeActions(edge: .trailing, allowsFullSwipe: true) { archiveAction(line.threadId, conversation: conversation) }
                        .swipeActions(edge: .leading, allowsFullSwipe: true) { clearNeedsYouAction(line) }
                        .contextMenu {
                            clearNeedsYouAction(line)
                            moveMenu(for: line, currentBotId: sectionBot.id, conversation: conversation)
                            archiveAction(line.threadId, conversation: conversation)
                        }
                    if let nest, isExpanded {
                        HomeExpandedWorkerRows(nest: nest, parent: line.threadId) { open($0, botId: sectionBot.id) }
                    }
                }
                if let other = nests.other, !other.nodes.isEmpty {
                    HomeWorkerLines(nest: other, parent: "\(sectionBot.id):other") { open($0, botId: sectionBot.id) }
                }
            }
        }
    }

    @ViewBuilder private func conversations(for sectionBot: BotSpace) -> some View {
        let sectionView = store.view(for: sectionBot.id)
        let lines = BotShell.lines(sectionView).filter { !removed.contains($0.threadId) }
        let nests = BotWorkerNests.make(conversations: lines.map(\.threadId), workers: sectionView?.workers ?? [])
        let conversationsById = Dictionary(
            (sectionView?.conversations ?? []).map { ($0.threadId, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        Section {
            ForEach(lines) { line in
                let conversation = conversationsById[line.threadId]
                let nest = nests.nests[line.threadId]
                let summary = nest.map { WorkerNestSummary.from($0.nodes) }
                let isExpanded = nest != nil && expandedWorkers.contains(line.threadId)
                HomeConversationRow(
                    line: line,
                    liveState: badge.threadStates[line.threadId],
                    current: line.threadId == router.conversation,
                    workerSummary: summary?.total ?? 0 > 0 ? summary : nil,
                    workersExpanded: isExpanded,
                    onToggleWorkers: nest != nil ? { toggleWorkers(line.threadId) } : nil
                ) { open($0, botId: sectionBot.id) }
                    .draggable(line.threadId)
                    .dropDestination(for: String.self) { items, _ in
                        guard let draggedId = items.first, draggedId != line.threadId else { return false }
                        reparent(draggedId, under: line.threadId)
                        return true
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) { archiveAction(line.threadId, conversation: conversation) }
                    .swipeActions(edge: .leading, allowsFullSwipe: true) { clearNeedsYouAction(line) }
                    .contextMenu {
                        clearNeedsYouAction(line)
                        moveMenu(for: line, currentBotId: sectionBot.id, conversation: conversation)
                        archiveAction(line.threadId, conversation: conversation)
                    }
                // Its workers are rows of their own when expanded: the conversation's Archive isn't theirs.
                if let nest, isExpanded {
                    HomeExpandedWorkerRows(nest: nest, parent: line.threadId) { open($0, botId: sectionBot.id) }
                }
            }
            if let other = nests.other, !other.nodes.isEmpty {
                HomeWorkerLines(nest: other, parent: "other") { open($0, botId: sectionBot.id) }
            }
        } header: {
            Text("Conversations").accessibilityIdentifier("homeConversations")
        }
    }

    private func open(_ item: BotShellItem, botId: String) {
        router.open(item: item, botId: botId)
    }

    @ViewBuilder private func clearNeedsYouAction(_ line: BotConversationLine) -> some View {
        if line.needsYou != nil {
            Button { clearNeedsYou(line.threadId) } label: { Label("Clear", systemImage: "checkmark.circle") }
                .tint(.green)
                .accessibilityIdentifier("homeClearNeedsYou-\(line.threadId)")
        }
    }

    private func clearNeedsYou(_ threadId: String) {
        let client = app.client
        Task {
            do {
                try await client.clearNeedsYou(threadId: threadId)
                await store.refresh()
            } catch {
                app.flash("It didn't clear: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    /// Archive is the row's trailing action, behind a swipe or a long press. Delete
    /// is only in the conversation's ⋯ menu, behind a confirm with a pause.
    @ViewBuilder private func archiveAction(_ threadId: String, conversation: BotConversation?) -> some View {
        if let conversation, ConversationFinish.canRemove(conversation) {
            Button { archive(threadId) } label: { Label("Archive", systemImage: "archivebox") }
                .tint(.indigo)
                .accessibilityIdentifier("homeArchive-\(threadId)")
        }
    }

    private func archive(_ threadId: String) {
        withAnimation(.snappy) { _ = removed.insert(threadId) }
        let client = app.client
        Task {
            do {
                try await client.finishConversation(threadId: threadId)
                await store.refresh()
            } catch {
                withAnimation(.snappy) { _ = removed.remove(threadId) }
                app.flash("It didn't archive: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    @ViewBuilder private func moveMenu(for line: BotConversationLine, currentBotId: String, conversation: BotConversation?) -> some View {
        if let conversation, !conversation.isMain {
            let otherBots = assignableBots.filter { $0.id != currentBotId }
            Menu {
                Button {
                    assignBot(line.threadId, to: nil)
                } label: {
                    Label("Threads", systemImage: "bubble.left.and.bubble.right")
                }
                if !otherBots.isEmpty {
                    Divider()
                    ForEach(otherBots) { target in
                        Button {
                            assignBot(line.threadId, to: target.id)
                        } label: {
                            Text("\(target.avatar) \(target.name)")
                        }
                    }
                }
            } label: {
                Label("Move to…", systemImage: "arrow.right.arrow.left")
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

/// Memory in the Bot's menus: its usage under the name ("1,971 / 2,000 ·
/// 11 skills"), and a warning in place of the glyph once Core is nearly
/// full, so it isn't lost behind a tap. It pushes the Memory page over Conversations.
struct MemoryMenuItem: View {
    let botId: String
    let id: String
    @EnvironmentObject private var app: AppModel

    var body: some View {
        let memory = MemoryStore.shared(botId: botId, client: app.client)
        let line = MemoryBudget.menuLine(core: memory.core.value, skills: memory.skills.value)
        // A menu item's title, its subtitle, then its glyph.
        Button {
            Router.shared.shownBotId = botId
            Router.shared.show(.memory)
        } label: {
            Text(BotPage.memory.title)
            if let line { Text(line) }
            Image(systemName: MemoryBudget.warning(memory.core.value) == nil ? BotPage.memory.symbol : "exclamationmark.triangle")
        }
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

/// A collapsible bot group header in the multi-bot Conversations list:
/// avatar, name (opens that Bot's menu), live status, compact + button,
/// optional ⋯ controls, and collapse/expand chevron.
struct BotGroupHeaderRow: View {
    let bot: BotSpace
    let isPrimaryShown: Bool
    let view: BotThreadsView?
    var store: BotSpacesStore = .shared
    var role: String? = nil
    var threadStates: [String: ThreadLiveState] = [:]
    var compact = false
    let collapsed: Bool
    let onToggle: () -> Void
    let onNew: () -> Void
    var onReorder: (() -> Void)? = nil
    var refresh: () async -> Void
    @ObservedObject private var router = Router.shared
    @EnvironmentObject private var app: AppModel

    private var displayRole: String? { BotInfo.trimmedRole(role ?? store.role(for: bot.id)) }
    private var indicators: BotHeaderIndicators {
        HomeBotHeader.indicators(view, bot: bot, threadStates: threadStates)
    }

    var body: some View {
        HStack(spacing: compact ? 8 : 10) {
            PresenceView(bot: bot, state: bot.presenceState(live: view),
                         workers: view?.workers.filter { $0.status == .running }.count ?? bot.activity.workers,
                         size: compact ? 26 : 32, stillOnly: true)
            Menu { menu } label: {
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(bot.name).font(compact ? .subheadline.weight(.semibold) : .headline).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    }
                    .foregroundStyle(.primary)
                    BotHeaderStatusLine(
                        text: HomeBotHeader.status(view, bot: bot, paused: bot.paused ? bot.state : nil),
                        indicators: indicators,
                        font: .caption,
                        accessibilityId: isPrimaryShown ? "homeBotStatus" : "botGroupStatus-\(bot.id)"
                    )
                    if let displayRole {
                        Text(displayRole)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(compact ? 1 : 2)
                            .accessibilityIdentifier(isPrimaryShown ? "homeBotRole" : "botGroupRole-\(bot.id)")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .menuOrder(.fixed)
            .tint(.primary)
            .accessibilityLabel("\(bot.name), Bot menu")
            .accessibilityIdentifier(isPrimaryShown ? "botSwitcher" : "botGroupMenu-\(bot.id)")

            if !bot.isSingleThread {
                Button(action: onNew) {
                    Image(systemName: "plus")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: compact ? 28 : 32, height: 32)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New conversation with \(bot.name)")
                .accessibilityIdentifier("botGroupNew-\(bot.id)")
            }

            if !compact {
                BotControlsMenu(bot: bot, view: view, store: store, role: displayRole, refresh: refresh, onReorder: onReorder,
                                identifier: isPrimaryShown ? "botControls" : "botControls-\(bot.id)")
            }

            Button(action: onToggle) {
                Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: compact ? 26 : 30, height: 32)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(collapsed ? "Expand" : "Collapse") \(bot.name)")
            .accessibilityIdentifier("botGroupToggle-\(bot.id)")
        }
        .contextMenu {
            if let onReorder {
                Button(action: onReorder) { Label("Reorder Bots", systemImage: "arrow.up.arrow.down") }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("botGroupHeader-\(bot.id)")
        .task(id: bot.id) { MemoryStore.shared(botId: bot.id, client: app.client).loadSummary() }
    }

    @ViewBuilder private var menu: some View {
        Section {
            MemoryMenuItem(botId: bot.id, id: isPrimaryShown ? "homeMenuMemory" : "homeMenuMemory-\(bot.id)")
            Button {
                router.shownBotId = bot.id
                router.path = [.place(.automations)]
            } label: { Label("Schedules", systemImage: BotPage.automations.symbol) }
                .accessibilityIdentifier(isPrimaryShown ? "homeSchedules" : "homeSchedules-\(bot.id)")
            Button {
                router.shownBotId = bot.id
                router.path = [.theme]
            } label: { Label("Theme", systemImage: "paintpalette") }
                .accessibilityIdentifier(isPrimaryShown ? "homeTheme" : "homeTheme-\(bot.id)")
            if let onReorder {
                Button(action: onReorder) { Label("Reorder Bots", systemImage: "arrow.up.arrow.down") }
                    .accessibilityIdentifier(isPrimaryShown ? "homeReorderBots" : "homeReorderBots-\(bot.id)")
            }
            Button { router.path = [.settings] } label: { Label("Settings", systemImage: "gearshape") }
                .accessibilityIdentifier(isPrimaryShown ? "homeSettings" : "homeSettings-\(bot.id)")
        }
        Section {
            if bot.paused {
                Button { setState(.resume) } label: { Label("Resume \(bot.name)", systemImage: "play") }
            } else {
                Button { setState(.pause) } label: { Label("Pause \(bot.name)", systemImage: "pause") }
            }
        }
    }

    private func setState(_ action: BotInfo.Action) {
        let client = app.client
        Task {
            do {
                try await client.setBotSpaceState(action, botId: bot.id)
                await refresh()
            } catch {
                app.flash((action == .resume ? "It didn't resume: " : "It didn't pause: ") + BBClient.describe(error, server: client.baseURL))
            }
        }
    }
}

/// The Bot (8a): its still, its name (a menu: Memory, Schedules,
/// Theme, Settings), the one status line and its controls (⋯, Memory first).
/// Used for single-bot installs so they stay uncluttered.
struct HomeBotHeader: View {
    let bot: BotSpace
    let view: BotThreadsView?
    var store: BotSpacesStore = .shared
    var role: String? = nil
    var threadStates: [String: ThreadLiveState] = [:]
    /// The flat Duo's narrow column: a small still, and the controls only in the name's menu.
    var compact = false
    var refresh: () async -> Void
    @ObservedObject private var router = Router.shared
    @EnvironmentObject private var app: AppModel

    private var displayRole: String? { BotInfo.trimmedRole(role ?? store.role(for: bot.id)) }
    private var indicators: BotHeaderIndicators {
        Self.indicators(view, bot: bot, threadStates: threadStates)
    }

    var body: some View {
        HStack(spacing: 12) {
            PresenceView(bot: bot, state: bot.presenceState(live: view),
                         workers: view?.workers.filter { $0.status == .running }.count ?? bot.activity.workers,
                         size: compact ? 30 : 44, stillOnly: true)
            VStack(alignment: .leading, spacing: 1) {
                Menu { menu } label: {
                    HStack(spacing: 4) {
                        Text(bot.name).font(compact ? .headline : .title3.weight(.semibold)).lineLimit(1)
                        Image(systemName: "chevron.down").font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                    }
                    .foregroundStyle(.primary)
                    .frame(minHeight: 32)
                    .contentShape(.rect)
                }
                .menuOrder(.fixed)
                .tint(.primary)
                .accessibilityLabel("\(bot.name), Bot menu")
                .accessibilityIdentifier("botSwitcher")
                BotHeaderStatusLine(
                    text: Self.status(view, bot: bot, paused: bot.paused ? bot.state : nil),
                    indicators: indicators,
                    font: compact ? .footnote : .subheadline,
                    accessibilityId: "homeBotStatus"
                )
                if let displayRole {
                    Text(displayRole)
                        .font(compact ? .caption : .footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(compact ? 1 : 2)
                        .accessibilityIdentifier("homeBotRole")
                }
            }
            Spacer(minLength: 0)
            if !compact { BotControlsMenu(bot: bot, view: view, store: store, role: displayRole, refresh: refresh) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("homeBot")
        .task(id: bot.id) { MemoryStore.shared(botId: bot.id, client: app.client).loadSummary() }
    }

    @ViewBuilder private var menu: some View {
        Section {
            MemoryMenuItem(botId: bot.id, id: "homeMenuMemory")
            Button { router.path = [.place(.automations)] } label: { Label("Schedules", systemImage: BotPage.automations.symbol) }
                .accessibilityIdentifier("homeSchedules")
            Button { router.path = [.theme] } label: { Label("Theme", systemImage: "paintpalette") }
                .accessibilityIdentifier("homeTheme")
            Button { router.path = [.settings] } label: { Label("Settings", systemImage: "gearshape") }
                .accessibilityIdentifier("homeSettings")
        }
    }

    /// "2 running", "Paused", or "Idle": the only status line.
    static func status(_ view: BotThreadsView?, bot: BotSpace? = nil, paused: String? = nil) -> String {
        if let paused { return paused == "stopped" ? "Stopped" : "Paused" }
        let running: Int
        if let view {
            running = view.workers.filter { $0.status == .running }.count + view.conversations.filter(\.running).count
        } else if let bot {
            running = (bot.activity.turn ? 1 : 0) + bot.activity.workers
        } else {
            running = 0
        }
        return running > 0 ? "\(running) running" : "Idle"
    }

    static func indicators(_ view: BotThreadsView?, bot: BotSpace? = nil, threadStates: [String: ThreadLiveState] = [:]) -> BotHeaderIndicators {
        var running = 0
        var needsYou = 0
        var unread = 0
        if let view {
            running = view.workers.filter { $0.status == .running }.count
                + view.conversations.filter { $0.running || threadStates[$0.threadId]?.running == true }.count
            needsYou = view.conversations.filter { $0.needsYou != nil || threadStates[$0.threadId]?.needsInput == true }.count
                + view.workers.filter { $0.status == .needsYou }.count
            unread = view.conversations.filter {
                $0.needsYou == nil && ($0.unread == true || threadStates[$0.threadId]?.unread == true)
            }.count
        } else if let bot {
            running = (bot.activity.turn ? 1 : 0) + bot.activity.workers
            needsYou = bot.needsYou ? 1 : 0
        }
        return BotHeaderIndicators(running: running, needsYou: needsYou, unread: unread)
    }
}

struct BotHeaderIndicators: Equatable {
    var running: Int
    var needsYou: Int
    var unread: Int
}

private struct BotHeaderStatusLine: View {
    let text: String
    let indicators: BotHeaderIndicators
    let font: Font
    let accessibilityId: String
    @Environment(\.look) private var look

    var body: some View {
        HStack(spacing: 6) {
            if indicators.running > 0 {
                RunningGlyph()
            }
            Text(text)
                .font(font)
                .foregroundStyle(indicators.running > 0 ? look.accent : .secondary)
                .lineLimit(1)
                .accessibilityIdentifier(accessibilityId)
            if indicators.needsYou > 0 {
                HStack(spacing: 3) {
                    NeedsYouDot()
                    Text("\(indicators.needsYou) needs you")
                        .font(font)
                        .foregroundStyle(look.warningText)
                        .lineLimit(1)
                }
            } else if indicators.unread > 0 {
                HStack(spacing: 3) {
                    ThreadStatusDot(color: look.accent)
                    Text("\(indicators.unread) unread")
                        .font(font)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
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

/// A conversation's runners and workers under it: collapsed by default into a
/// compact disclosure row showing count + live status indicators, expanding
/// into the nested worker rows on tap.
struct HomeWorkerLines: View {
    let nest: BotWorkerNest
    let parent: String
    let open: (BotShellItem) -> Void
    @State private var expanded = false
    @State private var openFolds: Set<String> = []
    @Environment(\.look) private var look

    private var summary: WorkerNestSummary { WorkerNestSummary.from(nest.nodes) }

    private var hasActiveStatus: Bool {
        summary.running > 0 || summary.needsYou > 0 || summary.failed > 0
    }

    var body: some View {
        if summary.total > 0 {
            Button {
                withAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 10)
                    Text(summary.label)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 6)
                    if summary.running > 0 {
                        HStack(spacing: 3) {
                            RunningGlyph()
                            Text("\(summary.running)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(look.accent)
                        }
                    }
                    if summary.needsYou > 0 {
                        HStack(spacing: 3) {
                            NeedsYouDot()
                            Text("\(summary.needsYou)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(look.warningText)
                        }
                    }
                    if summary.failed > 0 {
                        HStack(spacing: 3) {
                            ThreadStatusDot(color: look.error)
                            Text("\(summary.failed)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(look.error)
                        }
                    }
                }
                .padding(.leading, HomeWorkerRow.indent(0))
                .opacity(hasActiveStatus || expanded ? 1 : 0.65)
                .overlay(alignment: .leading) {
                    Rectangle().fill(.separator).frame(width: 1).padding(.leading, HomeWorkerRow.indent(0) - 10).padding(.vertical, -2)
                }
                .contentShape(.rect)
            }
            .tint(.primary)
            .listRowInsets(EdgeInsets(top: 0, leading: 14, bottom: 5, trailing: 14))
            .listRowSeparator(.hidden, edges: .top)
            .environment(\.defaultMinListRowHeight, 22)
            .accessibilityLabel("\(summary.label), \(expanded ? "expanded" : "collapsed")")
            .accessibilityIdentifier("homeWorkersToggle-\(parent)")

            if expanded {
                HomeExpandedWorkerRows(nest: nest, parent: parent, open: open)
            }
        }
    }
}

/// Expanded worker rows for a conversation (rendered only when the user taps its inline worker pill).
struct HomeExpandedWorkerRows: View {
    let nest: BotWorkerNest
    let parent: String
    let open: (BotShellItem) -> Void
    @State private var openFolds: Set<String> = []

    var body: some View {
        ForEach(BotWorkerNests.lines(nest.nodes, parent: parent, openFolds: openFolds)) { line in
            switch line {
            case .worker(let worker, let depth):
                HomeWorkerRow(worker: worker, depth: depth, open: open)
                    .listRowInsets(EdgeInsets(top: 3, leading: 14, bottom: 3, trailing: 14))
                    .listRowSeparator(.hidden, edges: .top)
                    .environment(\.defaultMinListRowHeight, 28)
            case .fold(let key, let count, let depth):
                Button {
                    withAnimation(.snappy) { if openFolds.contains(key) { openFolds.remove(key) } else { openFolds.insert(key) } }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: openFolds.contains(key) ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold))
                        Text("\(count) done")
                        Spacer()
                    }
                    .font(.caption).foregroundStyle(.secondary)
                    .padding(.leading, HomeWorkerRow.indent(depth))
                    .contentShape(.rect)
                }
                .tint(.primary)
                .listRowInsets(EdgeInsets(top: 2, leading: 14, bottom: 4, trailing: 14))
                .listRowSeparator(.hidden, edges: .top)
                .environment(\.defaultMinListRowHeight, 22)
                .accessibilityIdentifier("homeFold-\(key)")
            }
        }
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
    let currentThreadId: String?
    var threadStates: [String: ThreadLiveState] = [:]
    let onNew: () -> Void
    let onOpen: (String) -> Void
    let onOpenCouncil: (String) -> Void
    let onArchiveCouncil: (String) -> Void
    let onDeleteCouncil: (String) -> Void
    let onAssignBot: (String, String?) -> Void
    let onReparent: (String, String?) -> Void
    let onArchive: (String) -> Void
    @Environment(\.look) private var look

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
            ForEach(councils.councils) { council in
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
