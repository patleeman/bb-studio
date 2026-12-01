import XCTest
@testable import BBStudio

/// Start terminal leaves no terminal without a tab, and a tab update that
/// didn't take says so. The unit tests' server is unreachable, so Studio
/// takes no change here.
@MainActor
final class WorkbenchTerminalStoreTests: XCTestCase {
    func testATerminalWhoseTabDidNotOpenIsClosedAgain() async {
        let store = WorkbenchStore()
        var closed: [String] = []
        store.terminals = WorkbenchTerminals(create: { _ in ("term_new", "zsh") }, close: { closed.append($0) })
        do {
            try await store.startTerminal(in: "thr_unit")
            XCTFail("the tab can't open without Studio")
        } catch {}
        XCTAssertEqual(closed, ["term_new"], "the started terminal is closed, not left running unreachable")
    }

    func testATerminalThatDidNotStartClosesNothing() async {
        let store = WorkbenchStore()
        var closed: [String] = []
        store.terminals = WorkbenchTerminals(create: { _ in throw BBError(status: 502, message: "Host is not connected") },
                                             close: { closed.append($0) })
        do {
            try await store.startTerminal(in: "thr_unit")
            XCTFail("the host is offline")
        } catch {
            XCTAssertEqual((error as? BBError)?.status, 502, "the host's answer, for TerminalStartError")
        }
        XCTAssertTrue(closed.isEmpty)
    }

    func testARetargetStudioDidNotTakeThrows() async {
        let store = WorkbenchStore()
        do {
            try await store.retarget("tab-1", to: "term_restarted", in: "thr_unit")
            XCTFail("Studio is unreachable")
        } catch {}
    }
}
