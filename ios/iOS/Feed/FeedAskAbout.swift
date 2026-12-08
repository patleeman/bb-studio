import SwiftUI

/// Ask about this, at the foot of an opened item (12c): "Ask [Comms ▾] about
/// this…". The question goes to the item's owner by default (else Main), or
/// the conversation picked, with the item attached (`feed.ask`); the answer
/// is polled each second until its turn ends (`feed.ask.reply`). When that
/// turn rewrote the item's draft, the answer offers Keep the edit or Undo
/// the edit (the plugin's AskChat.tsx).
@MainActor @Observable
final class FeedAskAbout {
    struct Exchange: Equatable {
        var question: String
        var threadId: String
        var title: String
        var askId: String
        var text = ""
        var done = false
        var note: String?
    }

    /// The draft at a moment: as its publisher last wrote it (only the agent changes this), and
    /// what the user typed over it on this phone, if anything.
    struct Draft: Equatable {
        var published: String
        var typed: String?

        /// As the item shows it.
        var shown: String { typed ?? published }
    }

    /// The agent's edit on show: the draft before the question, and as the answer left it.
    struct Edit: Equatable {
        var before: String
        var after: String
    }

    enum Watch: Equatable {
        /// Nothing yet: keep watching.
        case wait
        /// The user edited it first: stop watching.
        case stop
        case edit(Edit)
    }

    static let pollInterval: Duration = .seconds(1)
    /// After the answer is done, how long its turn's change to the draft may take to arrive.
    static let settle: Duration = .seconds(5)
    /// How long an answer may take before the chat stops waiting (the conversation still has it).
    static let giveUp: TimeInterval = 10 * 60
    /// This chat's poll and give-up (the tests shorten them).
    var pollEvery = FeedAskAbout.pollInterval
    var giveUpAfter = FeedAskAbout.giveUp

    let itemId: String
    private let client: BBClient
    /// Fetches the item once the answer is done: its turn may have changed it (realtime says so too, when connected).
    var refresh: (() async -> Void)?
    /// The item's draft now, read when the answer ends: an edit that landed during the turn shows at once.
    var current: (() -> Draft?)?
    private(set) var target: Studio.FeedAskTargetOutputTarget?
    private(set) var threads: [Studio.FeedAskThreadsOutputThreadsItem] = []
    /// The conversation it goes to: a thread id, or "new".
    var picked: String?
    var question = ""
    private(set) var exchange: Exchange?
    private(set) var edit: Edit?
    private(set) var error: String?
    private var asked: Draft?
    private var watching: Draft?
    private var polling: Task<Void, Never>?
    private var settling: Task<Void, Never>?

    init(itemId: String, client: BBClient) {
        self.itemId = itemId
        self.client = client
    }

    func load() async {
        do {
            let answer = try await client.feedAskThreads(itemId)
            target = answer.target
            threads = answer.threads ?? []
            if picked == nil { picked = answer.target?.threadId ?? "new" }
        } catch {
            self.error = BBClient.describe(error, server: client.baseURL)
        }
    }

    /// Who it's talking to, or will.
    var talking: String { exchange?.title ?? name(picked) }

    func name(_ threadId: String?) -> String {
        if threadId == "new" { return "New conversation" }
        return threads.first { $0.threadId == threadId }?.title ?? (threadId == target?.threadId ? target?.title : nil) ?? "Main"
    }

    var owner: Studio.FeedAskThreadsOutputThreadsItem? { threads.first { $0.role == .owner } }
    var main: Studio.FeedAskThreadsOutputThreadsItem? { threads.first { $0.role == .main } }
    var recent: [Studio.FeedAskThreadsOutputThreadsItem] { threads.filter { $0.role == .recent } }

    func ask(_ draft: Draft?) async {
        let text = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        error = nil
        edit = nil
        stopWatching()
        asked = draft
        let threadId = picked != nil && picked != target?.threadId ? picked : nil
        do {
            let sent = try await client.feedAsk(itemId, question: text, threadId: threadId)
            guard let id = sent.threadId, let askId = sent.askId else { return }
            question = ""
            exchange = Exchange(question: text, threadId: id, title: sent.title ?? name(id), askId: askId)
            if picked == "new" {
                picked = id
                threads.append(Studio.FeedAskThreadsOutputThreadsItem(threadId: id, title: sent.title, role: .recent))
            }
            poll()
        } catch {
            asked = nil
            self.error = BBClient.describe(error, server: client.baseURL)
        }
    }

    private func poll() {
        polling?.cancel()
        guard let exchange else { return }
        let started = Date()
        let every = pollEvery, giveUp = giveUpAfter
        polling = Task { [weak self, client] in
            while !Task.isCancelled {
                try? await Task.sleep(for: every)
                guard !Task.isCancelled else { return }
                let reply = try? await client.feedAskReply(threadId: exchange.threadId, askId: exchange.askId)
                // Late is checked first: offline, every reply fails, and the wait still ends.
                let late = reply?.done != true && Date().timeIntervalSince(started) > giveUp
                guard reply != nil || late else { continue }
                guard let self, self.exchange?.askId == exchange.askId else { return }
                if let reply { self.exchange?.text = reply.text ?? "" }
                if reply?.done == true || late {
                    self.exchange?.done = true
                    if late { self.exchange?.note = "Still working: open the conversation to follow it." }
                    self.answered(self.asked)
                    await self.refresh?()
                    return
                }
            }
        }
    }

    /// The answer is done: compare the draft now with the draft asked about (an edit may have landed
    /// mid-turn), then keep watching for a moment, since the turn's change may arrive after the answer.
    func answered(_ asked: Draft?) {
        self.asked = nil
        guard let asked else { return }
        watching = asked
        settling?.cancel()
        observe(current?())
        guard watching != nil else { return }
        settling = Task { [weak self] in
            guard (try? await Task.sleep(for: Self.settle)) != nil else { return }
            self?.watching = nil
        }
    }

    /// The item changed: an agent's edit to the published draft shows Keep and Undo; the user's own edit
    /// ends the watch with no Undo (theirs stays), and once the draft moves on from the agent's version,
    /// Undo no longer applies.
    func observe(_ draft: Draft?) {
        if let edit, draft?.shown != edit.after { self.edit = nil }
        guard let watching else { return }
        switch Self.watch(watching, now: draft) {
        case .wait: break
        case .stop: stopWatching()
        case .edit(let edit):
            stopWatching()
            self.edit = edit
        }
    }

    /// The agent's edit is a change to the published draft; the user's is a change to what they typed.
    nonisolated static func watch(_ asked: Draft, now: Draft?) -> Watch {
        guard let now else { return .wait }
        if now.typed != asked.typed { return .stop }
        guard now.published != asked.published else { return .wait }
        // What they typed still covers the agent's version: nothing changed on screen to keep or undo.
        return now.shown == asked.shown ? .stop : .edit(Edit(before: asked.shown, after: now.shown))
    }

    func keep() { edit = nil }

    /// The draft as it was before the question.
    func undo(_ item: Studio.FeedItem, store: FeedStore) {
        guard let edit else { return }
        self.edit = nil
        store.setEdit(item, "draft.body", .string(edit.before))
    }

    private func stopWatching() {
        watching = nil
        settling?.cancel()
    }

    func stop() {
        polling?.cancel()
        settling?.cancel()
    }

    /// The draft as Ask compares it: as published, and as typed here; nil without a draft.
    static func draft(_ item: Studio.FeedItem, store: FeedStore) -> Draft? {
        guard let draft = item.payload?["draft"]?.objectValue else { return nil }
        let published = draft["body"]?.stringValue ?? ""
        return Draft(published: published, typed: store.editText(item, "draft.body").flatMap { $0 == published ? nil : $0 })
    }
}

/// The foot of an opened item: what's been asked and answered, then the field.
struct FeedAskPanel: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let chat: FeedAskAbout
    var focused: FocusState<Bool>.Binding

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let exchange = chat.exchange {
                FeedAskHeader(exchange: exchange)
                ScrollView { FeedAskExchange(exchange: exchange, item: item, store: store, chat: chat) }
                    .frame(maxHeight: 200)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let error = chat.error {
                Text(error).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("feedAskError")
            }
            FeedAskField(item: item, store: store, chat: chat, focused: focused)
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(.bar)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedAsk")
    }
}

/// "Talking to Comms", and Open in conversation.
struct FeedAskHeader: View {
    let exchange: FeedAskAbout.Exchange

    var body: some View {
        HStack {
            Text("Talking to \(exchange.title)").lineLimit(1).foregroundStyle(.secondary)
            Spacer(minLength: 8)
            Button("Open in conversation") { Router.shared.push(.thread(id: exchange.threadId)) }
                .accessibilityIdentifier("feedAskOpen")
        }
        .font(.footnote)
    }
}

/// The question on the right, the answer as it comes on the left, and Keep or Undo for its edit.
struct FeedAskExchange: View {
    let exchange: FeedAskAbout.Exchange
    let item: Studio.FeedItem
    let store: FeedStore
    let chat: FeedAskAbout

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(exchange.question)
                .font(.subheadline)
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(.fill.secondary, in: .rect(cornerRadius: 14))
                .frame(maxWidth: .infinity, alignment: .trailing)
            HStack(alignment: .top, spacing: 8) {
                FeedAvatar(name: exchange.title, size: 22)
                VStack(alignment: .leading, spacing: 6) {
                    Text(answer).font(.subheadline).foregroundStyle(exchange.text.isEmpty ? .secondary : .primary)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("feedAskAnswer")
                    if let note = exchange.note { Text(note).font(.footnote).foregroundStyle(.secondary) }
                    if chat.edit != nil { FeedAskEditChoice(item: item, store: store, chat: chat) }
                }
            }
        }
    }

    private var answer: String {
        if !exchange.text.isEmpty { return exchange.text }
        return exchange.done ? "" : "Thinking…"
    }
}

struct FeedAskEditChoice: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let chat: FeedAskAbout

    var body: some View {
        HStack(spacing: 8) {
            Button { chat.keep() } label: { Label("Keep the edit", systemImage: "checkmark") }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("feedAskKeep")
            Button("Undo the edit") { chat.undo(item, store: store) }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("feedAskUndoEdit")
        }
        .font(.footnote.weight(.semibold))
        .controlSize(.small)
    }
}

/// Two-row Ask composer: full-width question field on top, target picker and send button underneath.
struct FeedAskField: View {
    let item: Studio.FeedItem
    let store: FeedStore
    let chat: FeedAskAbout
    var focused: FocusState<Bool>.Binding
    @State private var sending = false

    var body: some View {
        @Bindable var chat = chat
        VStack(alignment: .leading, spacing: 6) {
            TextField("Ask about this…", text: $chat.question, axis: .vertical)
                .lineLimit(1...4)
                .focused(focused)
                .submitLabel(.send)
                .onSubmit(send)
                .padding(.horizontal, 12)
                .padding(.top, 10)
                .accessibilityIdentifier("feedAskField")
            HStack(spacing: 8) {
                FeedAskPicker(chat: chat)
                Spacer(minLength: 4)
                Button(action: send) { Image(systemName: "arrow.up").font(.footnote.weight(.bold)).frame(width: 28, height: 28) }
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.circle)
                    .disabled(sending || chat.question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityLabel("Ask")
                    .accessibilityIdentifier("feedAskSend")
            }
            .padding(.leading, 10)
            .padding(.trailing, 6)
            .padding(.bottom, 6)
        }
        .font(.subheadline)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 20))
        .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(.separator, lineWidth: 0.5) }
    }

    private func send() {
        guard !sending else { return }
        sending = true
        Task {
            await chat.ask(FeedAskAbout.draft(item, store: store))
            sending = false
        }
    }
}

/// Who the question goes to: the owner, Main, recent conversations, or a new one.
struct FeedAskPicker: View {
    let chat: FeedAskAbout

    var body: some View {
        Menu {
            if let owner = chat.owner { pick(owner.threadId, owner.title ?? "Owner") }
            if let main = chat.main { pick(main.threadId, main.title ?? "Main") }
            if !chat.recent.isEmpty {
                Section("Recent") { ForEach(chat.recent, id: \.threadId) { pick($0.threadId, $0.title ?? "") } }
            }
            Divider()
            pick("new", "New conversation")
        } label: {
            HStack(spacing: 3) {
                Text(chat.talking).fontWeight(.semibold).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption2.weight(.bold))
            }
            .font(.footnote)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(.fill.tertiary, in: .capsule)
        }
        .tint(.primary)
        .accessibilityIdentifier("feedAskPicker")
    }

    @ViewBuilder private func pick(_ threadId: String?, _ title: String) -> some View {
        Button { chat.picked = threadId } label: {
            if chat.picked == threadId { Label(title, systemImage: "checkmark") } else { Text(title) }
        }
    }
}
