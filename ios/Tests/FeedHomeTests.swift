import UserNotifications
import XCTest
@testable import BBShared
@testable import BBStudio

/// Home on the phone (13d, 12c): the rows as `feed.home` sends them, what
/// each says, the sections under a chip, Ask's watch for the agent's edit,
/// the toast's Undo, the Needs-you notification's actions and the Now & next widget.
final class FeedHomeTests: XCTestCase {
    private let utc = TimeZone(identifier: "UTC")!
    private let minute = 60_000

    /// 2026-12-02 (a Wednesday) at `hour`:`minute`, UTC, in ms.
    private func ms(_ day: Int, _ hour: Int, _ minute: Int = 0) -> Int {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = utc
        let date = calendar.date(from: DateComponents(year: 2026, month: 12, day: day, hour: hour, minute: minute))!
        return Int(date.timeIntervalSince1970 * 1000)
    }

    private func item(_ id: String, kind: String = "text", title: String = "A title", publisher: String = "Comms",
                      payload: [String: StudioJSONValue] = [:], extra: [String: StudioJSONValue] = [:]) -> Studio.FeedItem {
        var fields: [String: StudioJSONValue] = [
            "id": .string(id), "kind": .string(kind), "title": .string(title), "summary": .string("A summary"),
            "publisher": .object(["type": .string("thread"), "id": .string("thr_p"), "title": .string(publisher)]),
            "payload": .object(payload),
        ]
        for (key, value) in extra { fields[key] = value }
        return Studio.FeedItem.decode(Studio.FeedItem.self, from: .object(fields))!
    }

    private func row(_ id: String, at: Int? = nil, overdue: Bool = false, needsYou: Bool = false, filters: [String] = [],
                     kind: String = "text", payload: [String: StudioJSONValue] = [:]) -> FeedHomeRow {
        FeedHomeRow(item: item(id, kind: kind, payload: payload), id: id, at: at, overdue: overdue, needsYou: needsYou, filters: filters)
    }

    // MARK: Rows

    func testHomeDecodesIntoRows() throws {
        let json = #"""
        {"botId":"bot_a","now":1,"day":{"start":0,"end":10,"tomorrowEnd":20,"timeZone":"UTC"},
         "next":[{"item":{"id":"fd_1","kind":"event","title":"Design sync"},"at":5,"end":8,"overdue":false,"snoozed":false,"toAnswer":false,"needsYou":true,"filters":["calendar"]},
                 {"item":{"kind":"event"},"at":6}],
         "later":[],"tomorrow":0,"inbox":[],"handled":[{"id":"h1","text":"Archived 3","who":"Comms","at":2,"undo":true}],
         "held":[],"filters":[{"id":"calendar","name":"Calendar","icon":"Calendar","count":1}],"needsYou":1}
        """#
        let home = try JSONDecoder().decode(Studio.FeedHomeOutput.self, from: Data(json.utf8))
        let rows = (home.next ?? []).compactMap(FeedHomeRow.init)
        XCTAssertEqual(rows.map(\.id), ["fd_1"], "a row without an item id is dropped")
        XCTAssertEqual(rows.first?.at, 5)
        XCTAssertEqual(rows.first?.needsYou, true)
        XCTAssertEqual(rows.first?.filters, ["calendar"])
        XCTAssertEqual(home.handled?.first?.undo, true)
        XCTAssertEqual(home.day?.zone, utc)
    }

    func testAServerBeforeHomeShowsItsItemsAsTheInbox() {
        let overview = Studio.FeedOverviewOutput(botId: "bot_a", items: [item("fd_1"), item("fd_2")],
                                                 held: [Studio.FeedOverviewOutputHeldItem(items: [item("fd_3")])], snoozed: [item("fd_4")])
        let home = FeedHomeRow.home(fromOverview: overview)
        XCTAssertEqual(home.inbox?.compactMap { $0.item?.id }, ["fd_1", "fd_2"])
        XCTAssertEqual(home.held?.first?.items?.first?.id, "fd_3")
        XCTAssertEqual(home.next?.isEmpty, true)
        XCTAssertEqual(home.needsYou, 0)
    }

    // MARK: What rows say

    func testClockAndTimeOfDayInTheDaysZone() {
        let at = ms(2, 14, 5)
        XCTAssertEqual(FeedHomeFormat.clock(at, timeZone: utc), "2:05")
        XCTAssertEqual(FeedHomeFormat.timeOfDay(at, timeZone: utc), "2:05 PM")
        XCTAssertEqual(FeedHomeFormat.clock(at, timeZone: TimeZone(identifier: "America/New_York")!), "9:05")
        XCTAssertEqual(FeedHomeFormat.dayTitle(at, timeZone: utc), "Wednesday, Dec 2")
    }

    func testSoonInsideHalfAnHourAndNowWhileItRuns() {
        let now = ms(2, 13, 48)
        var meeting = row("m", at: ms(2, 14))
        XCTAssertEqual(FeedHomeFormat.soon(meeting, now: now), "in 12m")
        XCTAssertNil(FeedHomeFormat.soon(row("m", at: ms(2, 14, 30)), now: now), "42 minutes away")
        meeting.at = ms(2, 13, 30)
        meeting.end = ms(2, 14)
        XCTAssertEqual(FeedHomeFormat.soon(meeting, now: now), "now")
        meeting.end = ms(2, 13, 40)
        XCTAssertNil(FeedHomeFormat.soon(meeting, now: now), "over")
        XCTAssertNil(FeedHomeFormat.soon(row("o", at: ms(2, 14), overdue: true), now: now))
    }

    func testAgoOnAnInboxRow() {
        let now = ms(2, 13, 48), start = ms(2, 0)
        XCTAssertEqual(FeedHomeFormat.ago(now, now: now, dayStart: start, timeZone: utc), "now")
        XCTAssertEqual(FeedHomeFormat.ago(ms(2, 13, 28), now: now, dayStart: start, timeZone: utc), "20m")
        XCTAssertEqual(FeedHomeFormat.ago(ms(2, 9, 12), now: now, dayStart: start, timeZone: utc), "9:12")
        XCTAssertEqual(FeedHomeFormat.ago(ms(2, 9) - 2 * 24 * 60 * minute, now: now, dayStart: start, timeZone: utc), "Mon")
        XCTAssertEqual(FeedHomeFormat.ago(ms(2, 9) - 9 * 24 * 60 * minute, now: now, dayStart: start, timeZone: utc), "Nov 23")
    }

    func testDetailSaysWhereWhenOrWhy() {
        let start = ms(2, 0)
        let meeting = row("m", at: ms(2, 14), kind: "event",
                          payload: ["location": .string("Zoom"), "attendees": .array(["Mara Okafor", "Rui Tanaka", "Ana Silva", "Sam Ortiz"].map {
                              .object(["name": .string($0)])
                          })])
        XCTAssertEqual(FeedHomeFormat.detail(meeting, dayStart: start, timeZone: utc), "Zoom · Mara, Rui, Ana")
        var invite = row("i", at: ms(2, 14, 30), kind: "invite", payload: ["conflict": .object(["title": .string("Design sync")])])
        invite.toAnswer = true
        XCTAssertEqual(FeedHomeFormat.detail(invite, dayStart: start, timeZone: utc), "To answer · clashes with Design sync")
        XCTAssertEqual(FeedHomeFormat.detail(row("t", at: ms(1, 17), overdue: true), dayStart: start, timeZone: utc), "Comms · was due yesterday")
        XCTAssertEqual(FeedHomeFormat.detail(row("t", at: ms(2, 9), overdue: true), dayStart: start, timeZone: utc), "Comms · was due at 9:00")
        XCTAssertEqual(FeedHomeFormat.detail(row("t", at: ms(2, 9) - 3 * 24 * 60 * minute, overdue: true), dayStart: start, timeZone: utc),
                       "Comms · was due 3 days ago")
        var snoozed = row("s", at: ms(2, 16))
        snoozed.snoozed = true
        XCTAssertEqual(FeedHomeFormat.detail(snoozed, dayStart: start, timeZone: utc), "Back from snooze")
        XCTAssertEqual(FeedHomeFormat.detail(row("x", at: ms(2, 16)), dayStart: start, timeZone: utc), "A summary")
    }

    func testSenderAndMarker() {
        let mail = item("e", kind: "email", payload: ["from": .object(["name": .string("Ines Varga")]), "draft": .object(["body": .string("Hi")])])
        XCTAssertEqual(FeedHomeFormat.sender(mail), "Ines Varga")
        XCTAssertEqual(FeedHomeFormat.marker(mail), "Reply drafted")
        let nudge = item("w", kind: "waiting", payload: ["who": .object(["name": .string("Sam Ortiz")]), "draft": .object(["body": .string("Hi")])])
        XCTAssertEqual(FeedHomeFormat.sender(nudge), "Sam Ortiz")
        XCTAssertEqual(FeedHomeFormat.marker(nudge), "Nudge drafted")
        XCTAssertEqual(FeedHomeFormat.sender(item("t")), "Comms", "else the publisher")
        XCTAssertNil(FeedHomeFormat.marker(item("e2", kind: "email", payload: ["draft": .object(["body": .string("  ")])])))
        let working = item("k", extra: ["working": .object(["actionId": .string("send"), "at": .number(1)])])
        XCTAssertEqual(FeedHomeFormat.progress(working), "Working…")
        XCTAssertNil(FeedHomeFormat.progress(mail))
        let failed = item("f", extra: ["outcome": .object(["ok": .bool(false), "note": .string("Publisher is gone.")])])
        XCTAssertEqual(FeedHomeFormat.progress(failed), "Didn't go through")
    }

    func testTheNowLineAndTheHeadsUp() {
        let now = ms(2, 13, 48)
        let rows = [row("o", at: ms(1, 17), overdue: true), row("a", at: ms(2, 14)), row("b", at: ms(2, 14, 30))]
        XCTAssertEqual(FeedHomeFormat.nowLineIndex(rows, now: now), 1, "under the overdue row, above 2:00")
        XCTAssertEqual(FeedHomeFormat.nowLineIndex(rows, now: ms(2, 15)), 3, "after everything")
        XCTAssertEqual(FeedHomeFormat.headsUp(rows, now: now)?.id, "a", "within the hour beats overdue")
        XCTAssertEqual(FeedHomeFormat.headsUp(rows, now: ms(2, 11))?.id, "o", "nothing within the hour: the overdue one")
        XCTAssertEqual(FeedHomeFormat.needsYouText(1), "1 needs you")
        XCTAssertEqual(FeedHomeFormat.needsYouText(2), "2 need you")
    }

    // MARK: Sections

    func testSectionsCapNowAndNextAndFilterBothGroups() {
        let next = (0..<6).map { row("n\($0)", at: ms(2, 14 + $0), filters: $0 % 2 == 0 ? ["calendar"] : []) }
        let later = [row("t1", at: ms(3, 9), filters: ["calendar"]), row("t2", at: ms(3, 11)), row("w", at: ms(5, 9))]
        let inbox = [row("i1", filters: ["email"]), row("i2")]
        let folded = FeedHomeSections.make(next: next, later: later, inbox: inbox, tomorrowEnd: ms(4, 0), filter: nil, nextOpen: false, tomorrowOpen: false)
        XCTAssertEqual(folded.next.map(\.id), ["n0", "n1", "n2", "n3"])
        XCTAssertEqual(folded.moreToday, 2)
        XCTAssertEqual(folded.tomorrowCount, 2, "next week's row isn't tomorrow's")
        XCTAssertEqual(folded.tomorrow, [])
        XCTAssertEqual(folded.inbox.map(\.id), ["i1", "i2"])

        let open = FeedHomeSections.make(next: next, later: later, inbox: inbox, tomorrowEnd: ms(4, 0), filter: nil, nextOpen: true, tomorrowOpen: true)
        XCTAssertEqual(open.next.count, 6)
        XCTAssertEqual(open.moreToday, 0)
        XCTAssertEqual(open.tomorrow.map(\.id), ["t1", "t2"])
        XCTAssertEqual(open.rows.map(\.id), ["n0", "n1", "n2", "n3", "n4", "n5", "t1", "t2", "i1", "i2"])

        let calendar = FeedHomeSections.make(next: next, later: later, inbox: inbox, tomorrowEnd: ms(4, 0), filter: "calendar", nextOpen: false, tomorrowOpen: false)
        XCTAssertEqual(calendar.next.map(\.id), ["n0", "n2", "n4"])
        XCTAssertEqual(calendar.moreToday, 0)
        XCTAssertEqual(calendar.tomorrowCount, 1)
        XCTAssertEqual(calendar.inbox, [])
    }

    // MARK: Ask

    func testAskWatchesForTheAgentsEdit() {
        typealias Draft = FeedAskAbout.Draft
        let asked = Draft(shown: "Hi Ines.", published: "Hi Ines.")
        XCTAssertEqual(FeedAskAbout.watch(asked, now: asked), .wait, "nothing changed yet")
        XCTAssertEqual(FeedAskAbout.watch(asked, now: nil), .wait)
        XCTAssertEqual(FeedAskAbout.watch(asked, now: Draft(shown: "Hi Ines!", published: "Hi Ines.")), .stop,
                       "the user's own edit ends the watch")
        XCTAssertEqual(FeedAskAbout.watch(asked, now: Draft(shown: "Hi Ines. 15% off.", published: "Hi Ines. 15% off.")),
                       .edit(FeedAskAbout.Edit(before: "Hi Ines.", after: "Hi Ines. 15% off.")))
    }

    // MARK: The toast, the notification, the widget

    func testTheToastsUndo() {
        let reopen = FeedToast(message: "Done", undo: .reopen(itemId: "fd_1", clearFeedback: false))
        XCTAssertEqual(reopen.itemId, "fd_1")
        let restore = FeedToast(message: "Cleared 3 handled", undo: .restore(ids: ["h1", "h2", "h3"]))
        XCTAssertNil(restore.itemId)
        XCTAssertNotEqual(reopen, FeedToast(message: "Done", undo: .reopen(itemId: "fd_1", clearFeedback: false)), "each toast is its own")
    }

    func testNeedsYouPushesOfferHandledAndSnooze() throws {
        let category = try XCTUnwrap(NotificationActions.categories().first { $0.identifier == "BB_NEEDS_YOU" })
        XCTAssertEqual(category.actions.map(\.identifier), [NotificationActions.handled, NotificationActions.snooze])
        XCTAssertEqual(category.actions.map(\.title), ["Handled", "Snooze 1 hour"])
        XCTAssertTrue(category.actions.allSatisfy { $0.options.contains(.authenticationRequired) })
    }

    func testFeedActionsWithoutAnItemOpenTheApp() async {
        let handled = await NotificationActions.handleFeed(NotificationActions.handled, ["threadId": "thr_1"])
        XCTAssertFalse(handled, "no feedItemId: the tap opens the app instead")
    }

    func testNowNextListsWhatsStillAheadThenWhatNeedsYou() {
        let now = ms(2, 13, 48)
        let facts = NowNextFacts(timed: [
            NowNextRow(id: "o", title: "Overdue", at: ms(1, 17), overdue: true),
            NowNextRow(id: "past", title: "Standup", at: ms(2, 9), end: ms(2, 9, 15)),
            NowNextRow(id: "on", title: "Running", at: ms(2, 13, 30), end: ms(2, 14)),
            NowNextRow(id: "next", title: "Design sync", at: ms(2, 14)),
        ], needing: [NowNextRow(id: "pick", title: "Pick a hotel", needsYou: true)], needsYou: 2, timeZone: "UTC")
        let date = Date(timeIntervalSince1970: Double(now) / 1000)
        XCTAssertEqual(facts.rows(at: date, limit: 8).map(\.id), ["o", "on", "next", "pick"])
        XCTAssertEqual(facts.rows(at: date, limit: 2).map(\.id), ["o", "on"])
        XCTAssertEqual(facts.zone, utc)
    }

    func testNowNextRedrawsEveryFiveMinutes() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let entries = NowNextProvider.entries(NowNextEntry(date: now, facts: .empty), now: now)
        XCTAssertEqual(entries.map { $0.date.timeIntervalSince(now) }, [0, 300, 600, 900, 1200, 1500])
    }
}
