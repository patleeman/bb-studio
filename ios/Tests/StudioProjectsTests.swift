import XCTest
@testable import BBShared
@testable import BBStudio

final class StudioProjectsTests: XCTestCase {
    private let server = URL(string: "https://studio-projects.invalid")!

    private func client(_ answers: [String: (Int, String)]) -> BBClient {
        let client = BBClient(baseURL: server)
        client.transport = { _, path, _ in
            let method = String(path.split(separator: "/").last ?? "")
            let (status, text) = answers[method] ?? (404, #"{"ok":false,"error":{"code":"unknown_method","message":"no"}}"#)
            return (status, Data(text.utf8))
        }
        return client
    }

    func testStudioProjectSummaryDecodesWithDefaultBotThreadsAndGroups() throws {
        let json = #"""
        {
          "id": "prj_alpha",
          "slug": "alpha",
          "name": "Project Alpha",
          "icon": "🚀",
          "color": "#3b82f6",
          "statusSummary": "Shipping v1 this week",
          "briefPageId": "pg_brief_1",
          "defaultBotId": "bot_main",
          "archivedAt": null,
          "createdAt": 1000,
          "updatedAt": 2000,
          "runningCount": 1,
          "needsYouCount": 1,
          "failedCount": 0,
          "unreadCount": 2,
          "threadCount": 2,
          "itemCount": 3,
          "repoCount": 1,
          "threads": [
            {
              "threadId": "thr_1",
              "title": "Implement API",
              "botId": "bot_main",
              "botName": "Juniper",
              "status": "running",
              "unread": true,
              "updatedAt": 1900,
              "latest": "Running tests",
              "attachedAt": 1100
            },
            {
              "threadId": "thr_2",
              "title": "Old spike",
              "botId": null,
              "botName": null,
              "status": "idle",
              "archived": true,
              "unread": false,
              "updatedAt": 1200,
              "latest": null,
              "attachedAt": 1050
            }
          ],
          "groupIds": ["grp_council_1", "grp_council_2"]
        }
        """#
        let summary = try JSONDecoder().decode(StudioProjectSummary.self, from: Data(json.utf8))
        XCTAssertEqual(summary.id, "prj_alpha")
        XCTAssertEqual(summary.defaultBotId, "bot_main")
        XCTAssertEqual(summary.groupIds, ["grp_council_1", "grp_council_2"])
        XCTAssertEqual(summary.threads.count, 2)
        XCTAssertFalse(summary.threads[0].isArchived)
        XCTAssertTrue(summary.threads[1].isArchived)
    }

    func testStudioProjectDetailDecodesOptionalBriefAndNotes() throws {
        let jsonWithoutBrief = #"""
        {
          "id": "prj_beta",
          "slug": "beta",
          "name": "Beta",
          "icon": null,
          "color": null,
          "statusSummary": "",
          "briefPageId": null,
          "defaultBotId": null,
          "archivedAt": null,
          "createdAt": 100,
          "updatedAt": 200,
          "runningCount": 0,
          "needsYouCount": 0,
          "failedCount": 0,
          "unreadCount": 0,
          "threadCount": 0,
          "itemCount": 1,
          "repoCount": 1,
          "threads": [],
          "groupIds": [],
          "items": [
            {
              "itemKey": "pages:pg_1",
              "pluginId": "pages",
              "itemId": "pg_1",
              "title": "Architecture",
              "kind": "page",
              "updatedAt": 150,
              "attachedAt": 120
            }
          ],
          "repos": [
            {
              "bbProjectId": "proj_repo_1",
              "repoName": "app-ios",
              "repoPath": null,
              "attachedAt": 110
            }
          ],
          "notes": [
            {
              "id": "note_1",
              "projectId": "prj_beta",
              "title": "Cut release branch",
              "body": "After QA passes",
              "isTask": true,
              "done": false,
              "pinned": true,
              "linkedThreadId": null,
              "createdAt": 130,
              "updatedAt": 140
            }
          ]
        }
        """#
        let detail = try JSONDecoder().decode(StudioProjectDetail.self, from: Data(jsonWithoutBrief.utf8))
        XCTAssertEqual(detail.id, "prj_beta")
        XCTAssertNil(detail.brief)
        XCTAssertNil(detail.defaultBotId)
        XCTAssertEqual(detail.items.map(\.id), ["pages:pg_1"])
        XCTAssertEqual(detail.repos.map(\.id), ["proj_repo_1"])
        XCTAssertEqual(detail.notes?.count, 1)
        XCTAssertEqual(detail.notes?.first?.isTask, true)
        XCTAssertEqual(detail.notes?.first?.pinned, true)
    }

    func testStudioProjectAutomationRowDecodesProjectId() throws {
        let json = #"""
        {
          "id": "aut_1",
          "kind": "checkin",
          "name": "Daily standup",
          "when": "Weekdays 09:00",
          "lastRunAt": 5000,
          "lastRun": "succeeded",
          "status": "active",
          "threadId": "thr_1",
          "studioProjectId": "prj_alpha"
        }
        """#
        let row = try JSONDecoder().decode(StudioProjectAutomationRow.self, from: Data(json.utf8))
        XCTAssertEqual(row.id, "aut_1")
        XCTAssertEqual(row.studioProjectId, "prj_alpha")
        XCTAssertEqual(row.threadId, "thr_1")
    }

    @MainActor
    func testStudioProjectsStoreLoadsProjectsAndComputesAttachedSets() async {
        let store = StudioProjectsStore()
        XCTAssertFalse(store.loaded)
        XCTAssertTrue(store.attachedThreadIds.isEmpty)
        XCTAssertTrue(store.attachedGroupIds.isEmpty)

        let listResponse = #"""
        {
          "ok": true,
          "result": {
            "projects": [
              {
                "id": "prj_1",
                "slug": "p1",
                "name": "One",
                "icon": null,
                "color": null,
                "statusSummary": "All good",
                "briefPageId": null,
                "defaultBotId": "bot_a",
                "archivedAt": null,
                "createdAt": 1,
                "updatedAt": 2,
                "runningCount": 0,
                "needsYouCount": 0,
                "failedCount": 0,
                "unreadCount": 0,
                "threadCount": 1,
                "itemCount": 0,
                "repoCount": 0,
                "threads": [
                  {
                    "threadId": "thr_attached_1",
                    "title": "Build",
                    "botId": "bot_a",
                    "botName": "Juniper",
                    "status": "idle",
                    "archived": false,
                    "unread": false,
                    "updatedAt": 2,
                    "latest": null,
                    "attachedAt": 1
                  }
                ],
                "groupIds": ["grp_1"]
              }
            ]
          }
        }
        """#
        await store.load(client: client(["studio_projects_list": (200, listResponse)]))
        XCTAssertTrue(store.loaded)
        XCTAssertNil(store.error)
        XCTAssertEqual(store.projects.map(\.id), ["prj_1"])
        XCTAssertEqual(store.attachedThreadIds, Set(["thr_attached_1"]))
        XCTAssertEqual(store.attachedGroupIds, Set(["grp_1"]))

        await store.load(client: client(["studio_projects_list": (500, #"{"ok":false,"error":{"message":"boom"}}"#)]))
        XCTAssertTrue(store.loaded)
        XCTAssertNotNil(store.error)
    }

    @MainActor
    func testStudioProjectRouteParsingAndRouterNavigation() {
        XCTAssertEqual(Route(href: "/plugins/studio/studio/projects/prj_123"), .studioProject(id: "prj_123"))
        XCTAssertNotEqual(Route.studioProject(id: "prj_1"), Route.studioProject(id: "prj_2"))

        let router = Router.shared
        let previousTab = router.tab
        let previousPath = router.path
        defer {
            router.tab = previousTab
            router.path = previousPath
        }

        router.openProject("prj_123")
        XCTAssertEqual(router.tab, .conversations)
        XCTAssertEqual(router.path, [.studioProject(id: "prj_123")])
    }
}
