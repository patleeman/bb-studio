import XCTest

/// Unified All-Bots Sidebar, BotScopePills (Home / Memory / Library), and inline
/// NewThreadView bot picker on iPhone and Duo, offline against synthetic demo fixtures.
final class UnifiedBotsUITests: ServerIsolatedUITestCase {
    private let app = XCUIApplication()

    private func any(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    private func launch(_ extra: [String] = []) {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaBotDemo", "chat", "-qaSpacesDemo", "list", "-qaExpandAllBots"] + extra
        app.launchOffline()
    }

    /// Multi-bot Conversations shows all bots as collapsible sections; collapsing hides
    /// conversations, tapping a conversation under another bot opens it directly, and
    /// tapping a bot's `+` button opens New pre-selected to that bot.
    func testMultiBotConversationsCollapseCrossBotOpenAndPerBotNew() {
        launch()
        XCTAssertTrue(app.openConversations(timeout: 30), "Conversations tab opens")

        // All three bots are shown as collapsible groups
        XCTAssertTrue(any("botGroupHeader-bot_juniper").waitForExistence(timeout: 10), "Juniper group header")
        XCTAssertTrue(any("homeConversation-thr_botdemo01").exists, "Juniper Main visible")

        // Collapse Juniper
        let toggleJuniper = app.buttons["botGroupToggle-bot_juniper"]
        XCTAssertTrue(toggleJuniper.waitForExistence(timeout: 5), "Juniper collapse button")
        toggleJuniper.tap()
        XCTAssertTrue(any("homeConversation-thr_botdemo01").waitForNonExistence(timeout: 5), "Juniper conversations hidden when collapsed")

        // Home bot group is visible right below; open its conversation directly
        let homeMain = any("homeConversation-thr_home_main")
        app.scrollConversations(to: homeMain)
        XCTAssertTrue(homeMain.exists, "Home Main conversation visible without switching profiles")
        app.press(homeMain, id: "homeConversation-thr_home_main")
        XCTAssertTrue(app.textViews["Message"].waitForExistence(timeout: 15), "Home conversation opens directly")

        // Return to Conversations and expand Juniper back
        app.goToConversations()
        toggleJuniper.tap()
        XCTAssertTrue(any("homeConversation-thr_botdemo01").waitForExistence(timeout: 5), "Juniper expands again")

        // Tap Home's per-bot `+` button -> New opens pre-selected to Home
        let homeNew = app.buttons["botGroupNew-bot_home"]
        app.scrollConversations(to: homeNew)
        XCTAssertTrue(homeNew.exists, "Home + button")
        app.press(homeNew, id: "botGroupNew-bot_home")
        let botPicker = app.buttons["newConversationBot"]
        XCTAssertTrue(botPicker.waitForExistence(timeout: 10), "inline bot picker in NewThreadView")
        XCTAssertTrue(botPicker.label.contains("Home"), "pre-selected to Home: \(botPicker.label)")

        // Switch to Plain thread in the inline bot picker
        botPicker.tap()
        let plain = app.buttons["Plain thread"].firstMatch
        XCTAssertTrue(plain.waitForExistence(timeout: 5), "Plain thread option")
        plain.tap()
        XCTAssertTrue(botPicker.label.contains("Plain thread"), "switched to Plain thread: \(botPicker.label)")
    }

    /// Single-bot installs keep the clean single-bot layout: no collapse chevrons and no BotScopePills.
    func testSingleBotHidesCollapseChevronsAndScopePills() {
        launch(["-qaOneBot", "-qaFeedDemo"])
        XCTAssertTrue(any("feedRow-fd_email").waitForExistence(timeout: 30), "Home loads")
        XCTAssertFalse(any("botScopePills").exists, "BotScopePills hidden on Home with 1 bot")

        XCTAssertTrue(app.openConversations(timeout: 15))
        XCTAssertTrue(any("homeBot").waitForExistence(timeout: 10), "single-bot header")
        XCTAssertFalse(app.buttons["botGroupToggle-bot_juniper"].exists, "no collapse chevron on 1 bot")
        XCTAssertFalse(app.buttons["botGroupNew-bot_juniper"].exists, "no duplicate + button on 1 bot")

        app.tab("Library").tap()
        XCTAssertTrue(any("library-page").waitForExistence(timeout: 10))
        XCTAssertFalse(any("botScopePills").exists, "BotScopePills hidden on Library with 1 bot")
    }

    /// BotScopePills on Home (defaults to All), Library (defaults to All with bot badges), and Memory (defaults to active bot, switches to All).
    func testBotScopePillsAcrossHomeLibraryAndMemory() {
        launch(["-qaFeedDemo", "-qaMultiBotFeed"])
        // Home defaults to All: Juniper item visible at top and BotScopePills present
        XCTAssertTrue(any("feedRow-fd_email").waitForExistence(timeout: 30), "Juniper item in All")
        XCTAssertTrue(any("botScopePills").exists, "BotScopePills on Home")

        // Filter Home to Home bot only
        let homePill = app.buttons["botScopePill-bot_home"]
        XCTAssertTrue(homePill.waitForExistence(timeout: 5))
        homePill.tap()
        XCTAssertTrue(any("feedRow-fd_home_quote").waitForExistence(timeout: 10), "Home item remains")
        XCTAssertTrue(any("feedRow-fd_email").waitForNonExistence(timeout: 10), "Juniper item filtered out")

        // Back to All: Juniper item returns and scrolling reaches the Home item in All
        app.buttons["botScopePill-all"].tap()
        XCTAssertTrue(any("feedRow-fd_email").waitForExistence(timeout: 10), "Juniper item back in All")
        let homeItem = any("feedRow-fd_home_quote")
        for _ in 0..<8 where !homeItem.exists { app.swipeUp() }
        XCTAssertTrue(homeItem.waitForExistence(timeout: 10), "Home item in All")

        // Library defaults to All: both Juniper and Home items show
        app.tab("Library").tap()
        XCTAssertTrue(any("library-page").waitForExistence(timeout: 10))
        XCTAssertTrue(any("library-row-pg_demo_trip").waitForExistence(timeout: 15), "Juniper page in All")
        XCTAssertTrue(any("library-row-pg_demo_groceries").waitForExistence(timeout: 10), "Home page in All")

        // Filter Library to Home bot only
        app.buttons["botScopePill-bot_home"].tap()
        XCTAssertTrue(any("library-row-pg_demo_groceries").waitForExistence(timeout: 10), "Home page stays")
        XCTAssertTrue(any("library-row-pg_demo_trip").waitForNonExistence(timeout: 10), "Juniper page filtered out")

        // Memory opens on active bot (Juniper), switching to All renders per-bot sections
        XCUIDevice.shared.system.open(URL(string: "bbstudio://memory")!)
        XCTAssertTrue(any("memory-page").waitForExistence(timeout: 15), "Memory opens")
        XCTAssertTrue(any("botScopePills").waitForExistence(timeout: 10), "BotScopePills on Memory")
        app.buttons["botScopePill-all"].tap()
        XCTAssertTrue(any("memoryBotSection-bot_juniper").waitForExistence(timeout: 15), "Juniper section in All Memory")
        let homeSection = any("memoryBotSection-bot_home")
        for _ in 0..<4 where !homeSection.exists { app.swipeUp() }
        XCTAssertTrue(homeSection.waitForExistence(timeout: 10), "Home section in All Memory")
    }

    /// Tapping an inline card action directly in Home's List triages the item without opening FeedItemScreen.
    func testInlineCardActionTriagesWithoutOpeningDetail() {
        launch(["-qaFeedDemo"])
        XCTAssertTrue(any("feedRow-fd_overdue").waitForExistence(timeout: 30), "Overdue card on Home")
        let complete = app.buttons["feedCardSecond-fd_overdue"]
        XCTAssertTrue(complete.waitForExistence(timeout: 5), "Inline Complete button on overdue card")
        complete.tap()
        XCTAssertTrue(any("feedRow-fd_overdue").waitForNonExistence(timeout: 10), "Inline Complete clears card from Home")
        XCTAssertFalse(any("feedItemScreen").exists, "Inline action does not push FeedItemScreen")
        XCTAssertTrue(any("feedToastUndo").waitForExistence(timeout: 5), "Undo toast appears after inline triage")
    }
}
