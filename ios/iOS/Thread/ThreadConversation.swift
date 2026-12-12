import SwiftUI

extension ThreadView {
    var conversation: BotConversationContext? {
        guard let shell, shell.kind == .conversation, shell.threadId == model.threadId else { return nil }
        return shell
    }

    var isWorker: Bool { shell?.isWorker(model.threadId) == true || workerFetched != nil }

    var worker: WorkerInfo? {
        guard let shell, isWorker else { return nil }
        var info = WorkerInfo.merged(seed: shell.worker(model.threadId), fetched: workerFetched)
            ?? WorkerInfo(threadId: model.threadId, title: "", status: .other("unknown"), botName: shell.botName,
                          owner: shell.mainThreadId.map { WorkerInfo.Owner(threadId: $0, title: "Main") })
        if info.title.isEmpty, let thread = model.thread { info.title = ThreadTitles.resolve(thread.displayTitle) }
        return info
    }

    var approvalsSource: String? {
        if conversation != nil { return model.threadId }
        guard let worker, worker.status == .needsYou else { return nil }
        return worker.owner?.threadId
    }

    var approvalsKey: String {
        let needs = conversation?.conversation?.needsYou.map { "\($0.reason)\($0.at)" } ?? ""
        return "\(approvalsSource ?? "") \(needs) \(conversation?.workers.workers.filter { $0.status == .needsYou }.count ?? 0)"
    }

    func pendingApprovalTitle(_ worker: WorkerInfo) -> String? {
        if let card = approvals.cards.first(where: { $0.approval.worker.threadId == worker.threadId && $0.approval.state.waiting }) {
            return card.approval.title
        }
        return worker.status == .needsYou && worker.waitingOn == .approval ? worker.stateLabel : nil
    }

    func decideApproval(_ id: String, _ decision: WorkerApproval.Decision) {
        Task {
            if await approvals.decide(id, decision, client: client) != nil { shell?.refresh() }
        }
    }

    var shownInteractions: [PendingInteraction] {
        WorkerInfo.shownInteractions(model.interactions, worker: worker, answering: answeringHere)
    }

    func askWorker(_ spoken: String? = nil) {
        guard let shell, !askingWorker, spoken != nil || !dictation.blocksSend else { return }
        let text = (spoken ?? draft).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let threadId = model.threadId
        askingWorker = true
        workerAskError = nil
        sends += 1
        Task {
            do {
                let asked = try await client.askAboutWorker(threadId: threadId, text: text)
                askingWorker = false
                if spoken == nil { draft = "" }
                shell.refresh()
                shell.openConversation(asked.conversationId)
            } catch {
                askingWorker = false
                if let spoken, draft.isEmpty { draft = spoken }
                workerAskError = BBClient.describe(error, plugin: "Studio", server: client.baseURL)
            }
        }
    }

    func replyInThread(_ row: TimelineRow) {
        if let id = ConversationReplies.existing(sideThreads, messageId: row.id) { return showReply(id) }
        let threadId = model.threadId
        Task {
            do {
                let opened = try await client.threadReply(threadId: threadId, messageId: row.id, sourceSeqEnd: row.sourceSeqEnd)
                showReply(opened.threadId)
                await loadSideThreads()
                if opened.created { shell?.refresh() }
            } catch {
                model.error = BBClient.describe(error, plugin: "Studio", server: client.baseURL)
            }
        }
    }

    /// A side thread (a reply thread or a fork) opens over the conversation.
    func showThread(_ id: String) {
        push(.thread(id: id))
    }

    /// A reply thread: its composer says Reply….
    private func showReply(_ id: String) {
        Router.shared.replyThreads.insert(id)
        showThread(id)
    }

    func forkConversation(_ row: TimelineRow) {
        guard let seq = row.sourceSeqEnd else { return }
        let threadId = model.threadId
        Task {
            do {
                let id = try await client.forkConversation(threadId: threadId, messageId: row.id, sourceSeqEnd: seq)
                // The fork stays reachable from its message after its sheet closes.
                madeForks[row.id] = id
                sideThreads = BotSideThread.adding(fork: id, at: row.id, to: sideThreads)
                showThread(id)
                shell?.refresh()
            } catch {
                model.error = BBClient.describe(error, plugin: "Studio", server: client.baseURL)
            }
        }
    }

    func loadSideThreads() async {
        guard conversation != nil, var next = try? await client.botSideThreads(threadId: model.threadId) else { return }
        for (messageId, threadId) in madeForks where next[messageId]?.fork == nil {
            next = BotSideThread.adding(fork: threadId, at: messageId, to: next)
        }
        guard next != sideThreads else { return }
        sideThreads = next
    }

    func finish() {
        session.finishing = true
        let threadId = model.threadId
        let isBotConversation = conversation != nil
        Task {
            do {
                if isBotConversation {
                    try await client.finishConversation(threadId: threadId)
                } else {
                    try await client.archive(threadId)
                }
                shell?.refresh()
                shell?.showList()
            } catch {
                model.error = isBotConversation
                    ? BBClient.describe(error, plugin: "Studio", server: client.baseURL)
                    : BBClient.describe(error, server: client.baseURL)
            }
            session.finishing = false
        }
    }

    func delete(_ plan: ConversationDeletePlan) {
        session.finishing = true
        let threadId = model.threadId
        Task {
            do {
                try await client.deleteConversation(threadId, plan: plan)
                shell?.refresh()
                shell?.showList()
            } catch {
                model.error = BBClient.describe(error, server: client.baseURL)
            }
            session.finishing = false
        }
    }

    /// Hands the thread off to another provider's model, then follows the new
    /// thread: a conversation opens the new one; elsewhere it replaces this thread.
    func handOff(providerId: String, providerName: String, modelId: String, modelName: String, reasoning: String?) {
        handoffStatus = (ModelHandoffPlan.progressLabel(providerName: providerName), true)
        let threadId = model.threadId
        Task {
            do {
                let result = try await app.client.handoffToModel(threadId, providerId: providerId, model: modelId, reasoning: reasoning)
                guard let next = result.threadId, next != threadId else {
                    handoffStatus = ModelHandoffPlan.doneLabel(result.change, modelName: modelName).map { ($0, false) }
                    return
                }
                handoffStatus = nil
                if conversation != nil, let shell {
                    shell.openConversation(next)
                    shell.refresh()
                } else {
                    open(.thread(id: next))
                }
            } catch {
                handoffStatus = nil
                model.error = BBClient.describe(error, server: app.client.baseURL)
            }
        }
    }

    /// Make this the Main (`bot_make_main`): the old Main stays an ordinary conversation.
    func makeMain(_ conversation: BotConversationContext) {
        let client = app.client
        Task {
            do {
                try await client.makeMain(botId: conversation.botId, threadId: model.threadId)
                conversation.refresh()
                app.flash("This is \(conversation.botName)'s Main now")
            } catch {
                app.flash("It didn't become the Main: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }

    /// Clears a conversation's "Needs you" mark (`needsYou.handled`) and refreshes the list.
    func clearNeedsYou() {
        let threadId = model.threadId
        let client = app.client
        Task {
            do {
                try await client.clearNeedsYou(threadId: threadId)
                shell?.refresh()
            } catch {
                app.flash("It didn't clear: " + BBClient.describe(error, server: client.baseURL))
            }
        }
    }
}
