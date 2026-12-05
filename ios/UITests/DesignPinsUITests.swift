import XCTest

/// Design comments round 2 on the phone, offline (`-qaDesignDemo`: on screen
/// 1a pin 1 on the title with the agent's reply, pin 2 a sketch, pin 3
/// resolved; 1a has three versions; the stand-in screen script answers
/// `describe` and `locate`): pins at their elements on the still that follow its
/// zoom, a pin's bubble (reply, resolve, delete), a long press pinning a new
/// comment on the element under it, Show Resolved Pins, versions compared and
/// restored, and a sketch saved as a comment. `TEST_RUNNER_DESIGN_PINS_OUT`
/// keeps PNGs: in the default look (On Air, dark), or with
/// `TEST_RUNNER_DESIGN_PINS_LIGHT=1` in a light one (Kyoto Garden, light).
final class DesignPinsUITests: ServerIsolatedUITestCase {
    private let app = XCUIApplication()

    private func launch() {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaBotDemo", "chat", "-qaSpacesDemo", "list",
                               "-qaConversation", "thr_botdemo01", "-qaDesignDemo"]
        if light { app.launchArguments += ["-qaLookTheme", "kyoto-garden", "-qaSceneMode", "light"] }
        app.launchOffline()
        XCTAssertTrue(app.textViews["Message"].waitForExistence(timeout: 30))
        XCUIDevice.shared.system.open(URL(string: "bbstudio://design/dsn_demo")!)
        XCTAssertTrue(app.buttons["designScreen-1a"].waitForExistence(timeout: 20), "the design's screens")
        app.buttons["designScreen-1a"].coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5)).tap()
        XCTAssertTrue(still.waitForExistence(timeout: 15), "1a's still")
    }

    private var light: Bool { ProcessInfo.processInfo.environment["DESIGN_PINS_LIGHT"] == "1" }

    private var still: XCUIElement { app.descendants(matching: .any)["designStill"].firstMatch }
    private func pin(_ number: Int) -> XCUIElement { app.buttons["designPin-\(number)"].firstMatch }
    private func bubble(_ number: Int) -> XCUIElement { app.descendants(matching: .any)["designBubble-\(number)"].firstMatch }

    func testPinsSitAtTheirElementsFollowTheZoomAndOpenTheirThread() {
        launch()
        XCTAssertTrue(pin(1).waitForExistence(timeout: 20), "pin 1 on the still")
        XCTAssertTrue(pin(2).exists, "and the sketch's pin 2")
        XCTAssertFalse(pin(3).exists, "a resolved pin is hidden")
        // Pin 1 follows its element, as on the desktop: the title's box is 24, 24, 342 × 42 on the
        // 390 × 844 frame, and the pin sits 0.6 across and 0.5 down it (229.2, 45), not at its
        // stored spot (52%, 5.5%: 202.8, 46.4), which the screen has moved on from.
        let page = still.frame, fit = page.width / 390
        let spot = CGPoint(x: page.minX + 229.2 * fit, y: page.minY + 45 * fit)
        XCTAssertEqual(pin(1).frame.minX + 6, spot.x, accuracy: 4, "at its element across")
        XCTAssertEqual(pin(1).frame.maxY - 6, spot.y, accuracy: 4, "and down")
        shot("pins")

        let before = pin(2).frame
        still.pinch(withScale: 2.5, velocity: 2)
        Thread.sleep(forTimeInterval: 1)
        let after = pin(2).frame
        XCTAssertEqual(after.width, before.width, accuracy: 1, "a pin keeps its size")
        XCTAssertGreaterThan(hypot(after.midX - before.midX, after.midY - before.midY), 20, "and follows the zoom")
        still.doubleTap()
        Thread.sleep(forTimeInterval: 1)

        pin(1).tap()
        XCTAssertTrue(bubble(1).waitForExistence(timeout: 10), "a tap opens the pin's bubble")
        XCTAssertTrue(app.staticTexts["Bigger title"].exists, "the note")
        XCTAssertTrue(app.staticTexts["Bumping it to 40 pt in the next round."].exists, "and the agent's reply")
        XCTAssertTrue(app.buttons["designReplyDictate"].exists, "dictation beside the reply field")
        shot("bubble")
        let field = app.textFields["designReplyField"].exists ? app.textFields["designReplyField"] : app.textViews["designReplyField"]
        field.tap()
        field.typeText("Thanks, go to 44")
        app.buttons["designReplySend"].tap()
        XCTAssertTrue(app.staticTexts["Thanks, go to 44"].waitForExistence(timeout: 10), "the reply joins the thread")
        shot("bubble-reply")

        app.buttons["designBubbleResolve"].tap()
        XCTAssertTrue(pin(1).waitForNonExistence(timeout: 10), "resolved, its pin goes")
        app.buttons["designMore"].tap()
        app.buttons["Show Resolved Pins"].tap()
        XCTAssertTrue(pin(1).waitForExistence(timeout: 10), "Show Resolved Pins brings it back")
        XCTAssertTrue(pin(3).exists, "with the other resolved one")
        shot("resolved-shown")
    }

    func testALongPressPinsACommentOnTheElementThere() {
        launch()
        XCTAssertTrue(pin(1).waitForExistence(timeout: 20))
        // Card 5: the left column's third card on the phone screen.
        still.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.42)).press(forDuration: 1)
        XCTAssertTrue(app.navigationBars["New Comment"].waitForExistence(timeout: 10), "a long press opens the comment box")
        XCTAssertTrue(app.descendants(matching: .any)["designDraftPin"].exists, "with the new pin on the spot")
        let target = app.staticTexts["designCommentTarget"]
        XCTAssertTrue(target.waitForExistence(timeout: 15), "the screen says what's there")
        XCTAssertTrue(target.label.contains("Card 5"), "the element under the press: \(target.label)")
        XCTAssertTrue(target.label.hasPrefix("Pin 4"), "numbered after the others: \(target.label)")
        let field = app.textFields["designCommentField"].exists ? app.textFields["designCommentField"] : app.textViews["designCommentField"]
        field.typeText("More room here")
        shot("long-press-composer")
        app.buttons["designCommentSave"].tap()
        XCTAssertTrue(pin(4).waitForExistence(timeout: 10), "its pin stays on the spot")
        shot("long-press-pinned")

        pin(4).tap()
        XCTAssertTrue(bubble(4).waitForExistence(timeout: 10))
        app.buttons["designBubbleDelete"].tap()
        let delete = app.buttons.matching(NSPredicate(format: "label == 'Delete' AND identifier != 'designBubbleDelete'")).firstMatch
        XCTAssertTrue(delete.waitForExistence(timeout: 5), "Delete asks first")
        delete.tap()
        XCTAssertTrue(pin(4).waitForNonExistence(timeout: 10), "deleted")
    }

    func testVersionsCompareAndRestoreAsANewVersion() {
        launch()
        let versions = app.buttons["designVersions"]
        XCTAssertTrue(versions.waitForExistence(timeout: 10), "the v# button")
        XCTAssertEqual(versions.label, "v3", "the screen's version on it")
        versions.tap()
        let slider = app.descendants(matching: .any)["designCompareSlider"]
        XCTAssertTrue(slider.waitForExistence(timeout: 10), "compare opens on the slider")
        XCTAssertTrue((app.buttons["designVersionBefore"].value as? String ?? "").hasPrefix("v2"), "Before is the one before the newest")
        XCTAssertTrue((app.buttons["designVersionAfter"].value as? String ?? "").hasPrefix("v3"), "After the newest")
        slider.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 0.05,
            thenDragTo: slider.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5)))
        Thread.sleep(forTimeInterval: 2)
        shot("versions-slider")
        app.segmentedControls["designCompareMode"].buttons["Side by Side"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["designCompareSides"].waitForExistence(timeout: 5))
        Thread.sleep(forTimeInterval: 2)
        shot("versions-sides")
        app.buttons["designVersionBefore"].tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'v1'")).firstMatch.tap()
        app.buttons["designRestore"].tap()
        let confirm = app.buttons.matching(NSPredicate(format: "label == 'Restore v1' AND identifier != 'designRestore'")).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "Restore asks first")
        shot("versions-restore")
        confirm.tap()
        XCTAssertTrue(app.buttons["designVersions"].waitForExistence(timeout: 10))
        let restored = NSPredicate(format: "label == 'v4'")
        expectation(for: restored, evaluatedWith: app.buttons["designVersions"])
        waitForExpectations(timeout: 10)
    }

    func testASketchIsSavedAsAComment() {
        launch()
        XCTAssertTrue(pin(1).waitForExistence(timeout: 20))
        app.buttons["designSketch"].tap()
        XCTAssertTrue(app.navigationBars["Sketch on 1a"].waitForExistence(timeout: 5), "Sketch mode")
        XCTAssertFalse(pin(1).exists, "pins step aside while sketching")
        // A pen stroke, then a box round Card 7.
        still.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.3)).press(forDuration: 0.05,
            thenDragTo: still.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.36)))
        app.segmentedControls["designSketchTool"].buttons["Box"].tap()
        still.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)).press(forDuration: 0.05,
            thenDragTo: still.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)))
        app.segmentedControls["designSketchTool"].buttons["Text"].tap()
        still.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.62)).tap()
        let words = app.alerts.textFields.firstMatch
        XCTAssertTrue(words.waitForExistence(timeout: 5), "the text tool asks what to write")
        words.typeText("Tighter")
        app.buttons["Add"].tap()
        XCTAssertTrue(app.staticTexts["Sketch, 3 marks"].waitForExistence(timeout: 5), "three marks: \(app.staticTexts.allElementsBoundByIndex.map(\.label))")
        shot("sketch")
        app.buttons["designSketchUndo"].tap()
        XCTAssertTrue(app.staticTexts["Sketch, 2 marks"].waitForExistence(timeout: 5), "Undo takes the last one off")
        app.buttons["designSketchDone"].tap()
        XCTAssertTrue(app.navigationBars["Save Sketch"].waitForExistence(timeout: 10), "Done opens the comment box")
        app.navigationBars["Save Sketch"].buttons["Cancel"].tap()
        XCTAssertTrue(app.navigationBars["Sketch on 1a"].waitForExistence(timeout: 5), "Cancel goes back to the sketch")
        XCTAssertTrue(app.staticTexts["Sketch, 2 marks"].waitForExistence(timeout: 5), "with its marks")
        app.buttons["designSketchDone"].tap()
        XCTAssertTrue(app.navigationBars["Save Sketch"].waitForExistence(timeout: 10), "Done opens the comment box with the marks")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Box around'")).firstMatch.waitForExistence(timeout: 5),
                      "each mark in words")
        shot("sketch-save")
        app.buttons["designCommentSave"].tap()
        XCTAssertTrue(pin(4).waitForExistence(timeout: 10), "saved as pin 4")
        pin(4).tap()
        XCTAssertTrue(bubble(4).waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Sketch, 2 marks"].exists, "its bubble lists the sketch")
        shot("sketch-bubble")
    }

    private func shot(_ name: String) {
        guard let folder = ProcessInfo.processInfo.environment["DESIGN_PINS_OUT"] else { return }
        sleep(1)
        let url = URL(fileURLWithPath: folder)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let look = light ? "light" : "dark"
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: url.appendingPathComponent("\(name)-\(look)-\(UIDevice.current.name).png"))
    }
}
