import XCTest

/// The Bot's controls (slice 3), offline (`-qaSpacesDemo
/// list -qaBotDemo chat`; `BotSpacesDemo.State` answers `bot_pause`,
/// `bot_resume`, `bot_stop`, `bot_make_main` and `bot_spaces`' state): Pause
/// from the list's header, the paused line above the composer with Resume,
/// and Make this the Main from a conversation's menu.
/// `TEST_RUNNER_CONTROLS_OUT` keeps PNGs.
final class BotControlsUITests: ServerIsolatedUITestCase {
    private let app = XCUIApplication()

    private func launch() {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaBotDemo", "chat", "-qaSpacesDemo", "list",
                               "-qaConversation", "thr_botdemo01"]
        app.launchOffline()
        XCTAssertTrue(app.textViews["Message"].waitForExistence(timeout: 30), "the conversation")
    }

    private func any(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    func testPauseFromTheListAndResumeFromTheConversation() {
        launch()
        app.goToConversations()
        let controls = app.buttons["botControls"]
        XCTAssertTrue(controls.waitForExistence(timeout: 10), "the Bot's controls in the list's header")
        controls.tap()
        XCTAssertTrue(app.buttons["botMainPicker"].waitForExistence(timeout: 5), "the Main picker")
        XCTAssertTrue(app.buttons["botNewMain"].exists)
        XCTAssertTrue(app.buttons["botStop"].exists)
        shot("1-controls")
        app.buttons["botPause"].tap()
        let status = any("homeBotStatus")
        let until = Date().addingTimeInterval(20)
        while !(status.exists && status.label.contains("Paused")), Date() < until { sleep(1) }
        XCTAssertTrue(status.label.contains("Paused"), "the header says Paused: \(status.exists ? status.label : "no status line")")
        shot("2-paused-list")
        app.goToConversations()
        XCTAssertTrue(app.waitForRoom(timeout: 10), "the conversation opens")
        // Round 5: a lasting state is a chip in the composer's top row, not a banner.
        let chip = app.buttons["chip-paused"]
        XCTAssertTrue(chip.waitForExistence(timeout: 15), "the composer says the Bot is paused")
        XCTAssertTrue(chip.label.contains("Resume"), chip.label)
        XCTAssertFalse(any("botPausedBanner").exists, "no banner above the composer")
        shot("3-paused-chip")
        chip.tap()
        XCTAssertTrue(chip.waitForNonExistence(timeout: 15), "Resume brings it back")
    }

    func testMakeThisTheMainFromAConversation() {
        launch()
        app.goToConversations()
        let launchPrep = app.buttons["homeConversation-thr_demo_interview"]
        XCTAssertTrue(launchPrep.waitForExistence(timeout: 10))
        launchPrep.tap()
        // The conversation's menu is its title (round 5).
        app.openConversationMenu()
        let make = app.menuItem("Make this the Main")
        XCTAssertTrue(make.waitForExistence(timeout: 5), "Make this the Main in the conversation's menu")
        shot("4-make-main")
        make.tap()
        XCTAssertTrue(app.staticTexts["This is Juniper's Main now"].waitForExistence(timeout: 10))
    }

    func testDeleteBotHiddenForPrimaryAndDeletesSecondaryAfterConfirmation() {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaBotDemo", "chat", "-qaSpacesDemo", "list", "-qaExpandAllBots"]
        app.launchOffline()
        XCTAssertTrue(app.openConversations(timeout: 30), "Conversations tab opens")

        // Primary Bot (Juniper) controls must NOT show Delete Bot
        let primaryControls = app.buttons["botControls"]
        XCTAssertTrue(primaryControls.waitForExistence(timeout: 10), "Juniper controls button")
        primaryControls.tap()
        XCTAssertTrue(app.buttons["botStop"].waitForExistence(timeout: 5), "Juniper controls menu opened")
        XCTAssertFalse(app.buttons["botDelete"].exists, "primary Bot must not show Delete Bot")
        // Dismiss menu
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["botStop"].waitForNonExistence(timeout: 5))

        // Secondary Bot (Home) controls MUST show Delete Bot and require confirmation
        let homeHeader = any("botGroupHeader-bot_home")
        app.scrollConversations(to: homeHeader)
        XCTAssertTrue(homeHeader.exists, "Home Bot section visible")
        let homeControls = app.buttons["botControls-bot_home"]
        XCTAssertTrue(homeControls.waitForExistence(timeout: 5), "Home controls button")
        homeControls.tap()
        let deleteButton = app.buttons["botDelete"]
        XCTAssertTrue(deleteButton.waitForExistence(timeout: 5), "secondary Bot shows Delete Bot")
        deleteButton.tap()

        // Confirmation alert appears; Cancel keeps the Bot
        let alert = app.alerts["Delete Home?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 5), "Delete Bot confirmation alert")
        XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Library items are kept")).firstMatch.exists)
        alert.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
        XCTAssertTrue(homeHeader.exists, "Cancel keeps Home Bot in the list")

        // Confirming Delete Bot removes Home from the list while primary Bot remains
        homeControls.tap()
        XCTAssertTrue(deleteButton.waitForExistence(timeout: 5))
        deleteButton.tap()
        XCTAssertTrue(alert.waitForExistence(timeout: 5))
        alert.buttons["Delete Bot"].firstMatch.tap()
        XCTAssertTrue(homeHeader.waitForNonExistence(timeout: 10), "deleted Bot disappears from the list")
        XCTAssertTrue(any("botGroupHeader-bot_juniper").exists, "primary Bot remains visible")
    }

    private func shot(_ name: String) {
        guard let folder = ProcessInfo.processInfo.environment["CONTROLS_OUT"] else { return }
        sleep(1)
        let url = URL(fileURLWithPath: folder)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: url.appendingPathComponent("\(name).png"))
    }
}
