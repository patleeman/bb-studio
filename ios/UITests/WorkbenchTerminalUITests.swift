import XCTest

/// Terminals are Workbench tabs, as on the desktop: Start terminal in the
/// Workbench menu opens a new one as the shown tab, each tab shows its own
/// terminal, and the conversation's ⋯ has no Terminals list. Offline, on the
/// demo Workbench (`-qaWorkbenchDemo`), whose terminals start without a server.
final class WorkbenchTerminalUITests: ServerIsolatedUITestCase {
    private let app = XCUIApplication()
    private var isDuo: Bool { UIDevice.current.name.lowercased().contains("duo") }
    private let outer = CGSize(width: 466, height: 678)

    private func launch() {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaBotDemo", "chat", "-qaSpacesDemo", "list", "-qaWorkbenchDemo",
                               "-qaPageDemo", "-qaConversation", "thr_botdemo01", "-qaForgetWorkbenchPanes"]
            + (isDuo ? ["-qaPosture", "folded"] : [])
        app.launchOffline()
        XCTAssertTrue(app.textViews["Message"].waitForExistence(timeout: 30), "the conversation")
        if isDuo { foldedWindow() }
    }

    private func foldedWindow() {
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/outer")!)
        let frame = app.windows.firstMatch
        let sized = NSPredicate { [outer] _, _ in abs(frame.frame.width - outer.width) < 1 && abs(frame.frame.height - outer.height) < 1 }
        expectation(for: sized, evaluatedWith: nil)
        waitForExpectations(timeout: 10)
        sleep(2)
    }

    private func element(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    private func startTerminal(from menu: XCUIElement, named title: String) {
        if menu.identifier == "workbenchButton" { menu.press(forDuration: 1.0) } else { menu.tap() }
        let start = app.buttons["Start terminal"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 5), "Start terminal is in the Workbench menu")
        start.tap()
        let shown = element("workbenchTitle")
        XCTAssertTrue(shown.waitForExistence(timeout: 10), "the Workbench comes into view")
        let titled = NSPredicate { _, _ in shown.label.contains(title) }
        expectation(for: titled, evaluatedWith: nil)
        waitForExpectations(timeout: 10)
    }

    /// Start terminal makes a tab; a second makes a second; each tab shows its own terminal.
    func testStartTerminalOpensEachTerminalAsItsOwnTab() throws {
        launch()
        let button = element("workbenchButton")
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        XCTAssertEqual(button.label, "Workbench, 3 tabs")
        startTerminal(from: button, named: "Terminal 1")
        XCTAssertTrue(element("terminal-term_qa_new_1").waitForExistence(timeout: 10), "the tab shows its terminal")
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "/tmp/qa-workbench-terminal.png"))

        startTerminal(from: element("workbenchTitle"), named: "Terminal 2")
        XCTAssertTrue(element("terminal-term_qa_new_2").waitForExistence(timeout: 10), "the new tab shows the new terminal")
        XCTAssertTrue(element("terminal-term_qa_new_2").isHittable)
        XCTAssertFalse(element("terminal-term_qa_new_1").isHittable, "and not the other tab's (kept loaded, hidden)")

        // Back to the first tab: its own terminal again, not a list of the thread's.
        element("workbenchTitle").tap()
        let first = app.buttons["Terminal 1"].firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 5), "the tab menu lists the first terminal")
        first.tap()
        let firstShown = NSPredicate { [self] _, _ in element("terminal-term_qa_new_1").isHittable }
        expectation(for: firstShown, evaluatedWith: nil)
        waitForExpectations(timeout: 10)
        XCTAssertFalse(element("terminal-term_qa_new_2").isHittable, "the second tab's terminal is hidden")
        XCTAssertFalse(element("newTerminal").exists, "no terminal list")

        // The terminal's actions are in the conversation's ⋯, as a tab's are.
        app.openConversationMenu()
        XCTAssertTrue(app.buttons["Close Terminal"].waitForExistence(timeout: 5), "the shown terminal's actions")
    }

    /// The conversation's ⋯ has no Terminals item: they are Workbench tabs.
    func testTheConversationMenuHasNoTerminals() throws {
        launch()
        app.openConversationMenu()
        XCTAssertTrue(app.buttons["Files & changes"].waitForExistence(timeout: 5), "the thread has a workspace")
        XCTAssertFalse(app.buttons["Terminals"].exists, "no Terminals item")
        XCTAssertFalse(element("menuTerminals").exists)
    }
}
