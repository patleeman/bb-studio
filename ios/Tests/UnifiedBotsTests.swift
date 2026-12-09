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

    // MARK: FeedStore All-Bots scope & Clear/Restore Handled

    @MainActor
    func testFeedStoreUsesAllBotsWildcardForLoadClearAndRestore() async throws {
        let lock = NSLock()
        var recorded: [(method: String, botId: String?)] = []
        let client = BBClient(baseURL: server)
        client.transport = { _, path, body in
            let method = String(path.split(separator: "/").last ?? "")
            let input = body.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }
            let botId = input?["botId"]?.stringValue
            lock.withLock { recorded.append((method, botId)) }
            let result: JSONValue
            switch method {
            case Studio.Method.feed_home:
                result = [
                    "botId": "*", "now": 1,
                    "day": ["start": 0, "end": 10, "tomorrowEnd": 20, "timeZone": "UTC"],
                    "next": [], "later": [], "tomorrow": 0, "inbox": [],
                    "handled": [["id": "h1", "text": "Archived 1", "who": "Comms", "at": 2, "undo": true]],
                    "held": [], "filters": [],
                ]
            case Studio.Method.feed_handled_clear:
                result = ["ids": ["h1"]]
            case Studio.Method.feed_handled_restore:
                result = ["restored": 1]
            default:
                result = ["ok": true]
            }
            return (200, try JSONEncoder().encode(["ok": true, "result": result] as JSONValue))
        }

        let store = FeedStore(botId: BotScope.all, client: client)
        await store.load()
        XCTAssertTrue(store.loaded)
        XCTAssertEqual(store.handled.count, 1)

        await store.clearHandled()
        let toast = try XCTUnwrap(store.toast)
        XCTAssertEqual(toast.message, "Cleared 1 handled")
        await store.undo(toast)

        let calls = lock.withLock { recorded }
        XCTAssertEqual(calls.map(\.method), [
            Studio.Method.feed_home,
            Studio.Method.feed_handled_clear,
            Studio.Method.feed_home,
            Studio.Method.feed_handled_restore,
            Studio.Method.feed_home,
        ])
        XCTAssertTrue(calls.allSatisfy { $0.botId == "*" })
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

    func testHomeFeedSectionReconcilesStaleFilters() {
        XCTAssertNil(HomeFeedSection.reconcileFilter(current: nil, available: ["email"]))
        XCTAssertEqual(HomeFeedSection.reconcileFilter(current: "email", available: ["email", "calendar"]), "email")
        XCTAssertNil(HomeFeedSection.reconcileFilter(current: "home_ops", available: ["email", "calendar"]),
                     "stale filter dropped when switching to a bot without it")
        XCTAssertNil(HomeFeedSection.reconcileFilter(current: "email", available: []))
    }

    func testNewThreadBotPickerInstantReadOnlySafety() throws {
        let instantJSON = #"{"id":"instant","name":"Instant","icon":"ϟ","description":"","model":{"kind":"auto","fast":"","strong":""},"webSearch":true,"changes":"off","bot":"none","workspace":"none","inSidebar":false,"handOffTo":"work"}"#
        let workJSON = #"{"id":"work","name":"Work","icon":"✳","description":"","model":{"kind":"bot"},"webSearch":true,"changes":"default","bot":"primary","workspace":"bot","inSidebar":true,"handOffTo":null}"#
        let instant = try JSONDecoder().decode(AskProfile.self, from: Data(instantJSON.utf8))
        let work = try JSONDecoder().decode(AskProfile.self, from: Data(workJSON.utf8))

        XCTAssertEqual(NewThreadView.botChipTitle(instant: true, botName: "Ada"), "No bot")
        XCTAssertEqual(NewThreadView.botChipTitle(instant: false, botName: "Ada"), "Ada")
        XCTAssertEqual(NewThreadView.botChipTitle(instant: false, botName: nil), "Plain thread")

        // Picking Plain thread ("") from Instant switches to Work
        let plainFromInstant = NewThreadView.resolveBotPick(next: "", currentBotId: "bot_a", instant: true, profiles: [instant, work])
        XCTAssertTrue(plainFromInstant.allowed)
        XCTAssertEqual(plainFromInstant.botId, "")
        XCTAssertEqual(plainFromInstant.switchToProfileId, "work")

        // Re-picking the already-held bot ("bot_a") from Instant still exits Instant into Work
        let sameBotFromInstant = NewThreadView.resolveBotPick(next: "bot_a", currentBotId: "bot_a", instant: true, profiles: [instant, work])
        XCTAssertTrue(sameBotFromInstant.allowed)
        XCTAssertEqual(sameBotFromInstant.botId, "bot_a")
        XCTAssertEqual(sameBotFromInstant.switchToProfileId, "work")

        // If only read-only profiles exist, stay strictly read-only
        let readOnlyOnly = NewThreadView.resolveBotPick(next: "bot_a", currentBotId: "", instant: true, profiles: [instant])
        XCTAssertFalse(readOnlyOnly.allowed)
        XCTAssertNil(readOnlyOnly.switchToProfileId)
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
        router.feedScope = "bot_b"
        router.openConversation("thr_b_main")

        let result = try await store.removeBot(botId: "bot_b")
        XCTAssertEqual(result, BotRemoveResult(deleted: true, botId: "bot_b", archivedThreads: 2))
        XCTAssertEqual(store.spaces?.bots.map(\.id), ["bot_a", "bot_c"])
        XCTAssertNil(store.view(for: "bot_b"))
        XCTAssertFalse(store.watched.contains("bot_b"))
        XCTAssertEqual(BotSpacesCache.loadSpaces(serverURL: server)?.bots.map(\.id), ["bot_a", "bot_c"])
        XCTAssertNil(BotSpacesCache.loadView("bot_b", serverURL: server))

        // Router reconciles back to primary Bot and clears stale route/scope
        router.didRemoveBot("bot_b", store: store)
        XCTAssertEqual(router.shownBotId, "bot_a")
        XCTAssertNil(router.conversation)
        XCTAssertTrue(router.path.isEmpty)
        XCTAssertNil(router.feedScope)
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
        XCTAssertEqual(listCall.body?["includeArchived"]?.boolValue, true)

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
                let includeArchived = input["includeArchived"]?.boolValue ?? false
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
        router.feedScope = "bot_b"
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

        // Router reconciles back to primary Bot and clears stale route/scope
        router.didArchiveBot("bot_b", store: store)
        XCTAssertEqual(router.shownBotId, "bot_a")
        XCTAssertNil(router.conversation)
        XCTAssertTrue(router.path.isEmpty)
        XCTAssertNil(router.feedScope)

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
