import XCTest

/// The native tab bar (Home, Conversations, Library, Search) and one
/// stack per tab with native bars, in every posture. Helpers to reach
/// Conversations, its places and a conversation.
extension XCUIApplication {
    /// A conversation shows (its composer). The app opens on Home (the feed):
    /// a test that starts in a conversation opens Conversations' Main from
    /// there (`-qaConversation` opens another one directly).
    func waitForRoom(timeout: TimeInterval = 30) -> Bool {
        let composer = textViews["Message"]
        let main = buttons["homeConversation-thr_botdemo01"]
        let conversations = tab("Conversations")
        let any = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in composer.exists || main.exists || conversations.exists }, object: nil)
        guard XCTWaiter.wait(for: [any], timeout: timeout) == .completed else { return false }
        // The app may still be settling: open Conversations, then tap Main until its conversation shows.
        let end = Date().addingTimeInterval(timeout)
        while !composer.exists, Date() < end {
            if !main.exists, conversations.exists { conversations.tap(); _ = main.waitForExistence(timeout: 3) }
            // Not `isHittable`: XCUITest can call the selected row unhittable and still tap it.
            if main.exists { main.tap() }
            _ = composer.waitForExistence(timeout: 3)
        }
        return composer.exists
    }

    /// The app opens on Home (the feed): Conversations' tab, opened, and its list shows.
    func openConversations(timeout: TimeInterval = 30) -> Bool {
        let conversations = tab("Conversations")
        guard conversations.waitForExistence(timeout: timeout) else { return false }
        if !conversationsList.exists { conversations.tap() }
        return conversationsList.waitForExistence(timeout: 10)
    }

    /// Conversations' list, by its identifier.
    var conversationsList: XCUIElement { descendants(matching: .any).matching(NSPredicate(format: "identifier == %@", "conversationsList")).firstMatch }
    private var home: XCUIElement { conversationsList }

    /// A tap, or where the inner screen's stretched window runs past the
    /// simulator's (outer) screen, the control's action as VoiceOver runs it.
    /// The system's bar buttons stay in the outer screen's right column, so
    /// they're tapped wherever the window is.
    func press(_ element: XCUIElement, id: String) {
        // The simulator's screen is the Duo's outer one, 466 wide: past it, a tap misses.
        if element.exists, element.isHittable, windows.firstMatch.frame.width < 900 || element.frame.maxX <= 466 { return element.tap() }
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/activate?" + id)!)
        sleep(1)
    }

    /// Conversations is the screen on top: its New conversation shows in its bar.
    /// A list never counts as hittable, so not that.
    var conversationsOnTop: Bool { home.exists && conversationsNew.exists }

    /// A tab, by its title (Home, Conversations, Library, Search): in the tab bar, or
    /// on the folded Duo, in the system's right column (a toolbar to XCUITest).
    func tab(_ title: String) -> XCUIElement {
        tabBars.buttons[title].exists ? tabBars.buttons[title].firstMatch : toolbars.buttons[title].firstMatch
    }

    /// The system's Back: in the bar, or on the folded Duo in its right column.
    var backButton: XCUIElement { buttons["BackButton"].firstMatch }

    /// Conversations, from wherever: its tab when another tab shows, then Back
    /// while there is one (always in reach, unlike the tab bar under a keyboard
    /// or hidden in a conversation).
    func goToConversations(file: StaticString = #filePath, line: UInt = #line) {
        let conversations = tab("Conversations")
        if conversations.exists, !conversations.isSelected { conversations.tap() }
        for _ in 0..<6 where !conversationsOnTop {
            if backButton.exists { backButton.tap() } else if conversations.exists { conversations.tap() }
            _ = conversationsNew.waitForExistence(timeout: 3)
        }
        XCTAssertTrue(conversationsOnTop, "Conversations", file: file, line: line)
    }

    /// One of the Bot's places: Library is a tab, Memory is Home's row under
    /// the Bot, Archive is Home's last row, and Schedules, Theme and Settings
    /// are in its Bot menu. "conversations" is Home itself.
    func openRoomPlace(_ place: String, file: StaticString = #filePath, line: UInt = #line) {
        if place == "library" {
            let tab = tab(place.capitalized)
            XCTAssertTrue(tab.waitForExistence(timeout: 10), "the \(place) tab", file: file, line: line)
            tab.tap()
            return
        }
        goToConversations(file: file, line: line)
        guard place != "conversations" else { return }
        let row = botMenuItem(place)
        // Archive is Home's last row: scroll to it.
        for _ in 0..<4 where place == "archive" && !(row.exists && row.isHittable) { home.swipeUp() }
        if !row.exists { openBotMenu(file: file, line: line) }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "\(place) on Home", file: file, line: line)
        row.tap()
    }

    /// A place on Home or in its Bot menu, by id or by its title. (Memory is
    /// only in the menu, its title with its usage under it.)
    func botMenuItem(_ place: String) -> XCUIElement {
        let ids = ["memory": "homeMenuMemory", "archive": "homeArchive", "schedules": "homeSchedules", "theme": "homeTheme",
                   "settings": "homeSettings"]
        let titles = ["memory": "Memory", "schedules": "Schedules", "theme": "Theme", "archive": "Archive", "settings": "Settings"]
        let title = titles[place] ?? place
        return buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@ OR label BEGINSWITH %@", ids[place] ?? place, title, title + ",")).firstMatch
    }

    /// Home's Bot menu (Memory, Schedules, Theme, Settings, Pause/Resume, Reorder), open via long press on the primary Bot row.
    func openBotMenu(file: StaticString = #filePath, line: UInt = #line) {
        let row = buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'botRow-'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "the primary Bot row", file: file, line: line)
        row.press(forDuration: 1.0)
    }

    /// Home's list is lazy: on a short window a row further down exists once scrolled to.
    func scrollConversations(to row: XCUIElement) {
        _ = row.waitForExistence(timeout: 5)
        for _ in 0..<4 where !row.exists {
            home.exists ? home.swipeUp() : swipeUp()
            _ = row.waitForExistence(timeout: 2)
        }
    }

    /// A conversation from Home, pushed over it.
    func pickConversation(_ id: String, file: StaticString = #filePath, line: UInt = #line) {
        goToConversations(file: file, line: line)
        let row = buttons["homeConversation-\(id)"]
        scrollConversations(to: row)
        XCTAssertTrue(row.exists, "\(id) on Home", file: file, line: line)
        press(row, id: "homeConversation-\(id)")
        XCTAssertTrue(waitForRoom(timeout: 15), "the conversation opens", file: file, line: line)
    }

    /// Back from a pushed screen: the system's Back in the bar.
    func goBack(timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) {
        let back = backButton
        XCTAssertTrue(back.waitForExistence(timeout: timeout), "a way back", file: file, line: line)
        back.tap()
    }

    /// The open Duo's panes as the app lays them out (`ShellPagesReport`):
    /// where the shell starts in the window and each pane's width. The
    /// simulator's stretched window offsets the system's tab view and lets a
    /// stack's bar run into its inset, so element frames can't measure them.
    struct Pages { var minX, home, conversation, side: CGFloat
        /// The conversation's page in the window.
        var conversationX: ClosedRange<CGFloat> { (minX + home)...(minX + home + conversation) }
    }

    func pages(file: StaticString = #filePath, line: UInt = #line) -> Pages {
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/counts")!)
        sleep(1)
        let counts = (try? JSONDecoder().decode([String: Int].self, from: Data((windows.firstMatch.value as? String ?? "").utf8))) ?? [:]
        XCTAssertNotNil(counts["pages.conversation"], "the panes reported", file: file, line: line)
        func value(_ key: String) -> CGFloat { CGFloat(counts["pages." + key] ?? 0) }
        return Pages(minX: value("minX"), home: value("list"), conversation: value("conversation"), side: value("side"))
    }

    /// Conversations' New conversation, in its bar.
    var conversationsNew: XCUIElement { buttons["conversationsNew"].firstMatch }

    /// The conversation's ⋯ menu, in its bar.
    var conversationMore: XCUIElement { buttons["conversationMore"].firstMatch }

    /// An item of an open menu, by its title: SwiftUI's menus drop their items' identifiers.
    func menuItem(_ title: String) -> XCUIElement {
        buttons.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", title, title + ",")).firstMatch
    }

    /// The conversation's menu, open.
    func openConversationMenu(file: StaticString = #filePath, line: UInt = #line) {
        let more = conversationMore
        XCTAssertTrue(more.waitForExistence(timeout: 15), "the conversation's menu", file: file, line: line)
        more.tap()
        XCTAssertTrue(buttons["Find in conversation"].waitForExistence(timeout: 5), "its items", file: file, line: line)
    }

    /// The conversation's name, in its bar.
    var conversationTitle: XCUIElement { descendants(matching: .any)["conversationTitle"].firstMatch }

    /// Which conversation shows: its title.
    var shownConversation: XCUIElement { conversationTitle }

    /// A reply thread or fork is pushed over its conversation: Back.
    func closeReplyThread() {
        goBack()
    }

    /// The folded Duo: its outer screen, where the system puts the bar's buttons and the tab bar in the right column.
    var isFoldedDuo: Bool { UIDevice.current.name.lowercased().contains("duo") && windows.firstMatch.frame.width < 500 }
}
