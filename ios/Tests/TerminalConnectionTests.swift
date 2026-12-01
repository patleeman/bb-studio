import XCTest
@testable import BBStudio

/// A terminal's socket runs only while its tab shows and the app is active,
/// and a terminal the server doesn't have is never asked for again.
@MainActor
final class TerminalConnectionTests: XCTestCase {
    /// A socket the test drives: what it was opened with, and what it answers.
    private final class FakeSocket: TerminalSocket, @unchecked Sendable {
        let url: URL
        var closeCode: URLSessionWebSocketTask.CloseCode = .invalid
        private(set) var cancelled = false
        private var pending: (@Sendable (Result<URLSessionWebSocketTask.Message, any Error>) -> Void)?

        init(url: URL) { self.url = url }
        func resume() {}
        func receive(completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, any Error>) -> Void) {
            pending = completionHandler
        }
        func send(_ message: URLSessionWebSocketTask.Message, completionHandler: @escaping @Sendable ((any Error)?) -> Void) {}
        func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) { cancelled = true }

        func deliver(_ json: String) {
            let answer = pending
            pending = nil
            answer?(.success(.string(json)))
        }

        func drop(_ code: URLSessionWebSocketTask.CloseCode) {
            closeCode = code
            let answer = pending
            pending = nil
            answer?(.failure(URLError(.networkConnectionLost)))
        }
    }

    private var sockets: [FakeSocket] = []

    private func connection(_ id: String = "term_a") -> TerminalConnection {
        TerminalConnection(terminalId: id, client: BBClient(baseURL: URL(string: "http://bb.test")!)) { [unowned self] url in
            let socket = FakeSocket(url: url)
            sockets.append(socket)
            return socket
        }
    }

    /// Lets the socket's answers hop to the main actor.
    private func settle() async {
        for _ in 0..<10 { await Task.yield() }
    }

    func testHidingTheTabClosesItsSocketAndPingsAndShowingItCatchesUp() async {
        let terminal = connection()
        terminal.live(true)
        XCTAssertEqual(sockets.count, 1)
        XCTAssertTrue(terminal.isOpen, "a socket, pinging")
        sockets[0].deliver(#"{"type":"output","chunk":{"seq":4,"dataBase64":"aGk="}}"#)
        await settle()
        XCTAssertEqual(terminal.nextSeq, 5)

        terminal.live(false)
        XCTAssertTrue(sockets[0].cancelled, "hidden: the socket closes")
        XCTAssertFalse(terminal.isOpen, "and its pings stop")
        XCTAssertFalse(terminal.isRetrying)

        terminal.live(true)
        XCTAssertEqual(sockets.count, 2, "shown again: a new socket")
        XCTAssertTrue(sockets[1].url.query?.contains("sinceSeq=5") == true, "from what it missed: \(sockets[1].url)")
    }

    func testAnUnknownTerminalIsNeverAskedForAgain() async throws {
        let terminal = connection("term_gone")
        terminal.live(true)
        sockets[0].deliver(#"{"type":"error","code":"terminal_not_found","message":"Terminal session not found"}"#)
        await settle()
        sockets[0].drop(.policyViolation)
        await settle()
        XCTAssertEqual(terminal.halted, .gone)
        XCTAssertFalse(terminal.isOpen)
        XCTAssertFalse(terminal.isRetrying, "no reconnect waits")

        try await Task.sleep(for: .seconds(1.5))
        terminal.live(false)
        terminal.live(true)
        terminal.reconnect()
        XCTAssertEqual(sockets.count, 1, "no further connection attempts")
    }

    func testAPolicyCloseStopsUntilAskedAgain() async {
        let terminal = connection()
        terminal.live(true)
        sockets[0].deliver(#"{"type":"error","code":"terminal_socket_error","message":"Bad input"}"#)
        await settle()
        sockets[0].drop(.policyViolation)
        await settle()
        XCTAssertEqual(terminal.halted, .refused("Bad input"))
        XCTAssertFalse(terminal.isRetrying)
        XCTAssertEqual(sockets.count, 1)

        terminal.reconnect()
        XCTAssertNil(terminal.halted)
        XCTAssertEqual(sockets.count, 2, "Reconnect opens it again")
    }

    func testADroppedSocketRetriesAndHidingCancelsTheRetry() async throws {
        let terminal = connection()
        terminal.live(true)
        sockets[0].drop(.abnormalClosure)
        await settle()
        XCTAssertTrue(terminal.isRetrying, "a reconnect waits")
        XCTAssertFalse(terminal.isOpen)

        terminal.live(false)
        XCTAssertFalse(terminal.isRetrying, "hidden: the wait is cancelled")
        try await Task.sleep(for: .seconds(1.5))
        XCTAssertEqual(sockets.count, 1, "and never connects")
    }
}
