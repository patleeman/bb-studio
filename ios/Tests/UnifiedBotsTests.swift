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
}
