import XCTest

/// Profiles and Instant chats on the phone, offline (`-qaProfiles instant
/// -qaSpacesDemo list -qaBotDemo chat`; `BotSpacesDemo.State` answers
/// `profiles.get` with Instant, Work and Chores, and `ask.*`). New opens on
/// the default profile (Instant) with its composer focused and its recent
/// chats; the profile chip and Shift+Tab switch profiles, and ⌘N goes back
/// to the default; an Instant chat starts through `ask.start`, opens as a
/// conversation marked Instant in its bar, stays off Home's list, and Hand
/// off to thread turns it in place into Juniper's conversation with the
/// desktop's divider. `TEST_RUNNER_INSTANT_OUT` keeps PNGs.
final class InstantChatUITests: ServerIsolatedUITestCase {
    private let app = XCUIApplication()

    private func launch(_ extra: [String] = []) {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaBotDemo", "chat", "-qaSpacesDemo", "list", "-qaProfiles", "instant",
                               "-qaConversation", "thr_botdemo01"] + extra
        app.launchOffline()
        XCTAssertTrue(app.textViews["Message"].waitForExistence(timeout: 30), "the conversation")
    }

    private func any(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    private func waitFor(_ element: XCUIElement, label contains: String, timeout: TimeInterval = 15) -> Bool {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", contains), object: element)
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    private func openNew() {
        app.goToConversations()
        let new = app.conversationsNew
        XCTAssertTrue(new.waitForExistence(timeout: 10), "New conversation")
        new.tap()
        XCTAssertTrue(app.buttons["newConversationStart"].waitForExistence(timeout: 10), "New conversation")
        let tip = app.buttons["Continue"]
        if tip.waitForExistence(timeout: 1) { tip.tap() }
    }

    private var profileChip: XCUIElement { app.buttons["newConversationProfile"] }

    /// A profile from the chip's menu, by its mark and name ("✳ Work").
    private func pickProfile(_ label: String) {
        profileChip.tap()
        let item = app.menuItem(label)
        XCTAssertTrue(item.waitForExistence(timeout: 5), "the profile \(label)")
        item.tap()
    }

    func testInstantStartsAChatThatHandsOffInPlace() throws {
        launch()
        openNew()
        XCTAssertTrue(waitFor(profileChip, label: "Instant"), "New opens on the default profile: \(profileChip.label)")
        XCTAssertTrue(waitFor(app.buttons["newThreadAgent"], label: "Auto"), "Instant's model is Studio's pick")
        XCTAssertFalse(app.buttons["newConversationBot"].exists, "an Instant chat has no Bot to pick")
        XCTAssertFalse(app.buttons["newThreadProject"].exists, "nor a project")
        XCTAssertTrue(app.buttons["newRecent-thr_demo_ask_pan"].waitForExistence(timeout: 10), "the recent Instant chats")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "the composer is focused on landing")
        shot("1-new-instant")

        // What's typed searches the chats.
        app.textViews["Ask anything…"].typeText("lisbon")
        XCTAssertTrue(any("newRecent").waitForExistence(timeout: 5))
        let rain = app.buttons["newRecent-thr_demo_ask_rain"]
        XCTAssertTrue(rain.waitForExistence(timeout: 5), "the match")
        XCTAssertTrue(waitForGone(app.buttons["newRecent-thr_demo_ask_pan"]), "and only the match")
        shot("2-new-search")
        let field = app.textViews["Ask anything…"]
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 6))
        field.typeText("How long do I roast a squash at 200 °C?")
        app.buttons["newConversationStart"].tap()

        // The chat opens as a conversation, marked Instant in its bar, with Hand off where the Workbench was.
        XCTAssertTrue(app.staticTexts["How long do I roast a squash at 200 °C?"].waitForExistence(timeout: 15), "the chat opens")
        XCTAssertTrue(any("instantLabel").waitForExistence(timeout: 10), "its profile in the bar")
        let handOff = app.buttons["handOff"]
        XCTAssertTrue(handOff.waitForExistence(timeout: 5), "Hand off to thread")
        XCTAssertFalse(app.buttons["workbenchButton"].exists, "no Workbench button on an Instant chat")
        // Studio runs it: text only, and nothing on the phone moves its model or permissions.
        XCTAssertFalse(app.buttons["Attach"].exists, "no + to attach")
        let composer = app.textViews["Message"]
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the composer, focused")
        XCTAssertFalse(app.buttons["Model & permissions"].waitForExistence(timeout: 2), "no model button with the keyboard up")
        XCTAssertFalse(app.buttons["Attach"].exists, "nor + with it")
        shot("3-instant-chat")
        app.openConversationMenu()
        let menuHandOff = app.menuItem("Hand off to thread")
        XCTAssertTrue(menuHandOff.waitForExistence(timeout: 5), "Hand off in ⋯ too")
        XCTAssertFalse(app.menuItem("Model & permissions").exists, "no Model & permissions in ⋯")
        XCTAssertFalse(app.buttons["menuDelete"].exists, "no Delete for a chat no Bot has")
        shot("4-instant-menu")
        menuHandOff.tap()

        // Handed off in place: the divider above the message that continued it, the earlier exchange open.
        XCTAssertTrue(any("handoffDivider").waitForExistence(timeout: 15), "the divider")
        XCTAssertTrue(waitFor(any("handoffDivider"), label: "Handed off to Work · now a conversation with Juniper"))
        XCTAssertTrue(app.staticTexts["Picked this up as Juniper. I'll carry on in this conversation and can change things now."].waitForExistence(timeout: 10))
        XCTAssertTrue(waitForGone(app.buttons["handOff"]), "no Hand off once it's a thread")
        XCTAssertFalse(any("instantLabel").exists, "and no Instant label")
        XCTAssertTrue(app.buttons["Attach"].waitForExistence(timeout: 5), "a thread now: + is back")
        shot("5-handed-off")

        // Juniper's conversation now, on Home's list.
        app.goToConversations()
        XCTAssertTrue(app.buttons["homeConversation-thr_demo_ask1"].waitForExistence(timeout: 15), "on Home once handed off")
    }

    /// Studio slow to answer `profiles.get`: a message typed on a cold open
    /// waits for the profiles, then starts with the default (an Instant
    /// chat), never a Bot's conversation by mistake.
    func testNewWaitsForTheProfilesBeforeItStarts() throws {
        launch(["-qaProfilesDelay", "8"])
        openNew()
        let field = app.textViews["composerField"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("Is it going to rain?")
        let start = app.buttons["newConversationStart"]
        XCTAssertFalse(start.isEnabled, "Send waits for the profiles")
        XCTAssertFalse(profileChip.exists, "which aren't in yet")
        XCTAssertTrue(waitFor(profileChip, label: "Instant", timeout: 15), "the default, once they answer")
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: start)
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 5), .completed, "then Send")
        start.tap()
        XCTAssertTrue(any("instantLabel").waitForExistence(timeout: 15), "an Instant chat, as the default says")
    }

    /// A draft keeps its profile, and the Bot that profile brings: back on
    /// New, it opens on Chores with the Home Bot, the message in it.
    func testADraftKeepsItsProfile() throws {
        launch()
        openNew()
        pickProfile("⌂ Chores")
        XCTAssertTrue(waitFor(app.buttons["newConversationBot"], label: "Home"))
        let field = app.textViews["composerField"]
        field.typeText("Water the plants")
        app.goToConversations()
        openNew()
        XCTAssertTrue(waitFor(profileChip, label: "Chores"), "the draft's profile: \(profileChip.label)")
        XCTAssertTrue(waitFor(app.buttons["newConversationBot"], label: "Home"), "with its Bot")
        XCTAssertTrue(waitFor(app.buttons["newThreadAgent"], label: "GPT-5.2 · low"), "and its model")
        XCTAssertEqual(app.textViews["composerField"].value as? String, "Water the plants", "the message with it")
    }

    func testAnInstantChatStaysOffHomeUntilHandedOff() throws {
        launch()
        openNew()
        let field = app.textViews["Ask anything…"]
        field.tap()
        field.typeText("Is it going to rain?")
        app.buttons["newConversationStart"].tap()
        XCTAssertTrue(any("instantLabel").waitForExistence(timeout: 15), "the Instant chat")
        app.goToConversations()
        XCTAssertTrue(app.buttons["homeConversation-thr_demo_interview"].waitForExistence(timeout: 10), "Home's conversations")
        XCTAssertFalse(app.buttons["homeConversation-thr_demo_ask1"].exists, "but not the Instant chat")
    }

    func testProfilesSwitchByTheChip() throws {
        launch()
        openNew()
        let agent = app.buttons["newThreadAgent"]
        pickProfile("✳\u{FE0E} Work")
        XCTAssertTrue(waitFor(profileChip, label: "Work"))
        XCTAssertTrue(app.buttons["newConversationBot"].waitForExistence(timeout: 5), "Work is the Bot's conversation")
        XCTAssertTrue(waitFor(agent, label: "Opus 5.5"), "on Juniper's default: \(agent.label)")
        XCTAssertTrue(waitFor(app.textViews["composerField"], label: "Message Juniper"), "the composer says who it's with")
        XCTAssertTrue(hasFocus(app.textViews["composerField"]), "and keeps the keyboard through the switch")
        shot("6-new-work")

        pickProfile("⌂ Chores")
        XCTAssertTrue(waitFor(app.buttons["newConversationBot"], label: "Home"), "Chores is the Home Bot's")
        XCTAssertTrue(waitFor(agent, label: "GPT-5.2 · low"), "on its own model: \(agent.label)")
        shot("7-new-chores")

        pickProfile("ϟ Instant")
        XCTAssertTrue(waitFor(app.textViews["composerField"], label: "Ask anything…"), "back on Instant")
        XCTAssertTrue(hasFocus(app.textViews["composerField"]), "still focused")
    }

    /// A hardware keyboard (iPad, the Duo): Shift+Tab moves to the next
    /// profile and ⌘N goes back to the default, the composer focused through
    /// both. Each synthesized key flips the simulator's keyboard, which
    /// XCTest waits out, so this keeps to two keys. The Duo simulator
    /// delivers no synthesized key to a text view (not even a letter), so
    /// it runs on an iPhone simulator.
    func testShiftTabAndCommandNOnAHardwareKeyboard() throws {
        try XCTSkipIf(UIDevice.current.name.lowercased().contains("duo"), "the Duo simulator delivers no synthesized keys to a text view")
        launch()
        openNew()
        let field = app.textViews["composerField"]
        XCTAssertTrue(waitFor(field, label: "Ask anything…"))
        XCTAssertTrue(hasFocus(field), "focused on landing")
        field.typeKey(XCUIKeyboardKey.tab, modifierFlags: .shift)
        XCTAssertTrue(waitFor(profileChip, label: "Work"), "Shift+Tab: the next profile: \(profileChip.label)")
        XCTAssertTrue(waitFor(field, label: "Message Juniper"))
        XCTAssertTrue(hasFocus(field), "the composer keeps the keyboard")
        shot("9-shift-tab")

        app.typeKey("n", modifierFlags: .command)
        XCTAssertTrue(waitFor(profileChip, label: "Instant"), "⌘N goes back to the default: \(profileChip.label)")
        XCTAssertTrue(waitFor(field, label: "Ask anything…"))
        XCTAssertTrue(hasFocus(field), "with the composer focused")
    }

    func testAHandedOffChatOpensWithItsDivider() throws {
        launch()
        openNew()
        let row = app.buttons["newRecent-thr_demo_handed"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(any("handoffDivider").waitForExistence(timeout: 15), "the divider")
        XCTAssertTrue(any("handoffEarlier").exists, "the earlier exchange")
        XCTAssertTrue(app.staticTexts["I can only read here. Hand off to thread and I'll write them into CHANGELOG.md."].exists, "open: it was handed off in place")
        XCTAssertFalse(app.buttons["handOff"].exists)
        shot("8-handed-off-earlier")
    }

    /// The unfolded Duo: New in the conversation's column beside Home's, on
    /// Instant with its recent chats and the composer focused.
    func testTheFlatDuoOpensNewOnInstantBesideHome() throws {
        try XCTSkipUnless(UIDevice.current.name.lowercased().contains("duo"), "an iPhone Duo simulator")
        launch(["-qaPosture", "flat"])
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/landscape")!)
        sleep(3)
        XCTAssertTrue(any("conversationsColumn").waitForExistence(timeout: 15), "Home's column on the left screen")
        app.press(app.conversationsNew, id: "conversationsNew")
        XCTAssertTrue(waitFor(profileChip, label: "Instant"), "New on the default profile")
        XCTAssertTrue(app.buttons["newRecent-thr_demo_ask_pan"].waitForExistence(timeout: 10), "its recent chats")
        XCTAssertTrue(hasFocus(app.textViews["composerField"]), "the composer focused")
        shot("10-duo-flat-new")
        XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/outer")!)
    }

    private func hasFocus(_ element: XCUIElement, timeout: TimeInterval = 5) -> Bool {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: element)
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    private func waitForGone(_ element: XCUIElement, timeout: TimeInterval = 10) -> Bool {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    private func shot(_ name: String) {
        guard let folder = ProcessInfo.processInfo.environment["INSTANT_OUT"] else { return }
        sleep(1)
        let url = URL(fileURLWithPath: folder)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: url.appendingPathComponent("\(name).png"))
    }
}
