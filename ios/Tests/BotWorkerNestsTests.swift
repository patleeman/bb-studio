import XCTest
@testable import BBShared
@testable import BBStudio

/// One list of workers under each conversation (Studio's src/worker-order.ts):
/// done = not working and no next run; needs you, running, then latest activity.
final class BotWorkerNestsTests: XCTestCase {
    private func worker(_ id: String, _ status: String, updatedAt: Double = 0, schedule: (String, Double?)? = nil, spawnedBy: String? = nil) throws -> BotWorker {
        var json: [String: Any] = ["threadId": id, "title": id, "status": status, "updatedAt": updatedAt, "ownerConversationId": "main", "nestUnder": "main"]
        if let spawnedBy { json["spawnedBy"] = spawnedBy }
        if let schedule { json["schedule"] = ["label": schedule.0, "nextRunAt": schedule.1 as Any? ?? NSNull()] }
        let data = try JSONSerialization.data(withJSONObject: json)
        return try XCTUnwrap(BotWorker(JSONDecoder().decode(Studio.BotThreadsViewOutputWorkersItem.self, from: data)))
    }

    func testDoneIsNotWorkingAndNoNextRun() throws {
        XCTAssertTrue(try worker("a", "done").isDone)
        XCTAssertTrue(try worker("b", "failed").isDone)
        XCTAssertTrue(try worker("c", "done", schedule: ("weekly", nil)).isDone)
        XCTAssertFalse(try worker("d", "done", schedule: ("weekly", 5)).isDone)
        XCTAssertFalse(try worker("e", "running").isDone)
        XCTAssertFalse(try worker("f", "needs-you").isDone)
        XCTAssertEqual(try worker("d", "done", schedule: ("daily 1 PM", 5)).schedule, BotWorker.Schedule(label: "daily 1 PM", nextRunAt: 5))
    }

    func testOneListOrderedNeedsYouRunningThenLatestActivity() throws {
        let workers = [
            try worker("old_done", "done", updatedAt: 1),
            try worker("weekly", "done", updatedAt: 5, schedule: ("weekly", 2)),
            try worker("lead", "running", updatedAt: 3),
            try worker("asks", "needs-you", updatedAt: 2),
            try worker("soon", "done", updatedAt: 4, schedule: ("every 2h", 1)),
            try worker("runner", "running", updatedAt: 6),
        ]
        let nest = try XCTUnwrap(BotWorkerNests.make(conversations: ["main"], workers: workers).nests["main"])
        XCTAssertEqual(nest.nodes.map(\.worker.threadId), ["asks", "runner", "lead", "weekly", "soon", "old_done"])
    }

    func testOnlyDoneWorkersFoldAScheduledOneStaysListed() throws {
        let workers = [
            try worker("lead", "running", updatedAt: 9),
            try worker("runner", "done", updatedAt: 8, schedule: ("daily 1 PM", 100)),
            try worker("old_a", "done", updatedAt: 7),
            try worker("old_b", "failed", updatedAt: 6),
        ]
        let nest = try XCTUnwrap(BotWorkerNests.make(conversations: ["main"], workers: workers).nests["main"])
        let lines = BotWorkerNests.lines(nest.nodes, parent: "main", openFolds: [])
        XCTAssertEqual(lines.map(\.id), ["w:lead", "w:runner", "f:main"])
        guard case .fold(_, let count, _) = lines.last else { return XCTFail("no fold") }
        XCTAssertEqual(count, 2)
    }

    func testNextRunTextSaysTodayTomorrowWeekdayOrDate() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let now = calendar.date(from: DateComponents(year: 2026, month: 11, day: 30, hour: 10))!
        func text(_ day: Int, _ hour: Int) -> String {
            let at = calendar.date(from: DateComponents(year: 2026, month: 11, day: day, hour: hour))!
            return BotWorker.Schedule(label: "weekly", nextRunAt: at.timeIntervalSince1970 * 1000).nextRunText(now: now, calendar: calendar)
        }
        XCTAssertTrue(text(30, 13).hasPrefix("Next run today "))
        XCTAssertTrue(text(31, 9).hasPrefix("Next run tomorrow "))
        XCTAssertTrue(text(33, 9).hasPrefix("Next run Thu "))
        XCTAssertTrue(text(50, 9).contains("Dec"))
        XCTAssertEqual(BotWorker.Schedule(label: "weekly", nextRunAt: nil).nextRunText(now: now), "Next run not known yet")
    }
}
