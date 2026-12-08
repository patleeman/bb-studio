import XCTest
@testable import BBShared
@testable import BBStudio

/// Opening a thread whose newest segment page contains only folded silent
/// turns (such as overnight `[PASS]` heartbeats) should automatically load
/// earlier pages up to `ThreadModel.maxInitialOlderPages` until a real
/// conversation message is visible.
final class InitialOlderAutoLoadTests: XCTestCase {
    private let server = URL(string: "https://initial-older-autoload.invalid")!

    private final class CallCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        func next() -> Int { lock.lock(); defer { lock.unlock() }; count += 1; return count }
        var value: Int { lock.lock(); defer { lock.unlock() }; return count }
    }

    private static func threadJSON(_ id: String) -> Data {
        Data(#"""
            {"id":"\#(id)","projectId":"proj_1","title":"Assistant","status":"idle","createdAt":500,"updatedAt":1000}
            """#.utf8)
    }

    private static func passPageJSON(prefix: String, anchorSeq: Int?, hasOlder: Bool) -> Data {
        let older: String
        if hasOlder, let anchorSeq {
            older = #","olderCursor":{"anchorSeq":\#(anchorSeq),"anchorId":"\#(prefix)_u"}"#
        } else {
            older = ""
        }
        return Data(#"""
            {"rows":[
                {"id":"\#(prefix)_u","kind":"conversation","role":"user","text":"[bb automation due:aut_hb] Check-in \"Heartbeat\": check inbox"},
                {"id":"\#(prefix)_w","kind":"work","role":"assistant","text":"checked"},
                {"id":"\#(prefix)_a","kind":"conversation","role":"assistant","text":"[PASS]"}
            ],"maxSeq":100,"timelinePage":{"hasOlderRows":\#(hasOlder)\#(older)}}
            """#.utf8)
    }

    private static func realPageJSON(prefix: String, anchorSeq: Int?, hasOlder: Bool) -> Data {
        let older: String
        if hasOlder, let anchorSeq {
            older = #","olderCursor":{"anchorSeq":\#(anchorSeq),"anchorId":"\#(prefix)_u"}"#
        } else {
            older = ""
        }
        return Data(#"""
            {"rows":[
                {"id":"\#(prefix)_u","kind":"conversation","role":"user","text":"Hey, did the build finish?"},
                {"id":"\#(prefix)_a","kind":"conversation","role":"assistant","text":"Yes, all checks passed."}
            ],"maxSeq":100,"timelinePage":{"hasOlderRows":\#(hasOlder)\#(older)}}
            """#.utf8)
    }

    /// Initial page + one older page are only folded `[PASS]` heartbeats;
    /// the second older page has a real conversation exchange. Auto-load
    /// stops as soon as the real message arrives and does not fetch page 3.
    @MainActor
    func testInitialLoadWithOnlyFoldedPassTurnsAutoFetchesUntilVisibleMessage() async {
        let tid = "thr_auto_auto_\(UUID().uuidString)"
        let client = BBClient(baseURL: server)
        let timelineCalls = CallCounter()
        client.transport = { _, path, _ in
            if path == "/api/v1/threads/\(tid)" { return (200, Self.threadJSON(tid)) }
            if path.hasPrefix("/api/v1/threads/\(tid)/timeline") {
                switch timelineCalls.next() {
                case 1: return (200, Self.passPageJSON(prefix: "p3", anchorSeq: 30, hasOlder: true))
                case 2: return (200, Self.passPageJSON(prefix: "p2", anchorSeq: 20, hasOlder: true))
                case 3: return (200, Self.realPageJSON(prefix: "p1", anchorSeq: 10, hasOlder: true))
                default: return (200, Self.realPageJSON(prefix: "p0", anchorSeq: nil, hasOlder: false))
                }
            }
            return (200, Data(#"{"rows":[]}"#.utf8))
        }

        let model = ThreadModel(threadId: tid, client: client)
        await model.load()

        XCTAssertEqual(timelineCalls.value, 3, "should fetch initial page + 2 older pages until a real message arrives")
        XCTAssertTrue(model.hasOlder, "older pages beyond the real message remain unloaded")
        XCTAssertFalse(model.loadingOlder)
        XCTAssertNil(model.error)
        XCTAssertEqual(model.rows.first?.id, "p1_u")
        XCTAssertEqual(model.rows.last?.id, "p3_a")
        XCTAssertTrue(ThreadModel.hasVisibleConversationMessage(in: model.rows))
    }

    /// When every older page is `[PASS]`, auto-load stops after
    /// `ThreadModel.maxInitialOlderPages` and leaves `hasOlder == true`
    /// so the user sees the "Load earlier messages" control.
    @MainActor
    func testInitialLoadCapsAutoFetchAtMaxInitialOlderPages() async {
        let tid = "thr_auto_cap_\(UUID().uuidString)"
        let client = BBClient(baseURL: server)
        let timelineCalls = CallCounter()
        client.transport = { _, path, _ in
            if path == "/api/v1/threads/\(tid)" { return (200, Self.threadJSON(tid)) }
            if path.hasPrefix("/api/v1/threads/\(tid)/timeline") {
                let n = timelineCalls.next()
                return (200, Self.passPageJSON(prefix: "p\(100 - n)", anchorSeq: 100 - n * 10, hasOlder: true))
            }
            return (200, Data(#"{"rows":[]}"#.utf8))
        }

        let model = ThreadModel(threadId: tid, client: client)
        await model.load()

        XCTAssertEqual(timelineCalls.value, 1 + ThreadModel.maxInitialOlderPages,
                       "should fetch initial page plus at most maxInitialOlderPages older pages")
        XCTAssertTrue(model.hasOlder, "hasOlder stays true so the manual load button remains available")
        XCTAssertFalse(model.loadingOlder)
        XCTAssertNil(model.error)
        XCTAssertFalse(ThreadModel.hasVisibleConversationMessage(in: model.rows))
    }

    /// When the initial page already contains a real visible message,
    /// no extra `loadOlder()` calls are made even when `hasOlder == true`.
    @MainActor
    func testInitialLoadWithVisibleMessageDoesNotFetchOlderPages() async {
        let tid = "thr_auto_vis_\(UUID().uuidString)"
        let client = BBClient(baseURL: server)
        let timelineCalls = CallCounter()
        client.transport = { _, path, _ in
            if path == "/api/v1/threads/\(tid)" { return (200, Self.threadJSON(tid)) }
            if path.hasPrefix("/api/v1/threads/\(tid)/timeline") {
                _ = timelineCalls.next()
                return (200, Self.realPageJSON(prefix: "p1", anchorSeq: 10, hasOlder: true))
            }
            return (200, Data(#"{"rows":[]}"#.utf8))
        }

        let model = ThreadModel(threadId: tid, client: client)
        await model.load()

        XCTAssertEqual(timelineCalls.value, 1, "should not fetch older pages when initial page has a visible message")
        XCTAssertTrue(model.hasOlder)
        XCTAssertFalse(model.loadingOlder)
    }

    /// Cancelling the load task mid-auto-fetch stops cleanly without
    /// surfacing a cancellation error or fetching further pages.
    @MainActor
    func testInitialLoadCancellationStopsAutoFetchCleanly() async {
        let tid = "thr_auto_cancel_\(UUID().uuidString)"
        let client = BBClient(baseURL: server)
        let timelineCalls = CallCounter()
        client.transport = { _, path, _ in
            if path == "/api/v1/threads/\(tid)" { return (200, Self.threadJSON(tid)) }
            if path.hasPrefix("/api/v1/threads/\(tid)/timeline") {
                let n = timelineCalls.next()
                if n >= 2 { try await Task.sleep(for: .milliseconds(400)) }
                return (200, Self.passPageJSON(prefix: "p\(10 - n)", anchorSeq: 100 - n * 10, hasOlder: true))
            }
            return (200, Data(#"{"rows":[]}"#.utf8))
        }

        let model = ThreadModel(threadId: tid, client: client)
        let loadTask = Task { await model.load() }
        try? await Task.sleep(for: .milliseconds(120))
        loadTask.cancel()
        await loadTask.value

        XCTAssertLessThanOrEqual(timelineCalls.value, 2, "cancellation should stop further auto-fetch iterations")
        XCTAssertNil(model.error, "cancellation should not surface an error")
        XCTAssertFalse(model.loadingOlder)
    }

    /// The leading `.older` row carries `loading` state while keeping its
    /// stable row id so the cell reconfigures in place.
    func testOlderRowCarriesLoadingStateWithStableId() {
        let idle = ThreadTranscriptRow.thread(
            items: [], hasOlder: true, loadingOlder: false, unread: nil, match: nil,
            editableId: nil, pending: [], interactions: [], working: false, thinking: nil)
        let loading = ThreadTranscriptRow.thread(
            items: [], hasOlder: true, loadingOlder: true, unread: nil, match: nil,
            editableId: nil, pending: [], interactions: [], working: false, thinking: nil)
        let none = ThreadTranscriptRow.thread(
            items: [], hasOlder: false, loadingOlder: false, unread: nil, match: nil,
            editableId: nil, pending: [], interactions: [], working: false, thinking: nil)

        XCTAssertEqual(idle.first, .older(loading: false))
        XCTAssertEqual(loading.first, .older(loading: true))
        XCTAssertEqual(idle.first?.id, loading.first?.id)
        XCTAssertNotEqual(idle.first, loading.first)
        XCTAssertTrue(none.isEmpty)
    }

    /// Newer bb servers omit `hasOlderRows` and signal older pages solely via
    /// a non-nil `olderCursor`.
    func testPageInfoHasOlderFallsBackToOlderCursor() {
        let cursor = TimelineCursor(anchorSeq: 42, anchorId: "timeline-v3:abc")
        XCTAssertTrue(TimelinePage.PageInfo(hasOlderRows: nil, olderCursor: cursor).hasOlder)
        XCTAssertFalse(TimelinePage.PageInfo(hasOlderRows: nil, olderCursor: nil).hasOlder)
        XCTAssertTrue(TimelinePage.PageInfo(hasOlderRows: true, olderCursor: nil).hasOlder)
        XCTAssertFalse(TimelinePage.PageInfo(hasOlderRows: false, olderCursor: cursor).hasOlder)
    }
}
