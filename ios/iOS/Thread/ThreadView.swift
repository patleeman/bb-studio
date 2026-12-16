import SwiftUI

struct ThreadView: View {
    @EnvironmentObject var app: AppModel
    private let operation = ServerOperation()
    var client: BBClient { operation.client }
    /// The open thread: its model, hold-to-talk, and its menu's commands.
    @ObservedObject var session: ConversationSession
    @ObservedObject var model: ThreadModel
    @ObservedObject var talk: HoldToTalk
    /// Send waits while dictation (the mic, a talk, or the keyboard's) has words on the way.
    @StateObject var dictation = DictationGate()
    /// "Expand to page": the thread's open note and its editor.
    @StateObject var notes: ThreadNotes
    /// Holds the thread from the view's first appearance until it is gone.
    @StateObject private var lifetime = ThreadViewLifetime()
    /// What was typed before an inline dictation; what you say goes in after it.
    @State var talkTyped: String?
    @State var draftText = DraftText()
    var draft: String {
        get { draftText.value }
        nonmutating set { draftText.value = newValue }
    }
    @State var mentions: [Mention] = []
    @ObservedObject var outbox = Outbox.shared
    @ObservedObject private var muted = MutedThreads.shared
    @State var choosingModel = false
    /// The composer's model button: the thread's model and reasoning level.
    @State var executionLabel: String?
    /// A handoff to another provider in flight, or a switch just done, over the composer.
    @State var handoffStatus: (text: String, working: Bool)?
    @State var attachments: [PendingAttachment] = []
    @State var showingWeb = false
    @State var editingFull = false
    @State var finding = false
    @State var findQuery = ""
    @State var findIndex = 0
    @State var composerFocused = false
    @State var reactionSettings = ReactionSettings.defaults
    @State var pickingSendTime = false
    @State var showingFiles = false
    @State var showingHistory = false
    @State var savingFiles: SaveToStudioRequest?
    @State var pickingReaction: ReactionPickerRequest?
    @State var confirmingCompact = false
    @State var confirmingClearContext = false
    @State var showingContext = false
    @State var renaming = false
    @State var openingFile: OpenFile?
    @State var newTitle = ""
    @State var reviewingPlan: PlanReview?
    /// Set while the composer holds a rewrite of the last message.
    @State var editing = false
    @AppStorage(ServerScope.key("runningPlugins")) var runningPlugins = ""
    @Environment(\.botConversation) var shell
    @Environment(\.look) var look
    @Environment(\.shellPosture) var posture
    @Environment(\.shellPaneAtEdge) var paneAtEdge
    @Environment(\.shellInnerScreen) var innerScreen
    @ObservedObject private var router = Router.shared
    /// The Workbench over the rows (between the title and the composer); nil shows the chat.
    let workbench: (() -> AnyView)?
    @State var sideThreads: [String: BotSideThread] = [:]
    /// Forks made here this session, kept on their message until Studio lists them.
    @State var madeForks: [String: String] = [:]
    @State private var conversationModel: ConversationModel?
    @State var deleting: ConversationDeletion?
    @State var workerFetched: WorkerInfo?
    @State var askingWorker = false
    @State var workerAskError: String?
    @State var answeringHere = false
    @StateObject var approvals = ConversationApprovals()
    /// A Bot conversation's queue and todos, from their composer chips.
    @State var showingQueue = false
    @State var showingTodos = false
    @AppStorage(ServerScope.key("dismissedFallbacks")) var dismissedFallbacks = ""
    /// Permissions chosen in Model & permissions, waiting for the next message.
    @AppStorage var pendingPermission: String?

    /// Artifacts are built into Studio.
    var canSaveFiles: Bool { runningPlugins.split(separator: ",").contains("studio") }

    /// Notes ("Expand to page") are Studio's too.
    var canUseNotes: Bool {
        #if DEBUG
        if NotesDemo.variant != nil { return true }
        #endif
        return runningPlugins.split(separator: ",").contains("studio")
    }

    /// Counts sends, for the send haptic.
    @State var sends = 0
    /// The new chat transcript's requests, when it's on (Settings ▸ Diagnostics).
    @State var transcriptV2 = TranscriptHandle()
    /// Bumped each time `ThreadView.body` runs (outside `Isolated`), so pure
    /// `model.rowsBox` streaming updates keep the same token and skip
    /// re-assigning `composerHost`/`topHost` rootViews.
    @State var chromeTick = ChromeTick()

    init(session: ConversationSession, workbench: (() -> AnyView)? = nil) {
        self.session = session
        model = session.model
        talk = session.talk
        self.workbench = workbench
        _notes = StateObject(wrappedValue: ThreadNotes(threadId: session.threadId))
        _pendingPermission = AppStorage(ServerScope.key("permissionMode.\(session.threadId)"), store: AppGroup.defaults)
    }

    var body: some View {
        #if DEBUG
        let _ = RenderCount.bump("thread.body")
        #endif
        withTalk
        .modifier(ThreadFeedback(actions: actions, confirmations: model.confirmations, sends: sends,
                                 interactions: model.interactions.count, error: model.error, attachments: attachments.count,
                                 hasThread: model.thread != nil, describe: describeActivity))
    }

    /// Handoff and Spotlight: the thread's title and web link.
    private func describeActivity(_ activity: NSUserActivity) {
        guard let thread = model.thread else { return }
        activity.title = thread.displayTitle
        activity.webpageURL = client.webURL(forThread: thread).absoluteURL
        activity.targetContentIdentifier = thread.id
    }

    /// Dictation and hold to talk.
    private var withTalk: some View {
        withLoading
        .modifier(TalkLifecycle(talk: talk))
        .modifier(ThreadHooks(
            canUseNotes: canUseNotes, talkError: talk.error, focusRequests: router.focusRequests, command: session.command,
            notesAllowed: { notes.attach(app) },
            appear: {
                ScrollLog.observeKeyboard()
                talk.send = { [model] text in
                    if isWorker { return askWorker(text) }
                    Task { if await !model.send(text, mentions: [], attachments: []) { restoreDraft(text, []) } }
                }
                talk.insert = { [model] text in
                    let next = TalkDraft.finished(text, typed: &talkTyped, draft: draft)
                    draft = next
                    // Saved here too: a dictation finished as the thread closes lands after its view is gone.
                    Drafts.save(model.threadId, text: next, mentions: mentions, serverURL: model.serverURL)
                }
            },
            talkFailed: { app.flash($0) },
            focus: { if router.conversation == model.threadId { composerFocused = true } },
            take: { if let command = session.take() { perform(command) } }))
    }

    // `body` in parts, so each type-checks in well under a second (as one
    // chain it took 30 s, and Xcode 26 gave up on it). The same modifiers,
    // in the same order.

    var withConversation: some View {
        screen
        .task(id: conversation?.threadId) {
            guard conversation != nil else { return }
            while !Task.isCancelled {
                await loadSideThreads()
                await EnergyGate.shared.pollWait(.seconds(30))
            }
        }
        .task(id: shell == nil ? nil : model.threadId) {
            guard let shell, shell.kind == .worker || shell.threadId != model.threadId else { return }
            while !Task.isCancelled {
                do {
                    let next = try await client.workerInfo(threadId: model.threadId, mainThreadId: shell.mainThreadId)
                    if next != workerFetched { workerFetched = next }
                    if next == nil, !isWorker { return }
                } catch where BBClient.isCancellation(error) {
                    return
                } catch {}
                await EnergyGate.shared.pollWait(.seconds(60))
            }
        }
        .task(id: approvalsKey) {
            guard let source = approvalsSource else { return }
            while !Task.isCancelled {
                await approvals.load(source, client: client)
                // Quick while one waits on a screen in use; idle, it backs off too.
                await EnergyGate.shared.pollWait(approvals.waiting ? .seconds(10) : .seconds(60))
            }
        }
        .task(id: "\(conversation?.threadId ?? "") \(choosingModel)") {
            guard conversation != nil, !choosingModel else { return }
            if let next = try? await client.conversationModel(threadId: model.threadId), next != conversationModel { conversationModel = next }
        }
    }

    /// The error toast, loading, the draft and the unread row.
    private var withLoading: some View {
        withDialogs
        .overlay(alignment: .top) {
            // The outbox's own error shows once, on its shelf card.
            if let error = model.error, error != outbox.storageError {
                ErrorToast(message: error) { model.error = nil }
            }
        }
        .animation(.snappy, value: model.error)
        .task {
            app.lastThreadId = model.threadId
            if draft.isEmpty, let saved = Drafts.load(model.threadId, serverURL: model.serverURL) {
                draft = saved.text
                mentions = saved.mentions
            }
            if attachments.isEmpty { attachments = DraftAttachments.load(model.threadId, serverURL: model.serverURL) }
            #if DEBUG
            if let demo = NotesDemo.draft { draft = demo }
            #endif
            if canUseNotes { notes.attach(app) }
            #if DEBUG
            if TalkIndicator.qaDictating {
                talk.qaPretend(.dictating)
                // Set every time: a draft is saved, and would hide the placeholder in the next fixture.
                draft = "All right, so the test notification worked"
            }
            #endif
            Task { await muted.refresh() }
            Task { reactionSettings = (try? await client.reactionSettings()) ?? .defaults }
            if runningPlugins.split(separator: ",").contains("studio") {
                Task { session.sourcePage = try? await client.chatPage(model.threadId) }
            }
            session.attach(app)
            await model.load()
        }
        // Held for the view's life, not while it shows: a conversation under
        // another tab (or a screen pushed over it) keeps listening, so what
        // arrives meanwhile is there on return. Taken as it first appears: a
        // screen that replaces another in the same update takes over before
        // the deferred detach looks (no async start racing it).
        .onAppear { lifetime.hold(session, notes: notes, app: app) }
        // Open where the reader left off. Waits a beat for the rows to be laid out.
        .task(id: model.unreadFrom) {
            guard model.unreadFrom != nil else { return }
            try? await Task.sleep(for: .milliseconds(150))
            if let item = unreadItem() { read(item, anchor: .top) }
        }
        .onDisappear {
            saveDraftLocally()
        }
    }

    /// The timeline, find bar, composer, and toolbar; `body` adds sheets and tasks.
    ///
    /// Type-erased, with its header parts (`transcriptV2Screen`): as one
    /// nested generic type, Swift's runtime resolved its metadata recursively
    /// on the first frame and overflowed the device's 1 MB main-thread stack
    /// (TestFlight 20261126.0313 crashed on every launch). Simulator builds
    /// link with that 1 MB stack too (project.yml), so the UI tests catch it.
    private var screen: AnyView {
        AnyView(transcriptV2Screen)
    }

    /// What the conversation's menu asked for (`ConversationMenuItems`, in the conversation's bar).
    private func perform(_ command: ConversationCommand) {
        switch command {
        case .find: finding = true
        case .rename:
            newTitle = model.thread?.title ?? model.thread?.displayTitle ?? ""
            renaming = true
        case .model: choosingModel = true
        case .files: showingFiles = true
        case .history: showingHistory = true
        case .saveFiles: savingFiles = SaveToStudioRequest(threadId: model.threadId, seq: nil)
        case .sourcePage: if let page = session.sourcePage { push(.page(id: page.id)) }
        case .makeMain: if let conversation { makeMain(conversation) }
        case .clearNeedsYou: clearNeedsYou()
        case .archive: finish()
        case .delete: deleting = ConversationDeletion(threadId: model.threadId, title: conversation?.conversation?.title ?? model.thread?.displayTitle ?? "")
        case .fork: Task { if let id = await model.fork() { open(.thread(id: id)) } }
        case .contextUsage: showingContext = true
        case .compact: confirmingCompact = true
        case .clearContext: confirmingClearContext = true
        case .toggleMute:
            let isMuted = muted.ids.contains(model.threadId)
            Task {
                do { try await muted.set(model.threadId, muted: !isMuted) } catch {
                    model.error = BBClient.describe(error, server: client.baseURL)
                }
            }
        case .openWeb: showingWeb = true
        case .copyId: UIPasteboard.general.string = model.threadId
        }
    }

    /// For the Thread menu and its shortcuts.
    private var actions: ThreadActions {
        let stop: (() -> Void)? = model.thread?.isRunning == true && !isWorker ? { Task { await model.stop() } } : nil
        return ThreadActions(
            find: { finding = true },
            jumpToLatest: { scrollToBottom() },
            chooseModel: { choosingModel = true },
            stop: stop)
    }

    /// A running step already has its own spinner; don't stack a second one
    /// under it unless there's a thought to show.
    var showsWorking: Bool {
        guard model.thread?.isRunning == true, model.interactions.isEmpty else { return false }
        if model.shelf.thinking?.isEmpty == false { return true }
        guard let last = model.rows.last, last.kind == "work" else { return true }
        return !["inProgress", "running", "pending"].contains(last.status ?? "")
    }

    /// Takes the reader to a row (unread, a find match, where they were).
    private func read(_ id: String, anchor: UnitPoint) {
        #if DEBUG
        RenderCount.bump("read")
        #endif
        transcriptV2.scrollTo(id, position: anchor == .center ? .center : .top)
    }

    private func scrollToBottom(animated: Bool = true) {
        #if DEBUG
        RenderCount.bump("scrollToBottom")
        #endif
        transcriptV2.jumpToLatest(animated: animated)
    }

    /// Messages containing the find text, newest first.
    var findMatches: [String] {
        let query = findQuery.trimmingCharacters(in: .whitespaces)
        guard finding, query.count >= 2 else { return [] }
        return model.shownItems.reversed().compactMap { item in
            guard case .message(let row) = item, row.text?.localizedStandardContains(query) == true else { return nil }
            return row.id
        }
    }

    /// The item holding the first unread row.
    func unreadItem(in items: [TimelineItem]? = nil) -> String? {
        guard let id = model.unreadFrom else { return nil }
        return (items ?? model.shownItems).first { $0.rows.contains { $0.id == id } }?.id
    }

    var currentMatch: String? {
        let matches = findMatches
        return matches.indices.contains(findIndex) ? matches[findIndex] : nil
    }

    func open(_ route: Route) {
        if let shell { shell.push(route) } else { app.push(route) }
    }

    func followLink(_ url: URL) -> OpenURLAction.Result {
        guard let target = Links.parse(url.absoluteString, origin: client.baseURL) else { return .systemAction }
        switch target {
        case .external:
            return .systemAction
        case .entity(let ref) where (ref.kind == .file || ref.kind == .diff) && ref.id != nil:
            openingFile = OpenFile(path: ref.id ?? "")
        default:
            app.openLink(target, threadId: model.threadId) { open($0) }
        }
        return .handled
    }

    func push(_ route: Route) {
        if let shell { shell.push(route) } else { app.push(route) }
    }

    /// Lines past this get hard to follow on an iPad or a wide window.
    private static let readableWidth: CGFloat = 760
    /// The vertical Duo's measure (9f): its larger type keeps lines near 560 pt of text.
    var readableWidth: CGFloat { posture.largeType ? 600 : Self.readableWidth }
    /// The transcript's side margins: the Bot chat's bubbles sit closer to the edges.
    static let margin: CGFloat = 16
}

/// A thread's hooks: Notes once allowed, talk's wiring, its failures, focus
/// requests and the menu's commands. One level of the view's type.
private struct ThreadHooks: ViewModifier {
    let canUseNotes: Bool
    let talkError: String?
    let focusRequests: Int
    let command: ConversationCommand?
    let notesAllowed: @MainActor () -> Void
    let appear: @MainActor () -> Void
    let talkFailed: @MainActor (String) -> Void
    let focus: @MainActor () -> Void
    let take: @MainActor () -> Void

    func body(content: Content) -> some View {
        content
            .onChange(of: canUseNotes) { _, can in if can { notesAllowed() } }
            .onAppear(perform: appear)
            .onChange(of: talkError) { _, error in if let error { talkFailed(error) } }
            .onChange(of: focusRequests) { _, _ in focus() }
            .onChange(of: command) { _, _ in take() }
    }
}

/// A thread's haptics, its keyboard commands and its Handoff activity: one
/// modifier, one level of the view's type rather than seven (the Release
/// main-thread stack, `LaunchStackUITests`).
private struct ThreadFeedback: ViewModifier {
    let actions: ThreadActions
    let confirmations: Int
    let sends: Int
    let interactions: Int
    let error: String?
    let attachments: Int
    let hasThread: Bool
    let describe: (NSUserActivity) -> Void

    func body(content: Content) -> some View {
        content
            .focusedSceneValue(\.thread, actions)
            .sensoryFeedback(.success, trigger: confirmations)
            .sensoryFeedback(.impact(weight: .medium), trigger: sends)
            .sensoryFeedback(.warning, trigger: interactions, condition: Self.grew)
            .sensoryFeedback(.error, trigger: error) { (_: String?, new: String?) in new != nil }
            .sensoryFeedback(.selection, trigger: attachments, condition: Self.grew)
            .userActivity(Spotlight.threadActivityType, isActive: hasThread, describe)
    }

    /// For the haptics on a count: it went up.
    private static func grew(_ old: Int, _ new: Int) -> Bool { new > old }
}

extension ScrollGeometry {
    /// The bottom of what the reader sees, in content coordinates: above the
    /// composer and keyboard (the bottom inset). `containerSize` leaves the
    /// insets out, so `contentOffset + containerSize` fell short of it by the
    /// insets' height, and a chat scrolled past its end never came back.
    var unobscuredBottom: CGFloat { visibleRect.maxY - contentInsets.bottom }
}

/// A thread view's hold on its session and notes, for the view's life: it
/// lets go when SwiftUI drops the view (popped, replaced), not when it is
/// only out of sight (another tab, a screen pushed over it).
@MainActor
final class ThreadViewLifetime: ObservableObject {
    private var session: ConversationSession?
    private var notes: ThreadNotes?

    func hold(_ session: ConversationSession, notes: ThreadNotes, app: AppModel) {
        guard self.session == nil else { return }
        self.session = session
        self.notes = notes
        session.hold(app)
    }

    /// SwiftUI drops its state on the main thread, but a deinit may run on
    /// any: the release goes to the main actor, inline only when already on it.
    deinit {
        guard let session, let notes else { return }
        if Thread.isMainThread {
            MainActor.assumeIsolated { Self.release(session, notes) }
        } else {
            Task { @MainActor in Self.release(session, notes) }
        }
    }

    private static func release(_ session: ConversationSession, _ notes: ThreadNotes) {
        session.stop()
        notes.detach()
    }
}
