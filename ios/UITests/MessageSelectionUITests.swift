import XCTest

/// Selecting a message's text in place (`MessageTextSelection`), offline on
/// the local Bot demo: a double tap selects the word under it with the edit
/// menu; the message's menu has Select Text, which selects all of it in
/// place. Copy gives the rendered text, never markdown. Links still open and
/// the message's menu still works.
///
/// `TEST_RUNNER_SELECTION_LAYOUT`: `phone` (default) or `outer` (the folded Duo).
@MainActor
final class MessageSelectionUITests: ServerIsolatedUITestCase {
    private let app = XCUIApplication()
    private let layout = ProcessInfo.processInfo.environment["SELECTION_LAYOUT"] ?? "phone"
    private var selectable: XCUIElement { app.textViews["messageSelectableText"] }
    private static let reply = "Selection check: **bold words** and `code span` here.\n\n- first point\n- second point"
    private static let rendered = "Selection check: bold words and code span here."

    func testDoubleTapSelectsAWordAndCopiesRenderedText() {
        open()
        let message = say(Self.reply, find: "Selection check")
        command("pasteboard?clear")
        message.doubleTap()
        XCTAssertTrue(selectable.waitForExistence(timeout: 5), "the message turns selectable in place")
        XCTAssertTrue(copyItem.waitForExistence(timeout: 5), "the edit menu shows Copy")
        shot("double-tap")
        copyItem.tap()
        let copied = waitForCopy()
        XCTAssertFalse(copied.isEmpty, "Copy copied the word")
        XCTAssertFalse(copied.contains("*") || copied.contains("`"), "no markdown: \(copied)")
        XCTAssertTrue(Self.rendered.contains(copied), "a word of the rendered text: \(copied)")

        // A tap elsewhere ends it: the message draws as before.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        XCTAssertTrue(selectable.waitForNonExistence(timeout: 5), "a tap elsewhere ends the selection")
        XCTAssertFalse(app.navigationBars["Select Text"].exists, "no Select Text sheet")
    }

    func testSelectTextInTheMenuSelectsAllInPlace() {
        open()
        let message = say(Self.reply, find: "Selection check")
        command("pasteboard?clear")
        XCTAssertTrue(openMenu(on: message, item: "Select Text"), "the message's menu has Select Text")
        app.buttons["Select Text"].firstMatch.tap()
        XCTAssertTrue(selectable.waitForExistence(timeout: 5), "selects in place")
        XCTAssertFalse(app.navigationBars["Select Text"].exists, "no Select Text sheet")
        XCTAssertTrue(copyItem.waitForExistence(timeout: 5), "the edit menu shows Copy")
        shot("select-all")
        copyItem.tap()
        let copied = waitForCopy()
        XCTAssertTrue(copied.hasPrefix(Self.rendered), "the rendered text: \(copied)")
        XCTAssertTrue(copied.contains("first point") && copied.contains("second point"), "the list too: \(copied)")
        XCTAssertFalse(copied.contains("**") || copied.contains("`") || copied.contains("- first"), "no markdown: \(copied)")
        command("dismiss")
        XCTAssertTrue(selectable.waitForNonExistence(timeout: 5), "ends when the window ends editing")
    }

    /// The message's menu keeps its actions; a link in a message still opens.
    func testMenuAndLinksStillWork() {
        open()
        let message = say("Menu check, see [the archive](bbstudio://archive) for more.", find: "Menu check")
        command("pasteboard?clear")
        XCTAssertTrue(openMenu(on: message, item: "Copy"), "the message's menu opens on a long press")
        XCTAssertTrue(app.buttons["Quote"].exists, "with Quote")
        menuButton("Copy").tap()
        XCTAssertEqual(waitForCopy(), "Menu check, see the archive for more.", "the menu's Copy is the rendered message")

        let link = app.links["the archive"].firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 5), "the link")
        link.tap()
        XCTAssertTrue(app.descendants(matching: .any)["archive-page"].waitForExistence(timeout: 15), "the link opened its page")
    }

    /// Each way out of a selection: a drag of the transcript, a message
    /// arriving at the end. A double tap inside the selected message keeps
    /// it, and the message's menu stays away while selecting.
    func testSelectionExits() {
        open()
        let message = say(Self.reply, find: "Selection check")
        // On the screen, not the element: selected, the text is a text view instead.
        let frame = message.frame
        let word = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.minX + frame.width * 0.45, dy: frame.midY))
        word.doubleTap()
        XCTAssertTrue(selectable.waitForExistence(timeout: 5), "selected")
        shot("exits-selected")
        // Another word of the same message: the selection moves, it doesn't end
        // (the transcript's tap to close the keyboard leaves it alone).
        let other = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.minX + frame.width * 0.75, dy: frame.midY))
        other.doubleTap()
        Thread.sleep(forTimeInterval: 1)
        shot("exits-other-word")
        XCTAssertTrue(selectable.exists, "a double tap inside the selected message keeps it")
        word.press(forDuration: 1)
        XCTAssertFalse(app.buttons["Quote"].waitForExistence(timeout: 2), "no message menu while selecting")

        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        top.press(forDuration: 0.05, thenDragTo: top.withOffset(CGVector(dx: 0, dy: 160)))
        XCTAssertTrue(selectable.waitForNonExistence(timeout: 5), "a drag ends it")

        command("bottom")
        let again = say("Exit check: one **more** line.", find: "Exit check")
        again.doubleTap()
        if !selectable.waitForExistence(timeout: 5) { shot("exits-again") }
        XCTAssertTrue(selectable.exists, "selected again")
        command("say?" + "Arrived%20later.")
        if !selectable.waitForNonExistence(timeout: 5) { shot("exits-arrived") }
        XCTAssertFalse(selectable.exists, "a message arriving at the end ends it")
    }

    /// Selecting a long message that was expanded keeps it expanded, and
    /// neither selecting nor deselecting moves it.
    func testALongExpandedMessageStaysPut() {
        open()
        let long = (1...24).map { "Long line \($0) of the message." }.joined(separator: "\n\n")
        command("stream?" + long.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)
        let more = app.buttons["Show more"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 10), "the long message is clamped")
        Thread.sleep(forTimeInterval: 4)  // the demo's reply streams in after it
        command("bottom")
        // Above the reply: bring the button to the middle of the screen (clear
        // of the floating jump button at the bottom's trailing end), then expand.
        let middle = app.windows.firstMatch.frame.midY
        for _ in 0..<8 where abs(more.frame.midY - middle) > 120 {
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5))
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: more.frame.midY > middle ? -140 : 140)),
                       withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        more.tap()
        let less = app.buttons["Show less"].firstMatch
        XCTAssertTrue(less.waitForExistence(timeout: 5), "expanded")
        Thread.sleep(forTimeInterval: 1)
        let line = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Long line'")).allElementsBoundByIndex
            .last { $0.isHittable && $0.frame.maxY < less.frame.minY }
        guard let line else { return XCTFail("no line of the message on screen") }
        let before = less.frame
        line.doubleTap()
        XCTAssertTrue(selectable.waitForExistence(timeout: 5), "selected")
        Thread.sleep(forTimeInterval: 0.5)
        XCTAssertTrue(less.exists, "still expanded while selected")
        XCTAssertEqual(less.frame.minY, before.minY, accuracy: 2, "selecting doesn't move it")
        shot("long-selected")
        command("dismiss")
        XCTAssertTrue(selectable.waitForNonExistence(timeout: 5), "deselected")
        Thread.sleep(forTimeInterval: 0.5)
        XCTAssertTrue(less.exists, "still expanded after")
        XCTAssertEqual(less.frame.minY, before.minY, accuracy: 2, "deselecting doesn't move it")
    }

    // MARK: Helpers

    private func open() {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaBotDemo", layout == "outer" ? "duo" : "chat",
            "-qaDark", "-qaScrollLog", "-qaDemoLatency", "300", "-qaDemoColdCache", "-openURL", "bbstudio://bot"]
            + (layout == "outer" ? ["-qaDuoPhone", "-qaDuoLong"] : [])
        app.launchOffline()
        let composer = app.otherElements["threadComposer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 30), "the Bot chat")
        if layout == "outer" { command("outer") }
        command("draft?0")
        Thread.sleep(forTimeInterval: 1)
    }

    private func say(_ text: String, find: String) -> XCUIElement {
        command("say?" + text.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)
        let element = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", find)).firstMatch
        if !element.waitForExistence(timeout: 5) { command("bottom") }
        if !element.waitForExistence(timeout: 5) { shot("no-reply"); print("SELECTION-TREE " + app.debugDescription) }
        XCTAssertTrue(element.exists, "the reply came in")
        let until = Date().addingTimeInterval(5)
        while !element.isHittable, Date() < until { Thread.sleep(forTimeInterval: 0.25) }
        Thread.sleep(forTimeInterval: 0.5)
        return element
    }

    /// The edit menu's Copy (not a reply's own copy button).
    private var copyItem: XCUIElement { menuButton("Copy") }

    private func menuButton(_ label: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@ AND identifier != 'bot-reply-copy' AND (elementType == %d OR elementType == %d)",
                                  label, XCUIElement.ElementType.menuItem.rawValue, XCUIElement.ElementType.button.rawValue))
            .firstMatch
    }

    private func openMenu(on element: XCUIElement, item: String) -> Bool {
        let button = app.buttons.matching(NSPredicate(format: "label == %@ AND identifier != 'bot-reply-copy'", item))
        for _ in 0..<2 {
            element.press(forDuration: 1)
            if button.firstMatch.waitForExistence(timeout: 4) { return true }
        }
        return false
    }

    private func waitForCopy() -> String {
        var copied = ""
        let until = Date().addingTimeInterval(5)
        repeat {
            command("pasteboard")
            copied = app.windows.firstMatch.value as? String ?? ""
            if !copied.isEmpty { break }
            Thread.sleep(forTimeInterval: 0.3)
        } while Date() < until
        return copied
    }

    private func shot(_ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["SELECTION_SHOTS"] else { return }
        Thread.sleep(forTimeInterval: 0.5)
        try? XCUIScreen.main.screenshot().pngRepresentation
            .write(to: URL(fileURLWithPath: dir).appending(path: "\(layout)-\(name).png"))
    }

    private func command(_ path: String) {
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/" + path)!)
        let open = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if open.waitForExistence(timeout: 1.5) { open.tap() }
    }
}
