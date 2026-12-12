import SwiftUI
import UIKit

/// What a row in the new transcript needs from its thread to act: the
/// same closures the SwiftUI transcript passes its rows.
struct ThreadTranscriptActions {
    var projectId: String?
    var reactionItems: [String]
    var cached: Bool
    var draftReply: (String) -> Void
    var sendReply: (String) -> Void
    var quote: (String) -> Void
    var reactToExcerpt: (_ reaction: String, _ excerpt: String) -> Void
    var edit: (String) -> Void
    var saveFiles: ((Int?) -> Void)?
    var openThread: (String) -> Void
    var replyInThread: (String) -> Void
    var messageThread: ((TimelineRow) -> Void)? = nil
    var forkConversation: ((TimelineRow) -> Void)? = nil
    var openSideThread: ((String) -> Void)? = nil
    var replier: BotLook? = nil
    var resolve: (PendingInteraction, JSONValue) async -> Bool
    var cancel: (PendingInteraction) async -> Void
    var openWeb: () -> Void
    /// A one-shot notice's action (a Bot conversation's lines at the end).
    var notice: (TranscriptNotice.Action) -> Void = { _ in }
    /// A worker's approval answered inline.
    var decide: (String, WorkerApproval.Decision) -> Void = { _, _ in }
    var threadTitle: (String) -> String? = { _ in nil }
    /// Tapping the leading "Load earlier messages" control.
    var loadOlder: () -> Void = {}
    /// Toggles a persistent emoji reaction badge on a message.
    var toggleReaction: ((_ messageId: String, _ emoji: String) -> Void)? = nil
    /// Opens the Bufo & Emoji reaction picker sheet for a message.
    var openReactionPicker: ((_ messageId: String) -> Void)? = nil
    /// Cached hydrated children for collapsed `kind == "turn"` rows, keyed by row id.
    var loadedTurnChildren: [String: [TimelineRow]] = [:]
    /// Hydrates a collapsed `kind == "turn"` row's child tool calls and thinking steps on expand.
    var loadTurnDetails: ((_ row: TimelineRow) async -> [TimelineRow]?)? = nil
}

/// One row of a thread's transcript, with everything that changes how it
/// draws, so a changed value is exactly a cell to redraw.
enum ThreadTranscriptRow: Identifiable, Equatable {
    /// The control above the rows to load older history, or a spinner while loading.
    case older(loading: Bool)
    /// A card about a thread the Bot started (the room's conversations).
    case child(BotChildEvent, id: String)
    case item(TimelineItem, ItemState)
    case pending(Outbox.Message)
    case interaction(PendingInteraction)
    case working(thinking: String?)
    /// A worker's approval, answered here (a Bot conversation's, at the end).
    case approval(ConversationApprovals.Card)
    /// Something that happened once, as a quiet line at the end (a Bot conversation).
    case notice(TranscriptNotice)

    struct ItemState: Equatable {
        var unread = false
        var match = false
        var editable = false
        var sideThread: BotSideThread?
        var sameTurn = false
        var relayed: RelayedMessage?
        var quiet = false
        /// Folded activity blocks (thinking, tool calls) and silent reply from a quiet turn.
        var foldedActivity: [[TimelineRow]] = []
        var foldedReply: String?
        /// Persistent emoji reaction badges attached to this message.
        var reactions: [MessageReactionBadge] = []
    }

    var id: String {
        switch self {
        case .older: "transcript:older"
        case .child(_, let id): "child:\(id)"
        case .item(let item, _): item.id
        case .pending(let message): "pending-message:\(message.id)"
        case .interaction(let interaction): interaction.id
        case .working: "transcript:working"
        case .approval(let card): "approval:\(card.id)"
        case .notice(let notice): "notice:\(notice.id)"
        }
    }

    static func == (a: Self, b: Self) -> Bool {
        switch (a, b) {
        case let (.older(x), .older(y)): x == y
        case let (.child(x, i), .child(y, j)): x == y && i == j
        case let (.item(x, s), .item(y, t)): x.id == y.id && x.rows == y.rows && s == t
        case let (.pending(x), .pending(y)): x == y
        case let (.interaction(x), .interaction(y)): x == y
        case let (.working(x), .working(y)): x == y
        case let (.approval(x), .approval(y)): x == y
        case let (.notice(x), .notice(y)): x == y
        default: false
        }
    }

    /// A thread: its messages and activity, the outbox, questions, and the working line.
    static func thread(items: [TimelineItem], hasOlder: Bool, loadingOlder: Bool = false, unread: String?, match: String?, editableId: String?,
                       pending: [Outbox.Message], interactions: [PendingInteraction], working: Bool, thinking: String?,
                       sideThreads: [String: BotSideThread] = [:],
                       reactions: [String: [MessageReactionBadge]] = [:]) -> [Self] {
        var result: [Self] = hasOlder ? [.older(loading: loadingOlder)] : []
        var speaker: Bool?
        var index = items.startIndex
        while index < items.endIndex {
            let item = items[index]
            index += 1
            var state = ItemState(unread: item.id == unread, match: item.id == match)
            let mine: Bool = if case .message(let row) = item { row.isUser } else { false }
            state.sameTurn = speaker == mine
            speaker = mine
            if case .message(let row) = item {
                state.editable = row.id == editableId
                state.sideThread = sideThreads[row.id]
                state.reactions = reactions[row.id] ?? []
                if let relayed = RelayedMessage.of(row) {
                    state.relayed = relayed
                    state.editable = false
                    state.sameTurn = false
                    speaker = nil
                    if !relayed.urgent, let pass = Self.passReply(after: index, in: items) {
                        state.quiet = true
                        for folded in items[index..<pass] {
                            if case .activity(let rows) = folded {
                                state.foldedActivity.append(rows)
                            }
                        }
                        if case .message(let reply) = items[pass], let replyText = reply.text {
                            let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !trimmed.isEmpty { state.foldedReply = trimmed }
                        }
                        index = pass + 1
                    }
                }
            }
            result.append(.item(item, state))
        }
        result += pending.map(Self.pending)
        result += interactions.map(Self.interaction)
        if working { result.append(.working(thinking: thinking)) }
        return result
    }
}

extension ThreadTranscriptRow {
    static func passReply(after start: Int, in items: [TimelineItem]) -> Int? {
        var at = start
        while at < items.endIndex, case .activity = items[at] { at += 1 }
        guard at < items.endIndex, case .message(let reply) = items[at], !reply.isUser, SilentOutput.isPass(reply.text) else { return nil }
        return at
    }
}

/// A row as the SwiftUI transcript drew it: the same views, the same menus.
struct ThreadTranscriptRowView: View {
    let row: ThreadTranscriptRow
    let actions: ThreadTranscriptActions

    var body: some View {
        content.frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var content: some View {
        switch row {
        case .older(let loading):
            OlderMessagesRow(loading: loading, action: actions.loadOlder)
        case .child(let event, _):
            BotChildCard(event: event, live: nil) {
                if let id = event.threadId { actions.openThread(id) }
            }
        case .item(let item, let state):
            VStack(alignment: .leading, spacing: 14) {
                if state.unread { UnreadDivider() }
                Group {
                    switch item {
                    case .message where state.relayed != nil:
                        RelayedRow(
                            relayed: state.relayed!,
                            quiet: state.quiet,
                            title: state.relayed!.senderThreadId.flatMap(actions.threadTitle),
                            foldedActivity: state.foldedActivity,
                            foldedReply: state.foldedReply,
                            loadedTurnChildren: actions.loadedTurnChildren,
                            loadTurnDetails: actions.loadTurnDetails)
                    case .message(let row):
                        MessageBubble(
                            row: row, projectId: actions.projectId, react: actions.draftReply,
                            reactionItems: actions.reactionItems, quote: actions.quote, reactToExcerpt: actions.reactToExcerpt,
                            edit: state.editable ? actions.edit : nil,
                            saveFiles: actions.saveFiles, thread: state.sideThread, replier: actions.replier,
                            replyInThread: actions.messageThread.flatMap { open in ConversationReplies.canThread(row) ? { open(row) } : nil },
                            fork: actions.forkConversation.flatMap { fork in ConversationReplies.canFork(row) ? { fork(row) } : nil },
                            openSideThread: actions.openSideThread,
                            reactions: state.reactions,
                            toggleReaction: actions.toggleReaction.map { toggle in { emoji in toggle(row.id, emoji) } },
                            openReactionPicker: actions.openReactionPicker.map { open in { open(row.id) } })
                    case .activity(let rows):
                        ActivityGroup(
                            rows: rows,
                            loadedTurnChildren: actions.loadedTurnChildren,
                            loadTurnDetails: actions.loadTurnDetails)
                    }
                }
                .background {
                    if state.match { RoundedRectangle(cornerRadius: 12).fill(.yellow.opacity(0.22)).padding(-6) }
                }
            }
            .padding(.top, state.unread ? 0 : state.sameTurn ? -4 : 6)
        case .pending(let message):
            PendingBubble(message: message)
        case .interaction(let interaction):
            InteractionCard(interaction: interaction,
                            resolve: { await actions.resolve(interaction, $0) },
                            cancel: { await actions.cancel(interaction) },
                            openWeb: actions.openWeb)
        case .working(let thinking):
            WorkingIndicator(thinking: thinking)
        case .approval(let card):
            WorkerApprovalCard(card: card, openWorker: { actions.openThread(card.approval.worker.threadId) },
                               decide: { actions.decide(card.id, $0) })
        case .notice(let notice):
            TranscriptNoticeRow(notice: notice, act: actions.notice)
        }
    }
}

/// Top-of-transcript control when older history exists on the server:
/// shows a spinner while loading, or a tappable pill so short transcripts
/// (e.g. consecutive folded heartbeats) clearly expose earlier messages.
private struct OlderMessagesRow: View {
    let loading: Bool
    let action: () -> Void

    var body: some View {
        Group {
            if loading {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading earlier messages…")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 8)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Loading earlier messages")
                .accessibilityIdentifier("loadingOlderMessages")
            } else {
                Button(action: action) {
                    Label("Load earlier messages", systemImage: "arrow.up.circle")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(.fill.tertiary, in: .capsule)
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("loadOlderMessages")
            }
        }
        .frame(maxWidth: .infinity)
    }
}
