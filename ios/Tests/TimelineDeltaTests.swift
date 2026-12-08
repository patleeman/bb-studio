import XCTest
@testable import BBShared
@testable import BBStudio

final class TimelineDeltaTests: XCTestCase {
    private let server = URL(string: "https://timeline-delta.invalid")!

    private final class RecordedPaths: @unchecked Sendable {
        private let lock = NSLock()
        private var paths: [String] = []
        func append(_ path: String) {
            lock.lock()
            defer { lock.unlock() }
            paths.append(path)
        }
        var all: [String] {
            lock.lock()
            defer { lock.unlock() }
            return paths
        }
    }

    private static func makeRow(_ id: String, role: String = "assistant", text: String) -> TimelineRow {
        TimelineRow(id: id, kind: "conversation", role: role, text: text)
    }

    // MARK: - Unit tests for TimelinePage.Delta expansion & patching

    func testApplyDeltaExpandsRunLengthRowOrderAndUpserts() {
        let previous = [
            Self.makeRow("r0", role: "user", text: "First"),
            Self.makeRow("r1", text: "Second"),
            Self.makeRow("r2", role: "user", text: "Third"),
        ]
        let updatedR1 = Self.makeRow("r1", text: "Second (edited)")
        let addedR3 = Self.makeRow("r3", text: "Fourth")
        let delta = TimelinePage.Delta(
            afterTag: "tag_1",
            upsertRows: [updatedR1, addedR3],
            rowOrder: [.run(start: 0, count: 3), .id("r3")]
        )

        let result = ThreadModel.applyDelta(delta, to: previous)
        XCTAssertEqual(result?.map(\.id), ["r0", "r1", "r2", "r3"])
        XCTAssertEqual(result?[1].text, "Second (edited)")
        XCTAssertEqual(result?[3].text, "Fourth")
    }

    func testApplyDeltaAppliesPatchRowsAppendAndSet() {
        let previous = [
            Self.makeRow("r0", role: "user", text: "Hello"),
            Self.makeRow("r1", text: "Streaming"),
        ]
        let delta = TimelinePage.Delta(
            afterTag: "tag_1",
            upsertRows: [],
            patchRows: [
                TimelinePage.RowPatch(id: "r1", ops: [
                    .append(path: [.key("text")], value: " reply..."),
                ]),
            ],
            rowOrder: nil
        )

        let result = ThreadModel.applyDelta(delta, to: previous)
        XCTAssertEqual(result?.map(\.id), ["r0", "r1"])
        XCTAssertEqual(result?[1].text, "Streaming reply...")
    }

    func testApplyDeltaAppliesGeneralPatchSetAndDelete() {
        let previous = [
            TimelineRow(id: "w1", kind: "work", workKind: "command", command: "ls", status: "pending", output: "a"),
        ]
        let delta = TimelinePage.Delta(
            afterTag: "tag_1",
            upsertRows: [],
            patchRows: [
                TimelinePage.RowPatch(id: "w1", ops: [
                    .set(path: [.key("status")], value: .string("completed")),
                    .append(path: [.key("output")], value: "\nb"),
                ]),
            ],
            rowOrder: [.run(start: 0, count: 1)]
        )

        let result = ThreadModel.applyDelta(delta, to: previous)
        XCTAssertEqual(result?.count, 1)
        XCTAssertEqual(result?[0].status, "completed")
        XCTAssertEqual(result?[0].output, "a\nb")
    }

    func testApplyDeltaRejectsMalformedRunLengthSlicesSafely() {
        let previous = [
            Self.makeRow("r0", role: "user", text: "Hello"),
            Self.makeRow("r1", text: "World"),
        ]
        let badEntries: [TimelinePage.RowOrderEntry] = [
            .run(start: -1, count: 1),
            .run(start: 0, count: 0),
            .run(start: 0, count: -2),
            .run(start: 0, count: 3),
            .run(start: 2, count: 1),
            .run(start: 1, count: Int.max),
            .id("missing_row"),
        ]
        for bad in badEntries {
            let delta = TimelinePage.Delta(afterTag: "tag_1", upsertRows: [], rowOrder: [bad])
            XCTAssertNil(ThreadModel.applyDelta(delta, to: previous), "Expected nil for malformed entry \(bad)")
        }
    }

    // MARK: - Durable goal decoding from extensionStates["provider-codex/goal"]

    func testGoalDecodesFromCodexExtensionStateAndHandlesNull() throws {
        let activeJSON = Data(#"""
            {
              "rows": [],
              "maxSeq": 5,
              "tag": "tag_5",
              "extensionStates": {
                "provider-codex/goal": {
                  "objective": "Verify durable goal",
                  "status": "paused",
                  "tokenBudget": null,
                  "tokensUsed": 100,
                  "timeUsedSeconds": 10
                }
              }
            }
            """#.utf8)
        let activePage = try JSONDecoder().decode(TimelinePage.self, from: activeJSON)
        let goal = try XCTUnwrap(activePage.goal)
        XCTAssertEqual(goal.objective, "Verify durable goal")
        XCTAssertEqual(goal.status, "paused")
        XCTAssertNil(goal.tokenBudget)
        XCTAssertEqual(goal.tokensUsed, 100)
        XCTAssertEqual(goal.timeUsedSeconds, 10)

        let clearedJSON = Data(#"""
            {
              "rows": [],
              "maxSeq": 6,
              "tag": "tag_6",
              "extensionStates": {
                "provider-codex/goal": null
              }
            }
            """#.utf8)
        let clearedPage = try JSONDecoder().decode(TimelinePage.self, from: clearedJSON)
        XCTAssertNil(clearedPage.goal)
    }

    // MARK: - End-to-end ThreadModel afterTag polling, shelf deltas, and fallback

    @MainActor
    func testThreadModelSendsAfterTagAppliesDeltaAndPreservesShelf() async {
        let tid = "thr_delta_\(UUID().uuidString)"
        let client = BBClient(baseURL: server)
        let recorded = RecordedPaths()
        client.transport = { _, path, _ in
            recorded.append(path)
            if path == "/api/v1/threads/\(tid)" {
                return (200, Data(#"{"id":"\#(tid)","projectId":"proj_1","title":"Delta","status":"active","createdAt":1,"updatedAt":2}"#.utf8))
            }
            if path.hasPrefix("/api/v1/threads/\(tid)/timeline") {
                let items = URLComponents(string: path)?.queryItems ?? []
                let afterTag = items.first { $0.name == "afterTag" }?.value
                XCTAssertNil(items.first { $0.name == "afterSequence" }, "iOS must send afterTag, not legacy afterSequence")
                if afterTag == nil {
                    return (200, Data(#"""
                        {
                          "rows": [
                            {"id":"r0","kind":"conversation","role":"user","text":"Hi"},
                            {"id":"r1","kind":"conversation","role":"assistant","text":"Working"}
                          ],
                          "maxSeq": 10,
                          "tag": "tag_10",
                          "activePromptMode": {"mode": "plan", "prompt": "Careful"},
                          "extensionStates": {
                            "provider-codex/goal": {
                              "objective": "Ship delta protocol",
                              "status": "active",
                              "tokenBudget": 50000,
                              "tokensUsed": 1000,
                              "timeUsedSeconds": 12
                            }
                          }
                        }
                        """#.utf8))
                }
                if afterTag == "tag_10" {
                    return (200, Data(#"""
                        {
                          "maxSeq": 11,
                          "tag": "tag_11",
                          "delta": {
                            "afterTag": "tag_10",
                            "upsertRows": [
                              {"id":"r2","kind":"conversation","role":"assistant","text":"Done."}
                            ],
                            "patchRows": [
                              {"id":"r1","ops":[["append",["text"],"..."]]}
                            ],
                            "rowOrder": [[0, 2], "r2"],
                            "fields": {
                              "extensionStates": {
                                "provider-codex/goal": {
                                  "objective": "Ship delta protocol",
                                  "status": "complete",
                                  "tokenBudget": 50000,
                                  "tokensUsed": 2000,
                                  "timeUsedSeconds": 30
                                }
                              }
                            }
                          }
                        }
                        """#.utf8))
                }
            }
            return (200, Data("[]".utf8))
        }

        let model = ThreadModel(threadId: tid, client: client)
        await model.load()
        XCTAssertEqual(model.rows.map(\.id), ["r0", "r1"])
        XCTAssertTrue(model.shelf.isPlanning)
        XCTAssertEqual(model.shelf.goal?.objective, "Ship delta protocol")

        await model.refreshLatest()
        XCTAssertEqual(model.rows.map(\.id), ["r0", "r1", "r2"])
        XCTAssertEqual(model.rows[1].text, "Working...")
        XCTAssertEqual(model.rows[2].text, "Done.")
        // Unchanged shelf field preserved; completed goal cleared via delta.fields.extensionStates.
        XCTAssertTrue(model.shelf.isPlanning)
        XCTAssertNil(model.shelf.goal)

        let timelinePaths = recorded.all.filter { $0.hasPrefix("/api/v1/threads/\(tid)/timeline") }
        XCTAssertEqual(timelinePaths.count, 2, "Should not fall back to full page when delta succeeds")
        XCTAssertTrue(timelinePaths[1].contains("afterTag=tag_10"))
    }

    @MainActor
    func testThreadModelFallsBackToFullPageOnMalformedDeltaRowOrder() async {
        let tid = "thr_delta_fallback_\(UUID().uuidString)"
        let client = BBClient(baseURL: server)
        let recorded = RecordedPaths()
        client.transport = { _, path, _ in
            recorded.append(path)
            if path == "/api/v1/threads/\(tid)" {
                return (200, Data(#"{"id":"\#(tid)","projectId":"proj_1","title":"Fallback","status":"idle","createdAt":1,"updatedAt":2}"#.utf8))
            }
            if path.hasPrefix("/api/v1/threads/\(tid)/timeline") {
                let items = URLComponents(string: path)?.queryItems ?? []
                if items.first(where: { $0.name == "afterTag" })?.value == "tag_1" {
                    // Out-of-bounds run-length slice [5, 2] against a 1-row window.
                    return (200, Data(#"""
                        {
                          "maxSeq": 2,
                          "tag": "tag_2",
                          "delta": {
                            "afterTag": "tag_1",
                            "upsertRows": [],
                            "rowOrder": [[5, 2]],
                            "fields": {}
                          }
                        }
                        """#.utf8))
                }
                let isRetry = recorded.all.filter { $0.hasPrefix("/api/v1/threads/\(tid)/timeline") }.count >= 3
                let text = isRetry ? "Recovered full page" : "Initial"
                let tag = isRetry ? "tag_2" : "tag_1"
                return (200, Data(#"""
                    {
                      "rows": [
                        {"id":"r0","kind":"conversation","role":"user","text":"\#(text)"}
                      ],
                      "maxSeq": 2,
                      "tag": "\#(tag)"
                    }
                    """#.utf8))
            }
            return (200, Data("[]".utf8))
        }

        let model = ThreadModel(threadId: tid, client: client)
        await model.load()
        XCTAssertEqual(model.rows.first?.text, "Initial")

        await model.refreshLatest()
        XCTAssertEqual(model.rows.first?.text, "Recovered full page")
        let timelinePaths = recorded.all.filter { $0.hasPrefix("/api/v1/threads/\(tid)/timeline") }
        XCTAssertEqual(timelinePaths.count, 3, "Initial load + malformed delta + full-page retry")
        XCTAssertTrue(timelinePaths[1].contains("afterTag=tag_1"))
        XCTAssertFalse(timelinePaths[2].contains("afterTag="), "Fallback retry must omit afterTag")
    }
}
