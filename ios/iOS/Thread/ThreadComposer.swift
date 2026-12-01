import SwiftUI

extension ThreadView {
    /// Reactions draft a reply rather than sending it, like BB web: appended after
    /// anything already typed, so the user can add to it.
    func draftReply(_ text: String) {
        let current = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        draft = current.isEmpty ? text : current + "\n\n" + text
        composerFocused = true
    }

    func draftReaction(_ reaction: String, quote text: String) {
        draftReply(reactionSettings.draft(reaction, selection: text))
    }

    func quote(_ text: String) {
        let quoted = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n")
        let current = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        draft = (current.isEmpty ? "" : current + "\n\n") + quoted + "\n\n"
        composerFocused = true
    }

    /// Past a few lines the field scrolls; offer the whole screen instead.
    var draftIsLong: Bool {
        draft.count > 200 || draft.reduce(0) { $1 == "\n" ? $0 + 1 : $0 } >= 4
    }

    var canSend: Bool {
        !(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty) && !model.sending
            && !dictation.blocksSend
    }

    /// Sends a quick reply or starter as it is.
    func send(text: String) {
        sends += 1
        Task { if await !model.send(text, mentions: [], attachments: []) { restoreDraft(text, []) } }
    }

    /// Clears the field right away and puts the text back if sending fails.
    func send() {
        guard !dictation.blocksSend else { return }
        if editing { return saveEdit() }
        sends += 1
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = attachments
        let sentMentions = mentions
        draft = ""
        attachments = []
        Task {
            if await !model.send(text, mentions: sentMentions, attachments: files) {
                restoreDraft(text, sentMentions)
                DraftAttachments.restore(files, threadId: model.threadId, serverURL: model.serverURL)
                if attachments.isEmpty { attachments = files }
            }
        }
    }

    /// Moves the draft into the thread's note and opens it. The composer is
    /// cleared once the server has saved the text; attachments stay in it.
    private func expandToPage() {
        guard !dictation.blocksSend, !notes.expanding else { return }
        if editing { return }
        let text = draft
        Task {
            do {
                if let next = try await notes.expand(draft: text, current: { draft }) {
                    draft = next
                    mentions = []
                }
            } catch {
                model.error = "Couldn't expand to a page: \(BBClient.describe(error, server: client.baseURL))"
            }
        }
    }

    func saveDraftLocally() {
        Drafts.save(model.threadId, text: draft, mentions: mentions, serverURL: model.serverURL)
    }

    /// Puts unsent text back in the composer, and in storage in case the thread closed meanwhile.
    func restoreDraft(_ text: String, _ sentMentions: [Mention]) {
        Drafts.restore(model.threadId, text: text, mentions: sentMentions, serverURL: model.serverURL)
        guard draft.isEmpty else { return }
        draft = text
        mentions = sentMentions
    }

    var lastUserRowId: String? {
        model.rows.last { $0.isConversation && $0.isUser }?.id
    }

    func startEditing(_ text: String) {
        editing = true
        draft = text
        attachments = []
        composerFocused = true
    }

    /// Text only: a scheduled message can't carry attachments.
    func send(at date: Date) {
        guard !dictation.blocksSend else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let sentMentions = mentions
        draft = ""
        Task {
            if await !model.send(text, mentions: sentMentions, at: date) { restoreDraft(text, sentMentions) }
        }
    }

    private func saveDraft() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let sentMentions = mentions
        draft = ""
        Task {
            if await !model.saveDraft(text, mentions: sentMentions) { restoreDraft(text, sentMentions) }
        }
    }

    private func saveEdit() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let sentMentions = mentions
        editing = false
        draft = ""
        Task {
            if await !model.run({ try await $0.editLastMessage(model.threadId, text: text, mentions: sentMentions) }), draft.isEmpty {
                draft = text
                editing = true
            }
        }
    }

    /// Replaces the `@word` being typed with the mention.
    private func insert(_ mention: Mention) {
        guard let query = MentionSuggestions.query(in: draft) else { return }
        draft = String(draft.dropLast(query.count + 1)) + mention.token + " "
        mentions.append(mention)
    }

    private func insertCommand(_ mention: Mention) {
        guard let query = CommandSuggestions.query(in: draft) else { return }
        draft = String(draft.dropLast(query.count + 1)) + mention.token + " "
        mentions.append(mention)
        composerFocused = true
    }

    var compactInput: Bool {
        guard let shell, shell.threadId == model.threadId else { return false }
        return shell.kind != .worker
    }

    var placeholder: String {
        if shell?.kind == .reply, shell?.threadId == model.threadId { return "Reply…" }
        return "Message"
    }

    @ViewBuilder var composer: some View {
        if let worker, let shell {
            workerComposer(worker, shell: shell)
        } else {
            threadComposer
        }
    }

    private func workerComposer(_ worker: WorkerInfo, shell: BotConversationContext) -> some View {
        VStack(spacing: 8) {
            if let owner = worker.owner, let title = pendingApprovalTitle(worker) {
                WorkerPendingApproval(title: title, owner: owner.title) { shell.openConversation(owner.threadId) }
            }
            WorkerAskLine(info: worker, look: shell.look,
                          openOwner: { if let id = worker.owner?.threadId { shell.openConversation(id) } },
                          answerHere: worker.canAnswerHere && !answeringHere ? { answeringHere = true } : nil)
            if let workerAskError {
                Text(workerAskError)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("workerAskError")
            }
            TalkIndicator(talk: talk)
            ComposerBar(
                text: $draftText.value, focused: $composerFocused, attachments: $attachments,
                placeholder: TalkIndicator.placeholder(talk) ?? WorkerInfo.askPlaceholder,
                dictate: { talk.startDictation() }, talk: talk, clear: true, dictation: dictation,
                compact: true, prominentMic: true, micTint: look.micTint, attaches: false
            ) {
                EmptyView()
            } send: {
                Button { askWorker() } label: {
                    Group {
                        if askingWorker { ProgressView() } else { Image(systemName: "arrow.up.circle.fill").font(.title) }
                    }
                    .frame(width: ComposerRow.button, height: ComposerRow.button).contentShape(.rect)
                }
                .disabled(!WorkerInfo.canAsk(draft, busy: askingWorker) || dictation.blocksSend)
                .keyboardShortcut(.return, modifiers: .command)
                .accessibilityLabel(worker.askTarget)
                .accessibilityIdentifier("workerAskSend")
            }
            .modifier(BotComposerGlass(active: true))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("workerAsk")
        }
        .modifier(TalkDraft(talk: talk, draft: $draftText.value, typed: $talkTyped))
        .onChange(of: draft) { _, _ in draftText.saveSoon(saveDraftLocally) }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: readableWidth)
        .frame(maxWidth: .infinity)
    }

    // MARK: Above a Bot conversation's composer

    /// The one thing above a Bot conversation's composer: the model router's
    /// offer to hand off, else a plan to review. Approvals are in the
    /// transcript; states that last are chips, and the running time and the
    /// queue are the composer's own status line.
    @ViewBuilder private var conversationSlot: some View {
        if RouterNotices.shared.notices[model.threadId]?.text.map({ !$0.isEmpty }) ?? false {
            RouterNoticeBanner(threadId: model.threadId, openThread: openRouterThread)
        } else if let review = model.planReview, !editing {
            ShelfCard(icon: "doc.text.magnifyingglass", tint: look.accent) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Plan ready for review").fontWeight(.medium)
                    if let title = review.title, !title.isEmpty {
                        Text(title).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
            } trailing: {
                Button("Review") { reviewingPlan = review }
                    .font(.footnote.weight(.semibold))
                    .frame(minWidth: 44, minHeight: 44)
            }
        }
    }

    /// The composer's status line: working and for how long, background work, and the queue.
    private var composerStatus: ComposerStatus? {
        ComposerStatus(running: model.thread?.isRunning == true && !isWorker,
                       since: model.rows.last { $0.isConversation && $0.isUser }?.createdAt,
                       queued: model.queued.count, background: model.shelf.background)
    }

    /// A Bot conversation's lasting states, as chips in the composer's top row.
    private var composerChips: [ComposerChip] {
        guard let conversation else { return [] }
        return ComposerChip.chips(
            pause: conversation.botPause, planning: model.shelf.isPlanning, goal: model.shelf.goal?.objective,
            todos: model.shelf.todos,
            note: notes.note != nil && !editing, editing: editing, permission: editing ? nil : pendingPermission,
            handingOff: handoffStatus?.working == true)
    }

    private func tapChip(_ kind: ComposerChip.Kind) {
        switch kind {
        case .paused:
            guard let conversation else { return }
            Task {
                do {
                    try await app.client.setBotSpaceState(.resume, botId: conversation.botId)
                    conversation.refresh()
                } catch {
                    app.flash("It didn't resume: " + BBClient.describe(error, server: app.client.baseURL))
                }
            }
        case .planMode: Task { await model.perform { try await $0.exitPlanMode($1) } }
        case .goal: Task { await model.perform { try await $0.clearGoal($1) } }
        case .todos: showingTodos = true
        case .notes: if let note = notes.note { notes.editing = note }
        case .permission: choosingModel = true
        case .editing, .handingOff: break
        }
    }

    private func closeChip(_ kind: ComposerChip.Kind) {
        switch kind {
        case .editing:
            editing = false
            draft = ""
        case .permission: PermissionMode.setPending(nil, for: model.threadId)
        default: break
        }
    }

    /// Things that happened once, as lines at the end of a Bot conversation.
    var transcriptNotices: [TranscriptNotice] {
        TranscriptNotice.lines(fallback: model.shelf.fallback, dismissedFallbacks: dismissedFallbacks,
                               handoffDone: handoffStatus.flatMap { $0.working ? nil : $0.text },
                               storageError: outbox.storageError, turnFailed: model.thread?.status == "error" && !editing)
    }

    func act(_ action: TranscriptNotice.Action) {
        switch action {
        case .dismissFallback(let seq): dismissedFallbacks += ",\(seq)"
        case .retryTurn: Task { await model.run { try await $0.retry(model.threadId) } }
        case .retryStorage:
            let error = outbox.storageError
            outbox.retryStorage()
            if outbox.storageError == nil, model.error == error { model.error = nil }
        case .dismissHandoff: handoffStatus = nil
        }
    }

    private var threadComposer: some View {
        VStack(spacing: 8) {
            if conversation != nil {
                conversationSlot
            } else {
                ThreadShelf(model: model, shelf: model.shelf, queued: model.queued, showsBackground: true)
                if let error = outbox.storageError {
                    ShelfCard(icon: "exclamationmark.triangle", tint: .red) {
                        Text(error).lineLimit(3)
                    } trailing: {
                        Button("Retry") {
                            outbox.retryStorage()
                            if outbox.storageError == nil, model.error == error { model.error = nil }
                        }
                        .font(.footnote.weight(.semibold))
                        .padding(.trailing, 6)
                    }
                    .accessibilityIdentifier("outboxStorageError")
                }
                if let status = handoffStatus {
                    ShelfCard(icon: status.working ? "arrow.triangle.2.circlepath" : "checkmark.circle", tint: status.working ? .secondary : .green) {
                        HStack(spacing: 6) {
                            if status.working { RunningGlyph().accessibilityHidden(true) }
                            Text(status.text).lineLimit(1)
                        }
                    } trailing: { EmptyView() }
                    .accessibilityIdentifier("handoffStatus")
                }
                if model.thread?.status == "error", !editing {
                    ShelfCard(icon: "exclamationmark.triangle", tint: .red) {
                        Text("The last turn failed").lineLimit(1)
                    } trailing: {
                        Button("Retry") { Task { await model.run { try await $0.retry(model.threadId) } } }
                            .font(.footnote.weight(.semibold))
                            .padding(.trailing, 6)
                    }
                }
                if let pendingPermission, !editing {
                    ShelfCard(icon: "lock.shield", tint: pendingPermission == "full" ? .red : .accentColor) {
                        Button { choosingModel = true } label: {
                            Text("Next message: \(PermissionMode.label(pendingPermission))").lineLimit(1)
                        }
                        .buttonStyle(.plain)
                    } trailing: {
                        Button("Undo") { PermissionMode.setPending(nil, for: model.threadId) }
                            .font(.footnote.weight(.semibold))
                            .padding(.trailing, 6)
                    }
                    .accessibilityIdentifier("pendingPermission")
                }
                if let review = model.planReview {
                    ShelfCard(icon: "doc.text.magnifyingglass", tint: look.needsYou) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Plan ready for review").fontWeight(.medium)
                            if let title = review.title, !title.isEmpty {
                                Text(title).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                    } trailing: {
                        Button("Review") { reviewingPlan = review }
                            .font(.footnote.weight(.semibold))
                            .padding(.trailing, 6)
                    }
                }
                if editing {
                    ShelfCard(icon: "pencil", tint: .accentColor) {
                        Text("Editing your last message").lineLimit(1)
                    } trailing: {
                        Button("Cancel") {
                            editing = false
                            draft = ""
                        }
                        .font(.footnote.weight(.semibold))
                        .padding(.trailing, 6)
                    }
                }
                if let note = notes.note, !editing {
                    NotesInProgressChip(note: note) { notes.editing = note }
                }
            }
            TalkIndicator(talk: talk)
            if composerFocused, let query = MentionSuggestions.query(in: draft) {
                MentionSuggestions(query: query, threadId: model.threadId, projectId: model.thread?.projectId, pick: insert)
            } else if composerFocused, let query = CommandSuggestions.query(in: draft),
                let projectId = model.thread?.projectId, let providerId = model.thread?.providerId {
                CommandSuggestions(query: query, projectId: projectId, providerId: providerId,
                    environmentId: model.thread?.environmentId, pick: insertCommand)
            }
            ComposerBar(
                text: $draftText.value, focused: $composerFocused, attachments: $attachments,
                placeholder: TalkIndicator.placeholder(talk) ?? placeholder,
                dictate: { talk.startDictation() }, talk: talk, expand: draftIsLong ? { editingFull = true } : nil,
                clear: true, dictation: dictation,
                toPage: canUseNotes && !editing && !compactInput ? ComposerPageAction(
                    label: ThreadNotes.expandLabel(hasNote: notes.note != nil, draftEmpty: draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty),
                    busy: notes.expanding, disabled: dictation.blocksSend, run: expandToPage) : nil,
                compact: true, prominentMic: compactInput, micTint: compactInput ? look.micTint : nil,
                stop: conversation != nil && model.thread?.isRunning == true && !isWorker ? { Task { await model.stop() } } : nil,
                handsFree: conversation != nil ? { startHandsFree() } : nil,
                top: composerTop
            ) {
                if !compactInput {
                    Button { choosingModel = true } label: { ComposerSettingsLabel(title: executionLabel) }
                        .disabled(handoffStatus?.working == true)
                        .accessibilityLabel("Model & permissions")
                }
            } send: {
                Button(action: send) {
                    Group {
                        if model.sending {
                            ProgressView()
                        } else {
                            Image(systemName: model.thread?.isRunning == true ? "text.append" : "arrow.up.circle.fill")
                                .font(model.thread?.isRunning == true ? .body.weight(.semibold) : .title)
                        }
                    }
                    .frame(width: ComposerRow.button, height: ComposerRow.button).contentShape(.rect)
                }
                .disabled(!canSend)
                .keyboardShortcut(.return, modifiers: .command)
                // Long-press to schedule.
                .contextMenu {
                    if canSend, attachments.isEmpty, !editing {
                        if runningPlugins.split(separator: ",").contains("drafts") {
                            Button { saveDraft() } label: { Label("Save as Draft", systemImage: "doc.text") }
                        }
                        Section("Send Later") {
                            ForEach(SendTimePicker.presets, id: \.title) { preset in
                                Button(preset.title) { send(at: preset.date()) }
                            }
                            Button { pickingSendTime = true } label: { Label("Pick a Time…", systemImage: "calendar") }
                        }
                    }
                }
                .accessibilityLabel(editing ? "Save edit" : model.thread?.isRunning == true ? "Queue message" : "Send")
            }
            .modifier(BotComposerGlass(active: true))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("threadComposer")
        }
        .animation(.smooth(duration: 0.25), value: model.interactions.first?.id)
        // Kept with the draft text, for when the thread opens again.
        .onChange(of: attachments.map(\.id)) { _, _ in
            DraftAttachments.save(attachments, threadId: model.threadId, serverURL: model.serverURL)
        }
        .modifier(TalkDraft(talk: talk, draft: $draftText.value, typed: $talkTyped))
        .onChange(of: draft) { _, text in
            if mentions.contains(where: { !text.contains($0.token) }) { mentions.removeAll { !text.contains($0.token) } }
            draftText.saveSoon(saveDraftLocally)
        }
        // Floats over the transcript, as in the Bot chat: no bar behind it.
        // Beside two pages it has the transcript's margins.
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: readableWidth)
        .frame(maxWidth: .infinity)
        // A `bbstudio://reply/<id>` link lands here.
        .onReceive(Router.shared.$replyThreadId) { id in
            guard id == model.threadId else { return }
            composerFocused = true
            Router.shared.replyThreadId = nil
        }
        .task(id: conversation != nil ? model.threadId : "") {
            // The model router's usage-limit notice (`RouterNoticeBanner`).
            guard conversation != nil else { return }
            await RouterNotices.shared.poll(model.threadId)
        }
        .task(id: conversation != nil ? model.threadId : "") {
            guard conversation != nil else { return }
            await StrandTagStore.shared.poll(model.threadId)
        }
    }

    /// The composer's top: its status line (working, the queue), then the chips of a Bot conversation.
    private var composerTop: AnyView? {
        let status = conversation != nil ? composerStatus : nil
        let chips = conversation != nil ? composerChips : []
        guard status?.shown == true || !chips.isEmpty else { return nil }
        return AnyView(VStack(alignment: .leading, spacing: 0) {
            if let status, status.shown { ComposerStatusLine(status: status) { showingQueue = true } }
            if !chips.isEmpty {
                ComposerChipsRow(chips: chips, goal: model.shelf.goal?.objective, tap: tapChip, close: closeChip)
            }
        })
    }
}

/// The composer's text, observed only by the views that read it.
@Observable @MainActor final class DraftText {
    var value = ""
    @ObservationIgnored private var saving: Task<Void, Never>?

    func saveSoon(_ save: @escaping @MainActor () -> Void) {
        saving?.cancel()
        saving = Task {
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
            save()
        }
    }
}

/// Builds `content` in a body of its own, so the observable values it reads
/// (`DraftText`) redraw only it, not the view that made it. `@State` read in
/// it still redraws the view that owns the state.
struct Isolated<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View { content() }
}

/// The draft on a whole screen, for writing something long.
struct FullComposer: View {
    @Binding var text: String
    let canSend: Bool
    let send: () -> Void
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            TextEditor(text: $text)
                .focused($focused)
                .padding(.horizontal, 12)
                .navigationTitle("Message")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Done") { dismiss() }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Send", action: send)
                            .disabled(!canSend)
                            .keyboardShortcut(.return, modifiers: .command)
                    }
                }
                .onAppear { focused = true }
        }
    }
}
