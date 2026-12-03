import XCTest
import os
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
        guard case .text(let markdown, let html) = FeedBody(try item("text", #"{"markdown":"**Ready**"}"#)) else { return XCTFail() }
        XCTAssertEqual(markdown, "**Ready**")
        XCTAssertNil(html)
    }

    /// An update's HTML body travels beside its Markdown; blank HTML is none.
    func testTextWithHTML() throws {
        guard case .text(let markdown, let html) = FeedBody(try item("text", #"{"markdown":"Fallback","html":"<h2>Atlas</h2><p>On track</p>"}"#)) else { return XCTFail() }
        XCTAssertEqual(markdown, "Fallback")
        XCTAssertEqual(html, "<h2>Atlas</h2><p>On track</p>")
        guard case .text(_, let blank) = FeedBody(try item("text", #"{"markdown":"m","html":"  "}"#)) else { return XCTFail() }
        XCTAssertNil(blank)
    }

    func testBrief() throws {
        let payload = #"{"lead":"Big day","sections":[{"label":"AI labs","accent":"violet","items":[{"title":"A model ships","summary":"It **wins**.","source":"Blog","links":[{"label":"Post","url":"https://example.com/p"}]},{"title":"Second","summary":"s"}]},{"label":"Odd","accent":"teal","items":[{"title":"T","summary":"s"}]}]}"#
        let item = try item("brief", payload)
        guard case .brief(let p) = FeedBody(item) else { return XCTFail() }
        XCTAssertEqual(p.lead, "Big day")
        XCTAssertEqual(p.sections?.first?.accent, .violet)
        XCTAssertEqual(p.sections?.last?.accent, .unknown("teal"), "an accent from a newer server still decodes")
        XCTAssertEqual(p.sections?.first?.items?.first?.links?.first?.url, "https://example.com/p")
        XCTAssertEqual(FeedHomeFormat.briefLine(item), "3 items across 2 sections")
        XCTAssertEqual(FeedHomeFormat.line(item), "3 items across 2 sections")
        // No section with an item: the plain fallback.
        guard case .fallback = FeedBody(try self.item("brief", #"{"sections":[]}"#)) else { return XCTFail("an empty brief falls back") }
    }

    /// A summary's inline Markdown: bold, italic, code and https links read; other links keep their label as text; block syntax stays text.
    func testBriefSummaryInlineMarkdown() {
        let text = FeedBriefText.inline("**Bold** *it* `code` [safe](https://example.com/a) [plain](http://example.com) [js](javascript:alert(1))\n# not a heading")
        XCTAssertEqual(String(text.characters), "Bold it code safe plain js\n# not a heading")
        let links = text.runs.compactMap(\.link)
        XCTAssertEqual(links, [URL(string: "https://example.com/a")!])
        XCTAssertNotNil(text.runs.first { String(text[$0.range].characters) == "Bold" }?.inlinePresentationIntent?.contains(.stronglyEmphasized))
        XCTAssertNil(FeedBriefText.https("http://example.com"))
        XCTAssertNil(FeedBriefText.https("javascript:alert(1)"))
        XCTAssertEqual(FeedBriefText.https("https://example.com/x")?.host, "example.com")
    }

    func testCustomHTML() throws {
        let body = FeedBody(try item("custom", #"{"card":{"type":"html","html":"<p><strong>Hi</strong></p>"},"data":{"n":1},"height":200}"#))
        guard case .custom(let key, let html) = body else { return XCTFail("\(body)") }
        XCTAssertEqual(key, "fi_1|1796143350125", "cached by the item's version")
        let content = FeedCardHTML.content(html)
        XCTAssertFalse(content.dropped)
        XCTAssertEqual(content.nodes, [.element(.init(tag: "p", children: [.element(.init(tag: "strong", children: [.text("Hi")]))]))])
    }

    func testCustomMiniShowsTitleAndOpen() throws {
        guard case .mini(let id) = FeedBody(try item("custom", #"{"card":{"type":"mini","miniId":"mini_0123456789abcdef"}}"#)) else { return XCTFail() }
        XCTAssertEqual(id, "mini_0123456789abcdef")
    }

    func testMissingFieldsFallBackToTitleAndSummary() throws {
        for (kind, payload) in [("email", #"{"subject":"No sender"}"#), ("event", #"{"title":"No times"}"#),
                                ("decision", #"{"question":"One option","options":[{"id":"a","label":"A"}]}"#),
                                ("digest", #"{"entries":[]}"#), ("text", #"{"markdown":""}"#), ("future_kind", "{}")] {
            guard case .fallback = FeedBody(try item(kind, payload)) else { return XCTFail(kind) }
        }
    }

    func testAnOlderServersItemGetsItsActionsFromPrimarySecondaryAndDone() throws {
        let join = try item("event", #"{"title":"Standup","start":1796200000000,"end":1796200900000}"#)
        var linked = join
        linked.primary = Studio.FeedItemPrimary(id: "join", label: "Join", href: "https://meet.example.com/abc")
        // An event's call link closes the item once open, through feed.done (an older server's feed.act refuses links).
        let primary = try XCTUnwrap(linked.cardActions.first)
        XCTAssertEqual(primary.kind, .link)
        XCTAssertTrue(primary.closesAtOnce)
        XCTAssertTrue(primary.viaDone)
        // A link secondary only opens; a publisher's primary goes to it.
        XCTAssertEqual(join.cardActions.map(\.id), ["send", "open", "done", "snooze"])
        XCTAssertFalse(join.cardActions[1].closesAtOnce)
        XCTAssertEqual(join.cardActions[0].kind, .agent)
        // Done is its finish and right swipe; it has no Won't do.
        XCTAssertEqual(join.finishAction?.id, "done")
        XCTAssertEqual(join.swipeRight.map(\.id), ["done"])
        XCTAssertNil(join.wontDoAction)
    }

    func testAnOkPrimaryShowsAloneAndAWorkPrimaryKeepsItsSecond() throws {
        let brief = try item("brief", #"{"sections":[{"label":"AI","items":[{"title":"A","summary":"B"}]}]}"#, extra: #"""
        ,"actions":[{"id":"read","label":"OK","type":"close","outcome":"read"},{"id":"save_page","label":"Save as page","type":"agent","outcome":"saved","key":"p"},
         {"id":"snooze","label":"Snooze","type":"snooze","key":"s"},{"id":"wont_do","label":"Won't do","type":"close","outcome":"wont_do","key":"w","asks":"reason"}],
         "finish":"read","swipe":["read"],"closedAs":null
        """#)
        // OK closes it read, so the row is OK and ⋯ (Save as page, Snooze, Won't do in it).
        XCTAssertTrue(try XCTUnwrap(brief.cardActions.first).isOk)
        XCTAssertEqual(brief.rowButtons, 1)
        XCTAssertEqual(brief.cardActions.dropFirst(brief.rowButtons).map(\.id), ["save_page", "snooze", "wont_do"])
        // A publisher's own primary keeps its second button (an older server's Done too).
        let task = try item("task", #"{"text":"Renew"}"#, extra: #"""
        ,"actions":[{"id":"complete","label":"Complete","type":"close","outcome":"done"},{"id":"snooze","label":"Snooze","type":"snooze","key":"s"}],
         "finish":"complete","swipe":["complete"],"closedAs":null
        """#)
        XCTAssertFalse(try XCTUnwrap(task.cardActions.first).isOk)
        XCTAssertEqual(task.rowButtons, 2)
        let older = try item("event", #"{"title":"Standup","start":1796200000000,"end":1796200900000}"#)
        XCTAssertEqual(older.rowButtons, 2)
    }

    func testAnInboxRowSwipesThePrimaryOneWayAndTheSecondTheOther() throws {
        let mail = try item("email", #"{"from":{"name":"Ines"},"subject":"Hi","received":1796143350125,"body":"Hi"}"#, extra: #"""
        ,"actions":[{"id":"send","label":"Send reply","type":"agent","outcome":"sent"},{"id":"archive","label":"Archive","type":"agent","outcome":"archived","key":"a"},
         {"id":"snooze","label":"Snooze","type":"snooze","key":"s"},{"id":"wont_do","label":"Won't reply","type":"close","outcome":"wont_do","key":"w","asks":"reason"}],
         "finish":"archive","swipe":["archive"],"closedAs":null
        """#)
        // The server's order stands: the first is the primary, the second beside it.
        let swipes = mail.rowSwipes(primaryBlocked: false)
        XCTAssertEqual(swipes.primary?.id, "send")
        XCTAssertEqual(swipes.second?.id, "archive")
        XCTAssertEqual(mail.secondAction?.id, "archive")
        XCTAssertTrue(swipes.snooze)
        XCTAssertEqual(swipes.wontDo?.id, "wont_do")
        // A primary that can't go yet isn't swipeable; the rest still are.
        let blocked = mail.rowSwipes(primaryBlocked: true)
        XCTAssertNil(blocked.primary)
        XCTAssertEqual(blocked.second?.id, "archive")
        // While the publisher has one action, no other goes to it.
        var working = mail
        working.working = Studio.FeedItemWorking(actionId: "send", at: 1)
        XCTAssertNil(working.rowSwipes(primaryBlocked: false).primary)
        XCTAssertNil(working.rowSwipes(primaryBlocked: false).second)
        XCTAssertEqual(working.rowSwipes(primaryBlocked: false).wontDo?.id, "wont_do", "Won't do closes at once")

        // An OK primary swipes alone; Won't do is the other way, once.
        let brief = try item("brief", #"{"sections":[{"label":"AI","items":[{"title":"A","summary":"B"}]}]}"#, extra: #"""
        ,"actions":[{"id":"read","label":"OK","type":"close","outcome":"read"},{"id":"wont_do","label":"Won't do","type":"close","outcome":"wont_do","asks":"reason"},
         {"id":"snooze","label":"Snooze","type":"snooze","key":"s"}],"finish":"read","swipe":["read"],"closedAs":null
        """#)
        let okSwipes = brief.rowSwipes(primaryBlocked: false)
        XCTAssertEqual(okSwipes.primary?.id, "read")
        XCTAssertNil(okSwipes.second)
        XCTAssertEqual(okSwipes.wontDo?.id, "wont_do")

        // A second that is Won't do or Snooze isn't offered twice.
        let task = try item("task", #"{"text":"Renew"}"#, extra: #"""
        ,"actions":[{"id":"complete","label":"Complete","type":"close","outcome":"done"},{"id":"snooze","label":"Snooze","type":"snooze","key":"s"},
         {"id":"wont_do","label":"Won't do","type":"close","outcome":"wont_do","asks":"reason"}],"finish":"complete","swipe":["complete"],"closedAs":null
        """#)
        let taskSwipes = task.rowSwipes(primaryBlocked: false)
        XCTAssertEqual(taskSwipes.second?.kind, .snooze)
        XCTAssertFalse(taskSwipes.snooze)
        XCTAssertEqual(taskSwipes.wontDo?.id, "wont_do")
    }

    func testAFullSwipeRunsOnlyTheAllowlist() throws {
        func action(_ id: String, _ type: String = "agent", outcome: String? = nil, href: String? = nil, confirm: String? = nil,
                    asks: Studio.FeedItemActionsItemAsks? = nil) throws -> FeedCardAction {
            let types: [String: Studio.FeedItemActionsItemType] = ["agent": .agent, "close": .close, "snooze": .snooze, "link": .link]
            let type = types[type] ?? .agent
            return try XCTUnwrap(FeedCardAction(Studio.FeedItemActionsItem(id: id, label: id, type: type, href: href, outcome: outcome,
                                                                           confirm: confirm, asks: asks)))
        }
        // It asks first: a confirm, a reason, recipients, Snooze's picker.
        XCTAssertTrue(try action("nudge", outcome: "sent", confirm: "Send it?").fullSwipeSafe)
        XCTAssertTrue(try action("forward", outcome: "forwarded", asks: .recipients).fullSwipeSafe)
        XCTAssertTrue(try action("wont_do", "close", outcome: "wont_do", asks: .reason).fullSwipeSafe)
        XCTAssertTrue(try action("snooze", "snooze").fullSwipeSafe)
        // It closes at once, with the phone's Undo: OK, Done, Complete, a call link that marks it done.
        XCTAssertTrue(try action("ok", "close", outcome: "read").fullSwipeSafe)
        XCTAssertTrue(try action("complete", "close", outcome: "done").fullSwipeSafe)
        XCTAssertTrue(try action("join", "link", outcome: "done", href: "https://meet.example.com/a").fullSwipeSafe)
        // Archive and Mark read: no Undo on the phone (the publisher does them), on the list on purpose.
        XCTAssertTrue(try action("archive", outcome: "archived").fullSwipeSafe)
        XCTAssertTrue(try action("read", outcome: "read").fullSwipeSafe)
        // Everything else is only shown: an outcome alone doesn't make it safe.
        XCTAssertFalse(try action("mark_read", outcome: "read").fullSwipeSafe, "only the exact ids")
        XCTAssertFalse(try action("archive_all", outcome: "archived").fullSwipeSafe)
        XCTAssertFalse(try action("apply").fullSwipeSafe, "a publisher's own, with no outcome")
        XCTAssertFalse(try action("publish", outcome: "published").fullSwipeSafe)
        XCTAssertFalse(try action("open", "link", href: "https://example.com").fullSwipeSafe, "a link that doesn't close")
        // What sends never goes by a full swipe without a confirm, even when it closes at once.
        for id in ["send", "reply", "nudge", "respond", "forward", "merge"] {
            XCTAssertFalse(try action(id, outcome: "sent").fullSwipeSafe, id)
            XCTAssertFalse(try action(id, "close", outcome: "done").fullSwipeSafe, "\(id) closes, but sends")
        }

        let mail = try item("email", #"{"from":{"name":"Ines"},"subject":"Hi","received":1796143350125,"body":"Hi"}"#, extra: #"""
        ,"actions":[{"id":"send","label":"Send reply","type":"agent","outcome":"sent"},{"id":"archive","label":"Archive","type":"agent","outcome":"archived"}],
         "finish":"archive","swipe":["archive"],"closedAs":null
        """#)
        XCTAssertEqual(mail.rowSwipes(primaryBlocked: false).primary?.id, "send", "Send reply is still swiped to")
        XCTAssertFalse(mail.rowSwipes(primaryBlocked: false).primaryFullSwipe, "but never run by a full swipe")
        let archiveFirst = try item("email", #"{"from":{"name":"Ines"},"subject":"Hi","received":1796143350125,"body":"Hi"}"#, extra: #"""
        ,"actions":[{"id":"archive","label":"Archive","type":"agent","outcome":"archived"},{"id":"send","label":"Send reply","type":"agent","outcome":"sent"}],
         "finish":"archive","swipe":["archive"],"closedAs":null
        """#)
        XCTAssertTrue(archiveFirst.rowSwipes(primaryBlocked: false).primaryFullSwipe, "Archive stays a full swipe")
        // An older server's publisher primary (Send, no outcome) is only shown.
        XCTAssertFalse(try item("task", #"{"text":"Renew"}"#).rowSwipes(primaryBlocked: false).primaryFullSwipe)
        // Sent from here and not yet answered: nothing more for the publisher.
        let acting = mail.rowSwipes(primaryBlocked: false, acting: true)
        XCTAssertNil(acting.primary)
        XCTAssertNil(acting.second)
    }

    func testTheServersActionsComeInOrderWithTheirSteps() throws {
        let actions = #"""
        ,"actions":[{"id":"send","label":"Send reply","type":"agent","outcome":"sent"},{"id":"archive","label":"Archive","type":"agent","outcome":"archived","key":"a"},
         {"id":"forward","label":"Forward","type":"script","script":"mail","outcome":"forwarded","asks":"recipients"},{"id":"snooze","label":"Snooze","type":"snooze","key":"s"},
         {"id":"teleport","label":"Teleport","type":"teleport"},{"id":"wont_do","label":"Won't reply","type":"close","outcome":"wont_do","key":"w","asks":"reason"}],
         "finish":"archive","swipe":["archive"],"closedAs":null
        """#
        let mail = try item("email", #"{"from":{"name":"Ines"},"subject":"Hi","received":1796143350125,"body":"Hi","forwardTo":[{"name":"Theo Lind","address":"theo@example.com"},{"address":"no-at"}]}"#, extra: actions)
        // A type this build doesn't know is left off.
        XCTAssertEqual(mail.cardActions.map(\.id), ["send", "archive", "forward", "snooze", "wont_do"])
        XCTAssertEqual(mail.cardActions[2].ask, .recipients)
        XCTAssertTrue(mail.cardActions[2].needsPublisher)
        XCTAssertEqual(mail.finishAction?.id, "archive")
        XCTAssertEqual(mail.swipeRight.map(\.id), ["archive"])
        let wontDo = try XCTUnwrap(mail.wontDoAction)
        XCTAssertTrue(wontDo.closesAtOnce)
        XCTAssertEqual(wontDo.ask, .reason)
        XCTAssertEqual(mail.forwardSuggestions.map(\.address), ["theo@example.com", "no-at"])
        XCTAssertFalse(FeedRecipient.valid("no-at"))
        XCTAssertTrue(FeedRecipient.valid("theo@example.com"))
        // The server's rule: one address, so no list separators.
        XCTAssertFalse(FeedRecipient.valid("theo@example.com,ines@example.com"))
        XCTAssertFalse(FeedRecipient.valid("theo@example.com;"))
        XCTAssertFalse(FeedRecipient.valid("Theo <theo@example.com>"))
        // 320 as the server counts: UTF-16 units, so an emoji takes two.
        let fits = String(repeating: "a", count: 300) + "@example.com" + String(repeating: "b", count: 8)
        XCTAssertEqual(fits.utf16.count, 320)
        XCTAssertTrue(FeedRecipient.valid(fits))
        let over = String(repeating: "a", count: 303) + "😀😀😀😀@example.com"
        XCTAssertEqual(over.count, 319, "under 320 characters…")
        XCTAssertFalse(FeedRecipient.valid(over), "…but 323 UTF-16 units")
    }

    func testForwardTakesAtMostTwentyRecipients() {
        XCTAssertNil(FeedRecipient.countProblem(20))
        XCTAssertEqual(FeedRecipient.countProblem(21), "Forward to at most 20 people.")
    }

    func testALookupKeepsFullAddressesOnceAndSaysWhenThereIsNone() {
        let output = Studio.FeedRecipientsSearchOutput(people: [
            .init(name: "Ines Varga", address: "ines@example.com"), .init(address: "INES@example.com"), .init(name: "", address: "theo@example.com"),
            .init(name: "No dot", address: "nodot@localhost"), .init(name: "Nobody"),
        ], available: true, note: nil)
        let found = FeedRecipientLookup(output)
        XCTAssertEqual(found.people, [FeedRecipient(name: "Ines Varga", address: "ines@example.com"), FeedRecipient(address: "theo@example.com")])
        XCTAssertTrue(found.available)
        let many = FeedRecipientLookup(.init(people: (0..<30).map { .init(address: "p\($0)@example.com") }, available: true))
        XCTAssertEqual(many.people.count, 20)
        let none = FeedRecipientLookup(.init(people: [], available: false, note: "No contacts for this token."))
        XCTAssertFalse(none.available)
        XCTAssertEqual(none.note, "No contacts for this token.")
        // An older server's answer without `available` reads as none, so the sheet stops asking.
        XCTAssertFalse(FeedRecipientLookup(.init()).available)
    }

    @MainActor
    func testABusyLookupKeepsTheLastPeopleAndAsksOnceMore() async {
        let ines = FeedRecipient(name: "Ines Varga", address: "ines@example.com")
        var answers: [FeedRecipientLookup?] = []
        var asked: [String] = []
        let lookup: @MainActor (String) async -> FeedRecipientLookup? = { query in
            asked.append(query)
            return answers.isEmpty ? nil : answers.removeFirst()
        }
        // Busy, then found: the retry's people.
        answers = [FeedRecipientLookup(busy: true), FeedRecipientLookup(people: [ines])]
        var outcome = await FeedRecipientLookup.ask("ines", retryPause: .zero, lookup)
        XCTAssertEqual(outcome, .found([ines]))
        XCTAssertEqual(asked, ["ines", "ines"])
        // Busy twice: keep the last people, and no third try.
        asked = []
        answers = [FeedRecipientLookup(busy: true), FeedRecipientLookup(busy: true), FeedRecipientLookup(people: [ines])]
        outcome = await FeedRecipientLookup.ask("ines", retryPause: .zero, lookup)
        XCTAssertEqual(outcome, .keep)
        XCTAssertEqual(asked.count, 2)
        // A failed call keeps them too; a publisher with none stops the asking.
        answers = []
        outcome = await FeedRecipientLookup.ask("ines", retryPause: .zero, lookup)
        XCTAssertEqual(outcome, .keep)
        answers = [FeedRecipientLookup(available: false, note: "No contacts for this token.")]
        outcome = await FeedRecipientLookup.ask("ines", retryPause: .zero, lookup)
        XCTAssertEqual(outcome, .off("No contacts for this token."))
        // The server's busy flag reads through.
        XCTAssertTrue(FeedRecipientLookup(.init(people: [], available: true, busy: true)).busy)
        XCTAssertFalse(FeedRecipientLookup(.init(people: [], available: true)).busy)
    }

    func testForwardListsTheCardsSuggestionsThenContactsNotAlreadyThere() {
        let theo = FeedRecipient(name: "Theo Lind", address: "theo@example.com")
        let sam = FeedRecipient(name: "Sam Ortiz", address: "sam@example.com")
        let theodora = FeedRecipient(name: "Theodora Park", address: "theodora@example.com")
        let found = [FeedRecipient(name: "Theo Lind", address: "THEO@example.com"), theodora]
        var listed = FeedRecipientLookup.listed(suggestions: [theo, sam], found: found, chosen: [], typed: "theo")
        XCTAssertEqual(listed.suggested, [theo])
        XCTAssertEqual(listed.contacts, [theodora], "Theo is suggested already, in any case")
        listed = FeedRecipientLookup.listed(suggestions: [theo, sam], found: found, chosen: [theodora], typed: "theo")
        XCTAssertEqual(listed.contacts, [], "a chosen contact isn't offered again")
        let many = (0..<20).map { FeedRecipient(address: "p\($0)@example.com") }
        listed = FeedRecipientLookup.listed(suggestions: Array(many.prefix(6)), found: many, chosen: [], typed: "")
        XCTAssertEqual(listed.suggested.count, 5)
        XCTAssertEqual(listed.suggested.count + listed.contacts.count, FeedRecipientLookup.shown)
    }

    func testReplyGoesElsewhereOnlyWhenReplyToIsNotTheSender() {
        var payload = Studio.FeedEmailPayload(from: .init(name: "Ines", address: "ines@example.com"))
        XCTAssertEqual(payload.replyElsewhere, [])
        payload.replyTo = [.init(address: "INES@example.com")]
        XCTAssertEqual(payload.replyElsewhere, [], "the sender, in other case")
        payload.replyTo = [.init(address: "ines@example.com"), .init(name: "Billing", address: "billing@example.com")]
        XCTAssertEqual(payload.replyElsewhere, ["billing@example.com"])
    }

    func testWhatAnActionAskedForGoesAsTheContractsInput() {
        XCTAssertNil(FeedActionInput.reason(from: "  \n "))
        XCTAssertEqual(FeedActionInput.reason(from: " Not\n mine ")?.json, ["reason": "Not mine"])
        XCTAssertEqual(FeedActionInput.reason(from: String(repeating: "x", count: 250)), .reason(String(repeating: "x", count: 200)))
        let forward = FeedActionInput.forward(to: [FeedRecipient(name: "Theo Lind", address: "theo@example.com"), FeedRecipient(address: "ines@example.com")], note: "  ")
        XCTAssertEqual(forward.json, ["forward": ["to": [["name": "Theo Lind", "address": "theo@example.com"], ["address": "ines@example.com"]]]])
        XCTAssertEqual(FeedRecipient.words([FeedRecipient(name: "Theo Lind", address: "t@example.com"), FeedRecipient(address: "i@example.com"), FeedRecipient(address: "d@example.com")]),
                       "Theo Lind, i@example.com and d@example.com")
        XCTAssertEqual(FeedCardAction.outcomeWords("wont_do"), "Won't do")
        XCTAssertEqual(FeedCardAction.outcomeWords("already_archived"), "Already archived")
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
        XCTAssertEqual(items.count, 15)
        for item in items {
            let fallback: Bool
            if case .fallback = FeedBody(item) { fallback = true } else { fallback = false }
            XCTAssertEqual(fallback, item.id == "fd_broken", item.id ?? "")
        }
    }
}

/// The custom card's allowlist, as the desktop's (feed-ui.test.tsx, "custom HTML card"):
/// the same markup, the same hostile cases.
final class FeedCardHTMLTests: XCTestCase {
    /// What would be drawn, written back as HTML, to search for anything that got through.
    private func shown(_ nodes: [FeedCardHTML.Node]) -> String {
        nodes.map { node in
            switch node {
            case .text(let text): return text
            case .element(let e):
                var attributes = ""
                if let colspan = e.colspan { attributes += " colspan=\"\(colspan)\"" }
                if let src = e.src { attributes += " src=\"\(src)\"" }
                if let alt = e.alt { attributes += " alt=\"\(alt)\"" }
                return "<\(e.tag)\(attributes)>" + shown(e.children) + "</\(e.tag)>"
            }
        }.joined()
    }

    private func find(_ tag: String, in nodes: [FeedCardHTML.Node]) -> FeedCardHTML.Element? {
        for node in nodes {
            guard case .element(let e) = node else { continue }
            if e.tag == tag { return e }
            if let inner = find(tag, in: e.children) { return inner }
        }
        return nil
    }

    private func text(_ e: FeedCardHTML.Element?) -> String { shown(e?.children ?? []).replacingOccurrences(of: #"<[^>]+>"#, with: "", options: .regularExpression) }

    func testDrawsTheAllowlist() {
        let content = FeedCardHTML.content(#"<h2>Arrives Thu</h2><p><strong>10 AM</strong> to <em>2 PM</em></p><ul><li>Sign</li></ul><table><tbody><tr><td colspan="2">Box</td></tr></tbody></table><img alt="box" src="data:image/png;base64,AAAA">"#)
        XCTAssertFalse(content.dropped)
        XCTAssertEqual(text(find("h2", in: content.nodes)), "Arrives Thu")
        XCTAssertEqual(text(find("strong", in: content.nodes)), "10 AM")
        XCTAssertEqual(find("td", in: content.nodes)?.colspan, 2)
        XCTAssertEqual(find("img", in: content.nodes)?.src, "data:image/png;base64,AAAA")
        XCTAssertEqual(find("img", in: content.nodes)?.alt, "box")
    }

    func testDropsHostileMarkupAndSaysSo() {
        let cases: [(String, String)] = [
            ("script", "<p>ok</p><script>location='https://evil.example/'</script>"),
            ("style element", "<style>@import url(https://evil.example/x.css)</style><p>ok</p>"),
            ("svg SMIL link", #"<svg><a><animate attributeName="href" to="https://evil.example/leak" begin="0s"/><rect width="9" height="9"/></a></svg><p>ok</p>"#),
            ("math", "<math><style>x</style></math><p>ok</p>"),
            ("link", #"<p>ok <a href="https://evil.example/">here</a></p>"#),
            ("attribute", #"<p style="background:u\72 l(https://evil.example/)" onclick="x()">ok</p>"#),
            ("outside image", #"<img src="https://evil.example/pixel.png"><p>ok</p>"#),
            ("srcset", #"<img src="data:image/png;base64,AAAA" srcset="data:image/png;base64,AAAA 1x, https://evil.example/x 2x"><p>ok</p>"#),
            ("form", #"<form action="https://evil.example/"><input name="q"></form><p>ok</p>"#),
            ("iframe", #"<iframe src="https://evil.example/"></iframe><p>ok</p>"#),
            ("meta refresh", #"<meta http-equiv="refresh" content="0;url=https://evil.example/"><p>ok</p>"#),
        ]
        for (name, markup) in cases {
            let content = FeedCardHTML.content(markup)
            let html = shown(content.nodes)
            XCTAssertNil(html.range(of: #"evil\.example|<script|<style|<svg|<math|<a |href=|onclick|srcset|<form|<iframe|<meta|style="#,
                                    options: [.regularExpression, .caseInsensitive]), "\(name): \(html)")
            XCTAssertTrue(html.contains("ok"), "\(name) keeps the rest: \(html)")
            XCTAssertTrue(content.dropped, "\(name) says part isn't shown")
        }
    }

    func testKeepsAnUnknownElementsText() {
        let content = FeedCardHTML.content("<div><span>Hello</span></div>")
        XCTAssertTrue(content.dropped)
        XCTAssertEqual(content.nodes, [.text("Hello")])
    }

    func testOnlyRasterDataImages() {
        XCTAssertNil(find("img", in: FeedCardHTML.content(#"<img src="data:image/svg+xml;base64,PHN2Zz4=">"#).nodes))
        XCTAssertNotNil(find("img", in: FeedCardHTML.content(#"<img src="data:image/webp;base64,AAAA">"#).nodes))
    }

    func testCapsTheNodesAndTheDepth() {
        let many = FeedCardHTML.content(String(repeating: "<p>x</p>", count: 1500))
        XCTAssertTrue(many.dropped, "past 2000 nodes")
        XCTAssertLessThanOrEqual(many.nodes.count, 1000)
        let deep = FeedCardHTML.content(String(repeating: "<ul><li>", count: 100) + "deep")
        XCTAssertTrue(deep.dropped, "nesting past the depth cap")
    }

    // MARK: Hostile sizes (Neon's re-review), on the app's 1 MB main stack

    func testTenThousandNestedDivsStayShallow() {
        let content = FeedCardHTML.content(String(repeating: "<div>", count: 10_000) + "deep" + String(repeating: "</div>", count: 10_000))
        XCTAssertTrue(content.dropped, "past the depth cap")
        XCTAssertEqual(content.nodes, [.text("deep")], "the text stays")
        let tree = FeedCardHTML.parse(String(repeating: "<div>", count: 10_000))
        XCTAssertLessThanOrEqual(tree.nodes.count, FeedCardHTML.maxDepth + 1, "deeper elements aren't kept")
    }

    func testUnmatchedTagsParseInLinearTime() {
        let html = String(repeating: "<a>", count: 25_000) + String(repeating: "</b>", count: 25_000)
        let start = Date()
        let content = FeedCardHTML.content(html)
        let elapsed = Date().timeIntervalSince(start)
        XCTAssertTrue(content.dropped)
        XCTAssertLessThan(elapsed, 0.1, "25,000 <a> and 25,000 </b> in \(elapsed)s")
    }

    func testHugeCommentsAndUnclosedRawText() {
        let start = Date()
        let one = FeedCardHTML.content("<!--" + String(repeating: "x", count: 200_000) + "--><p>ok</p>")
        let many = FeedCardHTML.content(String(repeating: "<!-- c -->", count: 20_000) + "<p>ok</p>")
        let unclosed = FeedCardHTML.content("<p>ok</p><script>" + String(repeating: "y", count: 200_000))
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.5)
        XCTAssertEqual(one.nodes, [.element(.init(tag: "p", children: [.text("ok")]))])
        XCTAssertEqual(many.nodes, [.element(.init(tag: "p", children: [.text("ok")]))])
        XCTAssertEqual(unclosed.nodes, [.element(.init(tag: "p", children: [.text("ok")]))])
        XCTAssertTrue(unclosed.dropped)
    }

    func testTheNodeCeilingStopsTheParse() {
        let tree = FeedCardHTML.parse(String(repeating: "<br>", count: 100_000))
        XCTAssertTrue(tree.truncated)
        XCTAssertLessThanOrEqual(tree.nodes.count, FeedCardHTML.maxRawNodes)
    }

    func testRawTextEndsOnlyAtItsOwnEndTag() {
        let content = FeedCardHTML.content("<script>a</scripture>b</script ><p>ok</p>")
        XCTAssertEqual(content.nodes, [.element(.init(tag: "p", children: [.text("ok")]))], "</scripture> doesn't close <script>")
    }

    func testSelfClosingSyntaxDoesntSaveADroppedElementsText() {
        for markup in ["<form/>text</form><p>ok</p>", "<button/>text</button><p>ok</p>"] {
            let content = FeedCardHTML.content(markup)
            XCTAssertEqual(content.nodes, [.element(.init(tag: "p", children: [.text("ok")]))], markup)
            XCTAssertTrue(content.dropped)
        }
    }

    func testACardShowsOnlyItsOwnVersionsParse() {
        let old = FeedCardHTML.content("<p>old</p>"), new = FeedCardHTML.content("<p>new</p>")
        XCTAssertNil(FeedCustomBody.shown(key: "i|2", cached: nil, loaded: ("i|1", old)), "a stale parse isn't drawn")
        XCTAssertEqual(FeedCustomBody.shown(key: "i|2", cached: nil, loaded: ("i|2", new)), new)
        XCTAssertEqual(FeedCustomBody.shown(key: "i|2", cached: new, loaded: ("i|1", old)), new, "the cache for this version wins")
    }

    func testDataImagesMatchAnyCase() {
        XCTAssertNotNil(find("img", in: FeedCardHTML.content(#"<img src="DATA:IMAGE/PNG;BASE64,AAAA">"#).nodes))
    }

    func testTablesListsEntitiesAndComments() {
        let content = FeedCardHTML.content("<!-- note --><p>a &amp; b &lt;c&gt; &#x2713;<p>second<ul><li>one<li>two</ul>")
        XCTAssertFalse(content.dropped, "a comment isn't content that was left out")
        XCTAssertEqual(shown(content.nodes), "<p>a & b <c> ✓</p><p>second</p><ul><li>one</li><li>two</li></ul>")
    }
}

/// Lets the invite test name the generated enum's `none` without clashing with Optional.none.
private typealias FeedInviteResponse = Studio.FeedInvitePayloadResponse

/// What a decision's Answer sends: exactly what the card shows chosen.
@MainActor
final class FeedDecisionAnswerTests: XCTestCase {
    private func decision(recommended: String? = "area", edits: String = "{}", outcome: String = "null") throws -> Studio.FeedItem {
        let recommendation = recommended.map { #","recommended":"\#($0)""# } ?? ""
        let json = """
        {"id":"fi_d","botId":"bot_a","publisher":{"type":"thread","id":"thr_a","title":"Runner"},"key":"k","kind":"decision",
         "title":"Which format?","summary":"A summary","reason":null,
         "payload":{"question":"Which format?","options":[{"id":"area","label":"By area"},{"id":"week","label":"By week"}]\(recommendation),"allowOther":true},
         "primary":{"id":"answer","label":"Answer"},"secondary":[{"id":"later","label":"Ask me later"}],
         "doneLabel":null,"link":null,"priority":"normal","state":"new","snoozeUntil":null,"expiresAt":null,
         "createdAt":1796143350125,"updatedAt":1796143350125,"feedback":null,"edits":\(edits),"working":null,"outcome":\(outcome)}
        """
        return try JSONDecoder().decode(Studio.FeedItem.self, from: Data(json.utf8))
    }

    private func store() -> FeedStore { FeedStore(botId: "bot_a", client: BBClient(baseURL: URL(string: "https://feed.invalid")!)) }

    func testAnUntouchedCardSendsTheRecommendedOption() throws {
        let item = try decision()
        let store = store()
        XCTAssertEqual(store.editText(item, "choice"), "area", "shown chosen")
        XCTAssertEqual(store.sendEdits(item, action: "answer"), ["choice": .string("area")], "and sent")
        XCTAssertNil(store.primaryBlocked(item))
    }

    func testThePicksWinAndASecondaryGetsNoDefault() throws {
        let store = store()
        let saved = try decision(edits: #"{"choice":"week"}"#)
        XCTAssertEqual(store.sendEdits(saved, action: "answer"), ["choice": .string("week")])
        let item = try decision()
        store.setEdit(item, "choice", .string("week"))
        XCTAssertEqual(store.editText(item, "choice"), "week")
        XCTAssertEqual(store.sendEdits(item, action: "answer"), ["choice": .string("week")])
        XCTAssertEqual(try self.store().sendEdits(decision(), action: "later"), [:], "a secondary gets only what was picked")
    }

    func testAnswerIsOffUntilThereIsAChoice() throws {
        let store = store()
        let item = try decision(recommended: nil)
        XCTAssertNil(store.editText(item, "choice"), "nothing shown chosen")
        XCTAssertNotNil(store.primaryBlocked(item))
        store.setEdit(item, "choice", .string("other"))
        XCTAssertNotNil(store.primaryBlocked(item), "Something else needs its words")
        store.setEdit(item, "note", .string("Both, as a table"))
        XCTAssertNil(store.primaryBlocked(item))
        XCTAssertNil(try store.primaryBlocked(decision(recommended: nil, edits: #"{"choice":"week"}"#)))
    }

    func testPickingAgainClearsAFailedNote() throws {
        let store = store()
        let item = try decision(outcome: #"{"ok":false,"note":"Your answer came through without a chosen option.","at":5}"#)
        XCTAssertNotNil(store.failedOutcome(item))
        store.setEdit(item, "choice", .string("week"))
        XCTAssertNil(store.failedOutcome(item), "stale once the user picks again")
        let later = try decision(outcome: #"{"ok":false,"note":"Publisher is gone.","at":9,"gone":true}"#)
        XCTAssertNotNil(store.failedOutcome(later), "a new failure shows")
    }

    func testOnlyDecisionsHaveDefaults() throws {
        let json = #"{"id":"fi_e","kind":"email","payload":{"recommended":"x"},"primary":{"id":"send","label":"Send"}}"#
        let email = try JSONDecoder().decode(Studio.FeedItem.self, from: Data(json.utf8))
        XCTAssertEqual(email.defaultEdits, [:])
        XCTAssertNil(email.primaryBlocked([:]))
    }
}

/// The page a text card's HTML body is drawn in: the desktop's stylesheet,
/// the look's tokens, Dynamic Type's size, no script, and links out.
final class FeedHTMLPageTests: XCTestCase {
    private let look = Look(theme: LookCatalog.shared.theme(LookTheme.onAirId), scheme: .dark)

    func testThePageHasTheStylesheetTheTokensAndANonceOnlyCSP() {
        let page = FeedHTMLPage.document(html: "<h2>Atlas</h2>", tokens: FeedHTMLPage.tokens(look), fontSize: 15, nonce: "n0nce")
        XCTAssertTrue(page.contains(#"content="default-src 'none'; img-src 'none'; style-src 'nonce-n0nce'""#), "no script, no other style, no images")
        XCTAssertEqual(page.components(separatedBy: #"<style nonce="n0nce">"#).count - 1, 2, "only its own two style blocks")
        XCTAssertTrue(page.contains(FeedHTMLStyleSheet.css), "the desktop's stylesheet, as is")
        XCTAssertTrue(page.contains("--foreground:\(look.tokens.ink);"))
        XCTAssertTrue(page.contains("--warning-text:\(look.tokens.warningText);"))
        XCTAssertTrue(page.contains("color-scheme:dark"))
        XCTAssertTrue(page.contains(".feed-html{--fh-size:15.00px}"))
        XCTAssertTrue(page.contains(#"<body><div class="feed-html"><h2>Atlas</h2></div></body>"#))
    }

    func testImagesAreOffUntilTheUserLoadsThem() {
        let html = #"<p>Latency</p><figure><img src="https://cdn.example.org/a.png?x=1&amp;y=2" alt="p95 &quot;week&quot;" loading="lazy" decoding="async" referrerpolicy="no-referrer"><figcaption>Week</figcaption></figure><IMG src="https://example.com/b.png">"#
        XCTAssertTrue(FeedHTMLPage.hasImages(html))
        XCTAssertFalse(FeedHTMLPage.hasImages("<p>&lt;img src=x&gt; is text</p>"), "escaped text isn't an image")
        let off = FeedHTMLPage.document(html: html, tokens: FeedHTMLPage.tokens(look), fontSize: 15, nonce: "n")
        XCTAssertTrue(off.contains("img-src 'none';"), "the CSP loads no image")
        XCTAssertFalse(off.lowercased().contains("<img"), "no image tag in the page")
        XCTAssertTrue(off.contains(#"<figure><span class="img-off">Image from cdn.example.org</span><figcaption>Week</figcaption></figure>"#))
        XCTAssertTrue(off.contains(#"<span class="img-off">Image from example.com</span>"#))
        let on = FeedHTMLPage.document(html: html, tokens: FeedHTMLPage.tokens(look), fontSize: 15, images: true, nonce: "n")
        XCTAssertTrue(on.contains("img-src https:;"), "after Load images: https images")
        XCTAssertTrue(on.contains(#"<img src="https://cdn.example.org/a.png?x=1&amp;y=2""#))
        XCTAssertFalse(on.contains("img-off\""))
        // A placeholder's text is escaped, whatever the source says.
        XCTAssertEqual(FeedHTMLPage.imageHost("not a url"), "the web")
        XCTAssertEqual(FeedHTMLPage.imagesOff(#"<img src="https://ex&lt;b&gt;.com/">"#).contains("<b>"), false)
        XCTAssertTrue(FeedHTMLStyleSheet.css.contains(".img-off"))
    }

    func testTheTokensFollowTheLookAndOnlyHexColorsGetIn() {
        let light = Look(theme: LookCatalog.shared.theme(LookTheme.onAirId), scheme: .light)
        XCTAssertEqual(FeedHTMLPage.tokens(light).dark, light.colorScheme == .dark)
        var odd = look
        odd.tokens.ink = "red;}body{display:none"
        XCTAssertFalse(FeedHTMLPage.tokens(odd).values.contains { $0.0 == "--foreground" }, "a value that isn't a hex color stays out")
    }

    func testTheTextGrowsWithDynamicType() {
        XCTAssertLessThan(FeedHTMLPage.fontSize(.large), FeedHTMLPage.fontSize(.xxxLarge))
        XCTAssertLessThan(FeedHTMLPage.fontSize(.xxxLarge), FeedHTMLPage.fontSize(.accessibility3))
    }

    func testLinksOpenOutsideAndNothingElseLoads() {
        let https = URL(string: "https://example.com/atlas")!
        XCTAssertEqual(FeedHTMLPage.decide(url: URL(string: "about:blank"), linkActivated: false, mainFrame: true), .allow, "the page itself")
        XCTAssertEqual(FeedHTMLPage.decide(url: https, linkActivated: true, mainFrame: true), .open(https))
        XCTAssertEqual(FeedHTMLPage.decide(url: https, linkActivated: false, mainFrame: false), .open(https), "a new-window link")
        XCTAssertEqual(FeedHTMLPage.decide(url: https, linkActivated: false, mainFrame: true), .cancel, "no load the user didn't tap")
        for bad in ["javascript:alert(1)", "http://example.com", "file:///etc/hosts", "data:text/html,x", "bblook://x"] {
            XCTAssertEqual(FeedHTMLPage.decide(url: URL(string: bad), linkActivated: true, mainFrame: true), .cancel, bad)
        }
        XCTAssertEqual(FeedHTMLPage.decide(url: nil, linkActivated: true, mainFrame: true), .cancel)
    }

    func testTheStylesheetHasStudiosClasses() {
        for name in ["callout", "warn", "success", "danger", "badge", "stats", "stat", "label", "value", "kv", "cols", "muted", "blue", "green", "amber", "violet", "red", "gray"] {
            XCTAssertTrue(FeedHTMLStyleSheet.css.contains(".\(name)"), name)
        }
    }
}


/// One action at a time per item: a second tap, or a swipe and a tap, while
/// the first is on its way doesn't send it again.
@MainActor
final class FeedStoreActingTests: XCTestCase {
    func testASecondActionWhileTheFirstIsOnItsWayDoesNotRun() async throws {
        let sent = OSAllocatedUnfairLock(initialState: 0)
        let client = BBClient(baseURL: URL(string: "https://feed-acting.invalid")!)
        client.transport = { _, path, _ in
            if path.hasSuffix(Studio.Method.feed_act) {
                sent.withLock { $0 += 1 }
                try await Task.sleep(for: .milliseconds(300))
            }
            return (200, Data(#"{"ok":true,"result":{"item":null}}"#.utf8))
        }
        let store = FeedStore(botId: "bot_acting", client: client)
        let item = try JSONDecoder().decode(Studio.FeedItem.self, from: Data(#"""
        {"id":"fi_acting","botId":"bot_acting","kind":"email","title":"A","state":"new",
         "actions":[{"id":"send","label":"Send reply","type":"agent","outcome":"sent"}]}
        """#.utf8))
        let first = Task { await store.act(item, action: "send") }
        // Until the first answers, the item is busy and a second run returns at once.
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(store.busy(item))
        XCTAssertTrue(store.acting.contains("fi_acting"))
        XCTAssertNil(item.rowSwipes(primaryBlocked: false, acting: store.acting.contains("fi_acting")).primary)
        let second = await store.act(item, action: "send")
        XCTAssertFalse(second, "it says it didn't run, so the screen doesn't move on for it")
        let ran = await first.value
        XCTAssertTrue(ran)
        XCTAssertEqual(sent.withLock { $0 }, 1, "sent once")
        XCTAssertFalse(store.busy(item), "free again once answered")
        let later = await store.act(item, action: "send")
        XCTAssertTrue(later)
        XCTAssertEqual(sent.withLock { $0 }, 2, "and a later action goes")
    }
}


/// Ask about this, offline: every reply fails, and the wait still ends,
/// so the pinned actions come back.
@MainActor
final class FeedAskOfflineTests: XCTestCase {
    func testAnAnswerThatNeverComesStillEnds() async throws {
        let client = BBClient(baseURL: URL(string: "https://ask-offline.invalid")!)
        client.transport = { _, path, _ in
            if path.hasSuffix(Studio.Method.feed_ask_reply) { throw URLError(.notConnectedToInternet) }
            if path.hasSuffix(Studio.Method.feed_ask) {
                return (200, Data(#"{"ok":true,"result":{"threadId":"thr_owner","title":"Owner","askId":"ask_1"}}"#.utf8))
            }
            throw URLError(.notConnectedToInternet)
        }
        let chat = FeedAskAbout(itemId: "fi_offline", client: client)
        chat.pollEvery = .milliseconds(20)
        chat.giveUpAfter = 0.2
        chat.question = "Can we offer a discount?"
        await chat.ask(nil)
        XCTAssertEqual(chat.exchange?.done, false, "asked, and waiting")
        let deadline = Date().addingTimeInterval(3)
        while chat.exchange?.done != true, Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(chat.exchange?.done, true, "it gives up though no reply ever came")
        XCTAssertNotNil(chat.exchange?.note)
    }
}
