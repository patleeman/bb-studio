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
    /// Follow new output only while the reader is at the bottom.
    @State private var atBottom = true
    @State private var atTop = false
    /// Where the timeline's end is, and whether it follows it. Not state: it
    /// changes with every scroll frame, and nothing draws from it.
    @State private var end = TranscriptEnd()
    /// Rebuilds the timeline so it opens at the bottom of the server's rows.
    @State private var timelineKey = 0
    @State private var scrollPhase = ScrollPhase.idle
    /// Ends `keepAtEnd`'s hold once an animated scroll has stopped moving.
    @State private var animationWatch: Task<Void, Never>?
    @State var reactionSettings = ReactionSettings.defaults
    /// The scroll position, outside this view's state: as state, each
    /// scroll request (ten a second while a fold restores) redrew all of this.
    @State private var scroller = TranscriptScroller()
    @State private var resizeAnchor = TranscriptResizeAnchor()
    @State private var resizeRestore: Task<Void, Never>?
    @State var pickingSendTime = false
    @State var showingFiles = false
    @State var showingHistory = false
    @State var savingFiles: SaveToStudioRequest?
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
    /// One column: a sideways swipe on the chat flips to the Workbench.
    let flips: Bool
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

    init(session: ConversationSession, workbench: (() -> AnyView)? = nil, flips: Bool = false) {
        self.session = session
        self.flips = flips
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
        // Studio runs an Instant chat: no permission picked on the phone goes with its next message.
        .onChange(of: session.ask?.instant == true, initial: true) { _, instant in
            guard instant else { return }
            if pendingPermission != nil { pendingPermission = nil }
            choosingModel = false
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
            resizeRestore?.cancel()
            resizeAnchor.cancel()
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

    /// Hands-free voice speaks as this conversation (its identity comes from the thread).
    func startHandsFree() { Router.shared.sheet = .handsFree(threadId: model.threadId) }

    /// What the conversation's menu asked for (`ConversationMenuItems`, in the conversation's bar).
    private func perform(_ command: ConversationCommand) {
        switch command {
        case .find: finding = true
        case .rename:
            newTitle = model.thread?.title ?? model.thread?.displayTitle ?? ""
            renaming = true
        case .model: if !session.askLocked { choosingModel = true }
        case .files: showingFiles = true
        case .history: showingHistory = true
        case .saveFiles: savingFiles = SaveToStudioRequest(threadId: model.threadId, seq: nil)
        case .sourcePage: if let page = session.sourcePage { push(.page(id: page.id)) }
        case .makeMain: if let conversation { makeMain(conversation) }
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

    @ViewBuilder private var jumpButton: some View {
        if !atBottom {
            Button { scrollToBottom() } label: {
                Image(systemName: "arrow.down")
                    .font(.body.weight(.semibold))
                    .frame(width: 40, height: 40)
            }
            .buttonStyle(.glass)
            .clipShape(.circle)
            .padding(12)
            .transition(.scale.combined(with: .opacity))
            .accessibilityLabel("Jump to latest")
        }
    }

    /// For the Thread menu and its shortcuts.
    private var actions: ThreadActions {
        let stop: (() -> Void)? = model.thread?.isRunning == true && !isWorker ? { Task { await model.stop() } } : nil
        return ThreadActions(
            find: { finding = true },
            jumpToLatest: { scrollToBottom() },
            chooseModel: session.askLocked ? nil : { choosingModel = true },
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

    /// The page goes in above the reader, so bring back what was the first
    /// item. By id rather than offset: rows above are only estimated heights.
    private func loadOlder() async -> OlderPage {
        let first = model.shownItems.first?.id
        guard let first else { return .nothing }
        let result = await model.loadOlder()
        ScrollLog.request("loadOlder \(result) keep \(ScrollLog.id(first))")
        if result == .added { read(first, anchor: .top) }
        return result
    }

    /// Past this, the timeline is past its last row rather than bouncing.
    private static let pastEndSlack: CGFloat = 40
    private static let bottomId = "timeline-bottom"

    /// Keeps the timeline at its end, by point: the last valid offset of the
    /// measured content. While the reader follows the end, any change that
    /// moves it (a reply streaming in, the keyboard opening or closing,
    /// quick replies going) brings the newest row back to the bottom; and
    /// a timeline resting past its end, following or not, comes back to it.
    ///
    /// By point, because the alternatives miss: pinned to the marker's id,
    /// SwiftUI kept the offset when the bottom inset changed, a keyboard of
    /// black under the last row once it closed; pinned to the bottom edge,
    /// it landed one bottom inset past the end (428 pt with the Duo's
    /// keyboard up, where only 168 pt of chat shows: a black screen) on
    /// every streamed update.
    private func keepAtEnd() {
        guard scrollPhase == .idle || end.animationOver, !resizeAnchor.restoring else {
            if end.pastEnd > 0.5 || end.following { ScrollLog.request("keepAtEnd held phase=\(scrollPhase) restoring=\(resizeAnchor.restoring) past=\(end.pastEnd)") }
            return
        }
        guard end.following || end.pastEnd > 0.5 else { return }
        let target = end.geometry.lastPoint
        guard abs(end.geometry.point - target) > 0.5 else { return }
        ScrollLog.request("keepAtEnd following=\(end.following) from \(end.geometry.point) to \(target)")
        #if DEBUG
        RenderCount.bump("keepAtEnd.scroll")
        #endif
        scroller.scrollTo(y: target)
    }

    /// SwiftUI's animated scroll can end without the phase going back to idle.
    /// Aimed at the end of a new row's estimated height, its target is gone
    /// once the row measures shorter: the offset snaps back to where it
    /// started and the phase stays "animating". `keepAtEnd` then held for
    /// good, the newest row under the composer, and under the keyboard once
    /// it came back. So while the phase says animating, an offset that hasn't
    /// moved for `animationStill` is an animation that is over, and the end
    /// is `keepAtEnd`'s again. A phase change starts over.
    private func watchAnimation() {
        animationWatch?.cancel()
        animationWatch = Task { @MainActor in
            while !Task.isCancelled, scrollPhase == .animating, !end.animationOver {
                try? await Task.sleep(for: .milliseconds(100))
                guard !Task.isCancelled, scrollPhase == .animating else { return }
                let still = Date.now.timeIntervalSince(end.moved)
                if still >= Self.animationStill {
                    end.animationOver = true
                    // A reader's scroll that ended here, without the phase
                    // reaching idle, still decides following from where it
                    // rested; otherwise a fling up from the end kept
                    // "following" and keepAtEnd took the reader back down.
                    if end.readerScrolling {
                        end.following = end.geometry.nearEnd
                        end.readerScrolling = false
                    }
                    ScrollLog.request(String(format: "animation over: still %.2fs, phase=animating", still))
                    keepAtEnd()
                }
            }
        }
    }

    /// An animated scroll moves every frame; this long without, it's over.
    private static let animationStill: TimeInterval = 0.3

    /// Takes the reader to a row (unread, a find match, where they were):
    /// not following the end, or the next change would carry them off it.
    private func read(_ id: String, anchor: UnitPoint) {
        #if DEBUG
        RenderCount.bump("read")
        #endif
        if transcriptV2.controller != nil { return transcriptV2.scrollTo(id, position: anchor == .center ? .center : .top) }
        end.following = false
        scroller.scrollTo(id: id, anchor: anchor)
    }

    /// Follows the end from now on. Near it, a short animated scroll; from
    /// far up, a jump to the marker's id, which lays the end out at once in
    /// the lazy stack (a point there is only an estimate), and `keepAtEnd`
    /// then settles on the measured end. An animated scroll to an id in a
    /// lazy stack re-aims as unmeasured rows above measure in: after a send
    /// in a long chat of uneven rows, the whole transcript visibly scrolled
    /// past.
    private func scrollToBottom(animated: Bool = true) {
        #if DEBUG
        RenderCount.bump("scrollToBottom")
        #endif
        if transcriptV2.controller != nil { return transcriptV2.jumpToLatest(animated: animated) }
        ScrollLog.request("scrollToBottom animated=\(animated) atBottom=\(atBottom) pastEnd=\(end.pastEnd)")
        end.following = true
        if end.markerVisible || atBottom {
            if animated {
                withAnimation(.snappy) { scroller.scrollTo(y: end.geometry.lastPoint) }
                // Still "animating" from one that never reported its end, the
                // phase won't change for this one: watch it from here.
                if scrollPhase == .animating {
                    end.animationOver = false
                    watchAnimation()
                }
            } else {
                scroller.scrollTo(y: end.geometry.lastPoint)
            }
        } else {
            scroller.scrollTo(id: Self.bottomId, anchor: .bottom)
        }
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

    /// A swipe this far (or flung this far) flips Chat and Workbench.
    static let flipDistance: CGFloat = 60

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

/// The timeline's end as measured: how far the view runs past the last
/// row, the `ScrollPosition` point that puts the last row at the bottom,
/// the point it's at now, and whether that's near the end.
private struct EndGeometry: Equatable {
    var distance: CGFloat = 0
    var lastPoint: CGFloat = 0
    var point: CGFloat = 0
    var nearEnd = true
    var bottomInset: CGFloat = 0
}

private final class TranscriptEnd {
    var geometry = EndGeometry()
    /// How far the timeline is scrolled past its last row (0 when it isn't).
    var pastEnd: CGFloat { geometry.distance }
    var markerVisible = false
    /// The newest row stays at the bottom. Opens true (the chat opens at its
    /// end); set where the reader's scroll comes to rest, by `scrollToBottom`,
    /// and when the bottom inset changes while the reader is at the end.
    var following = true
    /// The reader's finger is on the transcript, or its fling is still going.
    var readerScrolling = false
    /// When the offset last moved.
    var moved = Date.distantPast
    /// The phase still says "animating", but the offset has stopped
    /// (`watchAnimation`): `keepAtEnd` no longer holds for it.
    var animationOver = false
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
