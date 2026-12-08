import XCTest
@testable import BBShared

/// These fixtures are also strictly validated against desktop/packages/server-contract
/// Zod schemas by plugins/scripts/check-core-api-compat.mjs.
final class CoreAPIPayloadTests: XCTestCase {
    private struct Fixture: Decodable {
        var id: String
        var endpoint: String
        var schema: String
        var payload: JSONValue
    }

    private func decodePayload<T: Decodable>(_ type: T.Type, fixtureId: String) throws -> T {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "core-api-payloads", withExtension: "json"))
        let fixtures = try JSONDecoder().decode([Fixture].self, from: Data(contentsOf: url))
        let fixture = try XCTUnwrap(fixtures.first { $0.id == fixtureId }, "Missing fixture \(fixtureId)")
        let payloadData = try JSONEncoder().encode(fixture.payload)
        return try JSONDecoder().decode(T.self, from: payloadData)
    }

    func testTimelineFullPayload() throws {
        let page = try decodePayload(TimelinePage.self, fixtureId: "timeline-full")
        XCTAssertEqual(page.maxSeq, 16)
        XCTAssertEqual(page.tag, "tag_contract_16")
        XCTAssertEqual(page.rows.count, 2)
        XCTAssertEqual(page.rows[0].id, "row_user_1")
        XCTAssertTrue(page.rows[0].isUser)
        XCTAssertEqual(page.rows[1].id, "row_asst_1")
        XCTAssertEqual(page.rows[1].role, "assistant")
        XCTAssertEqual(page.rows[1].text, "All contract checks passed.")

        let pageInfo = try XCTUnwrap(page.timelinePage)
        XCTAssertNil(pageInfo.hasOlderRows)
        XCTAssertEqual(pageInfo.olderCursor?.anchorSeq, 14)
        XCTAssertEqual(pageInfo.olderCursor?.anchorId, "row_user_1")
        XCTAssertTrue(pageInfo.hasOlder, "hasOlder must be true when hasOlderRows is omitted and olderCursor is present")

        XCTAssertEqual(page.activeThinking?.text, "Inspecting schema exports")
        XCTAssertEqual(page.pendingTodos?.items.count, 1)
        XCTAssertEqual(page.pendingTodos?.items.first?.status, "completed")
        XCTAssertEqual(page.activePromptMode?.mode, "plan")
        XCTAssertEqual(page.modelFallback?.originalModel, "model-alpha")
        XCTAssertEqual(page.modelFallback?.fallbackModel, "model-beta")
        XCTAssertEqual(page.contextWindowUsage?.usedTokens, 12_400)
        XCTAssertEqual(page.contextWindowUsage?.modelContextWindow, 200_000)
        XCTAssertEqual(page.contextWindowUsage?.estimated, false)

        let goal = try XCTUnwrap(page.goal, "goal should decode from extensionStates[\"provider-codex/goal\"]")
        XCTAssertEqual(goal.objective, "Ship core API contract alignment")
        XCTAssertEqual(goal.status, "active")
        XCTAssertEqual(goal.tokenBudget, 200_000)
        XCTAssertEqual(goal.tokensUsed, 42_000)
        XCTAssertEqual(goal.timeUsedSeconds, 185)
    }

    func testTimelineDeltaPayload() throws {
        let page = try decodePayload(TimelinePage.self, fixtureId: "timeline-delta")
        XCTAssertTrue(page.rows.isEmpty, "Delta payloads omit top-level rows and decode them as empty")
        XCTAssertEqual(page.maxSeq, 17)
        XCTAssertEqual(page.tag, "tag_contract_17")
        let delta = try XCTUnwrap(page.delta)
        XCTAssertEqual(delta.afterTag, "tag_contract_16")
        XCTAssertEqual(delta.upsertRows.count, 1)
        XCTAssertEqual(delta.upsertRows[0].id, "row_asst_1")
        XCTAssertEqual(delta.upsertRows[0].text, "All contract checks passed and committed.")
        XCTAssertEqual(delta.rowOrder, [.run(start: 0, count: 1), .id("row_asst_1")])
    }

    func testThreadsListPayload() throws {
        let threads = try decodePayload([ThreadEntry].self, fixtureId: "threads-list")
        XCTAssertEqual(threads.count, 1)
        let thread = threads[0]
        XCTAssertEqual(thread.id, "thr_contract01")
        XCTAssertEqual(thread.projectId, "proj_contract01")
        XCTAssertEqual(thread.displayTitle, "Contract Verification")
        XCTAssertEqual(thread.status, "idle")
        XCTAssertEqual(thread.runtime?.displayStatus, "idle")
        XCTAssertEqual(thread.environmentBranchName, "main")
        XCTAssertTrue(thread.isUnread)
        XCTAssertFalse(thread.isRunning)
    }

    func testProjectsListPayload() throws {
        let projects = try decodePayload([Project].self, fixtureId: "projects-list")
        XCTAssertEqual(projects.count, 1)
        XCTAssertEqual(projects[0].id, "proj_contract01")
        XCTAssertEqual(projects[0].name, "Example Workspace")
    }

    func testQueuedMessagesPayload() throws {
        let queued = try decodePayload([QueuedMessage].self, fixtureId: "queued-messages")
        XCTAssertEqual(queued.count, 1)
        let message = queued[0]
        XCTAssertEqual(message.id, "qm_contract01")
        XCTAssertEqual(message.threadId, "thr_contract01")
        XCTAssertEqual(message.text, "Run the test suite next.")
        XCTAssertEqual(message.editable, true)
        XCTAssertEqual(message.waitingOn?.kind, "thread-busy")
        XCTAssertEqual(message.payload?.kind, "inline")
        XCTAssertFalse(message.isRetry)
        XCTAssertFalse(message.isDraft)
    }

    func testThreadsSearchPayload() throws {
        let search = try decodePayload(ThreadSearchResults.self, fixtureId: "threads-search")
        XCTAssertEqual(search.active.total, 1)
        XCTAssertEqual(search.active.results.count, 1)
        let hit = search.active.results[0]
        XCTAssertEqual(hit.thread.id, "thr_contract01")
        XCTAssertEqual(hit.snippet, "All contract checks passed.")
        XCTAssertEqual(search.archived.total, 0)
        XCTAssertTrue(search.archived.results.isEmpty)
    }
}
