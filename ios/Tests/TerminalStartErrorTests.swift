import XCTest
@testable import BBStudio

/// Start terminal's failures say what is wrong: the host offline or slow, or no workspace yet.
final class TerminalStartErrorTests: XCTestCase {
    private let server = URL(string: "http://bb.test")!

    func testTheHostOfflineOrSlow() {
        XCTAssertEqual(TerminalStartError.describe(BBError(status: 502, message: "Host is not connected"), server: server),
                       "The conversation's machine isn't connected to BB.")
        XCTAssertEqual(TerminalStartError.describe(BBError(status: 504, message: "terminal_start_timeout"), server: server),
                       "The conversation's machine didn't answer in time.")
    }

    func testNoWorkspaceYet() {
        XCTAssertEqual(TerminalStartError.describe(BBError(status: 409, message: "Thread environment is unavailable"), server: server),
                       "This conversation has no workspace yet.")
    }

    func testAnyOtherAnswerIsTheServersOwn() {
        XCTAssertEqual(TerminalStartError.describe(BBError(status: 409, message: "Thread is archived"), server: server), "Thread is archived")
        XCTAssertEqual(TerminalStartError.describe(BBError(status: 0, message: "Studio didn't open the tab"), server: server),
                       "Studio didn't open the tab")
    }

    func testTheServerUnreachable() {
        XCTAssertEqual(TerminalStartError.describe(URLError(.cannotConnectToHost), server: server),
                       "Can't reach BB at bb.test. Is Tailscale connected?")
    }
}
