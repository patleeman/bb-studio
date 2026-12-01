import XCTest
@testable import BBShared
@testable import BBStudio

/// The feed on the phone: the Snooze menu's times (computed on the phone),
/// every kind's payload decoding into its renderer's shape, and the
/// sandboxed custom card's rules.
final class FeedSnoozeTests: XCTestCase {
    private var calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/New_York")!
        return calendar
    }()

    /// 2026-12-01 is a Tuesday.
    private func date(_ day: Int, _ hour: Int, _ minute: Int = 0) -> Date {
        calendar.date(from: DateComponents(year: 2026, month: 12, day: day, hour: hour, minute: minute))!
    }

    private func choices(_ now: Date) -> [FeedSnoozeChoice.Kind: Date] {
        Dictionary(uniqueKeysWithValues: FeedSnooze.choices(now: now, calendar: calendar).map { ($0.kind, $0.until) })
    }

    func testAfternoonHasEveryChoiceInOrder() {
        let all = FeedSnooze.choices(now: date(1, 14, 10), calendar: calendar)
        XCTAssertEqual(all.map(\.kind), [.laterToday, .thisEvening, .tomorrow, .nextWeek])
        XCTAssertEqual(all[0].until, date(1, 18))  // 17:10 rounded up to the hour
        XCTAssertEqual(all[1].until, date(1, 19))
        XCTAssertEqual(all[2].until, date(2, 9))
        XCTAssertEqual(all[3].until, date(7, 9))  // next Monday
    }

    func testLaterTodayOnAWholeHourStaysThere() {
        XCTAssertEqual(choices(date(1, 10))[.laterToday], date(1, 13))
    }

    func testThisEveningIsHiddenFromSixPM() {
        let evening = choices(date(1, 18, 5))
        XCTAssertNil(evening[.thisEvening])
        XCTAssertEqual(evening[.laterToday], date(1, 22))  // 21:05 → 22:00, the limit
        XCTAssertNotNil(choices(date(1, 17, 59))[.thisEvening])
    }

    func testLaterTodayAndTheEveningMayMeet() {
        // 15:30 + 3 h = 18:30 → 19:00, as This evening: both show, as on the desktop.
        let afternoon = choices(date(1, 15, 30))
        XCTAssertEqual(afternoon[.laterToday], date(1, 19))
        XCTAssertEqual(afternoon[.thisEvening], date(1, 19))
    }

    func testGreetingFollowsTheDesktop() {
        XCTAssertEqual(FeedLead.greeting(date(1, 4), calendar: calendar), "Good evening.")
        XCTAssertEqual(FeedLead.greeting(date(1, 9), calendar: calendar), "Good morning.")
        XCTAssertEqual(FeedLead.greeting(date(1, 17, 30), calendar: calendar), "Good afternoon.")
        XCTAssertEqual(FeedLead.greeting(date(1, 18), calendar: calendar), "Good evening.")
    }

    func testLaterTodayIsHiddenLateAtNight() {
        let night = choices(date(1, 20, 30))  // 23:30 is past 10 PM
        XCTAssertNil(night[.laterToday])
        XCTAssertNil(night[.thisEvening])
        XCTAssertEqual(night[.tomorrow], date(2, 9))
        XCTAssertNil(choices(date(1, 23, 30))[.laterToday], "never tomorrow")
    }

    func testNextWeekFromAMondayIsAWeekOn() {
        XCTAssertEqual(choices(date(7, 8))[.nextWeek], date(14, 9))
        XCTAssertEqual(choices(date(6, 20))[.nextWeek], date(7, 9), "Sunday: the next day")
    }

    func testTomorrowCrossesTheMonth() {
        XCTAssertEqual(choices(date(31, 12))[.tomorrow], calendar.date(from: DateComponents(year: 2027, month: 1, day: 1, hour: 9)))
    }

    func testToastSaysWhenItComesBack() {
        let now = date(1, 18, 5)
        XCTAssertTrue(FeedSnooze.toast(date(1, 21), now: now, calendar: calendar).hasPrefix("Back at "))
        XCTAssertTrue(FeedSnooze.toast(date(2, 9), now: now, calendar: calendar).hasPrefix("Back tomorrow at "))
        XCTAssertTrue(FeedSnooze.toast(date(7, 9), now: now, calendar: calendar).hasPrefix("Back Mon"))
    }

    func testDoneMessageFollowsTheKindsLabel() {
        XCTAssertEqual(FeedStore.doneMessage(nil), "Done")
        XCTAssertEqual(FeedStore.doneMessage("Archive"), "Archived")
        XCTAssertEqual(FeedStore.doneMessage("Complete"), "Completed")
        XCTAssertEqual(FeedStore.doneMessage("Decline"), "Declined")
    }
}

final class FeedPayloadTests: XCTestCase {
    /// An item as the server sends it, with `payload` for `kind`.
    private func item(_ kind: String, _ payload: String, extra: String = "") throws -> Studio.FeedItem {
        let json = """
        {"id":"fi_1","botId":"bot_a","publisher":{"type":"thread","id":"thr_a","title":"Runner"},"key":"k","kind":"\(kind)",
         "title":"A title","summary":"A summary","reason":null,"payload":\(payload),
         "primary":{"id":"send","label":"Send"},"secondary":[{"id":"open","label":"Open","href":"bb://page/pg_a"}],
         "doneLabel":null,"link":null,"priority":"normal","state":"new","snoozeUntil":null,"expiresAt":null,
         "createdAt":1796143350125,"updatedAt":1796143350125,"feedback":null,"edits":{},"working":null,"outcome":null\(extra)}
        """
        return try JSONDecoder().decode(Studio.FeedItem.self, from: Data(json.utf8))
    }

    private let ms = 1_796_143_350_125

    func testEmail() throws {
        let body = FeedBody(try item("email", #"{"from":{"name":"Ada Brenner","address":"ada@example.com"},"to":[{"name":"You"}],"subject":"Renewal","received":\#(ms),"body":"Three questions","threadSize":3,"draft":{"to":[{"name":"Ada Brenner"}],"subject":"Re: Renewal","body":"Yes to all three"}}"#))
        guard case .email(let p) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(p.from?.name, "Ada Brenner")
        XCTAssertEqual(p.received, ms, "ms survive as Ints")
        XCTAssertEqual(p.threadSize, 3)
        XCTAssertEqual(p.draft?.body, "Yes to all three")
    }

    func testEvent() throws {
        let body = FeedBody(try item("event", #"{"title":"1:1","start":\#(ms),"end":\#(ms + 1_800_000),"allDay":false,"attendees":[{"name":"Mara","response":"accepted"}],"conflict":{"title":"Standup","start":\#(ms),"end":\#(ms + 300_000)},"notes":"**Prep**"}"#))
        guard case .event(let p) = body else { return XCTFail("\(body)") }
        let fields = FeedEventFields(p)
        XCTAssertEqual(fields.end.timeIntervalSince(fields.start), 1800)
        XCTAssertEqual(fields.conflict?.title, "Standup")
        XCTAssertEqual(p.attendees?.first?.response, .accepted)
    }

    func testInvite() throws {
        let body = FeedBody(try item("invite", #"{"title":"Design sync","start":\#(ms),"end":\#(ms + 2_700_000),"organizer":{"name":"Theo"},"response":"none","conflict":{"title":"Dentist","start":\#(ms + 1_800_000),"end":\#(ms + 5_400_000)}}"#))
        guard case .invite(let p) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(p.organizer?.name, "Theo")
        XCTAssertEqual(p.response, FeedInviteResponse.none)
        let fields = FeedEventFields(p)
        let window = FeedConflictStrip.window(fields.start, fields.end, fields.conflict!.start, fields.conflict!.end)
        XCTAssertLessThan(window.start, fields.start)
        XCTAssertGreaterThan(window.end, fields.conflict!.end)
    }

    func testTask() throws {
        let body = FeedBody(try item("task", #"{"text":"Sign the addendum","due":\#(ms),"checklist":[{"text":"Read it","done":true}]}"#))
        guard case .task(let p) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(p.checklist?.first?.done, true)
        XCTAssertEqual(p.due, ms)
    }

    func testWaiting() throws {
        let body = FeedBody(try item("waiting", #"{"who":{"name":"Sam"},"what":"Q4 numbers","since":\#(ms),"draft":{"body":"A quick check"}}"#))
        guard case .waiting(let p) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(p.who?.name, "Sam")
        XCTAssertEqual(p.draft?.body, "A quick check")
    }

    func testDigest() throws {
        let body = FeedBody(try item("digest", #"{"period":"Overnight","entries":[{"id":"e1","text":"Archived 14","undoable":true},{"id":"e2","text":"Filed 3"}]}"#))
        guard case .digest(let p) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(p.entries?.map(\.undoable), [true, nil])
    }

    func testGithubPR() throws {
        let body = FeedBody(try item("github_pr", #"{"repo":"acme/app","number":482,"title":"Move cache","state":"open","comment":{"author":"Theo","body":"Why?","path":"a.ts","line":87},"checks":{"passed":3,"failed":1,"pending":0},"draft":{"body":"Because"}}"#))
        guard case .githubPR(let p) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(p.number, 482)
        XCTAssertEqual(p.state, .open)
        XCTAssertEqual(p.comment?.line, 87)
        XCTAssertEqual(p.checks?.failed, 1)
    }

    func testDiff() throws {
        let body = FeedBody(try item("diff", #"{"target":{"label":"FLD-219"},"changes":[{"field":"Assignee","before":null,"after":"Ada"}]}"#))
        guard case .diff(let p) = body else { return XCTFail("\(body)") }
        XCTAssertNil(p.changes?.first?.before)
        XCTAssertEqual(p.changes?.first?.after, "Ada")
    }

    func testSuggestedSchedule() throws {
        let body = FeedBody(try item("suggested_schedule", #"{"pattern":"4 Fridays","schedule":"Weekly on Friday","prompt":"Recap","examples":[{"at":\#(ms),"text":"Recap"}]}"#))
        guard case .schedule(let p) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(p.examples?.first?.at, ms)
    }

    func testDecision() throws {
        let body = FeedBody(try item("decision", #"{"question":"Which format?","options":[{"id":"area","label":"By area"},{"id":"week","label":"By week"}],"recommended":"area","allowOther":true}"#))
        guard case .decision(let p) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(p.options?.count, 2)
        XCTAssertEqual(p.recommended, "area")
    }

    func testText() throws {
        guard case .text(let markdown) = FeedBody(try item("text", #"{"markdown":"**Ready**"}"#)) else { return XCTFail() }
        XCTAssertEqual(markdown, "**Ready**")
    }

    func testCustomHTML() throws {
        let body = FeedBody(try item("custom", #"{"card":{"type":"html","html":"<b>Hi</b>"},"data":{"n":1},"height":2000}"#))
        guard case .custom(let card) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(card.html, "<b>Hi</b>")
        XCTAssertEqual(card.height, FeedCustomCard.maxHeight, "the frame caps the height")
    }

    func testCustomMiniFallsBack() throws {
        guard case .fallback = FeedBody(try item("custom", #"{"card":{"type":"mini","miniId":"mini_0123456789abcdef"}}"#)) else { return XCTFail() }
    }

    func testMissingFieldsFallBackToTitleAndSummary() throws {
        for (kind, payload) in [("email", #"{"subject":"No sender"}"#), ("event", #"{"title":"No times"}"#),
                                ("decision", #"{"question":"One option","options":[{"id":"a","label":"A"}]}"#),
                                ("digest", #"{"entries":[]}"#), ("text", #"{"markdown":""}"#), ("future_kind", "{}")] {
            guard case .fallback = FeedBody(try item(kind, payload)) else { return XCTFail(kind) }
        }
    }

    func testEditsAndUnknownStatesDecode() throws {
        let decoded = try item("text", #"{"markdown":"x"}"#, extra: "")
        XCTAssertEqual(decoded.secondary?.first?.href, "bb://page/pg_a")
        let edited = try JSONDecoder().decode(Studio.FeedItem.self, from: Data(#"{"id":"a","kind":"email","state":"archived","edits":{"draft.body":"Mine"},"working":{"actionId":"send","at":1}}"#.utf8))
        XCTAssertEqual(edited.editText("draft.body"), "Mine")
        XCTAssertEqual(edited.state, .unknown("archived"))
        XCTAssertEqual(edited.working?.actionId, "send")
    }

    func testOverviewDecodes() throws {
        let json = #"{"botId":"bot_a","items":[],"held":[{"publisher":{"type":"plugin","id":"deliveries","title":"Deliveries"},"items":[]}],"snoozed":[],"doneToday":4}"#
        let overview = try JSONDecoder().decode(Studio.FeedOverviewOutput.self, from: Data(json.utf8))
        XCTAssertEqual(overview.doneToday, 4)
        XCTAssertEqual(overview.held?.first?.publisher?.type, .plugin)
    }

    /// The offline demo's items decode, and each renders natively but the one meant to fall back.
    func testDemoFixturesDecode() throws {
        let items = try FeedDemo.Fixtures.items().map { try JSONDecoder().decode(Studio.FeedItem.self, from: JSONEncoder().encode($0)) }
        XCTAssertEqual(items.count, 13)
        for item in items {
            let fallback: Bool
            if case .fallback = FeedBody(item) { fallback = true } else { fallback = false }
            XCTAssertEqual(fallback, item.id == "fd_broken", item.id ?? "")
        }
    }
}

final class FeedSandboxTests: XCTestCase {
    func testThePolicyComesFirstAndBlocksTheNetwork() {
        let document = FeedSandbox.document("<img src='https://example.com/x.png'>")
        let policy = document.range(of: "Content-Security-Policy")!
        XCTAssertLessThan(policy.lowerBound, document.range(of: "<img")!.lowerBound)
        XCTAssertTrue(FeedSandbox.policy.hasPrefix("default-src 'none'"))
        XCTAssertTrue(FeedSandbox.policy.contains("form-action 'none'"))
        XCTAssertFalse(FeedSandbox.policy.contains("connect-src"), "nothing reopens fetch or sockets")
    }

    func testOnlyItsOwnDocumentLoads() {
        XCTAssertTrue(FeedSandbox.allows(URL(string: "about:blank")))
        XCTAssertTrue(FeedSandbox.allows(URL(string: "about:srcdoc")))
        XCTAssertFalse(FeedSandbox.allows(URL(string: "https://example.com")))
        XCTAssertFalse(FeedSandbox.allows(URL(string: "bbstudio://page/x")))
        XCTAssertFalse(FeedSandbox.allows(nil))
    }

    func testEditsOnly() {
        XCTAssertEqual(FeedSandbox.edits(from: ["edits": ["note": "leave at door", "n": 2]]), ["note": "leave at door", "n": 2])
        XCTAssertNil(FeedSandbox.edits(from: ["action": "send"]), "a card can't act")
        XCTAssertNil(FeedSandbox.edits(from: ["edits": [String: Any]()]))
        XCTAssertNil(FeedSandbox.edits(from: ["edits": ["big": String(repeating: "x", count: 30_000)]]))
        XCTAssertNil(FeedSandbox.edits(from: "edits"))
    }
}

/// Lets the invite test name the generated enum's `none` without clashing with Optional.none.
private typealias FeedInviteResponse = Studio.FeedInvitePayloadResponse
