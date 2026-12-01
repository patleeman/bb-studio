import XCTest
@testable import BBShared
@testable import BBStudio

/// New conversation's Send: one start, however fast the taps come.
@MainActor
final class StartOnceTests: XCTestCase {
    func testTwoStartsInOneRunLoopRunTheWorkOnce() async {
        let starter = StartOnce()
        var runs = 0
        let work: @MainActor () async -> Bool = { runs += 1; return true }
        XCTAssertTrue(starter.run(work))
        XCTAssertTrue(starter.busy, "busy before the work has run at all")
        XCTAssertFalse(starter.run(work), "a second tap in the same run loop starts nothing")
        await starter.task?.value
        XCTAssertEqual(runs, 1)
        XCTAssertTrue(starter.busy, "a start that worked stays: the screen is going")
        XCTAssertFalse(starter.run(work), "nor after it worked")
        XCTAssertEqual(runs, 1)
    }

    func testAFailedStartCanBeTriedAgain() async {
        let starter = StartOnce()
        var runs = 0
        XCTAssertTrue(starter.run { runs += 1; return false })
        await starter.task?.value
        XCTAssertFalse(starter.busy, "a failure leaves Send to try again")
        XCTAssertTrue(starter.run { runs += 1; return true })
        await starter.task?.value
        XCTAssertEqual(runs, 2)
    }
}
