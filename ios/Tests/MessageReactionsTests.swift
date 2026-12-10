import XCTest
@testable import BBShared
@testable import BBStudio

@MainActor
final class MessageReactionsTests: XCTestCase {
    private actor RecordedCalls {
        var requests: [(path: String, body: JSONValue)] = []
        func append(_ path: String, _ body: Data?) {
            let decoded = body.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) } ?? .null
            requests.append((path, decoded))
        }
    }

    private func mockClient(
        handler: @escaping @Sendable (_ path: String, _ body: Data?) async -> (Int, Data)
    ) -> (BBClient, RecordedCalls) {
        let client = BBClient(baseURL: URL(string: "https://reactions.invalid")!)
        let calls = RecordedCalls()
        client.transport = { _, path, body in
            await calls.append(path, body)
            return await handler(path, body)
        }
        return (client, calls)
    }

    // MARK: - RPC Decoding & Request Encoding

    func testListReactionsDecodesGroupedBadges() async throws {
        let (client, calls) = mockClient { _, _ in
            let json = #"""
            {
              "ok": true,
              "result": {
                "reactions": {
                  "msg_1": [
                    { "emoji": "🐸", "count": 1, "actors": ["bot"], "userReacted": false },
                    { "emoji": "👍", "count": 2, "actors": ["bot", "user"], "userReacted": true }
                  ]
                }
              }
            }
            """#
            return (200, Data(json.utf8))
        }

        let map = try await client.messageReactions(threadId: "thr_1")
        XCTAssertEqual(map["msg_1"], [
            MessageReactionBadge(emoji: "🐸", count: 1, actors: ["bot"], userReacted: false),
            MessageReactionBadge(emoji: "👍", count: 2, actors: ["bot", "user"], userReacted: true),
        ])

        let requests = await calls.requests
        XCTAssertEqual(requests.map(\.path), ["/api/v1/plugins/studio/rpc/reactions.list"])
        XCTAssertEqual(requests.first?.body, ["threadId": "thr_1"])
    }

    func testToggleReactionEncodesRequestAndDecodesBadges() async throws {
        let (client, calls) = mockClient { _, _ in
            let json = #"""
            {
              "ok": true,
              "result": {
                "messageId": "msg_2",
                "added": true,
                "reactions": [
                  { "emoji": "🩷", "count": 1, "actors": ["user"], "userReacted": true }
                ]
              }
            }
            """#
            return (200, Data(json.utf8))
        }

        let badges = try await client.toggleMessageReaction(threadId: "thr_1", messageId: "msg_2", emoji: "🩷")
        XCTAssertEqual(badges, [
            MessageReactionBadge(emoji: "🩷", count: 1, actors: ["user"], userReacted: true),
        ])

        let requests = await calls.requests
        XCTAssertEqual(requests.map(\.path), ["/api/v1/plugins/studio/rpc/reactions.toggle"])
        XCTAssertEqual(requests.first?.body, [
            "threadId": "thr_1",
            "messageId": "msg_2",
            "emoji": "🩷",
        ])
    }

    // MARK: - Pure Optimistic Toggle

    func testOptimisticToggleAddIncrementAndRemove() {
        // Add a new emoji badge.
        let added = MessageReactions.applyOptimisticToggle(to: [], emoji: "👍")
        XCTAssertEqual(added, [
            MessageReactionBadge(emoji: "👍", count: 1, actors: ["user"], userReacted: true),
        ])

        // Increment an existing bot-only badge.
        let botOnly = [MessageReactionBadge(emoji: "🐸", count: 1, actors: ["bot"], userReacted: false)]
        let incremented = MessageReactions.applyOptimisticToggle(to: botOnly, emoji: "🐸")
        XCTAssertEqual(incremented, [
            MessageReactionBadge(emoji: "🐸", count: 2, actors: ["bot", "user"], userReacted: true),
        ])

        // Decrement back to bot-only when user toggles off.
        let decremented = MessageReactions.applyOptimisticToggle(to: incremented, emoji: "🐸")
        XCTAssertEqual(decremented, botOnly)

        // Remove badge entirely when user was the sole actor.
        let removed = MessageReactions.applyOptimisticToggle(to: added, emoji: "👍")
        XCTAssertEqual(removed, [])

        // Blank emoji is a no-op.
        XCTAssertEqual(MessageReactions.applyOptimisticToggle(to: added, emoji: "   "), added)
    }

    // MARK: - Store: Serialized Concurrent Toggles

    func testConcurrentTogglesSerializePerMessage() async {
        actor Gate {
            var order: [String] = []
            var inFlight = 0
            var maxInFlight = 0
            private var firstStarted: CheckedContinuation<Void, Never>?
            private var releaseFirst: CheckedContinuation<Void, Never>?

            func waitForFirstStart() async {
                if !order.isEmpty { return }
                await withCheckedContinuation { firstStarted = $0 }
            }

            func allowFirstToFinish() {
                releaseFirst?.resume()
                releaseFirst = nil
            }

            func runToggle(emoji: String) async -> [MessageReactionBadge] {
                inFlight += 1
                maxInFlight = max(maxInFlight, inFlight)
                order.append("start:\(emoji)")
                if emoji == "👍" {
                    firstStarted?.resume()
                    firstStarted = nil
                    await withCheckedContinuation { releaseFirst = $0 }
                }
                order.append("end:\(emoji)")
                inFlight -= 1
                if emoji == "👍" {
                    return [MessageReactionBadge(emoji: "👍", count: 1, actors: ["user"], userReacted: true)]
                }
                return [
                    MessageReactionBadge(emoji: "👍", count: 1, actors: ["user"], userReacted: true),
                    MessageReactionBadge(emoji: "🩷", count: 1, actors: ["user"], userReacted: true),
                ]
            }
        }

        let gate = Gate()
        let api = MessageReactionsStore.API(
            list: { _ in [:] },
            toggle: { _, _, emoji in await gate.runToggle(emoji: emoji) }
        )
        let store = MessageReactionsStore(threadId: "thr_1", api: api)

        let first = Task { await store.toggle(messageId: "msg_1", emoji: "👍") }
        await gate.waitForFirstStart()
        // Optimistic state is already visible before the first RPC completes.
        XCTAssertEqual(store.badges(for: "msg_1").map(\.emoji), ["👍"])

        let second = Task { await store.toggle(messageId: "msg_1", emoji: "🩷") }
        // Yield so the second toggle applies optimistically and queues behind the first.
        await Task.yield()
        XCTAssertEqual(store.badges(for: "msg_1").map(\.emoji), ["👍", "🩷"])

        await gate.allowFirstToFinish()
        let firstOK = await first.value
        let secondOK = await second.value
        XCTAssertTrue(firstOK)
        XCTAssertTrue(secondOK)

        let maxInFlight = await gate.maxInFlight
        let order = await gate.order
        XCTAssertEqual(maxInFlight, 1, "Toggles on the same message must run serially")
        XCTAssertEqual(order, ["start:👍", "end:👍", "start:🩷", "end:🩷"])
        XCTAssertEqual(store.badges(for: "msg_1"), [
            MessageReactionBadge(emoji: "👍", count: 1, actors: ["user"], userReacted: true),
            MessageReactionBadge(emoji: "🩷", count: 1, actors: ["user"], userReacted: true),
        ])
    }

    // MARK: - Store: Error Rollback & Refresh

    func testToggleErrorRollsBackAndRefreshesFromServer() async {
        actor Counter {
            var listCalls = 0
            func bumpList() -> Int {
                listCalls += 1
                return listCalls
            }
        }
        let counter = Counter()
        let initial = [MessageReactionBadge(emoji: "🐸", count: 1, actors: ["bot"], userReacted: false)]

        let api = MessageReactionsStore.API(
            list: { _ in
                _ = await counter.bumpList()
                return ["msg_1": initial]
            },
            toggle: { _, _, _ in
                throw BBError(status: 500, message: "server error")
            }
        )
        let store = MessageReactionsStore(threadId: "thr_1", api: api)
        await store.load()
        XCTAssertEqual(store.badges(for: "msg_1"), initial)

        let ok = await store.toggle(messageId: "msg_1", emoji: "👍")
        XCTAssertFalse(ok)
        XCTAssertEqual(store.badges(for: "msg_1"), initial)
        let listCalls = await counter.listCalls
        XCTAssertEqual(listCalls, 2, "Failed toggle must trigger a server refresh after rollback")
    }

    func testToggleErrorRollsBackEvenWhenRefreshFails() async {
        let api = MessageReactionsStore.API(
            list: { _ in throw BBError(status: 503, message: "offline") },
            toggle: { _, _, _ in throw BBError(status: 503, message: "offline") }
        )
        let store = MessageReactionsStore(threadId: "thr_1", api: api)

        let ok = await store.toggle(messageId: "msg_1", emoji: "✅")
        XCTAssertFalse(ok)
        XCTAssertEqual(store.badges(for: "msg_1"), [], "Optimistic badge must roll back even if refresh fails")
    }

    // MARK: - Store: Stale List vs Completed Toggle

    func testStaleListDoesNotOverwriteCompletedToggle() async {
        actor ListGate {
            private var started = false
            private var onStart: CheckedContinuation<Void, Never>?
            private var onRelease: CheckedContinuation<Void, Never>?

            func waitForStart() async {
                if started { return }
                await withCheckedContinuation { onStart = $0 }
            }

            func release() {
                onRelease?.resume()
                onRelease = nil
            }

            func runList() async -> [String: [MessageReactionBadge]] {
                started = true
                onStart?.resume()
                onStart = nil
                await withCheckedContinuation { onRelease = $0 }
                // Stale snapshot from before msg_1 was toggled, plus an unrelated msg_2 badge.
                return [
                    "msg_2": [MessageReactionBadge(emoji: "🐸", count: 1, actors: ["bot"], userReacted: false)],
                ]
            }
        }

        let gate = ListGate()
        let toggledBadge = MessageReactionBadge(emoji: "👍", count: 1, actors: ["user"], userReacted: true)
        let api = MessageReactionsStore.API(
            list: { _ in await gate.runList() },
            toggle: { _, _, _ in [toggledBadge] }
        )
        let store = MessageReactionsStore(threadId: "thr_1", api: api)

        let loadTask = Task { await store.load() }
        await gate.waitForStart()

        // Toggle msg_1 and let it complete BEFORE the slower list RPC finishes.
        let ok = await store.toggle(messageId: "msg_1", emoji: "👍")
        XCTAssertTrue(ok)
        XCTAssertEqual(store.badges(for: "msg_1"), [toggledBadge])

        // Release the stale list response.
        await gate.release()
        await loadTask.value

        // msg_1 keeps its completed toggle; msg_2 still receives the fetched badge.
        XCTAssertEqual(store.badges(for: "msg_1"), [toggledBadge])
        XCTAssertEqual(store.badges(for: "msg_2"), [
            MessageReactionBadge(emoji: "🐸", count: 1, actors: ["bot"], userReacted: false),
        ])
    }

    // MARK: - Realtime Matching & Coalesced Refresh

    func testRealtimeEventFilteringAndCoalescedRefresh() async {
        XCTAssertTrue(MessageReactionsStore.refreshes(
            .pluginSignal(pluginId: "studio", channel: "message-reactions", payload: ["threadId": "thr_1", "messageId": "msg_1"]),
            threadId: "thr_1"
        ))
        XCTAssertFalse(MessageReactionsStore.refreshes(
            .pluginSignal(pluginId: "studio", channel: "message-reactions", payload: ["threadId": "thr_other", "messageId": "msg_1"]),
            threadId: "thr_1"
        ))
        XCTAssertFalse(MessageReactionsStore.refreshes(
            .pluginSignal(pluginId: "studio", channel: "pages", payload: ["threadId": "thr_1"]),
            threadId: "thr_1"
        ))

        actor Counter {
            var listCalls = 0
            func bump() -> Int {
                listCalls += 1
                return listCalls
            }
        }
        let counter = Counter()
        let api = MessageReactionsStore.API(
            list: { _ in
                let n = await counter.bump()
                return [
                    "msg_1": [MessageReactionBadge(emoji: "🔥", count: n, actors: ["bot"], userReacted: false)],
                ]
            },
            toggle: { _, _, _ in [] }
        )
        let store = MessageReactionsStore(threadId: "thr_1", api: api, coalesceDelay: .milliseconds(20))
        await store.load()
        XCTAssertEqual(store.badges(for: "msg_1").first?.count, 1)

        // Three rapid signals for this thread coalesce into a single refresh.
        let signal = RealtimeEvent.pluginSignal(
            pluginId: "studio",
            channel: MessageReactions.channel,
            payload: ["threadId": "thr_1", "messageId": "msg_1"]
        )
        store.handleRealtime(signal)
        store.handleRealtime(signal)
        store.handleRealtime(signal)
        // Signal for another thread is ignored.
        store.handleRealtime(.pluginSignal(
            pluginId: "studio",
            channel: MessageReactions.channel,
            payload: ["threadId": "thr_2", "messageId": "msg_1"]
        ))

        try? await Task.sleep(for: .milliseconds(80))
        let listCalls = await counter.listCalls
        XCTAssertEqual(listCalls, 2)
        XCTAssertEqual(store.badges(for: "msg_1").first?.count, 2)
    }

    // MARK: - Bufo Shortcodes & Reaction Packs RPC

    func testParseBufoShortcode() {
        XCTAssertEqual(parseBufoShortcode(":bufo+1:"), "bufo+1")
        XCTAssertEqual(parseBufoShortcode("  :bufo-all-warm-and-fuzzy-inside:  "), "bufo-all-warm-and-fuzzy-inside")
        XCTAssertNil(parseBufoShortcode(""))
        XCTAssertNil(parseBufoShortcode("::"))
        XCTAssertNil(parseBufoShortcode(":bufo space:"))
        XCTAssertNil(parseBufoShortcode(":a:b:"))
        XCTAssertNil(parseBufoShortcode("bufo+1"))
        XCTAssertNil(parseBufoShortcode("🐸"))
        XCTAssertNil(parseBufoShortcode(":\(String(repeating: "a", count: 127)):"))
        XCTAssertEqual(parseBufoShortcode(":\(String(repeating: "a", count: 126)):"), String(repeating: "a", count: 126))
    }

    func testReactionPacksRPCDecodingAndImageURLResolution() async throws {
        let (client, calls) = mockClient { _, _ in
            let json = #"""
            {
              "ok": true,
              "result": {
                "defaultPack": "bufo",
                "packs": [
                  {
                    "id": "bufo",
                    "label": "Bufos",
                    "entries": [
                      {
                        "id": "bufo+1",
                        "shortcode": ":bufo+1:",
                        "imageUrl": "/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo%2B1",
                        "tags": ["core", "approve", "happy"]
                      }
                    ]
                  },
                  {
                    "id": "emoji",
                    "label": "Emojis"
                  }
                ]
              }
            }
            """#
            return (200, Data(json.utf8))
        }

        let response = try await client.reactionPacks()
        XCTAssertEqual(response.defaultPack, .bufo)
        XCTAssertEqual(response.packs.count, 2)
        XCTAssertEqual(response.packs.first?.entries, [
            BufoPackEntry(
                id: "bufo+1",
                shortcode: ":bufo+1:",
                imageUrl: "/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo%2B1",
                tags: ["core", "approve", "happy"]
            ),
        ])

        let requests = await calls.requests
        XCTAssertEqual(requests.map(\.path), ["/api/v1/plugins/studio/rpc/reaction_packs"])

        let resolved = client.reactionImageURL(for: "/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo%2B1")
        XCTAssertEqual(resolved?.absoluteString, "https://reactions.invalid/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo%2B1")
        let absolute = client.reactionImageURL(for: "https://cdn.example/bufo.png")
        XCTAssertEqual(absolute?.absoluteString, "https://cdn.example/bufo.png")
        let httpAbsolute = client.reactionImageURL(for: "http://cdn.example/bufo.png")
        XCTAssertEqual(httpAbsolute?.absoluteString, "http://cdn.example/bufo.png")

        // Reject scheme-relative and non-HTTP(S) schemes.
        XCTAssertNil(client.reactionImageURL(for: "//evil.example/bufo.png"))
        XCTAssertNil(client.reactionImageURL(for: "file:///etc/passwd"))
        XCTAssertNil(client.reactionImageURL(for: "data:image/png;base64,AA=="))
        XCTAssertNil(client.reactionImageURL(for: "javascript:alert(1)"))
        XCTAssertNil(client.reactionImageURL(for: "   "))
    }

    func testListAndToggleBufoReactionsViaNewClientMethods() async throws {
        let (client, calls) = mockClient { path, _ in
            if path.hasSuffix("reactions.list") {
                let json = #"""
                {
                  "ok": true,
                  "result": {
                    "reactions": {
                      "msg_1": [
                        { "emoji": ":bufo+1:", "count": 1, "actors": ["user"], "userReacted": true }
                      ]
                    }
                  }
                }
                """#
                return (200, Data(json.utf8))
            }
            let json = #"""
            {
              "ok": true,
              "result": {
                "messageId": "msg_1",
                "added": true,
                "reactions": [
                  { "emoji": ":bufo-approve:", "count": 1, "actors": ["user"], "userReacted": true }
                ]
              }
            }
            """#
            return (200, Data(json.utf8))
        }

        let listed = try await client.listReactions(threadId: "thr_bufo")
        XCTAssertEqual(listed["msg_1"]?.first?.emoji, ":bufo+1:")

        let toggled = try await client.toggleReaction(threadId: "thr_bufo", messageId: "msg_1", emoji: ":bufo-approve:")
        XCTAssertEqual(toggled.messageId, "msg_1")
        XCTAssertEqual(toggled.added, true)
        XCTAssertEqual(toggled.reactions.first?.emoji, ":bufo-approve:")

        let requests = await calls.requests
        XCTAssertEqual(requests.map(\.path), [
            "/api/v1/plugins/studio/rpc/reactions.list",
            "/api/v1/plugins/studio/rpc/reactions.toggle",
        ])
    }

    // MARK: - Unknown RPC Graceful Fallback

    func testUnknownRPCFallbackOnListAndToggle() async {
        actor Counter {
            var listCalls = 0
            func bump() -> Int {
                listCalls += 1
                return listCalls
            }
        }
        let counter = Counter()
        let api = MessageReactionsStore.API(
            list: { _ in
                _ = await counter.bump()
                throw BBError(status: 404, message: "unknown_method")
            },
            toggle: { _, _, _ in
                throw BBError(status: 404, message: "unknown_method")
            }
        )
        let store = MessageReactionsStore(threadId: "thr_legacy", api: api)
        await store.load()
        XCTAssertTrue(store.unsupported)
        XCTAssertEqual(store.reactionsByMessage, [:])

        // Subsequent non-forced load and realtime signals are ignored silently.
        await store.load()
        store.handleRealtime(.pluginSignal(
            pluginId: "studio",
            channel: MessageReactions.channel,
            payload: ["threadId": "thr_legacy", "messageId": "msg_1"]
        ))
        let calls = await counter.listCalls
        XCTAssertEqual(calls, 1)

        // Toggle on unsupported server returns false and keeps badges empty.
        let ok = await store.toggle(messageId: "msg_1", emoji: "👍")
        XCTAssertFalse(ok)
        XCTAssertEqual(store.badges(for: "msg_1"), [])
    }

    // MARK: - ReactionPacksStore Caching, Recents & Fallback

    func testReactionPacksStoreCachingRecentsAndQuickRows() async {
        let suiteName = "MessageReactionsTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        actor Counter {
            var calls = 0
            func bump() -> Int {
                calls += 1
                return calls
            }
        }
        let counter = Counter()
        let entries = [
            BufoPackEntry(id: "bufo+1", shortcode: ":bufo+1:", imageUrl: "/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo%2B1", tags: ["core", "approve"]),
            BufoPackEntry(id: "bufo-approve", shortcode: ":bufo-approve:", imageUrl: "/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo-approve", tags: ["core", "approve"]),
            BufoPackEntry(id: "bufo-party", shortcode: ":bufo-party:", imageUrl: "/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo-party", tags: ["happy"]),
        ]
        let store = ReactionPacksStore(
            api: .init(fetch: {
                _ = await counter.bump()
                return ReactionPacksResponse(
                    defaultPack: .bufo,
                    packs: [
                        ReactionPack(id: .bufo, label: "Bufos", entries: entries),
                        ReactionPack(id: .emoji, label: "Emojis"),
                    ]
                )
            }),
            defaults: defaults
        )

        let client = BBClient(baseURL: URL(string: "https://reactions.invalid")!)
        // Before loading, fallback URL still resolves for known shortcodes.
        XCTAssertEqual(
            store.imageURL(forShortcode: ":bufo+1:", client: client)?.absoluteString,
            "https://reactions.invalid/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo%2B1"
        )

        await store.load()
        await store.load()
        let fetchCount = await counter.calls
        XCTAssertEqual(fetchCount, 1, "ReactionPacksStore must cache loaded packs")
        XCTAssertTrue(store.loaded)
        XCTAssertFalse(store.unsupported)
        XCTAssertEqual(store.defaultPack, .bufo)
        XCTAssertEqual(store.entry(forShortcode: ":bufo-party:")?.id, "bufo-party")

        // Record recents separately for Bufos and Emojis.
        store.recordRecent(":bufo-party:")
        store.recordRecent("🚀")
        XCTAssertEqual(store.recentBufos, [":bufo-party:"])
        XCTAssertEqual(store.recentEmojis, ["🚀"])
        XCTAssertEqual(store.quickBufoEntries().map(\.id), ["bufo+1", "bufo-approve", "bufo-party"])
        XCTAssertTrue(store.quickEmojis().contains("🚀"))

        // Recents persist in UserDefaults.
        let reloaded = ReactionPacksStore(defaults: defaults)
        XCTAssertEqual(reloaded.recentBufos, [":bufo-party:"])
        XCTAssertEqual(reloaded.recentEmojis, ["🚀"])
    }

    func testReactionPacksStoreUnknownRPCFallback() async {
        let suiteName = "MessageReactionsTests.Unknown.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = ReactionPacksStore(
            api: .init(fetch: { throw BBError(status: 404, message: "unknown_method") }),
            defaults: defaults
        )
        await store.load()
        XCTAssertTrue(store.loaded)
        XCTAssertTrue(store.unsupported)
        XCTAssertEqual(store.defaultPack, .emoji)
        XCTAssertEqual(store.bufoEntries, [])
    }
}
