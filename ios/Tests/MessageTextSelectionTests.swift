import XCTest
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
        let kinds = MarkdownSelectionSegment.split(blocks).map(\.isText)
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
