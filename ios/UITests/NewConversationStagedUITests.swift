import XCTest

/// New conversation on a real (staged) BB: the provider, model, reasoning and
/// permissions picked in the settings menu are what BB starts the
/// conversation on, read back from the server. It picks the Work profile
/// first: New opens on Instant, which has nothing to pick. The offline demo
/// can't show this: it takes any request as asked, where BB keeps only the
/// fields the request marks explicit. The staged server has no provider
/// sign-in, so the turn itself fails; the thread keeps what it was started on.
final class NewConversationStagedUITests: StagedServerUITestCase {
    private let app = XCUIApplication()

    func testTheConversationStartsOnThePickedProviderModelReasoningAndPermissions() throws {
        app.launchArguments += ["-skipPushPrompt", "YES"]
        app.launchStaged(server: qaServer)
        app.goToConversations()
        let new = app.conversationsNew
        XCTAssertTrue(new.waitForExistence(timeout: 30), "New conversation")
        new.tap()
        // New opens on the default profile, Instant, whose model menu has no
        // pickers: Work is the Bot's conversation, with provider and the rest.
        let profile = app.buttons["newConversationProfile"]
        XCTAssertTrue(profile.waitForExistence(timeout: 15), "the profile chip")
        profile.tap()
        let work = app.menuItem("✳\u{FE0E} Work")
        XCTAssertTrue(work.waitForExistence(timeout: 10), "the Work profile")
        work.tap()
        let agent = app.buttons["newThreadAgent"]
        XCTAssertTrue(agent.waitForExistence(timeout: 15), "the settings menu")

        pick("Claude Code", in: "Provider")
        pick("Sonnet 5.5", in: "Model")
        pick("low", in: "Reasoning")
        pick("Full access", in: "Permissions")
        XCTAssertTrue(waitFor(agent, label: "Sonnet 5.5 · low"), "the label: \(agent.label)")

        let text = "Staged model check \(UUID().uuidString.prefix(8))"
        let field = app.textViews.matching(NSPredicate(format: "label BEGINSWITH 'Message'")).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText(text)
        let start = app.buttons["newConversationStart"]
        XCTAssertTrue(start.isEnabled, "Start, with a model to start on")
        start.tap()

        let threadId = try XCTUnwrap(startedThread(titled: text), "the conversation on the server")
        let thread = try XCTUnwrap(get("/threads/\(threadId)") as? [String: Any])
        XCTAssertEqual(thread["providerId"] as? String, "claude-code", "the picked provider, not the project's")
        let execution = try XCTUnwrap(get("/threads/\(threadId)/default-execution-options") as? [String: Any])
        XCTAssertEqual(execution["model"] as? String, "claude-sonnet-5-5", "the picked model")
        XCTAssertEqual(execution["reasoningLevel"] as? String, "low", "the picked reasoning")
        XCTAssertEqual(execution["permissionMode"] as? String, "full", "the picked permissions")
    }

    /// One pick in the settings menu: the menu, its picker, the choice.
    private func pick(_ choice: String, in picker: String) {
        app.buttons["newThreadAgent"].tap()
        let menu = app.buttons[picker]
        XCTAssertTrue(menu.waitForExistence(timeout: 10), picker)
        menu.tap()
        let item = app.buttons[choice]
        XCTAssertTrue(item.waitForExistence(timeout: 10), "\(picker): \(choice)")
        item.tap()
    }

    private func waitFor(_ element: XCUIElement, label contains: String, timeout: TimeInterval = 20) -> Bool {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", contains), object: element)
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    /// The thread the message started, by its unique words (a draft another
    /// suite left on this server may come before them), once BB lists it.
    private func startedThread(titled text: String) -> String? {
        for _ in 0..<30 {
            let threads = get("/threads?limit=50") as? [[String: Any]] ?? []
            let match = threads.first { thread in
                [thread["title"], thread["titleFallback"]].contains { ($0 as? String)?.contains(text) == true }
            }
            if let id = match?["id"] as? String { return id }
            Thread.sleep(forTimeInterval: 1)
        }
        return nil
    }

    private func get(_ path: String) -> Any? {
        let request = URLRequest(url: URL(string: "\(qaServer)/api/v1\(path)")!)
        let done = expectation(description: path)
        var result: Any?
        URLSession.shared.dataTask(with: request) { data, _, _ in
            result = data.flatMap { try? JSONSerialization.jsonObject(with: $0) }
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 15)
        return result
    }
}
