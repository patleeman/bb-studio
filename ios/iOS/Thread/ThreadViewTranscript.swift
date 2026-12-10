import SwiftUI

// MARK: - The chat transcript (UIKit, `iOS/Transcript`)

/// The same thread on the UIKit transcript: the rows, composer, header and
/// find bar go into one `TranscriptContainer`, which owns scrolling, the
/// keyboard and the insets. Everything else (sheets, tasks, the model) is
/// `body`'s, shared with the SwiftUI transcript.
extension ThreadView {
    var transcriptV2Screen: some View {
        AnyView(transcriptV2Body)
            .modifier(TranscriptV2Hooks(view: self, sends: sends, outboxCount: outbox.messages.count, finding: finding,
                                        findQuery: findQuery))
            .environment(\.threadId, model.threadId)
            .environment(\.openURL, transcriptV2OpenURL)
    }

    private var transcriptV2Body: some View {
        let chrome = transcriptV2Chrome
        let actions = transcriptV2Actions
        let hasTop = transcriptV2HasTop
        let pillNote = transcriptV2PillNote
        let chromeToken = chromeTick.next()
        return Isolated {
            let _ = model.rowsBox.version
            let activeMatch = finding ? currentMatch : nil
            let effectiveTopVersion: AnyHashable = finding
                ? AnyHashable(FindTopToken(tick: chromeToken, matchCount: findMatches.count))
                : AnyHashable(chromeToken)
            TranscriptContainer(
                items: transcriptV2Rows, chrome: chrome, handle: transcriptV2,
                row: { row in ThreadTranscriptRowView(row: row, actions: actions) },
                composer: { Isolated { composer } },
                top: hasTop ? { transcriptV2Top } : nil,
                pill: { state, jump in TranscriptJumpButton(state: state, jump: jump) },
                onNearTop: { transcriptV2LoadOlder() },
                cover: workbench,
                log: ScrollLog.on ? { ScrollLog.request($0) } : nil,
                // Not while the window resizes, which reloads the keyboard mid-transition (crash 3).
                dismissKeyboard: { window in
                    ResizeSettling.shared.afterSettling { [weak window] in
                        // A message selected since the tap (a double tap): it holds no keyboard.
                        guard !MessageTextSelection.isActive else { return }
                        Breadcrumbs.shared.focus("transcript-tap", "end-editing")
                        window?.endEditing(true)
                    }
                },
                pillNote: pillNote,
                describeID: { ($0.base as? String).map(ScrollLog.id) ?? "?" },
                spotKey: model.threadId,
                composerVersion: chromeToken,
                topVersion: effectiveTopVersion)
            .onChange(of: activeMatch) { _, id in
                if let id { transcriptV2.scrollTo(id, position: .center, animated: true) }
            }
        }
        // Under the header and to the edges; it ends at the keyboard's top.
        .ignoresSafeArea(.container)
        .overlay {
            // Nothing cached yet: the shape of a chat, not a blank screen.
            if !model.loaded { ChatSkeleton().allowsHitTesting(false) }
        }
    }

    /// As the SwiftUI transcript's: Studio paths and in-app thread links open here.
    private var transcriptV2OpenURL: OpenURLAction {
        OpenURLAction { url in
            if let path = FilePathLink.path(from: url) ?? (url.host() == client.baseURL.host() ? url.path() : nil),
                let route = Route(href: path)
            {
                open(route)
                return .handled
            }
            if let path = FilePathLink.path(from: url) {
                openingFile = OpenFile(path: path)
                return .handled
            }
            if AppLink.handles(url), url.host() == "thread", let id = url.pathComponents.dropFirst().first {
                open(.thread(id: id))
                return .handled
            }
            return followLink(url)
        }
    }

    /// A message you send takes you to the end, as the jump does; find
    /// takes you to its match; the Debug QA commands drive the chat.
    private struct TranscriptV2Hooks: ViewModifier {
        let view: ThreadView
        // What the hooks watch, as values: SwiftUI can't compare the view
        // itself, and a hook on its properties never saw find move.
        let sends: Int
        let outboxCount: Int
        let finding: Bool
        let findQuery: String

        func body(content: Content) -> some View {
            content
                .onChange(of: sends) { _, _ in view.transcriptV2.jumpToLatest() }
                .onChange(of: outboxCount) { old, new in if new > old { view.transcriptV2.jumpToLatest() } }
                .onChange(of: finding) { _, finding in if finding { Task { await view.model.loadAll() } } }
                .onChange(of: findQuery) { _, _ in view.findIndex = 0 }
                #if DEBUG
                .onReceive(NotificationCenter.default.publisher(for: Notification.Name("qa-draft"))) { event in
                    let lines = event.object as? Int ?? 0
                    view.draft = (0..<lines).map { "Draft line \($0 + 1)" }.joined(separator: "\n")
                }
                .onReceive(NotificationCenter.default.publisher(for: Notification.Name("qa-attach"))) { _ in
                    let image = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).image { context in
                        UIColor.systemTeal.setFill()
                        context.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
                    }
                    if let attachment = PendingAttachment.image(image) { view.attachments.append(attachment) }
                }
                .onReceive(NotificationCenter.default.publisher(for: Notification.Name("duo-qa-scroll"))) { event in
                    guard BotDemo.variant != nil else { return }
                    let ids = view.transcriptV2Rows.map(\.id)
                    // The first row: the top, where older pages load.
                    if event.object as? String == "top", let first = ids.first { return view.transcriptV2.scrollTo(first, position: .top) }
                    guard event.object as? String == "mid" else { return view.transcriptV2.jumpToLatest(animated: false) }
                    let target = ids.first { $0 == "a150" } ?? ids.dropFirst(ids.count / 4).first
                    if let target { view.transcriptV2.scrollTo(target, position: .top) }
                }
                #endif
        }
    }

    private var transcriptV2Rows: [ThreadTranscriptRow] {
        guard model.loaded else { return [] }
        let pending = outbox.messages(for: model.threadId)
        let items = conversation != nil ? ConversationText.clean(model.shownItems) : model.shownItems
        let rows = ThreadTranscriptRow.thread(items: items, hasOlder: model.hasOlder, loadingOlder: model.loadingOlder,
            unread: unreadItem(in: items), match: currentMatch,
            editableId: worker == nil ? lastUserRowId : nil, pending: pending, interactions: shownInteractions,
            working: showsWorking, thinking: model.shelf.thinking, sideThreads: conversation != nil ? sideThreads : [:],
            handoff: session.ask?.handoff,
            reactions: model.reactions.reactionsByMessage)
        guard conversation != nil else { return rows }
        // A Bot conversation: its workers' approvals and its notices at the end.
        return ConversationText.rows(rows)
            + approvals.cards.map(ThreadTranscriptRow.approval)
            + transcriptNotices.map(ThreadTranscriptRow.notice)
    }

    private var transcriptV2Actions: ThreadTranscriptActions {
        let inConversation = conversation != nil
        return ThreadTranscriptActions(
            projectId: model.thread?.projectId, reactionItems: reactionSettings.items, cached: model.showsCache,
            draftReply: { draftReply($0) }, sendReply: { send(text: $0) }, quote: { quote($0) },
            reactToExcerpt: { draftReaction($0, quote: $1) }, edit: startEditing,
            saveFiles: canSaveFiles ? { savingFiles = SaveToStudioRequest(threadId: model.threadId, seq: $0) } : nil,
            openThread: { id in shell?.push(.thread(id: id)) }, replyInThread: { _ in },
            messageThread: inConversation ? { replyInThread($0) } : nil,
            forkConversation: inConversation ? { forkConversation($0) } : nil,
            openSideThread: inConversation ? { showThread($0) } : nil,
            // An Instant chat has no Bot until it's handed off: no Bot's mark on its answers.
            replier: session.ask?.instant == true ? nil : conversation?.look,
            resolve: { await model.resolve($0, $1) }, cancel: { await model.cancel($0) }, openWeb: { showingWeb = true },
            notice: { act($0) },
            decide: { decideApproval($0, $1) },
            threadTitle: { [conversation] id in
                guard let conversation else { return nil }
                if id == conversation.mainThreadId { return "Main" }
                if id == conversation.threadId { return conversation.conversation?.title }
                return conversation.allWorkers.first { $0.threadId == id }?.title
            },
            loadOlder: { transcriptV2LoadOlder() },
            toggleReaction: { [model] messageId, emoji in
                Task { await model.reactions.toggle(messageId: messageId, emoji: emoji) }
            },
            openReactionPicker: { messageId in
                pickingReaction = ReactionPickerRequest(messageId: messageId)
            })
    }

    private var transcriptV2Chrome: TranscriptChrome {
        var chrome = TranscriptChrome()
        // The composer's own 8 pt padding is the gap above the keyboard or the edge.
        chrome.composerGap = 0
        // The Duo's inner screen draws no home indicator (its 34-point inset is reported anyway).
        chrome.composerIgnoresBottomSafeArea = innerScreen && UIDevice.current.userInterfaceIdiom == .phone
        // Over a home indicator alone (the folded Duo, a phone's thread),
        // the card rests on its inset: its own 8 pt padding goes inside it.
        chrome.composerRestDrop = 8
        chrome.restingBackdrop = look.showsScene ? UIColor(look.canvas) : .systemBackground
        chrome.stackBand = look.showsScene ? UIColor(look.canvas) : .systemBackground
        chrome.rows.margin = Self.margin
        chrome.rows.spacing = 10
        chrome.rows.readableWidth = readableWidth
        if posture.splitsWorkbench, !paneAtEdge {
            // A pane left of another: its stack still hands the transcript the
            // window's trailing inset (the status column, a screen away).
            chrome.composerIgnoresTrailingSafeArea = true
            chrome.rowsTrailingClear = 0
        }
        chrome.pill = .trailing
        chrome.nearEnd = 120
        return chrome
    }

    private var transcriptV2HasTop: Bool { finding }

    /// Monotonic token bumped only when `ThreadView.body` runs, never on pure `rowsBox` ticks.
    final class ChromeTick {
        private var value = 0
        func next() -> Int {
            value &+= 1
            return value
        }
    }

    private struct FindTopToken: Hashable {
        var tick: Int
        var matchCount: Int
    }

    /// The find bar, over the top of the rows.
    private var transcriptV2Top: some View {
        FindBar(query: $findQuery, index: $findIndex, count: findMatches.count, loading: model.loadingAll) {
            finding = false
            findQuery = ""
        }
    }

    /// A question or approval waiting doesn't take the reader to the end;
    /// the pill says so instead (with push and the badge as before).
    private var transcriptV2PillNote: String? {
        // A Bot conversation's questions are ordinary messages: no orange jump.
        guard conversation == nil else { return nil }
        let waiting = shownInteractions
        guard let first = waiting.first else { return nil }
        if waiting.count > 1 { return "\(waiting.count) waiting" }
        return first.payload.kind == "approval" ? "Approval" : "Question"
    }

    /// Older pages while the top is near: the container keeps the reader's
    /// row in place as they go in above, and asks again while still near.
    private func transcriptV2LoadOlder() {
        guard model.hasOlder, !model.loadingOlder else { return }
        Task {
            var failures = 0
            while !Task.isCancelled {
                let result = await model.loadOlder()
                ScrollLog.request("v2 loadOlder \(result)")
                guard result != .added, let delay = result.retryDelay(failures: &failures) else { return }
                try? await Task.sleep(for: delay)
            }
        }
    }
}

/// The jump button: a round "↓" floating over the rows at the trailing
/// edge, just above the composer (as in Messages), while the reader is away
/// from the end. A dot says new messages came in; a question waiting tints it.
struct TranscriptJumpButton: View {
    let state: TranscriptPillState
    let jump: () -> Void
    @Environment(\.look) private var look

    private var label: String {
        if let note = state.note { return "Jump to latest, \(note)" }
        return state.unseen > 0 ? "Jump to latest, new messages" : "Jump to latest"
    }

    var body: some View {
        Button(action: jump) {
            Image(systemName: state.note != nil ? "questionmark.bubble" : "arrow.down")
                .font(.body.weight(.semibold))
                .frame(width: 44, height: 44)
                .background(look.stackFill, in: .circle)
                .glassEffect(state.note != nil ? .regular.tint(look.needsYou) : .regular, in: .circle)
                .overlay(alignment: .topTrailing) {
                    if state.unseen > 0, state.note == nil {
                        Circle().fill(look.accent).frame(width: 10, height: 10).offset(x: -2, y: 2)
                    }
                }
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .accessibilityLabel(label)
        .accessibilityIdentifier("jumpToLatest")
    }
}
