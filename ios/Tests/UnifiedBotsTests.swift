import XCTest
@testable import BBShared
@testable import BBStudio

final class UnifiedBotsTests: XCTestCase {
    private var server: URL!

    override func setUp() {
        server = URL(string: "https://unified-bots-\(UUID().uuidString.lowercased()).invalid")!
    }

    override func tearDown() {
        BotSpacesSupport.store(.unknown, serverURL: server)
        BotSpacesCache.clear(botIds: ["bot_a", "bot_b", "bot_c"], serverURL: server)
    }

    private static func makeSpaces(single: Bool = false) throws -> BotSpaces {
        let botsJSON = single
            ? #"[{"id":"bot_a","name":"Ada","avatar":"A","primary":true,"mainThreadId":"thr_a_main","needsYou":false,"activity":{"turn":false,"workers":1}}]"#
            : #"""
              [
                {"id":"bot_a","name":"Ada","avatar":"A","primary":true,"mainThreadId":"thr_a_main","needsYou":false,"activity":{"turn":false,"workers":1}},
                {"id":"bot_b","name":"Bea","avatar":"B","primary":false,"mainThreadId":"thr_b_main","needsYou":true,"activity":{"turn":true,"workers":0}},
                {"id":"bot_c","name":"Cy","avatar":"C","primary":false,"mainThreadId":"thr_c_main","needsYou":false,"state":"paused","activity":{"turn":false,"workers":0}}
              ]
              """#
        let json = #"{"bots":\#(botsJSON),"currentBotId":"bot_a"}"#
        return BotSpaces(try JSONDecoder().decode(Studio.BotSpacesOutput.self, from: Data(json.utf8)))
    }

    private static func makeView(_ botId: String, threadId: String, running: Bool = false, needsYou: String? = nil,
                                 workerId: String? = nil) throws -> BotThreadsView {
        let needs = needsYou.map { #"{"reason":"\#($0)","at":100}"# } ?? "null"
        let workers = workerId.map { #"[{"threadId":"\#($0)","title":"Worker","status":"running","ownerConversationId":"\#(threadId)","ownerTitle":"Main"}]"# } ?? "[]"
        let json = #"""
            {"botId":"\#(botId)","conversations":[
              {"threadId":"\#(threadId)","title":"Main","isMain":true,"forkedFrom":null,"projectId":"proj_\#(botId)","updatedAt":1000,"latest":null,"running":\#(running),"needsYou":\#(needs),"mirrored":false}
            ],"workers":\#(workers)}
            """#
        return BotThreadsView(try JSONDecoder().decode(Studio.BotThreadsViewOutput.self, from: Data(json.utf8)))
    }

    // MARK: Collapse persistence & multi-bot watching

    @MainActor
    func testBotCollapseStorePersistsAcrossLaunches() throws {
        let suite = "UnifiedBotsTests.collapse.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = BotCollapseStore(serverURL: server, defaults: defaults)
        XCTAssertFalse(store.isCollapsed("bot_a"))
        store.toggle("bot_b")
        XCTAssertTrue(store.isCollapsed("bot_b"))
        XCTAssertFalse(store.isCollapsed("bot_a"))

        let reloaded = BotCollapseStore(serverURL: server, defaults: defaults)
        XCTAssertTrue(reloaded.isCollapsed("bot_b"))
        XCTAssertFalse(reloaded.isCollapsed("bot_a"))

        reloaded.toggle("bot_b")
        XCTAssertFalse(reloaded.isCollapsed("bot_b"))
        XCTAssertFalse(BotCollapseStore(serverURL: server, defaults: defaults).isCollapsed("bot_b"))
    }

    @MainActor
    func testSyncWatchedWatchesExpandedBotsAndUnwatchesCollapsedOnes() throws {
        let spaces = try Self.makeSpaces()
        let viewA = try Self.makeView("bot_a", threadId: "thr_a_main", workerId: "thr_a_w1")
        let viewB = try Self.makeView("bot_b", threadId: "thr_b_main", needsYou: "Approve quote")
        let store = BotSpacesStore(serverURL: server)
        store.seedForDemo(spaces, views: ["bot_a": viewA, "bot_b": viewB])

        store.syncWatched(bots: spaces.bots, collapsed: ["bot_c"])
        XCTAssertTrue(store.watched.contains("bot_a"))
        XCTAssertTrue(store.watched.contains("bot_b"))
        XCTAssertFalse(store.watched.contains("bot_c"))

        store.syncWatched(bots: spaces.bots, collapsed: ["bot_b", "bot_c"])
        XCTAssertTrue(store.watched.contains("bot_a"))
        XCTAssertFalse(store.watched.contains("bot_b"))
        XCTAssertEqual(store.botId(forThreadId: "thr_b_main"), "bot_b")
        XCTAssertEqual(store.botId(forThreadId: "thr_a_w1"), "bot_a")
        XCTAssertNil(store.botId(forThreadId: "thr_unknown"))
    }

    func testNeedingYouAggregatesAcrossAllBotsAndHeaderStatusFallsBackWhenCollapsed() throws {
        let spaces = try Self.makeSpaces()
        let viewA = try Self.makeView("bot_a", threadId: "thr_a_main", running: true, needsYou: "Check PR")
        let viewB = try Self.makeView("bot_b", threadId: "thr_b_main", needsYou: "Approve quote")
        XCTAssertEqual(BotShell.needingYou(bots: spaces.bots, views: ["bot_a": viewA, "bot_b": viewB]), 2)
        // Unloaded bot_b still contributes via bot.needsYou
        XCTAssertEqual(BotShell.needingYou(bots: spaces.bots, views: ["bot_a": viewA]), 2)

        // Header status: live view, activity fallback when collapsed, paused state
        XCTAssertEqual(HomeBotHeader.status(viewA, bot: spaces.bots[0], paused: nil), "1 running")
        XCTAssertEqual(HomeBotHeader.status(nil, bot: spaces.bots[0], paused: nil), "1 running", "uses activity when view is nil")
        XCTAssertEqual(HomeBotHeader.status(nil, bot: spaces.bots[1], paused: nil), "1 running", "turn counts as running")
        XCTAssertEqual(HomeBotHeader.status(nil, bot: spaces.bots[2], paused: "paused"), "Paused")
    }

    // MARK: BotScope helpers & Library botId

    func testBotScopeDefaultsForSingleAndMultiBot() throws {
        let multi = try Self.makeSpaces(single: false).bots
        let single = try Self.makeSpaces(single: true).bots

        XCTAssertEqual(BotScope.defaultAll(chosen: nil, bots: multi, fallback: "bot_a"), "*")
        XCTAssertEqual(BotScope.defaultAll(chosen: "bot_b", bots: multi, fallback: "bot_a"), "bot_b")
        XCTAssertEqual(BotScope.defaultAll(chosen: "bot_gone", bots: multi, fallback: "bot_a"), "*")
        XCTAssertEqual(BotScope.defaultAll(chosen: "*", bots: single, fallback: "bot_a"), "bot_a")

        XCTAssertEqual(BotScope.defaultActive(chosen: nil, bots: multi, activeBotId: "bot_b"), "bot_b")
        XCTAssertEqual(BotScope.defaultActive(chosen: "*", bots: multi, activeBotId: "bot_b"), "*")
        XCTAssertEqual(BotScope.defaultActive(chosen: "bot_c", bots: multi, activeBotId: "bot_b"), "bot_c")
        XCTAssertEqual(BotScope.defaultActive(chosen: "*", bots: single, activeBotId: "bot_a"), "bot_a")
    }

    func testLibraryItemDecodesBotId() throws {
        let json = #"{"pluginId":"pages","id":"pg_1","title":"Notes","kind":"page","updatedAt":1000,"botId":"bot_b"}"#
        let wire = try JSONDecoder().decode(Studio.BotLibraryOutputItemsItem.self, from: Data(json.utf8))
        let item = try XCTUnwrap(BotLibraryItem(wire))
        XCTAssertEqual(item.botId, "bot_b")
    }

    // MARK: startConversation with botId: null (Plain thread) + fallback

    func testStartConversationSendsNullBotIdAndFallsBackOnOlderServer() async throws {
        let lock = NSLock()
        var capturedBotId: JSONValue?
        let modern = BBClient(baseURL: server)
        modern.transport = { _, path, body in
            let input = try XCTUnwrap(body.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) })
            lock.withLock { capturedBotId = input["botId"] }
            XCTAssertTrue(path.hasSuffix("/bot_conversation_start"))
            return (200, Data(#"{"ok":true,"result":{"threadId":"thr_plain_1","projectId":"proj_personal"}}"#.utf8))
        }

        let id = try await modern.startConversation(
            botId: nil, projectId: "proj_personal", text: "Hello",
            choice: ExecutionChoice(providerId: "codex", model: "gpt-5.2"), explicit: [.providerId, .model]
        )
        XCTAssertEqual(id, "thr_plain_1")
        XCTAssertEqual(lock.withLock { capturedBotId }, .null)

        // Older server rejects botId: null with 400 -> falls back to createThread
        var sawCreateThread = false
        let older = BBClient(baseURL: server)
        older.transport = { _, path, _ in
            if path.hasSuffix("/bot_conversation_start") {
                return (400, Data(#"{"ok":false,"error":{"message":"botId must be a string"}}"#.utf8))
            }
            if path == "/api/v1/threads" {
                lock.withLock { sawCreateThread = true }
                return (200, Data(#"{"id":"thr_fallback_1","projectId":"proj_personal","title":"Hello","status":"idle","createdAt":1,"updatedAt":1}"#.utf8))
            }
            return (404, Data())
        }

        let fallbackId = try await older.startConversation(
            botId: nil, projectId: "proj_personal", text: "Hello",
            choice: ExecutionChoice(providerId: "codex", model: "gpt-5.2"), explicit: [.providerId, .model]
        )
        XCTAssertEqual(fallbackId, "thr_fallback_1")
        XCTAssertTrue(lock.withLock { sawCreateThread })
    }

    // MARK: Router cross-bot navigation

    @MainActor
    func testRouterCrossBotOpenAndPerBotNewUpdateShownBotId() {
        let router = Router()
        router.shownBotId = "bot_a"
        router.open(item: .conversation("thr_b_main"), botId: "bot_b")
        XCTAssertEqual(router.shownBotId, "bot_b")
        XCTAssertEqual(router.conversation, "thr_b_main")
        XCTAssertEqual(router.path, [.conversation(id: "thr_b_main")])

        router.newConversation(botId: "bot_c")
        XCTAssertEqual(router.shownBotId, "bot_c")
        XCTAssertEqual(router.path.last, .newConversation(text: "", botId: "bot_c"))
    }

    // MARK: Review fixes coverage

    @MainActor
    func testBotCollapseStoreReloadUpdatesKeyAndIsolatesServers() throws {
        let suite = "UnifiedBotsTests.reload.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let serverA = URL(string: "https://server-a-\(UUID().uuidString.lowercased()).invalid")!
        let serverB = URL(string: "https://server-b-\(UUID().uuidString.lowercased()).invalid")!

        let store = BotCollapseStore(serverURL: serverA, defaults: defaults)
        store.setCollapsed("bot_a", true)
        XCTAssertTrue(store.isCollapsed("bot_a"))

        // Switch to server B: loads B's empty state and subsequent writes go to B, not A.
        store.reload(serverURL: serverB)
        XCTAssertFalse(store.isCollapsed("bot_a"))
        store.setCollapsed("bot_b", true)
        XCTAssertTrue(store.isCollapsed("bot_b"))

        // Reloading A still has only bot_a; reloading B still has only bot_b.
        XCTAssertEqual(BotCollapseStore(serverURL: serverA, defaults: defaults).collapsed, ["bot_a"])
        XCTAssertEqual(BotCollapseStore(serverURL: serverB, defaults: defaults).collapsed, ["bot_b"])
    }

    @MainActor
    func testSyncWatchedUnwatchesRemovedBots() throws {
        let spaces = try Self.makeSpaces()
        let store = BotSpacesStore(serverURL: server)
        store.seedForDemo(spaces, views: [:])
        store.syncWatched(bots: spaces.bots, collapsed: [])
        XCTAssertEqual(store.watched, ["bot_a", "bot_b", "bot_c"])

        // bot_c removed from server spaces
        let remaining = Array(spaces.bots.prefix(2))
        store.syncWatched(bots: remaining, collapsed: [])
        XCTAssertEqual(store.watched, ["bot_a", "bot_b"])
    }

    // MARK: Bot reordering (`bot_reorder`)

    func testReorderBotsRPCEncodingAndDecoding() async throws {
        let recorded = LockBox<(method: String, path: String, body: JSONValue?)?>(nil)
        let client = BBClient(baseURL: server)
        client.transport = { method, path, body in
            let decoded = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) }
            recorded.set((method, path, decoded))
            return (200, Data(#"{"ok":true,"result":{"ok":true}}"#.utf8))
        }

        try await client.reorderBots(["bot_c", "bot_a", "bot_b"])
        let call = try XCTUnwrap(recorded.get())
        XCTAssertEqual(call.method, "POST")
        XCTAssertTrue(call.path.hasSuffix("/rpc/bot_reorder"), "path: \(call.path)")
        XCTAssertEqual(call.body?["botIds"]?.arrayValue?.compactMap(\.stringValue), ["bot_c", "bot_a", "bot_b"])

        // ok: false throws
        client.transport = { _, _, _ in
            (200, Data(#"{"ok":true,"result":{"ok":false}}"#.utf8))
        }
        do {
            try await client.reorderBots(["bot_a", "bot_b"])
            XCTFail("Expected reorderBots to throw when ok is false")
        } catch {
            // Expected
        }

        // HTTP error throws
        client.transport = { _, _, _ in
            (500, Data(#"{"ok":false,"error":{"message":"db locked"}}"#.utf8))
        }
        do {
            try await client.reorderBots(["bot_a", "bot_b"])
            XCTFail("Expected reorderBots to throw on HTTP 500")
        } catch {
            // Expected
        }
    }

    func testBotReorderPureLogic() throws {
        let bots = try Self.makeSpaces().bots
        XCTAssertEqual(bots.map(\.id), ["bot_a", "bot_b", "bot_c"])

        // Move first to end
        let firstToEnd = BotReorder.moved(bots, fromOffsets: IndexSet(integer: 0), toOffset: 3)
        XCTAssertEqual(firstToEnd.map(\.id), ["bot_b", "bot_c", "bot_a"])

        // Move last to top
        let lastToTop = BotReorder.moved(bots, fromOffsets: IndexSet(integer: 2), toOffset: 0)
        XCTAssertEqual(lastToTop.map(\.id), ["bot_c", "bot_a", "bot_b"])

        // Move middle to top
        let middleToTop = BotReorder.moved(bots, fromOffsets: IndexSet(integer: 1), toOffset: 0)
        XCTAssertEqual(middleToTop.map(\.id), ["bot_b", "bot_a", "bot_c"])

        // Applying partial order with duplicates & unknown IDs preserves omitted bots in prior order
        let applied = BotReorder.applying(order: ["bot_c", "bot_unknown", "bot_c"], to: bots)
        XCTAssertEqual(applied.map(\.id), ["bot_c", "bot_a", "bot_b"])
    }

    @MainActor
    func testBotSpacesStoreReorderOptimisticSuccessAndRollbackOnFailure() async throws {
        let spaces = try Self.makeSpaces()
        let shouldFail = LockBox<Bool>(false)
        let savedOrder = LockBox<[String]>(["bot_a", "bot_b", "bot_c"])

        let client = BBClient(baseURL: server)
        client.transport = { _, path, body in
            let method = String(path.split(separator: "/").last ?? "")
            let input = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) } ?? .null
            switch method {
            case "bot_reorder":
                if shouldFail.get() {
                    return (500, Data(#"{"ok":false,"error":{"message":"reorder failed"}}"#.utf8))
                }
                let ids = input["botIds"]?.arrayValue?.compactMap(\.stringValue) ?? []
                savedOrder.set(ids)
                return (200, Data(#"{"ok":true,"result":{"ok":true}}"#.utf8))
            case "bot_spaces":
                let order = savedOrder.get()
                let items: [String: String] = [
                    "bot_a": #"{"id":"bot_a","name":"Ada","avatar":"A","primary":true,"mainThreadId":"thr_a_main","needsYou":false,"activity":{"turn":false,"workers":1}}"#,
                    "bot_b": #"{"id":"bot_b","name":"Bea","avatar":"B","primary":false,"mainThreadId":"thr_b_main","needsYou":true,"activity":{"turn":true,"workers":0}}"#,
                    "bot_c": #"{"id":"bot_c","name":"Cy","avatar":"C","primary":false,"mainThreadId":"thr_c_main","needsYou":false,"state":"paused","activity":{"turn":false,"workers":0}}"#,
                ]
                let json = #"{"bots":[\#(order.compactMap { items[$0] }.joined(separator: ","))],"currentBotId":"bot_a"}"#
                return (200, Data(#"{"ok":true,"result":\#(json)}"#.utf8))
            default:
                return (200, Data(#"{"ok":true,"result":{}}"#.utf8))
            }
        }

        let store = BotSpacesStore(serverURL: server, gate: EnergyGate(watchKeyboard: false))
        store.attach(client: client, realtime: nil)
        store.seedForDemo(spaces, views: [:])

        // Success path
        try await store.reorderBots(to: ["bot_c", "bot_a", "bot_b"])
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_c", "bot_a", "bot_b"])
        XCTAssertEqual(BotSpacesCache.loadSpaces(serverURL: server)?.bots.map(\.id), ["bot_c", "bot_a", "bot_b"])

        // Failure path rolls back state and cache
        shouldFail.set(true)
        do {
            try await store.reorderBots(to: ["bot_b", "bot_c", "bot_a"])
            XCTFail("Expected reorderBots to throw on server error")
        } catch {
            // Expected
        }
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_c", "bot_a", "bot_b"], "rolled back to previous order")
        XCTAssertEqual(BotSpacesCache.loadSpaces(serverURL: server)?.bots.map(\.id), ["bot_c", "bot_a", "bot_b"], "cache rolled back")
    }

    // MARK: Single-thread (Main only) Dot Bots

    func testSingleThreadBotDecodingAndFiltering() throws {
        let json = #"""
            {"bots":[
              {"id":"bot_dot","name":"Dot","avatar":"●","primary":true,"mainThreadId":"thr_dot_main","needsYou":false,"singleThread":true,"activity":{"turn":false,"workers":0}},
              {"id":"bot_juniper","name":"Juniper","avatar":"🌿","primary":false,"mainThreadId":"thr_j_main","needsYou":false,"singleThread":false,"activity":{"turn":false,"workers":0}},
              {"id":"bot_legacy","name":"Legacy","avatar":"🤖","primary":false,"mainThreadId":"thr_l_main","needsYou":false,"activity":{"turn":false,"workers":0}}
            ],"currentBotId":"bot_dot"}
            """#
        let spaces = BotSpaces(try JSONDecoder().decode(Studio.BotSpacesOutput.self, from: Data(json.utf8)))
        XCTAssertEqual(spaces.bots.count, 3)
        XCTAssertTrue(spaces.bots[0].isSingleThread)
        XCTAssertFalse(spaces.bots[1].isSingleThread)
        XCTAssertFalse(spaces.bots[2].isSingleThread)

        // Filtering excludes singleThread == true bots
        let pickable = BotSpaces.multiThreadBots(in: spaces.bots)
        XCTAssertEqual(pickable.map(\.id), ["bot_juniper", "bot_legacy"])

        // Initial Bot resolution falls back from a singleThread bot to first multi-thread bot
        XCTAssertEqual(BotSpaces.initialNewConversationBotId(requested: nil, shown: "bot_dot", bots: spaces.bots), "bot_juniper")
        XCTAssertEqual(BotSpaces.initialNewConversationBotId(requested: "bot_dot", shown: "bot_dot", bots: spaces.bots), "bot_juniper")
        XCTAssertEqual(BotSpaces.initialNewConversationBotId(requested: "bot_legacy", shown: "bot_dot", bots: spaces.bots), "bot_legacy")
        XCTAssertEqual(BotSpaces.initialNewConversationBotId(requested: "", shown: "bot_dot", bots: spaces.bots), "")

        // When ALL bots are single-thread, falls back to "" (Plain thread)
        let onlyDot = [spaces.bots[0]]
        XCTAssertTrue(BotSpaces.multiThreadBots(in: onlyDot).isEmpty)
        XCTAssertEqual(BotSpaces.initialNewConversationBotId(requested: nil, shown: "bot_dot", bots: onlyDot), "")
    }

    // MARK: Delete Bot (`bot_remove`)

    func testRemoveBotRPCEncodingAndDecoding() async throws {
        let recorded = LockBox<(method: String, path: String, body: JSONValue?)?>(nil)
        let client = BBClient(baseURL: server)
        client.transport = { method, path, body in
            let decoded = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) }
            recorded.set((method, path, decoded))
            return (200, Data(#"{"ok":true,"result":{"deleted":true,"botId":"bot_b","archivedThreads":3}}"#.utf8))
        }

        let result = try await client.removeBot(botId: "bot_b")
        XCTAssertEqual(result, BotRemoveResult(deleted: true, botId: "bot_b", archivedThreads: 3))
        let call = try XCTUnwrap(recorded.get())
        XCTAssertEqual(call.method, "POST")
        XCTAssertTrue(call.path.hasSuffix("/rpc/bot_remove"), "path: \(call.path)")
        XCTAssertEqual(call.body?["botId"]?.stringValue, "bot_b")

        // deleted: false throws
        client.transport = { _, _, _ in
            (200, Data(#"{"ok":true,"result":{"deleted":false,"botId":"bot_b","archivedThreads":0}}"#.utf8))
        }
        do {
            _ = try await client.removeBot(botId: "bot_b")
            XCTFail("Expected removeBot to throw when deleted is false")
        } catch {
            // Expected
        }

        // HTTP 400 error throws
        client.transport = { _, _, _ in
            (400, Data(#"{"ok":false,"error":{"message":"The primary Bot cannot be deleted."}}"#.utf8))
        }
        do {
            _ = try await client.removeBot(botId: "bot_a")
            XCTFail("Expected removeBot to throw on HTTP 400")
        } catch {
            // Expected
        }
    }

    @MainActor
    func testBotSpacesStoreRemoveBotGuardsPrimaryUpdatesStoreAndReconcilesRouter() async throws {
        let spaces = try Self.makeSpaces()
        let viewA = try Self.makeView("bot_a", threadId: "thr_a_main")
        let viewB = try Self.makeView("bot_b", threadId: "thr_b_main")
        let removedIds = LockBox<Set<String>>([])
        let shouldFail = LockBox<Bool>(false)
        let rpcCount = LockBox<Int>(0)

        let client = BBClient(baseURL: server)
        client.transport = { _, path, body in
            let method = String(path.split(separator: "/").last ?? "")
            let input = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) } ?? .null
            switch method {
            case "bot_remove":
                rpcCount.set(rpcCount.get() + 1)
                if shouldFail.get() {
                    return (500, Data(#"{"ok":false,"error":{"message":"remove failed"}}"#.utf8))
                }
                let botId = input["botId"]?.stringValue ?? ""
                var next = removedIds.get()
                next.insert(botId)
                removedIds.set(next)
                return (200, Data(#"{"ok":true,"result":{"deleted":true,"botId":"\#(botId)","archivedThreads":2}}"#.utf8))
            case "bot_spaces":
                let removed = removedIds.get()
                let items: [(String, String)] = [
                    ("bot_a", #"{"id":"bot_a","name":"Ada","avatar":"A","primary":true,"mainThreadId":"thr_a_main","needsYou":false,"activity":{"turn":false,"workers":1}}"#),
                    ("bot_b", #"{"id":"bot_b","name":"Bea","avatar":"B","primary":false,"mainThreadId":"thr_b_main","needsYou":true,"activity":{"turn":true,"workers":0}}"#),
                    ("bot_c", #"{"id":"bot_c","name":"Cy","avatar":"C","primary":false,"mainThreadId":"thr_c_main","needsYou":false,"state":"paused","activity":{"turn":false,"workers":0}}"#),
                ]
                let remaining = items.filter { !removed.contains($0.0) }.map(\.1).joined(separator: ",")
                let json = #"{"bots":[\#(remaining)],"currentBotId":"bot_a"}"#
                return (200, Data(#"{"ok":true,"result":\#(json)}"#.utf8))
            case "bot_threads_view":
                let botId = input["botId"]?.stringValue ?? "bot_a"
                let json = #"{"botId":"\#(botId)","conversations":[{"threadId":"thr_\#(botId)_main","title":"Main","isMain":true,"forkedFrom":null,"projectId":"proj_\#(botId)","updatedAt":1000,"latest":null,"running":false,"needsYou":null,"mirrored":false}],"workers":[]}"#
                return (200, Data(#"{"ok":true,"result":\#(json)}"#.utf8))
            default:
                return (200, Data(#"{"ok":true,"result":{}}"#.utf8))
            }
        }

        let store = BotSpacesStore(serverURL: server, gate: EnergyGate(watchKeyboard: false))
        store.attach(client: client, realtime: nil)
        store.seedForDemo(spaces, views: ["bot_a": viewA, "bot_b": viewB])
        store.watch("bot_b", fetch: false)
        BotSpacesCache.saveSpaces(spaces, serverURL: server)
        BotSpacesCache.saveView(viewB, botId: "bot_b", serverURL: server)

        // Primary Bot guard refuses locally without hitting the server
        do {
            _ = try await store.removeBot(botId: "bot_a")
            XCTFail("Expected primary Bot deletion to be refused")
        } catch {
            // Expected
        }
        XCTAssertEqual(rpcCount.get(), 0)
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_b", "bot_c"])

        // Server error leaves store untouched
        shouldFail.set(true)
        do {
            _ = try await store.removeBot(botId: "bot_b")
            XCTFail("Expected server error to propagate")
        } catch {
            // Expected
        }
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_b", "bot_c"])
        XCTAssertNotNil(store.view(for: "bot_b"))

        // Success removes Bot from store, views, watched, and cache
        shouldFail.set(false)
        let router = Router()
        router.shownBotId = "bot_b"
        router.openConversation("thr_b_main")

        let result = try await store.removeBot(botId: "bot_b")
        XCTAssertEqual(result, BotRemoveResult(deleted: true, botId: "bot_b", archivedThreads: 2))
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_c"])
        XCTAssertNil(store.view(for: "bot_b"))
        XCTAssertFalse(store.watched.contains("bot_b"))
        XCTAssertEqual(BotSpacesCache.loadSpaces(serverURL: server)?.bots.map(\.id), ["bot_a", "bot_c"])
        XCTAssertNil(BotSpacesCache.loadView("bot_b", serverURL: server))

        // Router reconciles back to primary Bot and clears stale route
        router.didRemoveBot("bot_b", store: store)
        XCTAssertEqual(router.shownBotId, "bot_a")
        XCTAssertNil(router.conversation)
        XCTAssertTrue(router.path.isEmpty)
    }

    // MARK: Archive / Restore Bot (`bot_archive`, `bot_unarchive`, `bot_list`)

    func testArchiveAndUnarchiveBotRPCEncodingAndDecoding() async throws {
        let recorded = LockBox<(method: String, path: String, body: JSONValue?)?>(nil)
        let client = BBClient(baseURL: server)

        // bot_archive
        client.transport = { method, path, body in
            let decoded = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) }
            recorded.set((method, path, decoded))
            return (200, Data(#"{"ok":true,"result":{"bot":{"id":"bot_b","name":"Bea","avatar":"B","primary":false,"state":"stopped","threadId":"thr_b_main","archivedAt":1700000000000},"run":null}}"#.utf8))
        }
        let archived = try await client.archiveBot(botId: "bot_b")
        XCTAssertEqual(archived?.id, "bot_b")
        XCTAssertEqual(archived?.state, .stopped)
        XCTAssertEqual(archived?.archivedAt, 1_700_000_000_000)
        XCTAssertEqual(archived?.isArchived, true)
        let archiveCall = try XCTUnwrap(recorded.get())
        XCTAssertEqual(archiveCall.method, "POST")
        XCTAssertTrue(archiveCall.path.hasSuffix("/rpc/bot_archive"), "path: \(archiveCall.path)")
        XCTAssertEqual(archiveCall.body?["botId"]?.stringValue, "bot_b")

        // bot_unarchive
        client.transport = { method, path, body in
            let decoded = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) }
            recorded.set((method, path, decoded))
            return (200, Data(#"{"ok":true,"result":{"bot":{"id":"bot_b","name":"Bea","avatar":"B","primary":false,"state":"stopped","threadId":"thr_b_main","archivedAt":null},"run":null}}"#.utf8))
        }
        let restored = try await client.unarchiveBot(botId: "bot_b")
        XCTAssertEqual(restored?.id, "bot_b")
        XCTAssertNil(restored?.archivedAt)
        XCTAssertEqual(restored?.isArchived, false)
        let unarchiveCall = try XCTUnwrap(recorded.get())
        XCTAssertEqual(unarchiveCall.method, "POST")
        XCTAssertTrue(unarchiveCall.path.hasSuffix("/rpc/bot_unarchive"), "path: \(unarchiveCall.path)")
        XCTAssertEqual(unarchiveCall.body?["botId"]?.stringValue, "bot_b")

        // bot_list with includeArchived: true decodes both archivedAt and legacy payloads missing archivedAt
        client.transport = { method, path, body in
            let decoded = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) }
            recorded.set((method, path, decoded))
            let json = #"""
                {"ok":true,"result":{"bots":[
                  {"id":"bot_a","name":"Ada","avatar":"A","primary":true,"state":"active","threadId":"thr_a_main"},
                  {"id":"bot_b","name":"Bea","avatar":"B","primary":false,"state":"stopped","threadId":"thr_b_main","archivedAt":1700000000000}
                ]}}
                """#
            return (200, Data(json.utf8))
        }
        let listed = try await client.listBots(includeArchived: true)
        XCTAssertEqual(listed.count, 2)
        XCTAssertNil(listed.first { $0.id == "bot_a" }?.archivedAt)
        XCTAssertEqual(listed.first { $0.id == "bot_b" }?.archivedAt, 1_700_000_000_000)
        let listCall = try XCTUnwrap(recorded.get())
        XCTAssertTrue(listCall.path.hasSuffix("/rpc/bot_list"), "path: \(listCall.path)")
        XCTAssertEqual(listCall.body?["includeArchived"], .bool(true))

        // HTTP 400 error on bot_archive throws
        client.transport = { _, _, _ in
            (400, Data(#"{"ok":false,"error":{"message":"The primary Bot cannot be archived."}}"#.utf8))
        }
        do {
            _ = try await client.archiveBot(botId: "bot_a")
            XCTFail("Expected archiveBot to throw on HTTP 400")
        } catch {
            // Expected
        }
    }

    @MainActor
    func testBotSpacesStoreArchiveAndUnarchiveGuardsPrimaryUpdatesStoreAndReconcilesRouter() async throws {
        let spaces = try Self.makeSpaces()
        let viewA = try Self.makeView("bot_a", threadId: "thr_a_main")
        let viewB = try Self.makeView("bot_b", threadId: "thr_b_main")
        let archivedIds = LockBox<[String: Double]>([:])
        let shouldFail = LockBox<Bool>(false)
        let archiveRpcCount = LockBox<Int>(0)

        let client = BBClient(baseURL: server)
        client.transport = { _, path, body in
            let method = String(path.split(separator: "/").last ?? "")
            let input = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) } ?? .null
            switch method {
            case "bot_archive":
                archiveRpcCount.set(archiveRpcCount.get() + 1)
                if shouldFail.get() {
                    return (500, Data(#"{"ok":false,"error":{"message":"archive failed"}}"#.utf8))
                }
                let botId = input["botId"]?.stringValue ?? ""
                var next = archivedIds.get()
                next[botId] = 1_700_000_000_000
                archivedIds.set(next)
                let json = #"{"bot":{"id":"\#(botId)","name":"Bea","avatar":"B","primary":false,"state":"stopped","threadId":"thr_b_main","archivedAt":1700000000000},"run":null}"#
                return (200, Data(#"{"ok":true,"result":\#(json)}"#.utf8))
            case "bot_unarchive":
                if shouldFail.get() {
                    return (500, Data(#"{"ok":false,"error":{"message":"unarchive failed"}}"#.utf8))
                }
                let botId = input["botId"]?.stringValue ?? ""
                var next = archivedIds.get()
                next.removeValue(forKey: botId)
                archivedIds.set(next)
                let json = #"{"bot":{"id":"\#(botId)","name":"Bea","avatar":"B","primary":false,"state":"stopped","threadId":"thr_b_main","archivedAt":null},"run":null}"#
                return (200, Data(#"{"ok":true,"result":\#(json)}"#.utf8))
            case "bot_list":
                let includeArchived = (input["includeArchived"] == .bool(true))
                let archived = archivedIds.get()
                let items: [(String, String, String, Bool)] = [
                    ("bot_a", "Ada", "A", true),
                    ("bot_b", "Bea", "B", false),
                    ("bot_c", "Cy", "C", false),
                ]
                let rows = items.compactMap { id, name, avatar, primary -> String? in
                    let ts = archived[id]
                    if ts != nil && !includeArchived { return nil }
                    let archivedField = ts.map { String(format: "%.0f", $0) } ?? "null"
                    let state = ts != nil ? "stopped" : "active"
                    return #"{"id":"\#(id)","name":"\#(name)","avatar":"\#(avatar)","primary":\#(primary),"state":"\#(state)","threadId":"thr_\#(id)_main","archivedAt":\#(archivedField)}"#
                }.joined(separator: ",")
                return (200, Data(#"{"ok":true,"result":{"bots":[\#(rows)]}}"#.utf8))
            case "bot_spaces":
                let archived = archivedIds.get()
                let items: [(String, String)] = [
                    ("bot_a", #"{"id":"bot_a","name":"Ada","avatar":"A","primary":true,"mainThreadId":"thr_a_main","needsYou":false,"activity":{"turn":false,"workers":1}}"#),
                    ("bot_b", #"{"id":"bot_b","name":"Bea","avatar":"B","primary":false,"mainThreadId":"thr_b_main","needsYou":true,"activity":{"turn":true,"workers":0}}"#),
                    ("bot_c", #"{"id":"bot_c","name":"Cy","avatar":"C","primary":false,"mainThreadId":"thr_c_main","needsYou":false,"state":"paused","activity":{"turn":false,"workers":0}}"#),
                ]
                let remaining = items.filter { archived[$0.0] == nil }.map(\.1).joined(separator: ",")
                let json = #"{"bots":[\#(remaining)],"currentBotId":"bot_a"}"#
                return (200, Data(#"{"ok":true,"result":\#(json)}"#.utf8))
            case "bot_threads_view":
                let botId = input["botId"]?.stringValue ?? "bot_a"
                let json = #"{"botId":"\#(botId)","conversations":[{"threadId":"thr_\#(botId)_main","title":"Main","isMain":true,"forkedFrom":null,"projectId":"proj_\#(botId)","updatedAt":1000,"latest":null,"running":false,"needsYou":null,"mirrored":false}],"workers":[]}"#
                return (200, Data(#"{"ok":true,"result":\#(json)}"#.utf8))
            default:
                return (200, Data(#"{"ok":true,"result":{}}"#.utf8))
            }
        }

        let store = BotSpacesStore(serverURL: server, gate: EnergyGate(watchKeyboard: false))
        store.attach(client: client, realtime: nil)
        store.seedForDemo(spaces, views: ["bot_a": viewA, "bot_b": viewB])
        store.watch("bot_b", fetch: false)
        BotSpacesCache.saveSpaces(spaces, serverURL: server)
        BotSpacesCache.saveView(viewB, botId: "bot_b", serverURL: server)

        // Primary Bot guard refuses locally without hitting the server
        do {
            _ = try await store.archiveBot(botId: "bot_a")
            XCTFail("Expected primary Bot archiving to be refused")
        } catch {
            // Expected
        }
        XCTAssertEqual(archiveRpcCount.get(), 0)
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_b", "bot_c"])
        XCTAssertTrue(store.archivedBots.isEmpty)

        // Server error leaves store untouched
        shouldFail.set(true)
        do {
            _ = try await store.archiveBot(botId: "bot_b")
            XCTFail("Expected server error to propagate")
        } catch {
            // Expected
        }
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_b", "bot_c"])
        XCTAssertNotNil(store.view(for: "bot_b"))
        XCTAssertTrue(store.archivedBots.isEmpty)

        // Archive succeeds: removes from active spaces/views/watched/cache and adds to archivedBots
        shouldFail.set(false)
        let router = Router()
        router.shownBotId = "bot_b"
        router.openConversation("thr_b_main")

        let archived = try await store.archiveBot(botId: "bot_b")
        XCTAssertEqual(archived?.id, "bot_b")
        XCTAssertEqual(archived?.isArchived, true)
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_c"])
        XCTAssertNil(store.view(for: "bot_b"))
        XCTAssertFalse(store.watched.contains("bot_b"))
        XCTAssertEqual(BotSpacesCache.loadSpaces(serverURL: server)?.bots.map(\.id), ["bot_a", "bot_c"])
        XCTAssertNil(BotSpacesCache.loadView("bot_b", serverURL: server))
        XCTAssertEqual(store.archivedBots.map(\.id), ["bot_b"])

        // Router reconciles back to primary Bot and clears stale route
        router.didArchiveBot("bot_b", store: store)
        XCTAssertEqual(router.shownBotId, "bot_a")
        XCTAssertNil(router.conversation)
        XCTAssertTrue(router.path.isEmpty)

        // Unarchive error leaves archivedBots intact
        shouldFail.set(true)
        do {
            _ = try await store.unarchiveBot(botId: "bot_b")
            XCTFail("Expected unarchive error to propagate")
        } catch {
            // Expected
        }
        XCTAssertEqual(store.archivedBots.map(\.id), ["bot_b"])

        // Unarchive succeeds: restores into active spaces and clears archivedBots
        shouldFail.set(false)
        let restored = try await store.unarchiveBot(botId: "bot_b")
        XCTAssertEqual(restored?.id, "bot_b")
        XCTAssertEqual(restored?.isArchived, false)
        XCTAssertTrue(store.archivedBots.isEmpty)
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_b", "bot_c"])
    }

    @MainActor
    func testRemoveAlreadyArchivedBotClearsArchivedBots() async throws {
        let spaces = try Self.makeSpaces()
        let archivedIds = LockBox<[String: Double]>(["bot_b": 1_700_000_000_000])
        let deletedIds = LockBox<Set<String>>([])

        let client = BBClient(baseURL: server)
        client.transport = { _, path, body in
            let method = String(path.split(separator: "/").last ?? "")
            let input = try body.map { try JSONDecoder().decode(JSONValue.self, from: $0) } ?? .null
            switch method {
            case "bot_list":
                let archived = archivedIds.get()
                let deleted = deletedIds.get()
                let items: [(String, String, String, Bool)] = [
                    ("bot_a", "Ada", "A", true),
                    ("bot_b", "Bea", "B", false),
                    ("bot_c", "Cy", "C", false),
                ]
                let rows = items.compactMap { id, name, avatar, primary -> String? in
                    guard !deleted.contains(id) else { return nil }
                    let ts = archived[id]
                    let archivedField = ts.map { String(format: "%.0f", $0) } ?? "null"
                    let state = ts != nil ? "stopped" : "active"
                    return #"{"id":"\#(id)","name":"\#(name)","avatar":"\#(avatar)","primary":\#(primary),"state":"\#(state)","threadId":"thr_\#(id)_main","archivedAt":\#(archivedField)}"#
                }.joined(separator: ",")
                return (200, Data(#"{"ok":true,"result":{"bots":[\#(rows)]}}"#.utf8))
            case "bot_remove":
                let botId = input["botId"]?.stringValue ?? ""
                var nextDeleted = deletedIds.get()
                nextDeleted.insert(botId)
                deletedIds.set(nextDeleted)
                var nextArchived = archivedIds.get()
                nextArchived.removeValue(forKey: botId)
                archivedIds.set(nextArchived)
                return (200, Data(#"{"ok":true,"result":{"deleted":true,"botId":"\#(botId)","archivedThreads":1}}"#.utf8))
            case "bot_spaces":
                let archived = archivedIds.get()
                let deleted = deletedIds.get()
                let items: [(String, String)] = [
                    ("bot_a", #"{"id":"bot_a","name":"Ada","avatar":"A","primary":true,"mainThreadId":"thr_a_main","needsYou":false,"activity":{"turn":false,"workers":1}}"#),
                    ("bot_b", #"{"id":"bot_b","name":"Bea","avatar":"B","primary":false,"mainThreadId":"thr_b_main","needsYou":true,"activity":{"turn":true,"workers":0}}"#),
                    ("bot_c", #"{"id":"bot_c","name":"Cy","avatar":"C","primary":false,"mainThreadId":"thr_c_main","needsYou":false,"state":"paused","activity":{"turn":false,"workers":0}}"#),
                ]
                let remaining = items.filter { archived[$0.0] == nil && !deleted.contains($0.0) }.map(\.1).joined(separator: ",")
                return (200, Data(#"{"ok":true,"result":{"bots":[\#(remaining)],"currentBotId":"bot_a"}}"#.utf8))
            default:
                return (200, Data(#"{"ok":true,"result":{}}"#.utf8))
            }
        }

        let store = BotSpacesStore(serverURL: server, gate: EnergyGate(watchKeyboard: false))
        store.attach(client: client, realtime: nil)
        store.seedForDemo(spaces, views: [:])

        await store.loadArchivedBots()
        XCTAssertEqual(store.archivedBots.map(\.id), ["bot_b"])

        let result = try await store.removeBot(botId: "bot_b")
        XCTAssertTrue(result.deleted)
        XCTAssertTrue(store.archivedBots.isEmpty)
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_c"])
    }

    // MARK: App badge, runner summary, and live indicators

    func testAppBadgeCountsUniqueNeedsInputAndUnreadThreads() throws {
        let unreadMain = ThreadEntry(
            id: "thr_main", projectId: "p1", status: "idle",
            lastReadAt: 100, latestAttentionAt: 200, createdAt: 1, updatedAt: 200
        )
        let pendingChild = ThreadEntry(
            id: "thr_worker", projectId: "p1", status: "idle", parentThreadId: "thr_main",
            createdAt: 1, updatedAt: 210, hasPendingInteraction: true
        )
        let unreadChild = ThreadEntry(
            id: "thr_worker_unread", projectId: "p1", status: "idle", parentThreadId: "thr_main",
            lastReadAt: 100, latestAttentionAt: 220, createdAt: 1, updatedAt: 220
        )
        let archivedUnread = ThreadEntry(
            id: "thr_old", projectId: "p1", status: "idle", archivedAt: 150,
            lastReadAt: 100, latestAttentionAt: 200, createdAt: 1, updatedAt: 200
        )
        let unreadStandalone = ThreadEntry(
            id: "thr_plain", projectId: "p1", status: "active",
            lastReadAt: nil, latestAttentionAt: 300, createdAt: 1, updatedAt: 300
        )

        // thr_main is BOTH unread and needsYou in views -> deduplicated to 1.
        // thr_worker has pending interaction -> +1 (even as child).
        // thr_worker_unread is an unread child without pending interaction -> not counted.
        // thr_old is archived -> not counted.
        // thr_plain is top-level unread -> +1.
        // Total unique = 3.
        let view = BotThreadsView(try JSONDecoder().decode(Studio.BotThreadsViewOutput.self, from: Data(#"""
        {
          "botId": "bot_a",
          "conversations": [
            {"threadId":"thr_main","title":"Main","isMain":true,"forkedFrom":null,"projectId":"p1","updatedAt":200,"latest":null,"running":false,"needsYou":{"reason":"Approve","at":100},"mirrored":false},
            {"threadId":"thr_other","title":"Other","isMain":false,"forkedFrom":null,"projectId":"p1","updatedAt":100,"latest":null,"running":false,"needsYou":null,"mirrored":false}
          ],
          "workers": []
        }
        """#.utf8)))

        let threads = [unreadMain, pendingChild, unreadChild, archivedUnread, unreadStandalone]
        let count = AppBadge.computeBadgeCount(threads: threads, views: ["bot_a": view], serverNeedsYou: 1)
        XCTAssertEqual(count, 3)

        // When server reports more needs-you than local loaded views/threads, server count wins.
        let serverHigher = AppBadge.computeBadgeCount(threads: threads, views: ["bot_a": view], serverNeedsYou: 5)
        XCTAssertEqual(serverHigher, 5)

        // Live states map skips archived threads and captures unread/running/needsInput/failed.
        let states = AppBadge.liveStates(from: threads)
        XCTAssertNil(states["thr_old"])
        XCTAssertEqual(states["thr_main"]?.unread, true)
        XCTAssertEqual(states["thr_worker"]?.needsInput, true)
        XCTAssertEqual(states["thr_plain"]?.running, true)
    }

    func testWorkerNestSummaryCountsRunnersAndLiveStatuses() throws {
        let view = BotThreadsView(try JSONDecoder().decode(Studio.BotThreadsViewOutput.self, from: Data(#"""
        {
          "botId": "bot_a",
          "conversations": [
            {"threadId":"thr_main","title":"Main","isMain":true,"forkedFrom":null,"projectId":"p1","updatedAt":200,"latest":null,"running":false,"needsYou":null,"mirrored":false}
          ],
          "workers": [
            {"threadId":"w1","title":"Comms · Runner","status":"done","updatedAt":100,"ownerConversationId":"thr_main","schedule":{"label":"daily 7 AM","nextRunAt":200}},
            {"threadId":"w2","title":"Home · Runner","status":"running","updatedAt":120,"ownerConversationId":"thr_main","schedule":{"label":"2x daily","nextRunAt":250}},
            {"threadId":"w3","title":"Needs input","status":"needs-you","updatedAt":130,"ownerConversationId":"thr_main"},
            {"threadId":"w4","title":"Broken","status":"failed","updatedAt":140,"ownerConversationId":"thr_main"}
          ]
        }
        """#.utf8)))
        let workers = view.workers
        let nests = BotWorkerNests.make(conversations: ["thr_main"], workers: workers)
        let nest = try XCTUnwrap(nests.nests["thr_main"])
        let summary = WorkerNestSummary.from(nest.nodes)

        XCTAssertEqual(summary.total, 4)
        XCTAssertEqual(summary.scheduled, 2)
        XCTAssertEqual(summary.running, 1)
        XCTAssertEqual(summary.needsYou, 1)
        XCTAssertEqual(summary.failed, 1)
        XCTAssertEqual(summary.label, "4 runners")

        // Unscheduled workers use "workers" noun.
        let adHoc = workers.filter { $0.schedule == nil }
        let adHocNest = try XCTUnwrap(BotWorkerNests.make(conversations: ["thr_main"], workers: adHoc).nests["thr_main"])
        XCTAssertEqual(WorkerNestSummary.from(adHocNest.nodes).label, "2 workers")
    }

    func testThreadIdleFadeMatchesDesktopTwelveHourRule() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let nowMs = now.timeIntervalSince1970 * 1000
        let stale = nowMs - (12 * 3_600_000 + 60_000)
        let fresh = nowMs - (11 * 3_600_000)

        XCTAssertTrue(ThreadIdleFade.isIdle(updatedAt: stale, needsYou: false, running: false, selected: false, now: now))
        XCTAssertFalse(ThreadIdleFade.isIdle(updatedAt: fresh, needsYou: false, running: false, selected: false, now: now))
        XCTAssertFalse(ThreadIdleFade.isIdle(updatedAt: stale, needsYou: true, running: false, selected: false, now: now))
        XCTAssertFalse(ThreadIdleFade.isIdle(updatedAt: stale, needsYou: false, running: true, selected: false, now: now))
        XCTAssertFalse(ThreadIdleFade.isIdle(updatedAt: stale, needsYou: false, running: false, selected: true, now: now))
        XCTAssertFalse(ThreadIdleFade.isIdle(updatedAt: stale, needsYou: false, running: false, selected: false, failed: true, now: now))
        XCTAssertFalse(ThreadIdleFade.isIdle(updatedAt: stale, needsYou: false, running: false, selected: false, unread: true, now: now))
        XCTAssertFalse(ThreadIdleFade.isIdle(updatedAt: 0, needsYou: false, running: false, selected: false, now: now))
    }

    func testHomeBotHeaderIndicatorsReflectsRunningNeedsYouAndUnread() throws {
        let view = BotThreadsView(try JSONDecoder().decode(Studio.BotThreadsViewOutput.self, from: Data(#"""
        {
          "botId": "bot_a",
          "conversations": [
            {"threadId":"thr_1","title":"Main","isMain":true,"forkedFrom":null,"projectId":"p1","updatedAt":200,"latest":null,"running":true,"needsYou":null,"mirrored":false},
            {"threadId":"thr_2","title":"Review","isMain":false,"forkedFrom":null,"projectId":"p1","updatedAt":190,"latest":null,"running":false,"needsYou":{"reason":"Check","at":100},"mirrored":false},
            {"threadId":"thr_3","title":"Updates","isMain":false,"forkedFrom":null,"projectId":"p1","updatedAt":180,"latest":null,"running":false,"needsYou":null,"mirrored":false}
          ],
          "workers": [
            {"threadId":"w_1","title":"Runner","status":"running","updatedAt":200,"ownerConversationId":"thr_1"}
          ]
        }
        """#.utf8)))
        let states: [String: ThreadLiveState] = [
            "thr_3": ThreadLiveState(unread: true, running: false, needsInput: false, failed: false),
        ]
        let indicators = HomeBotHeader.indicators(view, bot: nil, threadStates: states)
        XCTAssertEqual(indicators, BotHeaderIndicators(running: 2, needsYou: 1, unread: 1))
    }

    func testTimelineGroupsTurnRowsAndLabelsReasoningSteps() throws {
        let json = #"""
        [
          {"id":"u1","kind":"conversation","role":"user","text":"Check status"},
          {"id":"turn_1","kind":"turn","turnId":"t_1","status":"done","summaryCount":3,"sourceSeqStart":2,"sourceSeqEnd":8,"startedAt":1000,"completedAt":6000,"children":null},
          {"id":"turn_empty","kind":"turn","turnId":"t_empty","status":"done","summaryCount":0,"sourceSeqStart":9,"sourceSeqEnd":9,"children":null},
          {"id":"a1","kind":"conversation","role":"assistant","text":"All good."}
        ]
        """#
        let rows = try JSONDecoder().decode([TimelineRow].self, from: Data(json.utf8))
        let items = TimelineItem.group(rows, skipQuietThoughts: true)
        XCTAssertEqual(items.map(\.id), ["u1", "activity:turn_1", "a1"])
        if case .activity(let activityRows) = items[1] {
            XCTAssertEqual(activityRows.count, 1)
            XCTAssertEqual(activityRows[0].turnId, "t_1")
            XCTAssertEqual(activityRows[0].summaryCount, 3)
            XCTAssertEqual(activityRows[0].sourceSeqStart, 2)
            XCTAssertEqual(activityRows[0].sourceSeqEnd, 8)
        } else {
            XCTFail("Expected activity item for kind == turn")
        }

        let thought = TimelineRow(id: "r1", kind: "system", detail: "Checking files", systemKind: "operation", operationKind: "reasoning", status: "done")
        XCTAssertEqual(ActivityStep.label(for: thought), "Thought")
        let search = TimelineRow(id: "s1", kind: "work", workKind: "web-search", query: "swiftui disclosure", status: "done")
        XCTAssertEqual(ActivityStep.label(for: search), "Searched swiftui disclosure")
    }
}

private final class LockBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T

    init(_ value: T) { self.value = value }

    func get() -> T {
        lock.lock()
        defer { lock.unlock() }
        return value
    }

    func set(_ next: T) {
        lock.lock()
        value = next
        lock.unlock()
    }
}
