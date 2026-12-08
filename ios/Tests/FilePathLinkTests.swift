import XCTest
@testable import BBShared
@testable import BBStudio

final class FilePathLinkTests: XCTestCase {
    func testInlineCodeRejectsBareFilenames() {
        XCTAssertNil(FilePathLink.path(inCode: "LEADERBOARD.md"))
        XCTAssertNil(FilePathLink.path(inCode: "SKILL.md"))
        XCTAssertNil(FilePathLink.path(inCode: "next.js"))
        XCTAssertNil(FilePathLink.path(inCode: "config.json"))
        XCTAssertNil(FilePathLink.path(inCode: "App.swift:42"))
    }

    func testInlineCodeAcceptsRealPaths() {
        XCTAssertEqual(FilePathLink.path(inCode: "evals/LEADERBOARD.md"), "evals/LEADERBOARD.md")
        XCTAssertEqual(FilePathLink.path(inCode: "./measure.mjs"), "./measure.mjs")
        XCTAssertEqual(FilePathLink.path(inCode: "../foo.swift"), "../foo.swift")
        XCTAssertEqual(FilePathLink.path(inCode: "src/app.ts"), "src/app.ts")
        XCTAssertEqual(FilePathLink.path(inCode: "/tmp/foo.md"), "/tmp/foo.md")
        XCTAssertEqual(FilePathLink.path(inCode: "Sources/App.swift:42"), "Sources/App.swift")
        XCTAssertEqual(FilePathLink.path(inCode: "Sources/App.swift#L12-L20"), "Sources/App.swift")
    }

    func testMarkdownExplicitLinksStillWorkWhileBareInlineCodeDoesNot() {
        let bareLink = MarkdownText.inline("See [LEADERBOARD.md](LEADERBOARD.md) and [plan](docs/plan.md)")
        let linkURLs = bareLink.runs.compactMap(\.link)
        XCTAssertEqual(linkURLs, [FilePathLink.url("LEADERBOARD.md"), FilePathLink.url("docs/plan.md")])

        let bareCode = MarkdownText.inline("Check `LEADERBOARD.md` and `next.js`")
        XCTAssertTrue(bareCode.runs.compactMap(\.link).isEmpty)

        let pathCode = MarkdownText.inline("Check `evals/LEADERBOARD.md`")
        XCTAssertEqual(pathCode.runs.compactMap(\.link), [FilePathLink.url("evals/LEADERBOARD.md")])
    }

    func testWorkspacePathMatchingHelper() {
        let entries: [WorkspacePath] = [
            WorkspacePath(kind: "directory", path: "bench", name: "bench"),
            WorkspacePath(kind: "directory", path: "bench/evals", name: "evals"),
            WorkspacePath(kind: "directory", path: "bench/LEADERBOARD.md", name: "LEADERBOARD.md"),
            WorkspacePath(kind: "file", path: "README.md", name: "README.md"),
            WorkspacePath(kind: "file", path: "bench/evals/LEADERBOARD.md", name: "LEADERBOARD.md"),
            WorkspacePath(kind: "file", path: "plugins/a/SKILL.md", name: "SKILL.md"),
            WorkspacePath(kind: "file", path: "plugins/b/SKILL.md", name: "SKILL.md"),
            WorkspacePath(kind: "file", path: "scripts/measure.mjs", name: "measure.mjs"),
            WorkspacePath(kind: "file", path: "src/webapp.ts", name: "webapp.ts"),
            WorkspacePath(kind: "file", path: "docs/Guide.md", name: "Guide.md"),
        ]

        // Exact match at root
        XCTAssertEqual(
            WorkspaceFileView.matchingPaths(for: "README.md", in: entries).map(\.path),
            ["README.md"]
        )

        // Single suffix match (and directory with same name excluded)
        XCTAssertEqual(
            WorkspaceFileView.matchingPaths(for: "LEADERBOARD.md", in: entries).map(\.path),
            ["bench/evals/LEADERBOARD.md"]
        )
        XCTAssertEqual(
            WorkspaceFileView.matchingPaths(for: "evals/LEADERBOARD.md", in: entries).map(\.path),
            ["bench/evals/LEADERBOARD.md"]
        )

        // Leading ./ normalized
        XCTAssertEqual(
            WorkspaceFileView.matchingPaths(for: "./measure.mjs", in: entries).map(\.path),
            ["scripts/measure.mjs"]
        )

        // Multiple matches
        XCTAssertEqual(
            WorkspaceFileView.matchingPaths(for: "SKILL.md", in: entries).map(\.path),
            ["plugins/a/SKILL.md", "plugins/b/SKILL.md"]
        )

        // Zero matches (including partial filename that doesn't match a path segment boundary, and absolute paths)
        XCTAssertTrue(WorkspaceFileView.matchingPaths(for: "missing.md", in: entries).isEmpty)
        XCTAssertTrue(WorkspaceFileView.matchingPaths(for: "app.ts", in: entries).isEmpty)
        XCTAssertTrue(WorkspaceFileView.matchingPaths(for: "/README.md", in: entries).isEmpty)
        XCTAssertTrue(WorkspaceFileView.matchingPaths(for: "/bench/evals/LEADERBOARD.md", in: entries).isEmpty)

        // Directories excluded
        XCTAssertTrue(WorkspaceFileView.matchingPaths(for: "evals", in: entries).isEmpty)
        XCTAssertTrue(WorkspaceFileView.matchingPaths(for: "bench", in: entries).isEmpty)

        // Case-insensitive fallback when case-sensitive yields 0 matches
        XCTAssertEqual(
            WorkspaceFileView.matchingPaths(for: "guide.md", in: entries).map(\.path),
            ["docs/Guide.md"]
        )

        // Case-sensitive match takes precedence over case-insensitive match
        let mixedCase = [
            WorkspacePath(kind: "file", path: "a/README.md", name: "README.md"),
            WorkspacePath(kind: "file", path: "b/readme.md", name: "readme.md"),
        ]
        XCTAssertEqual(
            WorkspaceFileView.matchingPaths(for: "README.md", in: mixedCase).map(\.path),
            ["a/README.md"]
        )
    }

    func testIsNotFoundDetection() {
        XCTAssertTrue(WorkspaceFileView.isNotFound(BBError(status: 404, message: "Not found")))
        XCTAssertTrue(WorkspaceFileView.isNotFound(BBError(status: 404, message: "missing")))
        XCTAssertTrue(WorkspaceFileView.isNotFound(BBError(status: 400, message: "File not found")))
        XCTAssertFalse(WorkspaceFileView.isNotFound(BBError(status: 500, message: "Internal error")))
        XCTAssertFalse(WorkspaceFileView.isNotFound(URLError(.notConnectedToInternet)))
    }
}
