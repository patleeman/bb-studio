import SwiftUI
import XCTest
@testable import BBShared
@testable import BBStudio

final class BotConversationsTests: XCTestCase {
    private func makeClient(_ answer: @escaping (String, [String: Any]) -> Any) -> (BBClient, () -> [(String, [String: Any])]) {
        let client = BBClient(baseURL: URL(string: "https://conversations-\(UUID().uuidString.lowercased()).invalid")!)
        let lock = NSLock()
        nonisolated(unsafe) var calls: [(String, [String: Any])] = []
        client.transport = { _, path, body in
            let method = String(path.split(separator: "/").last ?? "")
            let input = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            lock.withLock { calls.append((method, input)) }
            // A plugin RPC answers in its envelope; BB's own routes answer bare.
            let result = answer(method, input)
            return (200, try JSONSerialization.data(withJSONObject: path.contains("/rpc/") ? ["ok": true, "result": result] : result))
        }
        return (client, { lock.withLock { calls } })
    }

    private static func row(_ json: String) throws -> TimelineRow {
        try JSONDecoder().decode(TimelineRow.self, from: Data(json.utf8))
    }

    private static func view(_ workers: [(String, String, String)]) throws -> BotThreadsView {
        let list = workers.map { #"{"threadId":"\#($0.0)","title":"\#($0.0)","status":"\#($0.1)","ownerConversationId":"\#($0.2)"}"# }
        let json = #"{"botId":"bot_a","conversations":[],"workers":[\#(list.joined(separator: ","))]}"#
        return BotThreadsView(try JSONDecoder().decode(Studio.BotThreadsViewOutput.self, from: Data(json.utf8)))
    }

    func testReplyInThreadCreatesThenReuses() async throws {
        let (client, calls) = makeClient { _, _ in ["threadId": "thr_side", "projectId": "proj", "created": true] }
        let opened = try await client.threadReply(threadId: "thr_main", messageId: "thr_main:assistant:1", sourceSeqEnd: 42)
        XCTAssertEqual(opened, BotMessageThread(threadId: "thr_side", created: true))
        let call = try XCTUnwrap(calls().first)
        XCTAssertEqual(call.0, "bot_thread_reply")
        XCTAssertEqual(call.1["threadId"] as? String, "thr_main")
        XCTAssertEqual(call.1["messageId"] as? String, "thr_main:assistant:1")
        XCTAssertEqual(call.1["sourceSeqEnd"] as? Int, 42)
        let side = BotSideThread(messageId: "thr_main:assistant:1", threadId: "thr_side", replies: 0, lastReplyAt: nil, working: false)
        XCTAssertEqual(ConversationReplies.existing(["thr_main:assistant:1": side], messageId: "thr_main:assistant:1"), "thr_side", "a second tap reuses it")
        XCTAssertNil(ConversationReplies.existing(["thr_main:assistant:1": side], messageId: "other"))
    }

    func testReplyOmitsAMissingSequence() async throws {
        let (client, calls) = makeClient { _, _ in ["threadId": "thr_side", "projectId": NSNull(), "created": false] }
        let opened = try await client.threadReply(threadId: "thr_main", messageId: "m", sourceSeqEnd: nil)
        XCTAssertFalse(opened.created)
        XCTAssertNil(calls().first?.1["sourceSeqEnd"])
    }

    func testIndicatorModel() throws {
        let now = Date()
        var side = BotSideThread(messageId: "m", threadId: "t", replies: 2, lastReplyAt: (now.timeIntervalSince1970 - 300) * 1000, working: false)
        side.lastReplyRole = "assistant"
        let label = try XCTUnwrap(ConversationReplies.indicator(side, now: now))
        XCTAssertTrue(label.hasPrefix("2 replies · Last reply "), label)
        XCTAssertFalse(label.contains("💬"))
        side.working = true
        XCTAssertEqual(ConversationReplies.indicator(side, now: now), "Replying…")
        side.working = false
        XCTAssertEqual(ConversationReplies.replier(side), .bot)
        side.lastReplyRole = "user"
        XCTAssertEqual(ConversationReplies.replier(side), .you)
        let fresh = BotSideThread(messageId: "m", threadId: "t", replies: 0, lastReplyAt: nil, working: false)
        XCTAssertNil(ConversationReplies.indicator(fresh, now: now), "an empty thread shows nothing")
        XCTAssertNil(ConversationReplies.replier(fresh))
        XCTAssertNil(ConversationReplies.indicator(nil))
        let decoded = try JSONDecoder().decode(BotSideThread.self, from: Data(#"{"messageId":"m","threadId":"t","botId":"bot_a","replies":1,"lastReplyAt":null,"lastReplyRole":"user","working":false}"#.utf8))
        XCTAssertEqual(decoded.lastReplyRole, "user")
        XCTAssertEqual(decoded.botId, "bot_a")
    }

    func testOnlyAssistantRepliesGetThreadsAndForks() throws {
        let reply = try Self.row(#"{"id":"a1","kind":"conversation","role":"assistant","text":"Done.","sourceSeqEnd":7}"#)
        let mine = try Self.row(#"{"id":"u1","kind":"conversation","role":"user","text":"Hi","sourceSeqEnd":3}"#)
        let pass = try Self.row(#"{"id":"p1","kind":"conversation","role":"assistant","text":"[PASS]","sourceSeqEnd":9}"#)
        let unsequenced = try Self.row(#"{"id":"a2","kind":"conversation","role":"assistant","text":"Done."}"#)
        XCTAssertTrue(ConversationReplies.canThread(reply))
        XCTAssertTrue(ConversationReplies.canFork(reply))
        XCTAssertFalse(ConversationReplies.canThread(mine))
        XCTAssertFalse(ConversationReplies.canThread(pass))
        XCTAssertTrue(ConversationReplies.canThread(unsequenced))
        XCTAssertFalse(ConversationReplies.canFork(unsequenced), "BB needs the turn's sequence to fork")
    }

    func testForkSendsTheParentMessage() async throws {
        let (client, calls) = makeClient { _, _ in ["threadId": "thr_fork", "projectId": "proj"] }
        let id = try await client.forkConversation(threadId: "thr_main", messageId: "m3", sourceSeqEnd: 12)
        XCTAssertEqual(id, "thr_fork")
        let call = try XCTUnwrap(calls().first)
        XCTAssertEqual(call.0, "bot_fork_conversation")
        XCTAssertEqual(call.1["messageId"] as? String, "m3")
        XCTAssertEqual(call.1["sourceSeqEnd"] as? Int, 12)
        XCTAssertTrue(call.1["turnId"] is NSNull)
    }

    func testForkRecordsItsParentInTheDemoStudio() throws {
        let state = BotSpacesDemo.State()
        let body = try JSONSerialization.data(withJSONObject: ["threadId": BotDemo.threadId, "messageId": "m1", "turnId": NSNull(), "sourceSeqEnd": 1])
        let answer = try XCTUnwrap(state.respond("POST", "/api/v1/plugins/studio/rpc/bot_fork_conversation", body))
        let fork = try XCTUnwrap(((try JSONSerialization.jsonObject(with: answer.1) as? [String: Any])?["result"] as? [String: Any])?["threadId"] as? String)
        let view = BotThreadsView(try JSONDecoder().decode(Studio.BotThreadsViewOutput.self, from: state.viewJSON("bot_juniper")))
        XCTAssertFalse(view.conversations.contains { $0.threadId == fork }, "as in Studio, a fork has no row of its own")
        let sides = try JSONSerialization.data(withJSONObject: ["threadId": BotDemo.threadId])
        let listed = try XCTUnwrap(state.respond("POST", "/api/v1/plugins/studio/rpc/bot_side_threads", sides))
        struct Output: Decodable { var result: Result; struct Result: Decodable { var threads: [BotSideThread] } }
        let threads = BotSideThread.byMessage(try JSONDecoder().decode(Output.self, from: listed.1).result.threads)
        XCTAssertEqual(threads["m1"]?.fork?.threadId, fork, "it is reached from its message")
        XCTAssertEqual(ConversationReplies.forkIndicator(threads["m1"]), "Forked here · 1 conversation")
    }

    func testModelChip() async throws {
        let (client, calls) = makeClient { _, _ in ["model": ["providerId": "claude-code", "model": "claude-opus-5-5", "reasoningLevel": "high", "modelName": "Opus 5.5"]] }
        let model = try await client.conversationModel(threadId: "thr_main")
        XCTAssertEqual(model?.chip, "Opus 5.5")
        XCTAssertEqual(calls().first?.0, "thread_model")
        XCTAssertEqual(ConversationModel(providerId: "codex", model: "gpt-6", reasoningLevel: nil, modelName: " ").chip, "gpt-6", "the id when it has no name")
        XCTAssertNil(ConversationModel(providerId: nil, model: nil, reasoningLevel: nil, modelName: nil).chip)
        let (empty, _) = makeClient { _, _ in ["model": NSNull()] }
        let none = try await empty.conversationModel(threadId: "thr_main")
        XCTAssertNil(none)
    }

    func testFinish() async throws {
        let (client, calls) = makeClient { _, _ in ["state": "finishing"] }
        let state = try await client.finishConversation(threadId: "thr_side")
        XCTAssertEqual(state, "finishing")
        XCTAssertEqual(calls().first?.0, "bot_finish")
        XCTAssertEqual(calls().first?.1["threadId"] as? String, "thr_side")
        let json = #"{"botId":"b","conversations":[{"threadId":"m","title":"Main","isMain":true},{"threadId":"o","title":"Other","isMain":false}],"workers":[]}"#
        let view = BotThreadsView(try JSONDecoder().decode(Studio.BotThreadsViewOutput.self, from: Data(json.utf8)))
        XCTAssertFalse(ConversationFinish.can(view.conversations[0]), "Main never finishes")
        XCTAssertTrue(ConversationFinish.can(view.conversations[1]))
        XCTAssertFalse(ConversationFinish.can(nil))
    }

    func testArchiveAndDeleteSkipMainAndRunningConversations() throws {
        let json = #"{"botId":"b","conversations":[{"threadId":"m","title":"Main","isMain":true},{"threadId":"o","title":"Other","isMain":false},{"threadId":"r","title":"Busy","isMain":false,"running":true}],"workers":[]}"#
        let view = BotThreadsView(try JSONDecoder().decode(Studio.BotThreadsViewOutput.self, from: Data(json.utf8)))
        XCTAssertFalse(ConversationFinish.canRemove(view.conversations[0]), "never Main")
        XCTAssertTrue(ConversationFinish.canRemove(view.conversations[1]))
        XCTAssertFalse(ConversationFinish.canRemove(view.conversations[1], running: true), "not while its thread runs")
        XCTAssertFalse(ConversationFinish.canRemove(view.conversations[2]), "not while it's working")
        XCTAssertFalse(ConversationFinish.canRemove(nil))
        XCTAssertEqual(ConversationFinish.deleteTitle("Launch prep"), "Delete “Launch prep”?")
        XCTAssertEqual(ConversationFinish.deleteTitle(""), "Delete “Untitled”?")
        XCTAssertEqual(ConversationFinish.deleteMessage("Launch prep", workers: 12), "Deletes “Launch prep” and its 12 workers. This can't be undone.")
        XCTAssertEqual(ConversationFinish.deleteMessage("Launch prep", workers: 1), "Deletes “Launch prep” and its 1 worker. This can't be undone.")
        XCTAssertEqual(ConversationFinish.deleteMessage("", workers: 0), "Deletes “Untitled”. This can't be undone.")
        XCTAssertEqual(ConversationFinish.deleteMessage("Launch prep", workers: nil), "Deletes “Launch prep” and any workers it started. This can't be undone.")
        XCTAssertGreaterThanOrEqual(ConversationFinish.deleteArmSeconds, 2, "a pause before Delete works")
        XCTAssertEqual(ConversationFinish.deleteMessage("Launch prep", workers: 12, keepDays: 30),
                       "Deletes “Launch prep” and its 12 workers. You can restore it from Archive for 30 days.")
        XCTAssertTrue(ConversationDeletePlan(workers: 1, keepDays: 30).soft)
        XCTAssertFalse(ConversationDeletePlan(workers: 1, keepDays: nil).soft)
        let now = Date(timeIntervalSince1970: 1_000_000)
        let deleted = { (days: Double) in DeletedConversation(threadId: "t", title: "T", deletedAt: 0, purgeAt: (1_000_000 + days * 86_400) * 1000) }
        XCTAssertEqual(deleted(27.5).left(now: now), "27 days left")
        XCTAssertEqual(deleted(1.2).left(now: now), "1 day left")
        XCTAssertEqual(deleted(0.4).left(now: now), "Less than a day left")
    }

    func testDeleteConfirmsChildThreadsOnlyWhenAsked() async throws {
        let client = BBClient(baseURL: URL(string: "https://delete-\(UUID().uuidString.lowercased()).invalid")!)
        let lock = NSLock()
        nonisolated(unsafe) var sent: [(String, String, Bool?)] = []
        client.transport = { method, path, body in
            let input = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            lock.withLock { sent.append((method, path, input["childThreadsConfirmed"] as? Bool)) }
            return (200, Data(#"{"ok":true}"#.utf8))
        }
        try await client.delete("thr_a", withChildren: true)
        try await client.delete("thr_b")
        let calls = lock.withLock { sent }
        XCTAssertEqual(calls.map(\.0), ["DELETE", "DELETE"])
        XCTAssertEqual(calls.map(\.1), ["/api/v1/threads/thr_a", "/api/v1/threads/thr_b"])
        XCTAssertEqual(calls.map(\.2), [true, false])
    }

    func testNewConversationUsesTheBotsDefaultModel() async throws {
        let (client, calls) = makeClient { method, _ in
            method == "bot_get" ? ["bot": ["defaultModel": ["providerId": "codex", "model": "gpt-6", "reasoningLevel": "low"]]] as [String: Any]
                : ["threadId": "thr_new", "projectId": "proj"]
        }
        let id = try await client.startConversation(botId: "bot_a", projectId: "proj", text: "Plan the trip")
        XCTAssertEqual(id, "thr_new")
        let start = try XCTUnwrap(calls().first { $0.0 == "bot_conversation_start" })
        XCTAssertEqual(start.1["botId"] as? String, "bot_a")
        let request = try XCTUnwrap(start.1["request"] as? [String: Any])
        XCTAssertEqual(request["projectId"] as? String, "proj")
        XCTAssertEqual(request["model"] as? String, "gpt-6")
        XCTAssertEqual(((request["input"] as? [[String: Any]])?.first)?["text"] as? String, "Plan the trip")
    }

    func testNewConversationCarriesThePickedModelAndWorkspace() async throws {
        let (client, calls) = makeClient { _, _ in ["threadId": "thr_new", "projectId": "proj"] }
        let choice = ExecutionChoice(providerId: "auto", model: "auto", permissionMode: "full")
        _ = try await client.startConversation(botId: "bot_a", projectId: "proj", text: "Plan the trip", choice: choice,
                                               explicit: [.providerId, .model, .permissionMode],
                                               workspace: .worktree(hostId: "host_1", baseBranch: "main"))
        let request = try XCTUnwrap(calls().first { $0.0 == "bot_conversation_start" }?.1["request"] as? [String: Any])
        XCTAssertEqual(request["providerId"] as? String, "auto")
        XCTAssertEqual(request["model"] as? String, "auto")
        XCTAssertEqual(request["permissionMode"] as? String, "full")
        let environment = try XCTUnwrap(request["environment"] as? [String: Any])
        XCTAssertEqual(environment["environmentProviderId"] as? String, "git-worktree")
        XCTAssertEqual(((environment["inputs"] as? [String: Any])?["branch"] as? [String: Any])?["name"] as? String, "main")
    }

    /// BB takes only the fields marked explicit (the project's defaults for
    /// the rest), and Studio only rungs of BB's reasoning ladder.
    func testTheRequestMarksOnlyTheExplicitFieldsAndPutsReasoningOnTheLadder() async throws {
        let (client, calls) = makeClient { _, _ in ["threadId": "thr_new", "projectId": "proj"] }
        let choice = ExecutionChoice(providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "Minimal", permissionMode: "full")
        _ = try await client.startConversation(botId: "bot_a", projectId: "proj", text: "Plan the trip", choice: choice,
                                               explicit: Set(ExecutionField.allCases))
        let request = try XCTUnwrap(calls().first { $0.0 == "bot_conversation_start" }?.1["request"] as? [String: Any])
        XCTAssertEqual(request["reasoningLevel"] as? String, "low", "an alias goes onto its rung")
        XCTAssertEqual(request["executionInputSources"] as? [String: String],
                       ["providerId": "explicit", "model": "explicit", "reasoningLevel": "explicit", "permissionMode": "explicit"])

        _ = try await client.startConversation(botId: "bot_a", projectId: "proj", text: "Plan the trip",
                                               choice: ExecutionChoice(providerId: "codex", model: "gpt-6", reasoningLevel: "smart"),
                                               explicit: [.model, .reasoningLevel])
        let second = try XCTUnwrap(calls().last { $0.0 == "bot_conversation_start" }?.1["request"] as? [String: Any])
        XCTAssertEqual(second["executionInputSources"] as? [String: String], ["model": "explicit"],
                       "only what's asked, and no reasoning off the ladder")
    }

    func testWithoutAModelNothingIsSent() async throws {
        let (client, calls) = makeClient { _, _ in ["threadId": "thr_new", "projectId": "proj"] }
        do {
            _ = try await client.startConversation(botId: "bot_a", projectId: "proj", text: "Plan the trip",
                                                   choice: ExecutionChoice(providerId: "codex"), explicit: [.providerId])
            XCTFail("BB takes no empty model")
        } catch {}
        XCTAssertFalse(calls().contains { $0.0 == "bot_conversation_start" })
    }

    /// A Bot's default model is asked for as is; a project's defaults are BB's to resolve.
    func testShareMarksOnlyTheBotsDefaultModel() async throws {
        let (client, calls) = makeClient { method, _ in
            switch method {
            case "bot_get": ["bot": ["defaultModel": ["providerId": "codex", "model": "gpt-6", "reasoningLevel": "low"]]] as [String: Any]
            default: ["threadId": "thr_new", "projectId": "proj"]
            }
        }
        _ = try await client.startConversation(botId: "bot_a", projectId: "proj", text: "Shared link")
        let request = try XCTUnwrap(calls().first { $0.0 == "bot_conversation_start" }?.1["request"] as? [String: Any])
        XCTAssertEqual(request["executionInputSources"] as? [String: String],
                       ["providerId": "explicit", "model": "explicit", "reasoningLevel": "explicit"])

        let (plain, plainCalls) = makeClient { method, _ in
            switch method {
            case "bot_get": ["bot": [String: Any]()] as [String: Any]
            case "default-execution-options": ["providerId": "claude-code", "model": "claude-opus-5-5", "reasoningLevel": "high", "permissionMode": "auto"]
            default: ["threadId": "thr_new", "projectId": "proj"]
            }
        }
        _ = try await plain.startConversation(botId: "bot_a", projectId: "proj", text: "Shared link")
        let fallback = try XCTUnwrap(plainCalls().first { $0.0 == "bot_conversation_start" }?.1["request"] as? [String: Any])
        XCTAssertEqual(fallback["model"] as? String, "claude-opus-5-5", "the project's model, for Studio's required field")
        XCTAssertEqual(fallback["executionInputSources"] as? [String: String], [:], "and nothing explicit")
    }

    /// Item chats and page work have no pickers: BB resolves the project's defaults itself.
    func testItemChatsAndPageWorkMarkNothing() async throws {
        let (client, calls) = makeClient { method, _ in
            switch method {
            case "default-execution-options": ["providerId": "codex", "model": "gpt-6", "reasoningLevel": "medium", "permissionMode": "auto"] as [String: Any]
            default: ["threadId": "thr_new", "projectId": "proj"]
            }
        }
        _ = try await client.startStudioChat(pluginId: "studio", itemId: "pg_1", projectId: "proj", text: "About this")
        _ = try await client.workWithPage("pg_1", projectId: "proj", text: "Tidy it",
                                          choice: ExecutionChoice(providerId: "codex", model: "gpt-6"))
        for method in ["chat.start", "pages.work"] {
            let request = try XCTUnwrap(calls().first { $0.0 == method }?.1["request"] as? [String: Any], method)
            XCTAssertEqual(request["model"] as? String, "gpt-6", method)
            XCTAssertEqual(request["executionInputSources"] as? [String: String], [:], method)
        }
    }

    /// New conversation: each pick, what a picked provider or model brings
    /// with it, and a Bot's default model; never the project's own defaults.
    func testNewConversationMarksThePicksAndTheBotsDefault() {
        let resolved = ExecutionChoice(providerId: "codex", model: "gpt-6", reasoningLevel: "low", permissionMode: "auto")
        func explicit(provider: String = "", model: String = "", reasoning: String = "", permission: String = "", fromBot: Bool = false) -> Set<ExecutionField> {
            NewConversationChoice.explicit(provider: provider, model: model, reasoning: reasoning, permission: permission, fromBot: fromBot, resolved: resolved)
        }
        XCTAssertEqual(explicit(), [], "the project's defaults: BB's to resolve")
        XCTAssertEqual(explicit(fromBot: true), [.providerId, .model, .reasoningLevel], "a Bot's default model")
        XCTAssertEqual(explicit(provider: "codex"), [.providerId, .model, .reasoningLevel], "a provider, with the model the label shows")
        XCTAssertEqual(explicit(model: "gpt-6"), [.providerId, .model, .reasoningLevel])
        XCTAssertEqual(explicit(reasoning: "low"), [.reasoningLevel])
        XCTAssertEqual(explicit(permission: "auto"), [.permissionMode])
        XCTAssertEqual(NewConversationChoice.explicit(provider: "auto", model: "", reasoning: "", permission: "", fromBot: false,
                                                      resolved: ExecutionChoice(providerId: "auto", model: "auto")),
                       [.providerId, .model], "no reasoning to mark")
        XCTAssertEqual(resolved.only([.model]), ExecutionChoice(model: "gpt-6"), "a plain thread sends only those")
    }

    func testTheReasoningLadderTakesAliasesAndDropsTheRest() {
        XCTAssertEqual(ReasoningLevel.onLadder("high"), "high")
        XCTAssertEqual(ReasoningLevel.onLadder(" Extra-High "), "xhigh")
        XCTAssertEqual(ReasoningLevel.onLadder("off"), "none")
        XCTAssertNil(ReasoningLevel.onLadder("smart"))
    }

    func testNewConversationDefaultsLikeTheDesktop() throws {
        let project = ExecutionChoice(providerId: "claude-code", model: "opus", reasoningLevel: "high", permissionMode: "auto")
        let bot = ExecutionChoice(providerId: "codex", model: "gpt-6", reasoningLevel: "low")
        XCTAssertEqual(NewConversationChoice.defaults(bot: bot, project: project),
                       ExecutionChoice(providerId: "codex", model: "gpt-6", reasoningLevel: "low", permissionMode: "auto"),
                       "the Bot's model, with the project's permission mode")
        XCTAssertEqual(NewConversationChoice.defaults(bot: nil, project: project), project, "no Bot model: the project's")
        XCTAssertEqual(NewConversationChoice.defaults(bot: ExecutionChoice(), project: project), project)

        let efforts = #"[{"reasoningEffort":"low"},{"reasoningEffort":"medium"},{"reasoningEffort":"high"}]"#
        let claude = try Self.models(#"[{"id":"opus-option","model":"opus","displayName":"Opus","defaultReasoningEffort":"high","isDefault":true,"supportedReasoningEfforts":"# + efforts + #"},{"id":"sonnet-option","model":"sonnet","displayName":"Sonnet","defaultReasoningEffort":"low","supportedReasoningEfforts":"# + efforts + #"},{"id":"plain","model":"plain","displayName":"Plain","defaultReasoningEffort":"medium","supportedReasoningEfforts":[]}]"#)
        let kept = NewConversationChoice.resolve(provider: "", model: "", reasoning: "", permission: "", defaults: bot,
                                                 shownProvider: "claude-code", models: [])
        XCTAssertEqual(kept, bot, "nothing picked: the default")
        let picked = NewConversationChoice.resolve(provider: "claude-code", model: "", reasoning: "", permission: "full", defaults: bot,
                                                   shownProvider: "claude-code", models: claude)
        XCTAssertEqual(picked, ExecutionChoice(providerId: "claude-code", model: "opus", reasoningLevel: "high", permissionMode: "full"),
                       "another provider: its default model and reasoning, not the Bot's")
        let loading = NewConversationChoice.resolve(provider: "claude-code", model: "", reasoning: "", permission: "", defaults: bot,
                                                    shownProvider: "claude-code", models: [])
        XCTAssertEqual(loading, ExecutionChoice(providerId: "claude-code"), "its models still loading: no model to start on yet")
        let model = NewConversationChoice.resolve(provider: "claude-code", model: "sonnet-option", reasoning: "", permission: "", defaults: bot,
                                                  shownProvider: "claude-code", models: claude)
        XCTAssertEqual(model.model, "sonnet", "a picked option is sent by its model id")
        XCTAssertEqual(model.reasoningLevel, "low", "with its own default reasoning")
        let stale = NewConversationChoice.resolve(provider: "claude-code", model: "sonnet", reasoning: "xhigh", permission: "", defaults: bot,
                                                  shownProvider: "claude-code", models: claude)
        XCTAssertEqual(stale.reasoningLevel, "low", "an effort the model doesn't take: the model's default")
        let none = NewConversationChoice.resolve(provider: "claude-code", model: "plain", reasoning: "high", permission: "", defaults: bot,
                                                 shownProvider: "claude-code", models: claude)
        XCTAssertNil(none.reasoningLevel, "a model without efforts: none")
        let botsModel = NewConversationChoice.resolve(provider: "", model: "gpt-6-mini", reasoning: "", permission: "", defaults: bot,
                                                      shownProvider: nil, models: [])
        XCTAssertEqual(botsModel.reasoningLevel, "low", "the Bot's provider: the Bot's reasoning for any of its models")
        let auto = NewConversationChoice.resolve(provider: "", model: "", reasoning: "", permission: "",
                                                 defaults: ExecutionChoice(providerId: "auto", model: "auto"), shownProvider: nil, models: claude)
        XCTAssertEqual(auto.providerId, "auto")
        XCTAssertEqual(auto.model, "auto", "Auto's one model is Auto")
        let unrouted = NewConversationChoice.resolve(provider: "", model: "", reasoning: "", permission: "", defaults: nil,
                                                     shownProvider: "auto", models: claude)
        XCTAssertEqual(unrouted, ExecutionChoice(providerId: "auto", model: "auto"), "no default anywhere: the picker's first, Auto when the router leads")
        XCTAssertEqual(NewConversationChoice.reasoningLevels(claude.first), ["low", "medium", "high"])
    }

    private static func models(_ json: String) throws -> [ExecutionOptions.Model] {
        try JSONDecoder().decode([ExecutionOptions.Model].self, from: Data(json.utf8))
    }

    func testQuietCheckRendersForPass() throws {
        let pass = try Self.row(#"{"id":"p1","kind":"conversation","role":"assistant","text":"[PASS]"}"#)
        XCTAssertTrue(pass.isPassReply)
        let controller = UIHostingController(rootView: QuietCheckMarker())
        let size = controller.sizeThatFits(in: CGSize(width: 320, height: 200))
        XCTAssertGreaterThan(size.height, 0)
        XCTAssertLessThan(size.height, 30, "a small marker, not a message")
    }

    func testWorkersLineCount() throws {
        let view = try Self.view([("w1", "running", "c"), ("w2", "needs-you", "c"), ("w3", "done", "c"), ("w4", "running", "other")])
        let line = WorkersLine(conversationId: "c", view: view)
        XCTAssertEqual(line.count, 2, "running and needs-you workers from this conversation")
        XCTAssertEqual(line.label, "2 workers from here")
        XCTAssertEqual(line.workers.first?.threadId, "w2", "needs you first")
        XCTAssertTrue(line.needsYou && line.running)
        XCTAssertEqual(WorkersLine(conversationId: "other", view: view).label, "1 worker from here")
        XCTAssertTrue(WorkersLine(conversationId: "none", view: view).isEmpty)
        XCTAssertTrue(WorkersLine(conversationId: "c", view: nil).isEmpty)
    }
}
