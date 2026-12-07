import SwiftUI
import XCTest
@testable import BBShared
@testable import BBStudio

/// The open Duo's panes by width and text size (round 7 fix: "the layout is
/// super cramped"). The Duo's inner screen is 951 pt wide, all of it the panes' (round 8: no rail).
final class ShellPanesTests: XCTestCase {
    private let duo: CGFloat = 951
    /// The Duo open upright: one screen's width.
    private let upright: CGFloat = 669
    private let large: CGFloat = 17
    private let xxxLarge: CGFloat = 23
    private let accessibility: CGFloat = 33

    func testTheMinimumsScaleWithTheText() {
        XCTAssertEqual(ShellPanes.conversationMinimum(body: large), 481, "about 60 characters at 17 pt")
        XCTAssertGreaterThan(ShellPanes.conversationMinimum(body: xxxLarge), ShellPanes.conversationMinimum(body: large))
        XCTAssertGreaterThan(ShellPanes.listMinimum(body: xxxLarge), ShellPanes.listMinimum(body: large))
        XCTAssertGreaterThan(ShellPanes.sideMinimum(body: xxxLarge), ShellPanes.sideMinimum(body: large))
        XCTAssertEqual(ShellPanes.body(.large), 17)
        XCTAssertEqual(ShellPanes.body(.xxxLarge), 23)
    }

    func testTheDuoSplitsAtTheDefaultSizeAndNotAtLargeText() {
        XCTAssertTrue(ShellPanes.splits(width: duo, body: large))
        XCTAssertFalse(ShellPanes.splits(width: duo, body: xxxLarge), "60 characters and a readable Workbench don't both fit")
        XCTAssertFalse(ShellPanes.splits(width: duo, body: accessibility))
        XCTAssertEqual(ShellPosture.flat.laidOut(width: duo, body: large), .flat)
        XCTAssertEqual(ShellPosture.book.laidOut(width: duo, body: large), .book)
        XCTAssertEqual(ShellPosture.flat.laidOut(width: duo, body: xxxLarge), .vertical, "one big column")
        XCTAssertEqual(ShellPosture.book.laidOut(width: duo, body: xxxLarge), .vertical)
        XCTAssertEqual(ShellPosture.vertical.laidOut(width: upright, body: large), .vertical)
        XCTAssertFalse(ShellPanes.splits(width: upright, body: large), "upright: one column")
        XCTAssertEqual(ShellPosture.folded.laidOut(width: duo, body: large), .folded)
        XCTAssertEqual(ShellPosture.phone.laidOut(width: duo, body: large), .phone)
    }

    func testAWorkbenchTabGivesTheConversationTheLargerShare() {
        let panes = ShellPanes.make(width: duo, body: large, side: true, list: true)
        XCTAssertEqual(panes.list, 0, "Home doesn't fit beside both: its button brings it")
        XCTAssertFalse(panes.listFits)
        XCTAssertEqual(panes.conversation + panes.side, duo)
        XCTAssertEqual(panes.conversation / duo, 0.58, accuracy: 0.01)
        XCTAssertGreaterThanOrEqual(panes.conversation, ShellPanes.conversationMinimum(body: large))
        XCTAssertGreaterThanOrEqual(panes.side, ShellPanes.sideMinimum(body: large))
    }

    func testNoTabThePhoneCanShowClaimsNoPane() {
        let panes = ShellPanes.make(width: duo, body: large, side: false, list: true)
        XCTAssertEqual(panes.side, 0)
        XCTAssertTrue(panes.listFits)
        XCTAssertGreaterThanOrEqual(panes.list, ShellPanes.listMinimum(body: large))
        XCTAssertGreaterThanOrEqual(panes.conversation, ShellPanes.conversationMinimum(body: large))
        XCTAssertEqual(panes.list + panes.conversation, duo)
        let hidden = ShellPanes.make(width: duo, body: large, side: false, list: false)
        XCTAssertEqual(hidden.conversation, duo, "Home hidden by hand: the conversation takes it all")
        XCTAssertTrue(hidden.listFits)
    }

    func testThreePanesOnlyWhenAllMeetTheirMinimums() {
        let iPad: CGFloat = 1366
        let panes = ShellPanes.make(width: iPad, body: large, side: true, list: true)
        XCTAssertGreaterThan(panes.list, 0)
        XCTAssertGreaterThan(panes.side, 0)
        XCTAssertEqual(panes.list + panes.conversation + panes.side, iPad)
        XCTAssertGreaterThanOrEqual(panes.conversation, ShellPanes.conversationMinimum(body: large))
        XCTAssertGreaterThan(panes.conversation, panes.side)
        let crowded = ShellPanes.make(width: iPad, body: accessibility, side: true, list: true)
        XCTAssertEqual(crowded.list, 0, "large text: Home gives way first")
    }

    func testEveryWidthAndSizeKeepsTheMinimumsOrDropsAPane() {
        for size in DynamicTypeSize.allCases {
            let body = ShellPanes.body(size)
            for width in stride(from: CGFloat(700), through: 1400, by: 50) where ShellPanes.splits(width: width, body: body) {
                for side in [false, true] {
                    let panes = ShellPanes.make(width: width, body: body, side: side, list: true)
                    XCTAssertEqual(panes.list + panes.conversation + panes.side, width, accuracy: 0.5)
                    XCTAssertGreaterThanOrEqual(panes.conversation, ShellPanes.conversationMinimum(body: body))
                    if panes.list > 0 { XCTAssertGreaterThanOrEqual(panes.list, ShellPanes.listMinimum(body: body)) }
                    if side { XCTAssertGreaterThanOrEqual(panes.side, ShellPanes.sideMinimum(body: body), "\(size) at \(width)") }
                }
            }
        }
    }

    func testHomeOverTheConversationIsNeverTheWholeWidth() {
        XCTAssertEqual(ShellPanes.overlayWidth(width: duo, body: large), (duo * 0.4).rounded())
        XCTAssertGreaterThanOrEqual(ShellPanes.overlayWidth(width: duo, body: large), ShellPanes.listMinimum(body: large))
    }

    /// Review nit 5: on the Duo, xxLarge text (21 pt) misses two readable
    /// panes by 3 pt, so it and everything above lay out as one column.
    func testXXLargeAndUpIsOneColumnOnTheDuo() {
        XCTAssertEqual(ShellPanes.body(.xxLarge), 21)
        XCTAssertTrue(ShellPanes.splits(width: duo, body: ShellPanes.body(.xLarge)))
        for size in DynamicTypeSize.allCases where size >= .xxLarge {
            XCTAssertFalse(ShellPanes.splits(width: duo, body: ShellPanes.body(size)), "\(size)")
        }
    }

    /// Review nit 3: the panes share the room between both safe areas.
    func testThePanesStayInsideTheLeadingSafeArea() {
        let duoGeometry = ShellGeometry(window: CGSize(width: 951, height: 669), screen: CGSize(width: 951, height: 669), phone: true)
        XCTAssertEqual(duoGeometry.paneWidth, duo)
        let inset = ShellGeometry(window: CGSize(width: 1180, height: 820), screen: CGSize(width: 1180, height: 820), phone: false,
                                  trailingInset: 20, leadingInset: 20)
        XCTAssertEqual(inset.paneWidth, 1180 - 20 - 20)
        let reserved = ShellGeometry(window: CGSize(width: 951, height: 669), screen: .zero, phone: true, trailingInset: 84)
        XCTAssertEqual(reserved.paneWidth, 951 - 84, "a reserved status column")
    }

    func testHidesConversationTabBarByPostureAndTrailingColumn() {
        XCTAssertTrue(ShellGeometry.hidesConversationTabBar(posture: .phone, trailingInset: 0))
        XCTAssertTrue(ShellGeometry.hidesConversationTabBar(posture: .vertical, trailingInset: 0))
        XCTAssertTrue(ShellGeometry.hidesConversationTabBar(posture: .folded, trailingInset: 0), "portrait folded with no right column")
        XCTAssertFalse(ShellGeometry.hidesConversationTabBar(posture: .folded, trailingInset: 84), "folded with 84 pt right column")
        XCTAssertFalse(ShellGeometry.hidesConversationTabBar(posture: .book, trailingInset: 0))
        XCTAssertFalse(ShellGeometry.hidesConversationTabBar(posture: .flat, trailingInset: 0))
    }

    /// Review SF4: Home over the conversation, closed by a new layout, stays closed.
    func testANewLayoutClosesHomeOverTheConversation() {
        var pane = ShellListPane()
        pane.toggle(fits: false)
        XCTAssertTrue(pane.shown(fits: false))
        pane.layoutChanged()
        XCTAssertFalse(pane.shown(fits: false), "it doesn't come back when Home stops fitting again")
        pane.toggle(fits: true)
        pane.layoutChanged()
        XCTAssertFalse(pane.shown(fits: true), "Home hidden by hand stays hidden")
    }

    // MARK: One stack to the trailing edge (round 8: the control strip)

    /// The stack (the conversation and its Workbench) runs from Home's edge to
    /// the window's in every state, so the system keeps its bar buttons in the
    /// Duo's control strip: Home beside, hidden or over; the Workbench shown,
    /// hidden by hand, or with no tab.
    func testTheStackReachesTheTrailingEdgeInEveryState() {
        for width in [duo, 1366] {
            for body in [large, 19] {
                for side in [true, false] {
                    for list in [true, false] {
                        let panes = ShellPanes.make(width: width, body: body, side: side, list: list)
                        let state = "\(width) at \(body) pt, side \(side), list \(list)"
                        XCTAssertEqual(panes.list + panes.stack, width, state)
                        XCTAssertEqual(panes.stack, panes.conversation + panes.side, state)
                        // Every screen on the stack splits it alike for the same thread.
                        let split = ShellPanes.split(stack: panes.stack, body: body, side: side)
                        XCTAssertEqual(split.conversation, panes.conversation, state)
                        XCTAssertEqual(split.side, panes.side, state)
                    }
                }
            }
        }
    }

    /// The Workbench hidden by hand lays out as no tab: the conversation takes
    /// its room, and Home fits beside it again.
    func testAHiddenWorkbenchGivesTheConversationTheRoom() {
        let shown = ShellPanes.make(width: duo, body: large, side: true, list: true)
        let hidden = ShellPanes.make(width: duo, body: large, side: false, list: true)
        XCTAssertGreaterThan(shown.side, 0)
        XCTAssertEqual(hidden.side, 0)
        XCTAssertGreaterThan(hidden.conversation, shown.conversation)
        XCTAssertTrue(hidden.listFits, "Home beside the conversation again")
        XCTAssertEqual(ShellPanes.make(width: duo, body: large, side: false, list: false).conversation, duo,
                       "and with Home hidden too, all of it")
    }

    /// A screen pushed over the conversation splits the stack for its own
    /// thread: none where both can't be readable in the room it has.
    func testAPushedScreenSplitsTheStackItself() {
        let stack = duo - ShellPanes.listMinimum(body: large)
        let alone = ShellPanes.split(stack: stack, body: large, side: false)
        XCTAssertEqual(alone.conversation, stack)
        XCTAssertEqual(alone.side, 0)
        let narrow = ShellPanes.conversationMinimum(body: large) + ShellPanes.sideMinimum(body: large) - 1
        XCTAssertEqual(ShellPanes.split(stack: narrow, body: large, side: true).side, 0, "no squeezed Workbench")
        let wide = ShellPanes.split(stack: duo, body: large, side: true)
        XCTAssertEqual(wide.conversation + wide.side, duo)
        XCTAssertGreaterThanOrEqual(wide.side, ShellPanes.sideMinimum(body: large))
    }

    @MainActor func testTheWorkbenchChoiceIsRememberedPerConversation() throws {
        let suite = "ShellPanesTests.workbench"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.removePersistentDomain(forName: suite)
        defer { defaults.removePersistentDomain(forName: suite) }

        let choice = WorkbenchPaneChoice(defaults: defaults)
        XCTAssertTrue(choice.shown("thr_a"), "shown unless hidden")
        choice.toggle("thr_a")
        XCTAssertFalse(choice.shown("thr_a"))
        XCTAssertTrue(choice.shown("thr_b"), "per conversation")
        XCTAssertFalse(WorkbenchPaneChoice(defaults: defaults).shown("thr_a"), "kept across launches")
        choice.toggle("thr_a")
        XCTAssertTrue(choice.shown("thr_a"), "and brought back")
        XCTAssertTrue(WorkbenchPaneChoice(defaults: defaults).shown("thr_a"))

        choice.toggle("thr_a")
        choice.show("thr_a")
        XCTAssertTrue(choice.shown("thr_a"), "a tab you open yourself shows the pane again")
        choice.show("thr_a")
        XCTAssertTrue(choice.shown("thr_a"), "and showing a shown pane keeps it shown")

        for n in 0...WorkbenchPaneChoice.kept { choice.toggle("thr_\(n)") }
        XCTAssertEqual(choice.hidden.count, WorkbenchPaneChoice.kept, "a bounded list")
        XCTAssertTrue(choice.shown("thr_0"), "the oldest choice goes first")
        XCTAssertFalse(choice.shown("thr_\(WorkbenchPaneChoice.kept)"))
    }
}
