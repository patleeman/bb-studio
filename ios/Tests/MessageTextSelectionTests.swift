import XCTest
@testable import BBShared
@testable import BBStudio

/// A message's text as it reads (`MarkdownAttributed`): what in-place
/// selection shows and Copy gives, never markdown.
@MainActor
final class MessageTextSelectionTests: XCTestCase {
    func testRenderedTextHasNoMarkdown() {
        let source = "# Title\n\nSome **bold**, *italic*, `code` and [a link](https://example.com).\n\n- one\n- two\n\n> quoted"
        let text = MarkdownAttributed.plainText(source)
        XCTAssertEqual(text, "Title\nSome bold, italic, code and a link.\n•\tone\n•\ttwo\nquoted")
    }

    func testCodeBlocksAndTablesKeepTheirTextBetweenRuns() {
        let source = "Before\n\n```swift\nlet x = 1\n```\n\n| A | B |\n|---|---|\n| **1** | 2 |\n\nAfter"
        XCTAssertEqual(MarkdownAttributed.plainText(source), "Before\n\nlet x = 1\n\nA\tB\n1\t2\n\nAfter")
    }

    /// Consecutive text blocks are one run, so a selection crosses them; a card splits runs.
    func testTextBlocksGroupIntoRuns() {
        let blocks = MarkdownBlock.parse("One\n\n- two\n\n```\ncode\n```\n\nThree")
        let kinds = MarkdownSegment.split(blocks).map(\.isText)
        XCTAssertEqual(kinds, [true, false, true])
    }

    func testLinksAndStylesSurviveAsAttributes() {
        let text = MarkdownAttributed.string(MarkdownBlock.parse("A **b** [c](https://example.com)"))
        let range = (text.string as NSString).range(of: "c")
        XCTAssertEqual(text.attribute(.link, at: range.location, effectiveRange: nil) as? URL, URL(string: "https://example.com"))
        let bold = text.attribute(.font, at: (text.string as NSString).range(of: "b").location, effectiveRange: nil) as? UIFont
        XCTAssertTrue(bold?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)
    }
}

/// One selection at a time, and every way out ends it once.
@MainActor
final class MessageTextSelectionLifecycleTests: XCTestCase {
    private let actions = MessageTextSelection.Actions(markdown: "", quote: { _ in }, reactionItems: [], react: { _, _ in })

    func testANewSelectionEndsThePreviousOne() {
        var ended: [String] = []
        let first = MessageTextSelection(rowId: "a", start: nil, actions: actions) { ended.append($0.rowId) }
        let second = MessageTextSelection(rowId: "b", start: nil, actions: actions) { ended.append($0.rowId) }
        XCTAssertEqual(ended, ["a"])
        XCTAssertTrue(MessageTextSelection.active === second)
        second.finish()
        second.finish()
        first.finish()
        XCTAssertEqual(ended, ["a", "b"], "each ends once")
        XCTAssertFalse(MessageTextSelection.isActive)
    }

    func testRowsMovingEndIt() {
        var ended = 0
        let selection = MessageTextSelection(rowId: "a", start: nil, actions: actions) { _ in ended += 1 }
        _ = selection.claims(frame: CGRect(x: 0, y: 0, width: 10, height: 10), first: true)
        let done = expectation(description: "ended")
        let check = MessageTextSelection(rowId: "b", start: nil, actions: actions) { _ in done.fulfill() }
        XCTAssertEqual(ended, 1, "the new selection ended the first")
        _ = check.claims(frame: CGRect(x: 0, y: 0, width: 10, height: 10), first: true)
        NotificationCenter.default.post(name: TranscriptController.rowsWillMove, object: nil)
        XCTAssertFalse(check.ended, "on the next turn, outside the update that posted it")
        wait(for: [done], timeout: 2)
        XCTAssertTrue(check.ended)
        XCTAssertTrue(selection.ended)
    }

    /// Nothing under the double tap: it ends by itself instead of holding the row.
    func testAnUnclaimedStartEnds() {
        let done = expectation(description: "ended")
        let selection = MessageTextSelection(rowId: "a", start: CGPoint(x: 500, y: 500), actions: actions) { _ in done.fulfill() }
        XCTAssertFalse(selection.claims(frame: CGRect(x: 0, y: 0, width: 10, height: 10), first: true))
        wait(for: [done], timeout: 2)
    }

    func testRangesOutsideTheTextAreRefused() {
        XCTAssertNil(NSRange(location: NSNotFound, length: 0).within(10))
        XCTAssertNil(NSRange(location: 8, length: 5).within(10))
        XCTAssertNil(NSRange(location: 2, length: 0).within(10))
        XCTAssertEqual(NSRange(location: 2, length: 3).within(10), NSRange(location: 2, length: 3))
    }

    /// A quote holding a code block is a block of its own (it isn't dropped), and Copy keeps the code.
    func testAQuoteWithCodeStaysWhole() {
        let source = "Intro\n\n> Look:\n> ```\n> let x = 1\n> ```"
        XCTAssertEqual(MarkdownSegment.split(MarkdownBlock.parse(source)).map(\.isText), [true, false])
        XCTAssertTrue(MarkdownAttributed.plainText(source).contains("let x = 1"))
    }
}
