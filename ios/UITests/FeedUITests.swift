import XCTest

/// The feed on Home, offline (`-qaFeedDemo`: synthetic items, one of every
/// kind): the card and "N things are ready", its first two actions and More,
/// Snooze with its toast and Undo, Forward and Won't do, 👎 in two steps, an item opened whole with its draft edited above
/// the keyboard, the snoozed list and the empty state. On the iPhone and the
/// folded Duo (the same layout, with every control away from the top left);
/// the open Duo lists the items on the left and opens one on the right.
/// `FEED_OUT` keeps PNGs.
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

    private func waitForCard(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(any("feedTopCard").waitForExistence(timeout: 30), "the feed's card on Home", file: file, line: line)
    }

    private func lead(_ text: String, file: StaticString = #filePath, line: UInt = #line) {
        let lead = any("feedLead")
        let says = NSPredicate { _, _ in lead.exists && lead.label.contains(text) }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: says, object: nil)], timeout: 10), .completed,
                       "the lead says \(text) (it says \(lead.exists ? lead.label : "nothing"))", file: file, line: line)
    }

    // MARK: Home

    func testHomeShowsTheTopCardAndSnoozeUndoes() throws {
        launch()
        waitForCard()
        lead("13 things are ready")
        XCTAssertTrue(any("feedCard-fd_email").exists, "the high-priority email first")
        XCTAssertTrue(app.staticTexts["Renewal questions for next year"].exists, "drawn as mail")
        XCTAssertTrue(any("feedReplyTo").exists, "Reply goes to someone other than the sender")
        XCTAssertEqual(any("feedPrimary").label, "Send reply")
        XCTAssertEqual(any("feedAction-archive").label, "Archive", "the second action beside it")
        // The folded Duo lists the next items first: "2 snoozed" is further down.
        if !isDuo { XCTAssertTrue(any("feedSnoozedLink").exists, "2 snoozed") }
        shot("home-card")

        // More: the publisher's actions, then Studio's Snooze and Won't do.
        any("feedMore").tap()
        for label in ["Forward", "Mark read", "Snooze", "Won't reply", "Not useful"] {
            XCTAssertTrue(menuItem(label).waitForExistence(timeout: 5), "\(label) in More")
        }
        shot("home-more")
        menuItem("Snooze").tap()
        let tomorrow = menuItem("Tomorrow")
        XCTAssertTrue(tomorrow.waitForExistence(timeout: 5), "the Snooze menu's times")
        XCTAssertTrue(menuItem("Pick a time").exists, "Pick a time…")
        shot("home-snooze-menu")
        tomorrow.tap()
        let back = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Back tomorrow at'")).firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 5), "the toast")
        lead("12 things are ready")
        XCTAssertTrue(any("feedCard-fd_invite").exists, "the next item comes up")
        // Undo within the toast's 6 seconds.
        app.buttons["feedToastUndo"].firstMatch.tap()
        lead("13 things are ready")
        XCTAssertTrue(any("feedCard-fd_email").waitForExistence(timeout: 10), "Undo brings it back")
    }

    func testWontDoWithItsReasonAndThumbsDownInTwoSteps() throws {
        launch()
        waitForCard()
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
        shot("home-wont-do")
        alert.buttons["Won't reply"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Won't do"].waitForExistence(timeout: 5), "the toast")
        XCTAssertTrue(any("feedCard-fd_invite").waitForExistence(timeout: 5))
        XCTAssertTrue(any("feedConflict").exists, "the invite's conflict, drawn")

        sleep(1)
        any("feedMore").tap()
        let down = app.buttons["Not useful"].firstMatch
        XCTAssertTrue(down.waitForExistence(timeout: 5), "Not useful in ⋯")
        down.tap()
        XCTAssertTrue(any("feedDownPrompt").waitForExistence(timeout: 5), "step 1: What was off?")
        XCTAssertFalse(any("feedDownSend").isEnabled, "a reason first")
        any("feedReason-time").tap()
        shot("home-thumbs-down")
        any("feedDownSend").tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Got it.'")).firstMatch.waitForExistence(timeout: 5),
                      "step 2: folded into the toast's line")
        lead("11 things are ready")
        any("feedToastUndo").tap()
        lead("12 things are ready")
    }

    func testForwardAsksForOneFullAddressAndConfirmsNamingThem() throws {
        launch()
        waitForCard()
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
        XCTAssertTrue(any("feedWorking").waitForExistence(timeout: 10), "Working… until the publisher forwards it")
    }

    func testSwipesRunTheFinishAndSnooze() throws {
        launch()
        waitForCard()
        any("feedTopCard").swipeRight()
        let archive = any("feedSwipe-archive")
        if archive.waitForExistence(timeout: 3) { archive.tap() }
        // Archive is the publisher's to do: the card shows Working… until it does.
        XCTAssertTrue(any("feedWorking").waitForExistence(timeout: 10), "Archive sent")
        any("feedTopCard").swipeLeft()
        let snoozeSwipe = any("feedSwipeSnooze")
        if snoozeSwipe.waitForExistence(timeout: 3) { snoozeSwipe.tap() }
        lead("12 things are ready")
    }

    func testSnoozedListAndEmptyState() throws {
        launch(variant: "empty")
        XCTAssertTrue(any("feedEmpty").waitForExistence(timeout: 30), "Nothing needs you")
        XCTAssertTrue(app.staticTexts["Nothing needs you"].exists)
        shot("home-empty")
        any("feedSnoozedLink").tap()
        XCTAssertTrue(any("feedSnoozed-fd_snoozed1").waitForExistence(timeout: 10), "the snoozed list")
        XCTAssertTrue(any("feedSnoozed-fd_snoozed2").exists)
        shot("snoozed-list")
        any("feedSnoozed-fd_snoozed1").swipeLeft()
        app.buttons["Bring back"].firstMatch.tap()
        app.goHome()
        XCTAssertTrue(any("feedCard-fd_snoozed1").waitForExistence(timeout: 10), "brought back")
    }

    // MARK: An item, whole

    func testEmailOpensWholeAndItsDraftEditsAboveTheKeyboard() throws {
        launch()
        waitForCard()
        any("feedCard-fd_email").tap()
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 10), "pushed")
        XCTAssertTrue(any("feedEmailMessage").waitForExistence(timeout: 5), "the latest message, whole")
        XCTAssertTrue(app.navigationBars["1 of 13"].exists || app.staticTexts["1 of 13"].exists, "its place in the feed")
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
        XCTAssertTrue(any("feedTopCard").waitForExistence(timeout: 10), "back on Home once sent")
        XCTAssertTrue(any("feedWorking").waitForExistence(timeout: 10), "Working… until the publisher resolves it")
        shot("home-working")
    }

    func testEveryKindRendersWhole() throws {
        let kinds = ["fd_invite": "feedConflict", "fd_event": "1:1 with Mara Okafor", "fd_pr": "Post reply", "fd_decision": "feedOption-area",
                     "fd_schedule": "feedSchedule", "fd_task": "feedChecklist-1", "fd_waiting": "Send nudge",
                     "fd_digest": "feedDigestUndo-e2", "fd_diff": "Apply changes", "fd_text": "Publish",
                     "fd_custom": "feedCustomCard", "fd_broken": "feedFallback"]
        for (id, mark) in kinds.sorted(by: { $0.key < $1.key }) {
            app.terminate()
            launch(["-qaFeedOpen", id])
            XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 30), "\(id) opens")
            XCTAssertTrue(any(mark).waitForExistence(timeout: 10) || app.staticTexts[mark].exists || app.buttons[mark].exists,
                          "\(id) shows \(mark)")
            shot("kind-\(id)")
        }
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
        XCTAssertTrue(any("feedTopCard").waitForExistence(timeout: 10), "sent, and back on Home")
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
        waitForCard()
        let window = app.windows.firstMatch.frame
        XCTAssertLessThan(window.width, 500, "folded: the outer screen")
        let send = any("feedPrimary"), more = any("feedMore")
        XCTAssertGreaterThan(send.frame.minX, more.frame.maxX, "the primary sits last, by the thumb")
        for id in ["feedPrimary", "feedAction-archive", "feedMore"] {
            let frame = any(id).frame
            XCTAssertFalse(frame.midX < window.width / 2 && frame.midY < window.height / 3, "\(id) isn't top left")
        }
        XCTAssertTrue(any("feedRow-fd_invite").exists, "the next items under the card")
        shot("duo-folded-home")
        any("feedRow-fd_invite").tap()
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 10))
        let primary = any("feedPrimary")
        XCTAssertTrue(primary.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(primary.frame.minY, window.height / 2, "the actions at the bottom")
        XCTAssertGreaterThan(primary.frame.midX, window.width / 2, "the primary on the right")
        XCTAssertGreaterThan(any("feedMore").frame.minY, window.height / 2, "More at the bottom")
        shot("duo-folded-item")
    }

    func testOpenDuoListsOnTheLeftAndOpensOnTheRight() throws {
        try XCTSkipUnless(isDuo, "an iPhone Duo simulator")
        // `-qaBotDemo` lets `qa-duo/` commands size the window as the inner screen.
        launch(["-qaBotDemo", "chat"])
        waitForCard()
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/landscape")!)
        sleep(3)
        shot("duo-open-start")
        let row = any("feedRow-fd_pr")
        XCTAssertTrue(row.waitForExistence(timeout: 15), "the feed as rows in Home's column")
        XCTAssertFalse(any("feedTopCard").exists, "no card stack in the column")
        app.press(row, id: "feedRow-fd_pr")
        XCTAssertTrue(any("feedItemScreen").waitForExistence(timeout: 10), "the item on the right page")
        XCTAssertTrue(any("conversationColumn").exists)
        XCTAssertTrue(row.isSelected, "the row shows as chosen")
        shot("duo-open-left")
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/split-right")!)
        sleep(2)
        shot("duo-open-right")
    }

    private func shot(_ name: String) {
        guard let folder = ProcessInfo.processInfo.environment["FEED_OUT"] else { return }
        sleep(1)
        let url = URL(fileURLWithPath: folder)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: url.appendingPathComponent("\(isDuo ? "duo-" : "")\(name).png"))
    }
}
