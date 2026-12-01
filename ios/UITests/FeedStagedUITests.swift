import XCTest

/// The feed on a real (staged) BB: two items the staged thread published
/// (scripts/seed-staged-feed.py) show on Home from `feed.overview`; the
/// reply, edited on the phone, goes to the server with Send (`feed.act`,
/// the edits with it) and shows Working…; and an item the server finishes
/// elsewhere leaves the phone's feed on `feed-changed`, with no reload.
final class FeedStagedUITests: StagedServerUITestCase {
    private let app = XCUIApplication()

    private func any(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    func testAPublishedItemIsEditedSentAndTheFeedFollowsTheServer() throws {
        let env = ProcessInfo.processInfo.environment
        let seeded = env["TEST_RUNNER_BBGO_QA_FEED"] ?? env["BBGO_QA_FEED"] ?? ""
        try XCTSkipUnless(seeded.contains("fd_staged_email"), "scripts/test-staged.sh seeds the feed (TEST_RUNNER_BBGO_QA_FEED)")
        app.launchArguments += ["-skipPushPrompt", "YES"]
        app.launchStaged(server: qaServer)
        app.goHome()

        let card = any("feedCard-fd_staged_email")
        XCTAssertTrue(card.waitForExistence(timeout: 30), "the published email on Home")
        XCTAssertTrue(app.staticTexts["Staged question"].exists, "drawn as mail")

        // feed-changed: the server finishes the task elsewhere; the phone's lead follows it.
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '2 things are ready'")).firstMatch.waitForExistence(timeout: 10))
        _ = try rpc("feed.done", ["id": "fd_staged_task"])
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '1 thing is ready'")).firstMatch.waitForExistence(timeout: 15),
                      "the feed reloads on feed-changed")

        card.tap()
        let field = app.textViews["Reply"]
        XCTAssertTrue(field.waitForExistence(timeout: 10), "the reply, editable")
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.9)).tap()
        field.typeText(" Edited on the phone.")
        let send = any("feedPrimary")
        XCTAssertTrue(send.isHittable, "Send above the keyboard")
        send.tap()

        XCTAssertTrue(any("feedWorking").waitForExistence(timeout: 15), "Working… on Home until the thread resolves it")
        let item = try XCTUnwrap(try rpc("feed.item.get", ["id": "fd_staged_email"])["item"] as? [String: Any])
        let working = try XCTUnwrap(item["working"] as? [String: Any], "the action reached the server")
        XCTAssertEqual(working["actionId"] as? String, "send")
        let edits = try XCTUnwrap(item["edits"] as? [String: Any])
        XCTAssertTrue((edits["draft.body"] as? String)?.hasSuffix("Edited on the phone.") == true, "the edit travelled with Send: \(edits)")
    }

    private func rpc(_ method: String, _ input: [String: Any]) throws -> [String: Any] {
        var request = URLRequest(url: URL(string: "\(qaServer)/api/v1/plugins/studio/rpc/\(method)")!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: input)
        var result: Result<Data, Error>?
        let done = expectation(description: method)
        URLSession.shared.dataTask(with: request) { data, _, error in
            result = data.map { .success($0) } ?? .failure(error ?? URLError(.badServerResponse))
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 15)
        let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(result).get()) as? [String: Any])
        XCTAssertEqual(json["ok"] as? Bool, true, "\(method): \(json)")
        return json["result"] as? [String: Any] ?? [:]
    }
}
