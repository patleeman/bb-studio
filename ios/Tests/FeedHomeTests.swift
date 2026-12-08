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

    private func row(_ id: String, at: Int? = nil, overdue: Bool = false, filters: [String] = [],
                     kind: String = "text", payload: [String: StudioJSONValue] = [:]) -> FeedHomeRow {
        FeedHomeRow(item: item(id, kind: kind, payload: payload), id: id, at: at, overdue: overdue, filters: filters)
    }

    // MARK: Rows

    func testHomeDecodesIntoRows() throws {
        let json = #"""
        {"botId":"bot_a","now":1,"day":{"start":0,"end":10,"tomorrowEnd":20,"timeZone":"UTC"},
         "next":[{"item":{"id":"fd_1","kind":"event","title":"Design sync"},"at":5,"end":8,"overdue":false,"snoozed":false,"toAnswer":false,"filters":["calendar"]},
                 {"item":{"kind":"event"},"at":6}],
         "later":[],"tomorrow":0,"inbox":[],"handled":[{"id":"h1","text":"Archived 3","who":"Comms","at":2,"undo":true}],
         "held":[],"filters":[{"id":"calendar","name":"Calendar","icon":"Calendar","count":1}]}
        """#
        let home = try JSONDecoder().decode(Studio.FeedHomeOutput.self, from: Data(json.utf8))
        let rows = (home.next ?? []).compactMap(FeedHomeRow.init)
        XCTAssertEqual(rows.map(\.id), ["fd_1"], "a row without an item id is dropped")
        XCTAssertEqual(rows.first?.at, 5)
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

    /// A brief's row reads as its count, never its Markdown, and the widget's row as its plain title.
    func testBriefRowLine() {
        let sections: StudioJSONValue = .array([
            .object(["label": .string("A"), "items": .array([.object(["title": .string("t"), "summary": .string("**s**")]), .object(["title": .string("u"), "summary": .string("s")])])]),
            .object(["label": .string("B"), "items": .array([.object(["title": .string("v"), "summary": .string("s")])])]),
        ])
        let brief = row("b", at: ms(2, 16), kind: "brief", payload: ["sections": sections])
        XCTAssertEqual(FeedHomeFormat.detail(brief, dayStart: ms(2, 0), timeZone: utc), "3 items across 2 sections")
        XCTAssertEqual(FeedHomeFormat.briefLine(item("one", kind: "brief", payload: ["sections": .array([.object(["label": .string("A"), "items": .array([.object(["title": .string("t")])])])])])), "1 item in 1 section")
        XCTAssertNil(FeedHomeFormat.briefLine(item("t")))
        XCTAssertEqual(NowNextRow(FeedHomeRow(item: item("b", kind: "brief", title: "Morning brief", payload: ["sections": sections]), id: "b", at: ms(2, 16))).title, "Morning brief")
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

    func testRowLinesShowMarkdownAsPlainText() {
        let brief = """
            The **December changelog** is ready.

            ## Sync

            - **Faster first sync** Half the time. [PR](https://example.com/pr/482)
            - [ ] Check the `export` flag
            1. Share sheet saves
            > Quoted line

            ---
            ::page{id="pg_x"}
            | a | b |
            |---|:--|
            ```
            code stays
            ```
            """
        XCTAssertEqual(FeedHomeFormat.plain(brief),
                       "The December changelog is ready. Sync Faster first sync Half the time. PR Check the export flag Share sheet saves Quoted line | a | b | code stays")
        XCTAssertEqual(FeedHomeFormat.plain("Plain, as it was"), "Plain, as it was")
        XCTAssertEqual(FeedHomeFormat.plain("#hashtag stays and 3.5 million stays"), "#hashtag stays and 3.5 million stays")
        XCTAssertEqual(FeedHomeFormat.plain("*Emphasis* at the start"), "Emphasis at the start")
        let row = FeedHomeRow(item: item("b", extra: ["summary": .string("## Today\n- **Three** posts")]), id: "b", at: 1, overdue: false, filters: [])
        XCTAssertEqual(FeedHomeFormat.detail(row, dayStart: 0, timeZone: utc), "Today Three posts")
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
        let asked = Draft(published: "Hi Ines.")
        XCTAssertEqual(FeedAskAbout.watch(asked, now: asked), .wait, "nothing changed yet")
        XCTAssertEqual(FeedAskAbout.watch(asked, now: nil), .wait)
        XCTAssertEqual(FeedAskAbout.watch(asked, now: Draft(published: "Hi Ines.", typed: "Hi Ines!")), .stop,
                       "the user's own edit ends the watch")
        XCTAssertEqual(FeedAskAbout.watch(asked, now: Draft(published: "Hi Ines. 15% off.")),
                       .edit(FeedAskAbout.Edit(before: "Hi Ines.", after: "Hi Ines. 15% off.")))
        XCTAssertEqual(FeedAskAbout.watch(asked, now: Draft(published: "Hi Ines. 15% off.", typed: "Hi Ines!")), .stop,
                       "the user typed during the answer: no Undo, even though the agent edited too")
        let typedBefore = Draft(published: "Hi Ines.", typed: "Hi Ines, thanks.")
        XCTAssertEqual(FeedAskAbout.watch(typedBefore, now: Draft(published: "Hi Ines. 15% off.", typed: "Hi Ines, thanks.")), .stop,
                       "what they typed still covers the agent's version: nothing to keep or undo")
    }

    @MainActor
    func testAnAgentEditThatLandedMidTurnShowsKeepAndUndoWhenTheAnswerEnds() {
        typealias Draft = FeedAskAbout.Draft
        let chat = FeedAskAbout(itemId: "fd_1", client: BBClient(baseURL: URL(string: "http://ask.test")!))
        var now: Draft? = Draft(published: "Hi Ines. 15% off.")
        chat.current = { now }
        // The agent's feed_update arrived before its answer finished.
        chat.answered(Draft(published: "Hi Ines."))
        XCTAssertEqual(chat.edit, FeedAskAbout.Edit(before: "Hi Ines.", after: "Hi Ines. 15% off."))
        now = Draft(published: "Hi Ines. 15% off.", typed: "Hi Ines. 15% off, thanks.")
        chat.observe(now)
        XCTAssertNil(chat.edit, "the user moved on from the agent's version: Undo no longer applies")
    }

    @MainActor
    func testAUserEditDuringTheAnswerIsNeverOfferedForUndo() {
        typealias Draft = FeedAskAbout.Draft
        let chat = FeedAskAbout(itemId: "fd_1", client: BBClient(baseURL: URL(string: "http://ask.test")!))
        var now: Draft? = Draft(published: "Hi Ines.", typed: "Hi Ines!")
        chat.current = { now }
        chat.answered(Draft(published: "Hi Ines."))
        XCTAssertNil(chat.edit)
        // The agent's edit lands afterwards: the watch already ended, so nothing offers to replace what they typed.
        now = Draft(published: "Hi Ines. 15% off.", typed: "Hi Ines!")
        chat.observe(now)
        XCTAssertNil(chat.edit)
        XCTAssertEqual(now?.shown, "Hi Ines!")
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

    func testNeedsYouActionsWithoutAConversationOpenTheApp() async {
        let handled = await NotificationActions.handleNeedsYou(NotificationActions.handled, ["serverId": "srv_1"])
        XCTAssertFalse(handled, "no threadId: the tap opens the app instead")
    }

    func testHandledClearsTheConversationsMarkAndSnoozeComesBackInAnHour() async throws {
        // A push from before the feed let needs-you go still names its conversation: the action is about that.
        let info: [AnyHashable: Any] = ["feedItemId": "fd_1", "serverId": "srv_1", "threadId": "thr_1"]
        let now = Date(timeIntervalSince1970: 1_000)

        let handled = LockScreenServer()
        let cleared = await NotificationActions.handleNeedsYou(NotificationActions.handled, info, now: now, client: handled.client)
        XCTAssertTrue(cleared)
        XCTAssertEqual(handled.calls, ["needsYou.handled", "needsYou.count"])
        XCTAssertEqual(handled.inputs.first?["threadId"], "thr_1")

        let snoozing = LockScreenServer()
        let snoozed = await NotificationActions.handleNeedsYou(NotificationActions.snooze, info, now: now, client: snoozing.client)
        XCTAssertTrue(snoozed)
        XCTAssertEqual(snoozing.calls, ["needsYou.snooze", "needsYou.count"])
        XCTAssertEqual(snoozing.inputs.first?["until"], .number(1_000_000 + 3_600_000))
    }

    func testTheBadgeFallsBackToFeedBadgeOnAnOlderServer() async throws {
        let older = LockScreenServer(missing: ["needsYou.count"])
        let count = try await older.client.needsYouCount()
        XCTAssertEqual(count, 1)
        XCTAssertEqual(older.calls, ["needsYou.count", "feed.badge"])
    }

    func testNowNextListsWhatsStillAhead() {
        let now = ms(2, 13, 48)
        let facts = NowNextFacts(timed: [
            NowNextRow(id: "o", title: "Overdue", at: ms(1, 17), overdue: true),
            NowNextRow(id: "past", title: "Standup", at: ms(2, 9), end: ms(2, 9, 15)),
            NowNextRow(id: "on", title: "Running", at: ms(2, 13, 30), end: ms(2, 14)),
            NowNextRow(id: "next", title: "Design sync", at: ms(2, 14)),
        ], timeZone: "UTC")
        let date = Date(timeIntervalSince1970: Double(now) / 1000)
        XCTAssertEqual(facts.rows(at: date, limit: 8).map(\.id), ["o", "on", "next"])
        XCTAssertEqual(facts.rows(at: date, limit: 2).map(\.id), ["o", "on"])
        XCTAssertEqual(facts.zone, utc)
    }

    func testTheLockedLockScreenWidgetSaysOnlyTheTime() {
        let date = Date(timeIntervalSince1970: Double(ms(2, 13, 48)) / 1000)
        let timed = [
            NowNextRow(id: "o", title: "Overdue", at: ms(1, 17), overdue: true),
            NowNextRow(id: "on", title: "Running", at: ms(2, 13, 30), end: ms(2, 14)),
            NowNextRow(id: "next", title: "Design sync", at: ms(2, 14)),
        ]
        XCTAssertEqual(NowNextFacts(timed: timed, timeZone: "UTC").lockedSummary(at: date), "Next 2:00")
        XCTAssertNil(NowNextFacts(timed: Array(timed.prefix(2)), timeZone: "UTC").lockedSummary(at: date), "nothing still to start")
        XCTAssertNil(NowNextFacts.empty.lockedSummary(at: date))
    }

    func testNowNextRedrawsEveryFiveMinutes() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let entries = NowNextProvider.entries(NowNextEntry(date: now, facts: .empty), now: now)
        XCTAssertEqual(entries.map { $0.date.timeIntervalSince(now) }, [0, 300, 600, 900, 1200, 1500])
    }

    // MARK: Inline triage card previews & action resolution

    func testCardPreviewExtractsEmailDraftSnippetAndBodyFallback() {
        let mail = item("e1", kind: "email", title: "Move Thursday sync?", publisher: "Comms",
                        payload: [
                            "from": .object(["name": .string("Alex Rivera")]),
                            "body": .string("Could we move Thursday's sync to **3:30 PM**?"),
                            "draft": .object(["body": .string("3:30 PM Thursday works great — I'll update the invite.")]),
                        ],
                        extra: ["summary": .string("Reply drafted"), "priority": .string("high")])

        let preview = FeedCardPreview.extract(from: mail)
        XCTAssertEqual(preview.body, "Could we move Thursday's sync to 3:30 PM?", "skips redundant marker summary and falls back to email body")
        XCTAssertEqual(preview.draftSnippet, "3:30 PM Thursday works great — I'll update the invite.")
        XCTAssertTrue(preview.hasDraft)
        XCTAssertTrue(preview.needsAttention)
        XCTAssertEqual(FeedCardPreview.sourceLabel(for: mail), "Mail · Alex Rivera")

        let edited = FeedCardPreview.extract(from: mail, editedDraft: "Let's do 4:00 PM instead.")
        XCTAssertEqual(edited.draftSnippet, "Let's do 4:00 PM instead.")

        let blankDraft = item("e2", kind: "email", title: "FYI", payload: [
            "from": .object(["name": .string("Sam")]),
            "draft": .object(["body": .string("   \n ")]),
        ], extra: ["summary": .string("Quick update on the rollout")])
        let blankPreview = FeedCardPreview.extract(from: blankDraft)
        XCTAssertEqual(blankPreview.body, "Quick update on the rollout")
        XCTAssertNil(blankPreview.draftSnippet)
        XCTAssertFalse(blankPreview.hasDraft)
    }

    func testCardPreviewExtractsBriefSectionPillsAndLeadFallback() {
        let sections: StudioJSONValue = .array([
            .object(["label": .string("AI labs"), "accent": .string("violet"), "items": .array([
                .object(["title": .string("1")]), .object(["title": .string("2")]), .object(["title": .string("3")]), .object(["title": .string("4")]),
            ])]),
            .object(["label": .string("Engineering"), "accent": .string("green"), "items": .array([
                .object(["title": .string("1")]), .object(["title": .string("2")]), .object(["title": .string("3")]),
            ])]),
            .object(["label": .string("Empty"), "accent": .string("gray"), "items": .array([])]),
            .object(["label": .string("Calendar"), "accent": .string("blue"), "items": .array([.object(["title": .string("1")])])]),
            .object(["label": .string("Markets"), "accent": .string("amber"), "items": .array([.object(["title": .string("1")])])]),
        ])
        let brief = item("b1", kind: "brief", title: "Morning brief", publisher: "Morning desk",
                         payload: ["lead": .string("An open 70B model tops **3 of 4** suites."), "sections": sections])

        let preview = FeedCardPreview.extract(from: brief)
        XCTAssertEqual(preview.body, "An open 70B model tops 3 of 4 suites.")
        XCTAssertEqual(preview.briefPills.map(\.title), ["AI labs · 4", "Engineering · 3", "Calendar · 1"])
        XCTAssertEqual(preview.briefPills.first?.accent, .violet)
        XCTAssertEqual(preview.briefOverflow, 1, "4 non-empty sections capped to 3 with +1 overflow")
        XCTAssertEqual(FeedCardPreview.sourceLabel(for: brief), "Daily Brief · Morning desk")

        let noLeadNoSummary = item("b2", kind: "brief", title: "Brief", payload: ["sections": sections], extra: ["summary": .string("")])
        XCTAssertEqual(FeedCardPreview.extract(from: noLeadNoSummary).body, "9 items across 5 sections")
    }

    func testCardPreviewSummaryFallbacksAndTimedDetail() {
        let textOnlyMarkdown = item("t1", kind: "text", title: "Release notes",
                                    payload: ["markdown": .string("## Highlights\n- **Faster** boot")],
                                    extra: ["summary": .string("")])
        XCTAssertEqual(FeedCardPreview.extract(from: textOnlyMarkdown).body, "Highlights Faster boot")

        let decision = item("d1", kind: "decision", title: "Grouping",
                            payload: ["question": .string("Group by area or week?")],
                            extra: ["summary": .string("")])
        let decisionPreview = FeedCardPreview.extract(from: decision)
        XCTAssertEqual(decisionPreview.body, "Group by area or week?")
        XCTAssertTrue(decisionPreview.needsAttention)

        let reasonOnly = item("r1", kind: "custom", title: "Package",
                              extra: ["summary": .string(""), "reason": .string("Signature needed")])
        XCTAssertEqual(FeedCardPreview.extract(from: reasonOnly).body, "Signature needed")

        let timed = FeedCardPreview.extract(from: reasonOnly, detail: "Zoom · Mara, Rui", overdue: true)
        XCTAssertEqual(timed.body, "Zoom · Mara, Rui")
        XCTAssertTrue(timed.needsAttention)

        let pr = item("pr1", kind: "github_pr", title: "Fix cache key", publisher: "GitHub",
                      payload: [
                          "title": .string("Fix cache key"),
                          "comment": .object(["body": .string("Can we guard against nil host?")]),
                          "draft": .object(["body": .string("Added a nil check in commit 2.")]),
                      ],
                      extra: ["summary": .string("Reply drafted")])
        let prPreview = FeedCardPreview.extract(from: pr)
        XCTAssertEqual(prPreview.body, "Can we guard against nil host?", "skips redundant marker summary on github_pr")
        XCTAssertEqual(prPreview.draftSnippet, "Added a nil check in commit 2.")
        XCTAssertTrue(prPreview.hasDraft)
    }

    func testCardActionSetResolvesPrimarySecondaryAndMore() {
        let emailActions: StudioJSONValue = .array([
            .object(["id": .string("send"), "label": .string("Send reply"), "type": .string("agent")]),
            .object(["id": .string("archive"), "label": .string("Archive"), "type": .string("agent")]),
            .object(["id": .string("forward"), "label": .string("Forward"), "type": .string("agent")]),
            .object(["id": .string("snooze"), "label": .string("Snooze"), "type": .string("snooze")]),
            .object(["id": .string("wont_do"), "label": .string("Won't reply"), "type": .string("close")]),
        ])
        let mail = item("e1", kind: "email", extra: ["actions": emailActions])
        let mailSet = FeedCardActionSet.resolve(for: mail)
        XCTAssertEqual(mailSet.primary?.label, "Send reply")
        XCTAssertEqual(mailSet.secondary?.label, "Archive")
        XCTAssertEqual(mailSet.more.map(\.id), ["forward", "snooze", "wont_do"])

        let okActions: StudioJSONValue = .array([
            .object(["id": .string("read"), "label": .string("OK"), "type": .string("close"), "outcome": .string("read")]),
            .object(["id": .string("save_page"), "label": .string("Save as page"), "type": .string("agent")]),
            .object(["id": .string("snooze"), "label": .string("Snooze"), "type": .string("snooze")]),
        ])
        let brief = item("b1", kind: "brief", extra: ["actions": okActions])
        let briefSet = FeedCardActionSet.resolve(for: brief)
        XCTAssertEqual(briefSet.primary?.label, "OK")
        XCTAssertEqual(briefSet.secondary?.kind, .snooze, "OK primary pairs with Snooze inline")
        XCTAssertEqual(briefSet.more.map(\.id), ["save_page"])

        let linkOnly = item("l1", kind: "text", extra: [
            "actions": .array([]),
            "link": .object(["label": .string("Open thread"), "href": .string("bb://thread/thr_1")]),
        ])
        let linkSet = FeedCardActionSet.resolve(for: linkOnly)
        XCTAssertEqual(linkSet.primary?.label, "Open thread")
        XCTAssertEqual(linkSet.primary?.kind, .link)
        XCTAssertEqual(linkSet.secondary?.kind, .snooze)
        XCTAssertTrue(linkSet.more.isEmpty)
    }
}

/// A server for the lock-screen actions: which Studio RPCs ran, with what,
/// and the badge's count. `missing`: methods it answers as unknown (an older server).
private final class LockScreenServer: @unchecked Sendable {
    let client = BBClient(baseURL: URL(string: "http://lock-screen.test")!)
    private let lock = NSLock()
    private var called: [String] = []
    private var received: [JSONValue] = []
    var calls: [String] { lock.withLock { called } }
    var inputs: [JSONValue] { lock.withLock { received } }

    init(missing: Set<String> = []) {
        client.transport = { [self] _, path, body in
            if path.hasSuffix("/mobile/http/identity") { return (200, Data(#"{"serverId":"srv_1"}"#.utf8)) }
            let method = String(path.split(separator: "/").last ?? "")
            let input = body.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }
            lock.withLock {
                called.append(method)
                if let input { received.append(input) }
            }
            if missing.contains(method) {
                return (404, Data(#"{"ok":false,"error":{"code":"unknown_method","message":"Unknown method"}}"#.utf8))
            }
            let result: JSONValue = method.hasSuffix(".count") || method == "feed.badge" ? ["count": 1] : ["ok": true]
            return (200, try JSONEncoder().encode(["ok": true, "result": result] as JSONValue))
        }
    }
}
