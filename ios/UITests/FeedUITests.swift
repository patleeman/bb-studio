import XCTest

/// Home's list, offline (`-qaFeedDemo`: synthetic items, one of every kind,
/// plus an overdue task and a meeting in 12 minutes): Now & next with the
/// now-line and Tomorrow, the Inbox, a chip, Handled for you with Clear and
/// Undo; an item opened from its row with Snooze and its toast's Undo,
/// Forward, Won't do and 👎 in two steps, Ask with the agent's edit kept or
/// undone, its draft edited above the keyboard; swipes on the rows (an
/// Inbox row's primary right to left, its second left to right); the
/// primary on the right, by the thumb; the
/// snoozed list and "Inbox clear". On the iPhone and the folded Duo (the
/// item's actions at the foot, away from the top left); the open Duo lists
/// the items on the left and opens one on the right. Needs you isn't here:
/// it is the Conversations tab's badge and its rows' marks. `FEED_OUT` keeps PNGs.
final class FeedUITests: ServerIsolatedUITestCase {
    private let app = XCUIApplication()
    private var isDuo: Bool { UIDevice.current.name.lowercased().contains("duo") }

    private func any(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }
    /// An entry of an open menu: SwiftUI doesn't pass a menu item's identifier on, so by its label.
    private func menuItem(_ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label)).firstMatch
    }

    private func launch(_ extra: [String] = [], variant: String? = nil) {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaSpacesDemo", "list", "-qaDark", "-qaFeedDemo"]
            + (variant.map { [$0] } ?? []) + extra
        app.launchOffline()
    }

    private func waitForHome(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(any("feedRow-fd_email").waitForExistence(timeout: 30), "Home's list", file: file, line: line)
    }

    /// Opens an item from its row on Home.
    private func open(_ id: String, file: StaticString = #filePath, line: UInt = #line) {
        let row = any("feedRow-\(id)")
        XCTAssertTrue(row.waitForExistence(timeout: 10), "\(id)'s row", file: file, line: line)
        row.tap()
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 10), "\(id) opens", file: file, line: line)
    }

    private func gone(_ id: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(any("feedRow-\(id)").waitForNonExistence(timeout: 10), "\(id) left the list", file: file, line: line)
    }

    // MARK: Home

    func testHomeListsNowAndNextTheInboxAndHandled() throws {
        launch()
        waitForHome()
        XCTAssertTrue(any("feedNowNext").exists, "Now & next")
        XCTAssertTrue(any("feedRow-fd_overdue").exists, "the overdue task, first")
        XCTAssertTrue(any("feedRow-fd_meeting").exists, "the meeting in 12 minutes")
        XCTAssertTrue(app.staticTexts["in 12m"].exists || app.staticTexts["in 11m"].exists, "how soon")
        XCTAssertTrue(any("feedNowLine").exists, "the now-line")
        XCTAssertFalse(any("feedNeedsYou").exists, "Needs you lives in Conversations now")
        XCTAssertTrue(app.tab("Conversations").exists, "beside Home")
        XCTAssertLessThan(any("feedRow-fd_overdue").frame.minY, any("feedRow-fd_meeting").frame.minY)
        XCTAssertLessThan(any("feedRow-fd_meeting").frame.minY, any("feedRow-fd_email").frame.minY, "Now & next above the Inbox")
        shot("home-list")

        any("feedTomorrow").tap()
        XCTAssertTrue(any("feedRow-fd_event").waitForExistence(timeout: 5), "tomorrow's 1:1, under Tomorrow")

        any("feedChip-email").tap()
        XCTAssertTrue(any("feedRow-fd_email").waitForExistence(timeout: 5))
        XCTAssertTrue(any("feedRow-fd_overdue").waitForNonExistence(timeout: 5), "Email shows only mail")
        shot("home-filter")
        any("feedChip-email").tap()
        XCTAssertTrue(any("feedRow-fd_overdue").waitForExistence(timeout: 5), "All again")

        let handled = any("feedHandled")
        for _ in 0..<8 where !handled.exists { app.swipeUp() }
        XCTAssertTrue(handled.waitForExistence(timeout: 5), "Handled for you today, at the end")
        handled.tap()
        XCTAssertTrue(any("feedHandledRow-fd_digest:e1").waitForExistence(timeout: 5), "unfolded")
        any("feedHandledUndo-fd_digest:e1").tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Undone'")).firstMatch.waitForExistence(timeout: 10),
                      "undone, and said so")
        shot("home-handled")
        // The list is lazy: Clear, at Handled's foot, exists once scrolled to.
        let clear = any("feedHandledClear")
        for _ in 0..<4 where !clear.exists { app.swipeUp() }
        clear.tap()
        XCTAssertTrue(app.staticTexts["Cleared 3 handled"].waitForExistence(timeout: 5), "the toast")
        XCTAssertTrue(handled.waitForNonExistence(timeout: 5), "cleared")
        any("feedToastUndo").tap()
        XCTAssertTrue(handled.waitForExistence(timeout: 10), "Undo brings them back")
    }

    func testSnoozeFromAnItemAndUndo() throws {
        launch()
        waitForHome()
        open("fd_email")
        XCTAssertTrue(app.staticTexts["Renewal questions for next year"].exists, "drawn as mail")
        XCTAssertTrue(any("feedReplyTo").exists, "Reply goes to someone other than the sender")
        XCTAssertEqual(any("feedPrimary").label, "Send reply")
        XCTAssertEqual(any("feedAction-archive").label, "Archive", "the second action beside it")
        shot("item-email-actions")

        // More: the publisher's actions, then Studio's Snooze and Won't do.
        any("feedMore").tap()
        for label in ["Forward", "Mark read", "Snooze", "Won't reply"] {
            XCTAssertTrue(menuItem(label).waitForExistence(timeout: 5), "\(label) in More")
        }
        shot("item-more")
        menuItem("Snooze").tap()
        let tomorrow = menuItem("Tomorrow")
        XCTAssertTrue(tomorrow.waitForExistence(timeout: 5), "the Snooze menu's times")
        XCTAssertTrue(menuItem("Pick a time").exists, "Pick a time…")
        tomorrow.tap()
        let back = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Back tomorrow at'")).firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 5), "the toast")
        XCTAssertTrue(any("feedItemScreen").waitForNonExistence(timeout: 10), "back on Home")
        XCTAssertTrue(any("feedRow-fd_invite").exists || any("feedRow-fd_pr").exists, "Home")
        // Undo within the toast's 6 seconds: back in the Inbox.
        app.buttons["feedToastUndo"].firstMatch.tap()
        XCTAssertTrue(any("feedRow-fd_email").waitForExistence(timeout: 10), "Undo brings it back")
    }

    func testWontDoWithItsReasonAndThumbsDownInTwoSteps() throws {
        launch()
        waitForHome()
        open("fd_email")
        any("feedMore").tap()
        let wontDo = menuItem("Won't reply")
        XCTAssertTrue(wontDo.waitForExistence(timeout: 5), "the email's Won't do, in More")
        wontDo.tap()
        // An alert's field and buttons don't take identifiers either.
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 5), "Won't do asks why (optional)")
        let reason = alert.textFields.firstMatch
        reason.tap()
        reason.typeText("Sam is answering her")
        shot("item-wont-do")
        alert.buttons["Won't reply"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Won't do"].waitForExistence(timeout: 5), "the toast")
        gone("fd_email")

        sleep(1)
        open("fd_pr")
        let down = any("feedDown")
        XCTAssertTrue(down.waitForExistence(timeout: 5), "👎 under the card")
        down.tap()
        XCTAssertTrue(any("feedDownPrompt").waitForExistence(timeout: 5), "step 1: What was off?")
        XCTAssertFalse(any("feedDownSend").isEnabled, "a reason first")
        any("feedReason-time").tap()
        shot("item-thumbs-down")
        any("feedDownSend").tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Got it.'")).firstMatch.waitForExistence(timeout: 5),
                      "step 2: folded into the toast's line")
        gone("fd_pr")
        any("feedToastUndo").tap()
        XCTAssertTrue(any("feedRow-fd_pr").waitForExistence(timeout: 10), "Undo brings it back")
    }

    func testForwardAsksForOneFullAddressAndConfirmsNamingThem() throws {
        launch()
        waitForHome()
        open("fd_email")
        any("feedMore").tap()
        let forward = menuItem("Forward")
        XCTAssertTrue(forward.waitForExistence(timeout: 5))
        forward.tap()
        let address = any("feedForwardAddress")
        XCTAssertTrue(address.waitForExistence(timeout: 5), "the Forward sheet")
        let sam = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Sam Ortiz'")).firstMatch
        XCTAssertTrue(sam.exists, "the publisher's suggestions")
        sam.tap()
        // A typed address must be one full address: the server's rule, said under the field.
        address.tap()
        address.typeText("ada@example.com;\n")
        XCTAssertTrue(any("feedForwardAddressProblem").waitForExistence(timeout: 5), "one address, said under the field")
        shot("forward-problem")
        address.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        address.typeText(XCUIKeyboardKey.delete.rawValue)
        XCTAssertTrue(any("feedForwardAddressProblem").waitForNonExistence(timeout: 5), "typing clears it")
        any("feedForwardNote").tap()
        any("feedForwardNote").typeText("For the renewal call")
        shot("forward-sheet")
        any("feedForwardNext").tap()
        let title = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Forward to Sam Ortiz and ada@example.com'")).firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5), "it confirms, naming the suggestion and the typed address")
        shot("forward-confirm")
        // A dialog's buttons don't take identifiers: the confirm is the one named Forward.
        let confirm = app.buttons.matching(NSPredicate(format: "label == 'Forward'")).firstMatch
        confirm.tap()
        // Sent: back on Home, where its row says Working… (the card says it too while it's still up).
        let working = NSPredicate { _, _ in self.any("feedWorking").exists || self.app.staticTexts["Working…"].exists }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: working, object: nil)], timeout: 10), .completed,
                       "Working… until the publisher forwards it")
    }

    /// Drags a row sideways from its edge: partway shows its swipe actions, all the way runs the outermost.
    private func drag(_ row: XCUIElement, leftward: Bool, full: Bool = false) {
        let from = row.coordinate(withNormalizedOffset: CGVector(dx: leftward ? 0.92 : 0.08, dy: 0.5))
        let distance = row.frame.width * (full ? 0.9 : 0.45) * (leftward ? -1 : 1)
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: distance, dy: 0)),
                   withVelocity: full ? .fast : .slow, thenHoldForDuration: 0.1)
    }

    /// Scrolls Home until the row can be touched.
    private func reach(_ id: String) -> XCUIElement {
        // The list is lazy: a row further down exists once scrolled to.
        let row = any("feedRow-\(id)")
        for _ in 0..<10 where !(row.waitForExistence(timeout: 2) && row.isHittable) { app.swipeUp() }
        XCTAssertTrue(row.isHittable, "\(id)'s row")
        return row
    }

    private func workingCount(atLeast count: Int) -> Bool {
        let predicate = NSPredicate { _, _ in self.app.staticTexts.matching(NSPredicate(format: "label == 'Working…'")).count >= count }
        return XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: nil)], timeout: 10) == .completed
    }

    func testInboxRowsSwipeThePrimaryRightToLeftAndTheSecondLeftToRight() throws {
        launch()
        waitForHome()
        // Right to left: the primary outermost, by the thumb, and Snooze beside it.
        let mail = reach("fd_email")
        drag(mail, leftward: true)
        let send = any("feedSwipe-send"), snooze = any("feedSwipeSnooze")
        XCTAssertTrue(send.waitForExistence(timeout: 5), "the primary, Send reply")
        XCTAssertTrue(snooze.exists, "Snooze beside it")
        XCTAssertGreaterThan(send.frame.midX, snooze.frame.midX, "the primary at the edge")
        XCTAssertFalse(any("feedSwipe-archive").exists, "the second is the other way")
        shot("home-swiped-primary")
        send.tap()
        XCTAssertTrue(workingCount(atLeast: 1), "Send reply sent, as its button sends it")

        // Left to right: the second action (an older server's Done), which closes it at once.
        let pr = reach("fd_pr")
        drag(pr, leftward: false)
        let done = any("feedSwipe-done")
        XCTAssertTrue(done.waitForExistence(timeout: 5), "the second action")
        XCTAssertFalse(any("feedSwipe-post").exists, "the primary is the other way")
        shot("home-swiped-second")
        done.tap()
        gone("fd_pr")

        // Snooze, beside the primary.
        let decision = reach("fd_decision")
        drag(decision, leftward: true)
        XCTAssertTrue(snooze.waitForExistence(timeout: 5))
        snooze.tap()
        gone("fd_decision")

        // A full swipe runs the primary; one with a confirm still asks first.
        let diff = reach("fd_diff")
        drag(diff, leftward: true, full: true)
        let confirm = any("feedConfirm")
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "the publisher's confirm")
        XCTAssertTrue(app.staticTexts["Apply 3 changes to FLD-219?"].exists, "naming it")
        shot("home-swiped-confirm")
        confirm.tap()
        let working = NSPredicate { _, _ in diff.label.contains("Working…") || diff.staticTexts["Working…"].exists }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: working, object: nil)], timeout: 10), .completed,
                       "Apply changes sent after the confirm")
    }

    func testAFullSwipeRunsOnlyWhatIsSafeDoneBlind() throws {
        launch()
        waitForHome()
        // Send reply sends the draft: a full swipe only shows it, and a tap runs it.
        let mail = reach("fd_email")
        drag(mail, leftward: true, full: true)
        let send = any("feedSwipe-send")
        XCTAssertTrue(send.waitForExistence(timeout: 5), "Send reply, shown")
        let sent = NSPredicate { _, _ in self.app.staticTexts["Working…"].exists }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: sent, object: nil)], timeout: 3), .timedOut,
                       "a full swipe doesn't send it")
        shot("home-fullswipe-send-shown")

        // A primary that confirms first: the full swipe asks.
        let waiting = reach("fd_waiting")
        drag(waiting, leftward: true, full: true)
        let confirm = any("feedConfirm")
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "the publisher's confirm")
        XCTAssertTrue(app.staticTexts["Send the nudge to Sam?"].exists)
        confirm.tap()
        let working = NSPredicate { _, _ in waiting.label.contains("Working…") || waiting.staticTexts["Working…"].exists }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: working, object: nil)], timeout: 10), .completed,
                       "sent after the confirm")

        // OK closes it read, with Undo: a full swipe runs it.
        let update = reach("fd_update")
        drag(update, leftward: true, full: true)
        gone("fd_update")
        XCTAssertTrue(any("feedToastUndo").waitForExistence(timeout: 5), "with Undo")
        any("feedToastUndo").tap()
        XCTAssertTrue(any("feedRow-fd_update").waitForExistence(timeout: 10), "Undo brings it back")
    }

    func testTimedRowsKeepTheFinishOnTheRightSwipe() throws {
        launch()
        waitForHome()
        drag(any("feedRow-fd_overdue"), leftward: false)
        let complete = any("feedSwipe-done")
        XCTAssertTrue(complete.waitForExistence(timeout: 5), "the finish, Complete")
        complete.tap()
        gone("fd_overdue")
    }

    func testThePrimarySitsOnTheRightByTheThumb() throws {
        launch()
        waitForHome()
        open("fd_email")
        let window = app.windows.firstMatch.frame
        let primary = any("feedPrimary"), second = any("feedAction-archive"), more = any("feedMore")
        XCTAssertTrue(primary.waitForExistence(timeout: 5))
        XCTAssertEqual(primary.label, "Send reply", "the server's first action")
        XCTAssertGreaterThan(primary.frame.minX, second.frame.maxX - 1, "the second to its left")
        XCTAssertGreaterThan(second.frame.minX, more.frame.maxX - 1, "⋯ left of both")
        XCTAssertGreaterThan(primary.frame.midX, window.midX, "on the right")
        // The folded Duo keeps a column on the right for the system's bar.
        if !isDuo { XCTAssertLessThan(window.maxX - primary.frame.maxX, 40, "at the right edge") }
        XCTAssertGreaterThanOrEqual(primary.frame.height, isDuo ? 54 : 48, "the row's full height")
        XCTAssertGreaterThanOrEqual(primary.frame.width, isDuo ? 148 : 124, "wide")
        XCTAssertGreaterThanOrEqual(primary.frame.height, second.frame.height, "the biggest target")
        // Pinned at the foot, under Ask, without scrolling.
        XCTAssertTrue(primary.isHittable, "in reach as it opens")
        XCTAssertGreaterThan(primary.frame.minY, window.height * 0.7, "at the foot")
        XCTAssertGreaterThan(primary.frame.minY, any("feedAskField").frame.maxY, "under Ask")
        shot("item-primary-right")

        // A long item scrolls above the pinned row; the row stays put.
        app.terminate()
        launch(["-qaFeedOpen", "fd_brief"])
        let pinned = any("feedPrimary")
        XCTAssertTrue(pinned.waitForExistence(timeout: 30))
        let before = pinned.frame
        XCTAssertTrue(pinned.isHittable, "in reach before scrolling")
        XCTAssertGreaterThan(before.minY, window.height * 0.7, "at the foot")
        shot("item-long-pinned-top")
        any("feedItemScreen").swipeUp()
        any("feedItemScreen").swipeUp()
        XCTAssertEqual(pinned.frame.minY, before.minY, accuracy: 1, "it stays while the item scrolls")
        XCTAssertTrue(pinned.isHittable)
        shot("item-long-pinned")

        // An OK primary shows alone, still on the right.
        app.terminate()
        launch(["-qaFeedOpen", "fd_update"])
        let ok = any("feedPrimary")
        XCTAssertTrue(ok.waitForExistence(timeout: 30))
        XCTAssertEqual(ok.label, "OK")
        XCTAssertFalse(any("feedAction-save_page").exists, "the rest in ⋯")
        XCTAssertGreaterThan(ok.frame.minX, any("feedMore").frame.maxX - 1)
        XCTAssertGreaterThan(ok.frame.midX, app.windows.firstMatch.frame.midX)
    }

    func testSnoozedListAndEmptyState() throws {
        launch(variant: "empty")
        XCTAssertTrue(any("feedEmpty").waitForExistence(timeout: 30), "the empty Inbox")
        XCTAssertTrue(app.staticTexts["Inbox clear"].exists)
        shot("home-empty")
        any("feedSnoozedLink").tap()
        XCTAssertTrue(any("feedSnoozed-fd_snoozed1").waitForExistence(timeout: 10), "the snoozed list")
        XCTAssertTrue(any("feedSnoozed-fd_snoozed2").exists)
        shot("snoozed-list")
        any("feedSnoozed-fd_snoozed1").swipeLeft()
        app.buttons["Bring back"].firstMatch.tap()
        app.goBack()
        XCTAssertTrue(any("feedRow-fd_snoozed1").waitForExistence(timeout: 10), "brought back")
    }

    // MARK: An item, whole

    func testEmailOpensWholeAndItsDraftEditsAboveTheKeyboard() throws {
        launch()
        waitForHome()
        open("fd_email")
        XCTAssertTrue(any("feedEmailMessage").waitForExistence(timeout: 5), "the latest message, whole")
        let place = app.staticTexts.matching(NSPredicate(format: "label MATCHES '[0-9]+ of 19'")).firstMatch
        XCTAssertTrue(place.waitForExistence(timeout: 5), "its place in the list")
        XCTAssertTrue(any("feedLink").exists, "the deep view")
        shot("item-email")

        let field = app.textViews["Reply"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.95)).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "the keyboard")
        field.typeText(" Talk Friday.")
        XCTAssertTrue(any("feedUndoEdits").waitForExistence(timeout: 5), "edited, with Undo edits")
        XCTAssertTrue(any("feedEditDone").exists, "Done in the bar while editing")
        let send = any("feedPrimary")
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(send.isHittable, "Send is reachable")
        XCTAssertLessThanOrEqual(send.frame.maxY, keyboard.frame.minY + 1, "Send sits above the keyboard")
        shot("item-email-editing")

        send.tap()
        XCTAssertTrue(any("feedItemScreen").waitForNonExistence(timeout: 10), "back on Home once sent")
        XCTAssertTrue(app.staticTexts["Working…"].waitForExistence(timeout: 10), "Working… until the publisher resolves it")
        shot("home-working")
    }

    func testThePinnedActionsStepAsideWhileAskHasTheKeyboard() throws {
        launch()
        waitForHome()
        open("fd_email")
        let primary = any("feedPrimary"), field = any("feedAskField")
        XCTAssertTrue(primary.waitForExistence(timeout: 5))
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the keyboard")
        XCTAssertTrue(primary.waitForNonExistence(timeout: 5), "not between Ask and the keyboard")
        XCTAssertGreaterThan(field.frame.maxY, app.keyboards.firstMatch.frame.minY - 120, "Ask sits on the keyboard")
        shot("item-ask-focused")
        // The keyboard away: the actions come back.
        // Dragged down into the keyboard, as the item's scroll view dismisses it (interactively).
        let from = app.staticTexts["Renewal questions for next year"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let keyboard = app.keyboards.firstMatch.frame
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: keyboard.maxY - 10 - from.screenPoint.y)),
                   withVelocity: .default, thenHoldForDuration: 0.05)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "the keyboard down")
        XCTAssertTrue(primary.waitForExistence(timeout: 5), "back at the foot")
    }

    func testAtAccessibilitySizesThePrimaryTakesTheFullWidth() throws {
        // AX3: the second action moves into ⋯ and the primary takes the row, under it.
        launch(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL", "-qaFeedOpen", "fd_email"])
        let primary = any("feedPrimary"), more = any("feedMore")
        XCTAssertTrue(primary.waitForExistence(timeout: 30))
        XCTAssertEqual(primary.label, "Send reply")
        // As wide as the foot: from its left margin, most of the way across.
        XCTAssertLessThan(primary.frame.minX - app.windows.firstMatch.frame.minX, 40, "from the left margin")
        XCTAssertGreaterThan(primary.frame.width, 280, "the full width")
        XCTAssertGreaterThanOrEqual(primary.frame.minY, more.frame.maxY - 1, "under ⋯")
        XCTAssertFalse(any("feedAction-archive").exists, "Archive is in ⋯")
        shot("item-ax3")
        more.tap()
        XCTAssertTrue(menuItem("Archive").waitForExistence(timeout: 5), "Archive in ⋯")
    }

    func testAskAboutAnItemAndKeepOrUndoTheAgentsEdit() throws {
        launch()
        waitForHome()
        open("fd_email")
        let field = any("feedAskField")
        XCTAssertTrue(field.waitForExistence(timeout: 5), "Ask at the foot")
        XCTAssertTrue(any("feedAskPicker").label.contains("Comms runner"), "to the item's owner by default")
        field.tap()
        field.typeText("Can we offer a discount for two years?")
        any("feedAskSend").tap()
        let answer = any("feedAskAnswer")
        XCTAssertTrue(answer.waitForExistence(timeout: 10), "the answer, in place")
        let done = NSPredicate { _, _ in answer.exists && answer.label.contains("I added a line") }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: done, object: nil)], timeout: 15), .completed, "all of it")
        XCTAssertTrue(any("feedAskKeep").waitForExistence(timeout: 10), "the agent changed the draft: Keep or Undo")
        XCTAssertTrue(app.textViews["Reply"].value.debugDescription.contains("15% off year two"), "the draft has the line")
        XCTAssertTrue(any("feedAskOpen").exists, "Open in conversation")
        shot("item-ask")
        any("feedAskUndoEdit").tap()
        XCTAssertTrue(any("feedAskKeep").waitForNonExistence(timeout: 5))
        let undone = NSPredicate { _, _ in !(self.app.textViews["Reply"].value.debugDescription.contains("15% off year two")) }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: undone, object: nil)], timeout: 5), .completed,
                       "Undo puts the draft back")
    }

    func testEveryKindRendersWhole() throws {
        let kinds = ["fd_invite": "feedConflict", "fd_event": "1:1 with Mara Okafor", "fd_pr": "Post reply", "fd_decision": "feedOption-area",
                     "fd_schedule": "feedSchedule", "fd_task": "feedChecklist-1", "fd_waiting": "Send nudge",
                     "fd_digest": "feedDigestUndo-e2", "fd_diff": "Apply changes", "fd_text": "Publish", "fd_update": "feedHTML",
                     "fd_custom": "feedCustomCard", "fd_brief": "feedBrief", "fd_broken": "feedFallback"]
        for (id, mark) in kinds.sorted(by: { $0.key < $1.key }) {
            app.terminate()
            launch(["-qaFeedOpen", id])
            XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 30), "\(id) opens")
            XCTAssertTrue(any(mark).waitForExistence(timeout: 10) || app.staticTexts[mark].exists || app.buttons[mark].exists,
                          "\(id) shows \(mark)")
            shot("kind-\(id)")
        }
    }

    /// A long text card reads as blocks: headings and list items on their own
    /// lines, with no Markdown marks showing.
    func testTextCardReadsAsBlocks() throws {
        launch(["-qaFeedOpen", "fd_text"])
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["Publish"].waitForExistence(timeout: 10), "the card's action")
        shot("text-brief")
        app.swipeUp()
        shot("text-brief-end")
        app.swipeDown()
        for heading in ["Sync", "Editor", "Mobile"] {
            XCTAssertTrue(app.staticTexts[heading].exists, "the \(heading) heading, on its own line")
        }
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Tables you can sort'")).firstMatch.exists,
                      "a list item, without its marker")
        let marks = NSPredicate(format: "label CONTAINS '## ' OR label CONTAINS '**' OR label BEGINSWITH '- ' OR label CONTAINS '\\n- '")
        XCTAssertEqual(app.staticTexts.matching(marks).count, 0, "no Markdown marks showing")
    }

    /// An update's HTML body reads in the feed's one style: its headings,
    /// badges, stats, callout, table and links, as tall as its content, so
    /// the screen scrolls it; its bar is OK with Save as page in ⋯; a link
    /// opens in Safari.
    func testUpdateReadsAsHTMLAndItsLinksOpenInTheBrowser() throws {
        launch(["-qaFeedOpen", "fd_update"])
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 30))
        let web = app.webViews["feedHTML"]
        XCTAssertTrue(web.waitForExistence(timeout: 15), "the HTML body")
        XCTAssertTrue(web.staticTexts["Where it stands"].waitForExistence(timeout: 15), "its heading")
        for text in ["On track", "1,284", "Tests passing", "What changed", "Suite", "2 failed", "Release team"] {
            XCTAssertTrue(web.staticTexts[text].exists, text)
        }
        XCTAssertTrue(web.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Risk:'")).firstMatch.exists, "the callout")
        // Its image is off: a placeholder naming the host, and Load images above the body.
        XCTAssertTrue(web.staticTexts["Image from example.com"].exists, "the image's placeholder")
        XCTAssertTrue(web.staticTexts["p95 latency, last 7 days."].exists, "its caption")
        let load = app.buttons["feedHTMLLoadImages"]
        XCTAssertTrue(load.exists, "Load images")
        // The whole body is about 860 points tall on an iPhone: taller than the screen, so the screen scrolls it.
        XCTAssertGreaterThan(web.frame.height, 700, "as tall as its content, not a scrolling box")
        let primary = any("feedPrimary")
        XCTAssertEqual(primary.label, "OK")
        XCTAssertFalse(any("feedAction-save_page").exists, "Save as page isn't beside OK")
        shot("update-top")
        load.tap()
        XCTAssertTrue(load.waitForNonExistence(timeout: 5), "Load images goes once tapped")
        XCTAssertTrue(web.staticTexts["Image from example.com"].waitForNonExistence(timeout: 10), "the page loads again with its image")
        XCTAssertTrue(web.staticTexts["p95 latency, last 7 days."].waitForExistence(timeout: 10))
        shot("update-images-loaded")
        any("feedMore").tap()
        XCTAssertTrue(menuItem("Save as page").waitForExistence(timeout: 5), "Save as page, in ⋯")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        // Swipes on the item screen (not the app: on the Duo that misses the scroll view), until the link clears the Ask bar.
        let link = web.links["CI run 1842"]
        let screen = any("feedItemScreen")
        let ask = any("feedAskField")
        func visible() -> Bool { link.isHittable && link.frame.maxY < ask.frame.minY }
        for _ in 0..<10 where !visible() { screen.swipeUp() }
        XCTAssertTrue(visible(), "the screen scrolls to its end")
        shot("update-end")
        link.tap()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 20), "the link opens in the browser")
        safari.terminate()
    }

    /// The body follows a light look (a scene theme's light variant: the shell takes scene themes) and grows with Dynamic Type.
    func testUpdateFollowsLightModeAndDynamicType() throws {
        let light = ["-skipPushPrompt", "YES", "-qaSpacesDemo", "list", "-qaFeedDemo", "-qaFeedOpen", "fd_update", "-qaLookTheme", "kyoto-garden", "-qaSceneMode", "light"]
        app.launchArguments = light
        app.launchOffline()
        let web = app.webViews["feedHTML"]
        XCTAssertTrue(web.staticTexts["Where it stands"].waitForExistence(timeout: 30))
        let regular = web.frame.height
        shot("update-light")
        app.terminate()
        app.launchArguments = light + ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryXXXL"]
        app.launchOffline()
        XCTAssertTrue(web.staticTexts["Where it stands"].waitForExistence(timeout: 30))
        XCTAssertGreaterThan(web.frame.height, regular * 1.15, "larger text makes the body taller")
        shot("update-light-xxxl")
    }

    /// A long brief reads in the feed: the lead as a headline, each section
    /// under its label, each item a card with its source and link buttons;
    /// it scrolls to its last item, its row says how much is in it, and its
    /// bar is one OK (no Done beside it) and ⋯, with Save as page in ⋯.
    func testBriefReadsAsSectionsOfCardsAndScrolls() throws {
        launch()
        waitForHome()
        let row = any("feedRow-fd_brief")
        for _ in 0..<8 where !row.isHittable { app.swipeUp() }
        XCTAssertTrue(app.staticTexts["14 items across 6 sections"].waitForExistence(timeout: 5), "the row's count, not the Markdown")
        shot("brief-home-row")
        row.tap()
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 10))
        XCTAssertTrue(any("feedBriefLead").waitForExistence(timeout: 10), "the lead, as a headline")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'AI LABS'")).firstMatch.exists, "the first section's label")
        XCTAssertTrue(app.staticTexts["Northwind releases an open 70B coding model"].exists, "an item's title")
        XCTAssertTrue(app.buttons["Weights"].exists, "an item's link button")
        let primary = any("feedPrimary")
        XCTAssertTrue(primary.exists)
        XCTAssertEqual(primary.label, "OK", "the card's primary is OK")
        XCTAssertFalse(any("feedAction-save_page").exists, "Save as page isn't a button beside OK")
        XCTAssertFalse(any("feedAction-read").exists, "no Done beside OK")
        XCTAssertFalse(any("feedAction-snooze").exists, "Snooze is in ⋯")
        let marks = NSPredicate(format: "label CONTAINS '**' OR label CONTAINS '](' OR label CONTAINS '`'")
        XCTAssertEqual(app.staticTexts.matching(marks).count, 0, "no Markdown marks showing")
        shot("brief-top")
        any("feedMore").tap()
        XCTAssertTrue(menuItem("Save as page").waitForExistence(timeout: 5), "Save as page, in ⋯")
        XCTAssertTrue(menuItem("Snooze").exists, "Snooze, in ⋯")
        shot("brief-more")
        // Closes the menu with a tap above it.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        XCTAssertTrue(primary.waitForExistence(timeout: 5))
        app.swipeUp()
        shot("brief-middle")
        let last = app.staticTexts["A new e-ink tablet with a color screen"]
        for _ in 0..<10 where !last.isHittable { app.swipeUp() }
        XCTAssertTrue(last.isHittable, "it scrolls to its last item")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'OUTSIDE MY LANE'")).firstMatch.exists)
        shot("brief-end")
    }

    func testDecisionChoiceAndDigestUndo() throws {
        launch(["-qaFeedOpen", "fd_decision"])
        let week = any("feedOption-week")
        XCTAssertTrue(week.waitForExistence(timeout: 30))
        XCTAssertTrue(any("feedOption-area").isSelected, "the suggested option, chosen first")
        week.tap()
        XCTAssertTrue(week.isSelected)
        XCTAssertFalse(any("feedOption-area").isSelected)
    }

    /// The suggested option shows chosen untouched, so Answer sends it (the demo,
    /// like a publisher, refuses an answer with no choice).
    func testAnsweringUntouchedSendsTheSuggestedOption() throws {
        launch(["-qaFeedOpen", "fd_decision"])
        let area = any("feedOption-area")
        XCTAssertTrue(area.waitForExistence(timeout: 30))
        XCTAssertTrue(area.isSelected, "the suggested option, shown chosen")
        let choose = any("feedPrimary")
        XCTAssertTrue(choose.isEnabled, "Answer is on: there is a choice")
        choose.tap()
        XCTAssertTrue(any("feedItemScreen").waitForNonExistence(timeout: 10), "sent, and back on Home")
        XCTAssertFalse(any("feedFailure").exists, "the demo took the answer: it carried a choice")
    }

    /// A gone publisher: the note, and Try again (the thread may be back);
    /// picking again clears the stale note.
    func testGonePublisherOffersTryAgainAndAPickClearsTheNote() throws {
        launch(["-qaFeedOpen", "fd_decision", "-qaFeedDemoGone", "fd_decision"])
        let choose = any("feedPrimary")
        XCTAssertTrue(choose.waitForExistence(timeout: 30))
        choose.tap()
        let outcome = any("feedOutcome")
        XCTAssertTrue(outcome.waitForExistence(timeout: 10), "the failure stays on the item")
        XCTAssertTrue(outcome.label.contains("Publisher is gone"))
        XCTAssertEqual(choose.label, "Try again")
        XCTAssertTrue(any("feedMore").exists, "More (Snooze, Won't do) is still there")
        shot("decision-gone")
        any("feedOption-week").tap()
        XCTAssertTrue(outcome.waitForNonExistence(timeout: 5), "picking again clears the stale note")
        XCTAssertEqual(choose.label, "Choose")
    }

    // MARK: The Duo

    func testFoldedDuoKeepsEveryControlByTheThumb() throws {
        try XCTSkipUnless(isDuo, "an iPhone Duo simulator")
        launch()
        waitForHome()
        let window = app.windows.firstMatch.frame
        XCTAssertLessThan(window.width, 500, "folded: the outer screen")
        shot("duo-folded-home")
        open("fd_email")
        let primary = any("feedPrimary"), more = any("feedMore")
        XCTAssertTrue(primary.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(primary.frame.minX, more.frame.maxX, "the primary sits last, by the thumb")
        XCTAssertGreaterThan(primary.frame.minY, window.height / 2, "the actions at the bottom")
        XCTAssertGreaterThan(primary.frame.midX, window.width / 2, "the primary on the right")
        XCTAssertGreaterThan(more.frame.minY, window.height / 2, "More at the bottom")
        XCTAssertGreaterThan(any("feedAskField").frame.minY, window.height / 2, "Ask at the foot too")
        shot("duo-folded-item")
    }

    func testOpenDuoListsOnTheLeftAndOpensOnTheRight() throws {
        try XCTSkipUnless(isDuo, "an iPhone Duo simulator")
        // `-qaBotDemo` lets `qa-duo/` commands size the window as the inner screen.
        launch(["-qaBotDemo", "chat"])
        waitForHome()
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/landscape")!)
        sleep(3)
        shot("duo-open-start")
        capture("feed-duo-open-home")
        let row = any("feedRow-fd_email")
        XCTAssertTrue(row.waitForExistence(timeout: 15), "the list in Home's column")
        XCTAssertTrue(any("listColumn").exists && any("detailEmpty").exists, "two panes: the list, and nothing open yet")
        app.press(row, id: "feedRow-fd_email")
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 10), "the item on the right page")
        XCTAssertTrue(any("detailColumn").exists)
        XCTAssertTrue(row.exists, "the list stays beside it")
        XCTAssertTrue(row.isSelected, "the row shows as chosen")
        let primary = any("feedPrimary"), detail = any("detailColumn").frame
        XCTAssertTrue(primary.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(primary.frame.midX, detail.midX, "the primary on the right page's right")
        XCTAssertGreaterThanOrEqual(primary.frame.height, 54, "a step larger on the Duo")
        shot("duo-open-item")
        capture("feed-duo-open-item")
        let other = any("feedRow-fd_pr")
        app.press(other, id: "feedRow-fd_pr")
        XCTAssertTrue(other.waitForExistence(timeout: 5) && row.exists, "another row replaces the item, the list stays")
    }

    func testOpenDuoInOneColumnPinsTheActionsAtTheFoot() throws {
        try XCTSkipUnless(isDuo, "an iPhone Duo simulator")
        // Open with the hinge across: one big column, the inner screen's window (`-qaBotDemo` sizes it).
        launch(["-qaBotDemo", "chat", "-qaFeedOpen", "fd_email"])
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 30), "the item")
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/posture?vertical")!)
        sleep(2)
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/portrait")!)
        let window = app.windows.firstMatch
        let tall = NSPredicate { _, _ in window.frame.height > 900 && window.frame.width > 600 }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: tall, object: nil)], timeout: 10), .completed,
                       "the inner screen, upright")
        sleep(2)
        let frame = window.frame
        let primary = any("feedPrimary"), more = any("feedMore")
        XCTAssertTrue(primary.waitForExistence(timeout: 10))
        XCTAssertFalse(any("listColumn").exists, "one column")
        XCTAssertGreaterThan(primary.frame.minY, frame.height * 0.8, "pinned at the foot")
        XCTAssertGreaterThan(primary.frame.minY, any("feedAskField").frame.maxY, "under Ask")
        XCTAssertGreaterThan(primary.frame.midX, frame.midX, "on the right")
        XCTAssertGreaterThan(primary.frame.minX, more.frame.maxX - 1, "⋯ to its left")
        XCTAssertGreaterThanOrEqual(primary.frame.height, 54, "a step larger on the Duo")
        capture("feed-duo-open-onecol-item")
    }

    /// The open Duo's whole window (the screen shot holds only the outer screen's part), into the app's Documents.
    private func capture(_ name: String) {
        guard ProcessInfo.processInfo.environment["FEED_OUT"] != nil else { return }
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/capture?" + name)!)
        sleep(2)
    }

    private func shot(_ name: String) {
        guard let folder = ProcessInfo.processInfo.environment["FEED_OUT"] else { return }
        sleep(1)
        let url = URL(fileURLWithPath: folder)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: url.appendingPathComponent("\(isDuo ? "duo-" : "")\(name).png"))
    }
}
