import XCTest

/// The chat transcript (UIKit, `iOS/Transcript`) with the real composer and
/// keyboard, offline on the local Bot demo. In the Bot chat, a Bot thread and a normal thread, it
/// checks the rules the SwiftUI transcript broke:
///
/// - never past the end, and at the end while following, sampled through
///   sends, streaming, the keyboard, taps and swipes;
/// - up in the history, the rows stay put through the keyboard and new rows,
///   and the jump pill counts what came in;
/// - the composer's gap for the layout; the keyboard closes on a tap or a
///   swipe down; the draft and its photo stay.
///
/// `TEST_RUNNER_TRANSCRIPT_LAYOUT`: `phone` (default), `outer` (the Duo's
/// outer screen) or `split` (the inner screen: Conversations' list beside the
/// conversation). The simulator's screen is the outer one, 466 wide, so in
/// `split` the window is shifted left (`qa-duo/split-right`) to put the
/// conversation's page on it, where it can be tapped, typed in and swiped;
/// the list off the screen is reached as VoiceOver does (`qa-duo/activate`).
/// `TEST_RUNNER_TRANSCRIPT_SHOTS=<dir>` saves window renders.
@MainActor
final class TranscriptV2UITests: ServerIsolatedUITestCase {
    private let app = XCUIApplication()
    private nonisolated static var requested: String { ProcessInfo.processInfo.environment["TRANSCRIPT_LAYOUT"] ?? "phone" }
    private let layout = TranscriptV2UITests.requested == "outer-room" ? "outer" : TranscriptV2UITests.requested
    private let inRoom = TranscriptV2UITests.requested == "outer-room"
    private var steps: [String] = []
    private var failures: [String] = []

    private var composerField: XCUIElement {
        front(app.textViews.matching(NSPredicate(format: "label BEGINSWITH 'Message'")))
    }
    private var composer: XCUIElement { front(app.otherElements.matching(identifier: "threadComposer")) }
    private var pill: XCUIElement { front(app.buttons.matching(identifier: "jumpToLatest")) }

    private func front(_ query: XCUIElementQuery) -> XCUIElement {
        guard inRoom else { return query.firstMatch }
        let count = query.count
        return count > 1 ? query.element(boundBy: count - 1) : query.firstMatch
    }
    private var attachment: XCUIElement { app.buttons["Remove attachment"].firstMatch }

    /// The Bot chat, end to end.
    func testBotChat() {
        open()
        checkChat("bot-chat")
        finish()
    }

    /// A worker and a conversation, each from its row on Home.
    func testThreads() {
        // Warm cache, as `DuoSplitComposerUITests`: the demo serves these threads from it.
        open(cold: false)
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'homeWorker-' AND label CONTAINS %@", "iOS: black on reopen")).firstMatch
        showList()
        if row.waitForExistence(timeout: 15) {
            app.press(row, id: row.identifier)
            XCTAssertTrue(composer.waitForExistence(timeout: 15))
            bringConversationOnScreen()
            expectAtEnd("bot thread: open")
            expectGap("bot thread")
            shot("bot-thread")
            command("mid")
            expectPill(true, "bot thread: up in the history")
            expectAtRest("bot thread: reading")
        } else {
            steps.append("no Running Bot thread in this layout")
        }
        showList()
        // Main from Home, as any conversation opens.
        let conversation = app.buttons["homeConversation-thr_botdemo01"]
        if layout == "phone" {
            // The chat demo's Main is short, and testBotChat covers it.
            steps.append("phone: Main is the Bot chat, checked in testBotChat")
        } else if conversation.waitForExistence(timeout: 15) {
            app.press(conversation, id: "homeConversation-thr_botdemo01")
            XCTAssertTrue(composer.waitForExistence(timeout: 15))
            bringConversationOnScreen()
            expectAtEnd("thread: open")
            expectGap("thread")
            shot("thread")
            command("mid")
            expectPill(true, "thread: up in the history")
            let before = record("thread: reading")
            pill.tap()
            expectPill(false, "thread: jumped")
            expectAtEnd("thread: jumped to latest")
            if let before, (record("thread: after jump")?.contentOffsetY ?? 0) <= before.contentOffsetY {
                failures.append("thread: the jump didn't move down")
            }
        } else {
            steps.append("no normal thread in this layout")
        }
        finish()
    }

    /// A reply's and your message's menus, on the new transcript's cells:
    /// Copy, Quote, Select Text (in place), Reply in Thread (the Bot's side threads)
    /// and Edit on your last message.
    func testRowActions() {
        open()
        command("draft?0")
        // A photo left in this thread's draft by an earlier test.
        while attachment.exists { attachment.tap() }
        command("say?Row%20actions%20reply.")
        let reply = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Row actions reply.'")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        watch("actions: a reply came in", atEnd: true)

        command("pasteboard?clear")
        menu(on: reply, "Copy", "actions: copy")
        _ = XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in self.copied() == "Row actions reply." }, object: nil)], timeout: 10)
        if copied() != "Row actions reply." { failures.append("actions: Copy copied \(copied() ?? "nothing")") }

        menu(on: reply, "Quote", "actions: quote")
        let quoted = composerField.value as? String ?? ""
        if !quoted.contains("> Row actions reply.") { failures.append("actions: the quote isn't in the composer (\(quoted))") }
        command("dismiss")
        command("draft?0")

        menu(on: reply, "Select Text", "actions: select text")
        expectSelectsInPlace("actions")

        let replyInThread = app.buttons.matching(NSPredicate(format: "label ==[c] 'Reply in thread'")).firstMatch
        for _ in 0..<2 where !replyInThread.exists {
            bringOnScreen(reply)
            reply.press(forDuration: 1)
            _ = replyInThread.waitForExistence(timeout: 4)
        }
        if !replyInThread.exists { failures.append("actions: no Reply in Thread on a reply") }
        if layout == "split" {
            // The middle of the simulator's screen, near the top: the conversation's page.
            transcriptPoint(dx: 233, dy: 0.08 * app.frame.height).tap()
        } else {
            app.coordinate(withNormalizedOffset: inRoom ? CGVector(dx: 0.75, dy: 0.62) : CGVector(dx: 0.5, dy: 0.08)).tap()
        }
        _ = replyInThread.waitForNonExistence(timeout: 3)
        bringConversationOnScreen()

        // Your last message: Edit puts it back in the composer. Sent from
        // here: the demo's answer is short, so it stays on screen.
        // A closing menu can swallow the first tap.
        for _ in 0..<3 where !app.keyboards.firstMatch.exists {
            composerField.tap()
            _ = app.keyboards.firstMatch.waitForExistence(timeout: 3)
        }
        composerField.typeText("Edit me please")
        app.buttons["Send"].firstMatch.tap()
        command("dismiss")
        let mine = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Edit me please'")).firstMatch
        if !mine.waitForExistence(timeout: 10) { print("V2-TREE " + app.debugDescription) }
        XCTAssertTrue(mine.exists, "the sent message is on screen")
        let answer = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'take care of'")).firstMatch
        _ = answer.waitForExistence(timeout: 10)
        watch("actions: sent, and the answer", atEnd: true)
        menu(on: mine, "Edit", "actions: edit")
        expectEditing("Edit me please", "actions")
        watch("actions: after edit", atEnd: false)
        finish()
    }

    /// A question asked while reading leaves the rows where they are; the
    /// pill takes the reader to the end, where the question is.
    func testQuestionPill() {
        open()
        command("draft?0")
        command("mid")
        expectPill(true, "question: up in the history")
        let before = record("question: reading")
        command("ask")
        // The Bot's Main is a conversation: its questions are ordinary
        // messages, so the pill stays the plain jump (no "Question").
        Thread.sleep(forTimeInterval: 3)
        if pill.exists, pill.label.contains("Question") { failures.append("question: a conversation's pill says Question (\(pill.label))") }
        let after = record("question: asked while reading")
        moved(from: before, to: after, "question: asked while reading")
        shot("question-pill")
        pill.tap()
        expectPill(false, "question: jumped")
        // In the Bot chat it waits over the composer.
        let card = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Which venue should I book'")).firstMatch
        if !card.waitForExistence(timeout: 5) { failures.append("question: the question isn't shown") }
        watch("question: at the end", atEnd: true)
        finish()
    }

    /// Find in a thread takes the reader to a match. The demo's normal
    /// thread is listed only beside two pages. (A question asked there isn't
    /// refetched: the demo tells only the Bot chat of changes.
    /// `testQuestionPill` covers the pill.)
    func testFind() throws {
        guard layout == "split" else { throw XCTSkip("The Duo demo's long conversation, on the inner screen") }
        open(cold: false)
        expectStrip("find: launched wide")
        showList()
        // Main from Home, as any conversation opens.
        let conversation = app.buttons["homeConversation-thr_botdemo01"]
        XCTAssertTrue(conversation.waitForExistence(timeout: 15))
        app.press(conversation, id: "homeConversation-thr_botdemo01")
        XCTAssertTrue(composer.waitForExistence(timeout: 15))
        bringConversationOnScreen()
        expectAtEnd("find: open")

        openFind()
        let field = app.textFields["Find in thread"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        // The split's thread is "Duo message 1" to 80: the newest match is
        // 29, the one before it 28, both far up from the end.
        let start = record("find: before")
        field.typeText("Duo message 2")
        // With the keyboard still up: the match shows between the find bar and the composer over it.
        expectKeyboard(true, "find: typing")
        let newest = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Duo message 29.'")).firstMatch
        expectation(for: NSPredicate { _, _ in self.inView(newest) }, evaluatedWith: nil)
        waitForExpectations(timeout: 8) { _ in }
        if !inView(newest) {
            let seen = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Duo message'")).allElementsBoundByIndex.prefix(12)
                .map { "\($0.elementType.rawValue) \($0.frame) \($0.label.prefix(30))" }
            failures.append("find: message 29 isn't on screen (\(seen), composer \(composer.exists ? "\(composer.frame)" : "none"))")
        }
        let found = record("find: the newest match")
        if let start, let found, found.contentOffsetY >= start.contentOffsetY - 100 { failures.append("find: the view didn't go up to the match") }
        shot("find")
        app.buttons["Earlier match"].firstMatch.tap()
        let earlier = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Duo message 28.'")).firstMatch
        expectation(for: NSPredicate { _, _ in self.inView(earlier) }, evaluatedWith: nil)
        waitForExpectations(timeout: 8) { _ in }
        if !inView(earlier) { failures.append("find: message 28 isn't on screen") }
        expectAtRest("find: an earlier match")
        app.buttons["Done"].firstMatch.tap()

        finish()
    }

    /// Mini cards (`-qaDuoMinis`): offline they show their placeholder, which
    /// resizes as it loads; the chat stays at its end.
    func testMiniCards() {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaScrollLog", "-qaBotDemo", "duo",
            "-qaDuoMinis", "mini_0000000000000a01,mini_0000000000000b02,mini_0000000000000c03", "-qaDark", "-qaDuoPhone", "-openURL", "bbstudio://thread/thr_botdemo01"]
        if layout == "split" { app.launchArguments += ["-qaDuoColdWide"] }
        app.launchOffline()
        if !composerField.waitForExistence(timeout: 30),
           app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'unit-tests.invalid'")).firstMatch.exists {
            app.terminate()
            app.launchOffline()
        }
        XCTAssertTrue(composerField.waitForExistence(timeout: 30))
        if layout == "outer" { command("outer") }
        let footer = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Mini card scrolling check 8'")).firstMatch
        XCTAssertTrue(footer.waitForExistence(timeout: 15))
        watch("minis: open", atEnd: true, seconds: 5)
        steps.append("mini card frames: \(app.otherElements.matching(identifier: "miniCardFrame").count)")
        let cards = app.descendants(matching: .any).matching(identifier: "replyItemCard").count
        steps.append("mini cards: \(cards)")
        if cards < 3 { failures.append("minis: only \(cards) mini cards in the reply") }
        shot("minis")
        command("mid")
        record("minis: up")
        command("bottom")
        watch("minis: back at the end", atEnd: true)
        finish()
    }

    /// A thread opened from the Threads list (the demo lists one only
    /// beside two pages), served by the demo server: it opens at the first
    /// unread row with its divider; older pages load at the top without
    /// moving the rows; a question asked while reading shows on the pill,
    /// and its card is at the end; Quote, Select Text and Edit work.
    func testThreadParity() throws {
        guard layout == "split" else { throw XCTSkip("The Duo demo's long conversation, on the inner screen") }
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaScrollLog", "-qaBotDemo", "duo",
            "-qaDuoPhone", "-qaDuoColdWide", "-qaDuoWideTitles", "-qaDemoLatency", "300", "-qaDemoColdCache",
            // On another conversation: Main opens fresh from the list, after the strip has settled.
            "-qaDemoUnread", "8", "-qaDark", "-qaConversation", "thr_demo_interview"]
        app.launchOffline()
        XCTAssertTrue(composerField.waitForExistence(timeout: 30))
        bringConversationOnScreen()
        expectStrip("parity: launched wide")
        showList()
        // Main from Home, as any conversation opens.
        let conversation = app.buttons["homeConversation-thr_botdemo01"]
        XCTAssertTrue(conversation.waitForExistence(timeout: 15))
        app.press(conversation, id: "homeConversation-thr_botdemo01")
        XCTAssertTrue(composer.waitForExistence(timeout: 15))
        bringConversationOnScreen()

        // Opens at the first unread, under its divider, reading.
        let divider = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'New since you last looked'")).firstMatch
        expectation(for: NSPredicate { _, _ in self.inView(divider) }, evaluatedWith: nil)
        waitForExpectations(timeout: 15) { _ in }
        if !inView(divider) { failures.append("unread: the divider isn't on screen") }
        expectPill(true, "unread: opened at the first unread")
        expectAtRest("unread: open")
        shot("thread-unread")

        // Older pages at the top: content grows above, nothing past the end.
        command("top")
        let top = record("paging: at the top")
        command("top")
        let paged = record("paging: after older pages", seconds: 4)
        if let top, let paged, paged.contentHeight <= top.contentHeight + 1 {
            failures.append(String(format: "paging: no older page went in (%.0f → %.0f)", top.contentHeight, paged.contentHeight))
        }

        // A question while reading: the rows stay, the pill says so.
        command("mid")
        expectPill(true, "question: reading")
        let before = record("question: reading")
        command("ask")
        // The Bot's Main is a conversation: its questions are ordinary
        // messages, so the pill stays the plain jump (no "Question").
        Thread.sleep(forTimeInterval: 3)
        if pill.exists, pill.label.contains("Question") { failures.append("question: a conversation's pill says Question (\(pill.label))") }
        moved(from: before, to: record("question: asked"), "question: asked while reading")
        pill.tap()
        let card = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Which venue should I book'")).firstMatch
        if !card.waitForExistence(timeout: 5) { failures.append("question: the card isn't at the end") }
        expectAtEnd("question: at the end")

        // Menus on a thread's messages.
        command("draft?0")
        while attachment.exists { attachment.tap() }
        composerField.tap()
        composerField.typeText("Edit me in a thread")
        app.buttons["Send"].firstMatch.tap()
        command("dismiss")
        let mine = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Edit me in a thread'")).firstMatch
        XCTAssertTrue(mine.waitForExistence(timeout: 10))
        let answer = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'take care of'")).firstMatch
        if !answer.waitForExistence(timeout: 10) { failures.append("menus: no answer") }
        watch("menus: sent, and the answer", atEnd: true)
        menu(on: answer, "Quote", "menus: quote")
        let quoted = composerField.value as? String ?? ""
        if !quoted.contains("> Got it.") { failures.append("menus: the quote isn't in the composer (\(quoted))") }
        command("dismiss")
        command("draft?0")
        menu(on: answer, "Select Text", "menus: select text")
        expectSelectsInPlace("menus")
        menu(on: mine, "Edit", "menus: edit")
        expectEditing("Edit me in a thread", "menus")
        finish()
    }

    /// Up in a thread's history, a fold to the outer screen and back keeps
    /// the row the reader was at the top of the view (no resize restore: the
    /// container's anchor holds through the width change).
    func testFoldKeepsTheReadingPosition() throws {
        guard layout == "split" else { throw XCTSkip("Folds from the Duo's inner screen") }
        open(cold: false)
        showList()
        // Main from Home, as any conversation opens.
        let conversation = app.buttons["homeConversation-thr_botdemo01"]
        XCTAssertTrue(conversation.waitForExistence(timeout: 15))
        app.press(conversation, id: "homeConversation-thr_botdemo01")
        XCTAssertTrue(composer.waitForExistence(timeout: 15))
        bringConversationOnScreen()
        command("mid")
        expectPill(true, "fold: up in the history")
        Thread.sleep(forTimeInterval: 1)
        guard let (label, y) = topRow() else { return XCTFail("fold: no row at the top") }
        steps.append(String(format: "fold: top row %@ at %.1f", label, y))
        command("outer")
        Thread.sleep(forTimeInterval: 2)
        let folded = app.staticTexts[label]
        if !(folded.exists && folded.isHittable) { failures.append("fold: \(label) isn't on the outer screen") }
        else { steps.append(String(format: "fold: on the outer screen at %.1f", folded.frame.minY)) }
        expectAtRest("fold: outer screen")
        command("landscape")
        Thread.sleep(forTimeInterval: 2)
        bringConversationOnScreen()
        let back = app.staticTexts[label]
        if back.exists {
            steps.append(String(format: "fold: unfolded at %.1f", back.frame.minY))
            if abs(back.frame.minY - y) > 2 { failures.append(String(format: "fold: %@ moved %.1f pt", label, back.frame.minY - y)) }
        } else { failures.append("fold: \(label) is gone after unfolding") }
        expectAtRest("fold: unfolded")
        finish()
    }

    /// The topmost "Duo message …" text on screen, below the header.
    private func topRow() -> (String, CGFloat)? {
        let rows = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Duo message'")).allElementsBoundByIndex
            .filter { $0.isHittable && $0.frame.minY > 60 }
        guard let top = rows.min(by: { $0.frame.minY < $1.frame.minY }) else { return nil }
        return (top.label, top.frame.minY)
    }

    /// Long-presses a row and picks `item` from its menu.
    private func menu(on element: XCUIElement, _ item: String, _ step: String) {
        // The last menu's dismissal can still be animating: once more if the
        // first long-press doesn't open it.
        // Rows have their own buttons with the same labels (a Bot reply's Copy
        // icon), so wait for the menu's: one more than before the press, the
        // newest in the tree.
        let matching = app.buttons.matching(NSPredicate(format: "label == %@ AND identifier != 'bot-reply-copy'", item))
        let before = matching.count
        let beforeFrames = Set(matching.allElementsBoundByIndex.map { "\($0.frame)" })
        var opened = false
        for _ in 0..<2 where !opened {
            // The reply is at the end; a closed menu can leave the view elsewhere.
            if !element.exists { command("bottom"); _ = element.waitForExistence(timeout: 5) }
            bringOnScreen(element)
            let until = Date().addingTimeInterval(5)
            while !(element.exists && element.isHittable), Date() < until { Thread.sleep(forTimeInterval: 0.25) }
            element.press(forDuration: 1)
            let deadline = Date().addingTimeInterval(4)
            while matching.count <= before, Date() < deadline { Thread.sleep(forTimeInterval: 0.2) }
            opened = matching.count > before
        }
        // The menu's item: not one that was there before the press (a code block's Copy).
        // On screen too: on a short screen a code block's own Copy, scrolled off, is in the tree as well.
        let window = app.windows.firstMatch.frame
        var added = matching.allElementsBoundByIndex.last { !beforeFrames.contains("\($0.frame)") && window.contains($0.frame) }
        // `split`: the menu opens beside the row, in the window, and can land past the
        // screen's edge: the window shifted under the open menu to bring it on.
        if opened, layout == "split", let shown = added, shown.frame.minX < 0 || shown.frame.maxX > 466 {
            let middle = shown.frame.midX - app.frame.minX
            command("shift?\(Int(max(0, middle - 233)))")
            Thread.sleep(forTimeInterval: 1)
            added = matching.allElementsBoundByIndex.last { $0.identifier == shown.identifier && (0...466).contains($0.frame.midX) }
        }
        if opened { (added ?? matching.element(boundBy: matching.count - 1)).tap() } else { failures.append("\(step): no \(item) in the menu") }
        Thread.sleep(forTimeInterval: 0.8)
        // Moving the window ends an in-place selection: `expectSelectsInPlace` moves it back.
        if item != "Select Text" { bringConversationOnScreen() }
    }

    /// `split`: a row past the screen's edge (a reply starts at the
    /// conversation's leading edge, left of the screen) brought to its
    /// middle by shifting the window (`qa-duo/shift`).
    /// `bringConversationOnScreen` puts the window back.
    private func bringOnScreen(_ element: XCUIElement) {
        guard layout == "split", element.exists else { return }
        let frame = element.frame
        guard frame.minX < 0 || frame.maxX > 466 else { return }
        let windowX = frame.midX - app.frame.minX
        command("shift?\(Int(max(0, windowX - 233)))")
        let centered = NSPredicate { _, _ in element.exists && (0..<466).contains(element.frame.midX) }
        expectation(for: centered, evaluatedWith: nil)
        waitForExpectations(timeout: 10) { _ in }
        Thread.sleep(forTimeInterval: 0.5)
    }

    /// On the screen: hittable, or in `split` (the conversation's page is
    /// wider than the simulator's screen) between the bar and the composer,
    /// its middle across the screen's width.
    private func inView(_ element: XCUIElement) -> Bool {
        guard element.exists else { return false }
        if element.isHittable { return true }
        guard layout == "split" else { return false }
        let frame = element.frame
        // Over the composer, or the find bar where it stands in for it.
        let bottom = composer.exists ? composer.frame.minY : app.frame.height - 60
        return frame.minY >= 60 && frame.maxY <= bottom && (0..<466).contains(frame.midX)
    }

    /// Edit put the message back in the composer: in a Bot conversation a chip
    /// in the composer's top row, in a plain thread a card. Then cancelled.
    private func expectEditing(_ text: String, _ step: String) {
        let chip = app.buttons["chip-editing-close"]
        let card = app.staticTexts["Editing your last message"]
        _ = XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in chip.exists || card.exists }, object: nil)], timeout: 5)
        if !chip.exists && !card.exists { failures.append("\(step): no editing chip or card") }
        let editing = composerField.value as? String ?? ""
        if !editing.contains(text) { failures.append("\(step): the message isn't in the composer (\(editing))") }
        // The chip sits at the composer's leading edge: past the screen in `split`.
        if chip.exists { app.press(chip, id: "chip-editing-close") } else if app.buttons["Cancel"].exists { app.buttons["Cancel"].firstMatch.tap() }
        command("dismiss")
    }

    /// The conversation's ⋯, then Find. Beside two pages the system can move
    /// ⋯ into its control strip's More (four tabs leave the strip less room).
    private func openFind() {
        if app.buttons["conversationMore"].waitForExistence(timeout: 5) {
            app.openConversationMenu()
        } else {
            let overflow = app.buttons["BottomOverflowBarButtonItem"].firstMatch
            XCTAssertTrue(overflow.exists, "⋯ in the bar or in the strip's More")
            overflow.tap()
            let menu = app.buttons["Conversation menu"].firstMatch
            if !app.buttons["Find in conversation"].waitForExistence(timeout: 3), menu.waitForExistence(timeout: 3) { menu.tap() }
        }
        let find = app.buttons["Find in conversation"].firstMatch
        if !find.waitForExistence(timeout: 5) { print("V2-TREE " + app.debugDescription) }
        find.tap()
    }

    /// Select Text selects the message in place (no sheet); ending editing ends it.
    private func expectSelectsInPlace(_ step: String) {
        let selectable = app.textViews["messageSelectableText"]
        if !selectable.waitForExistence(timeout: 5) { failures.append("\(step): Select Text didn't select in place") }
        if app.navigationBars["Select Text"].exists { failures.append("\(step): a Select Text sheet opened") }
        command("dismiss")
        if !selectable.waitForNonExistence(timeout: 5) { failures.append("\(step): the selection didn't end") }
        bringConversationOnScreen()
    }

    /// What the app last copied (`qa-duo/pasteboard`).
    private func copied() -> String? {
        command("pasteboard")
        return app.windows.firstMatch.value as? String
    }

    private func checkChat(_ name: String) {
        command("draft?0")
        expectAtEnd("\(name): open")
        expectGap(name)
        shot("\(name)-keyboard-down")

        // A reply comes in at the end, and streams.
        command("say?Transcript%20v2%20reply.")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Transcript v2 reply.'")).firstMatch.waitForExistence(timeout: 10))
        watch("\(name): a reply came in", atEnd: true)
        attach()

        composerField.tap()
        composerField.typeText("Keep this draft")
        expectKeyboard(true, "\(name): keyboard up")
        watch("\(name): keyboard up", atEnd: true)
        expectComposerOverKeyboard(name)
        shot("\(name)-keyboard-up")
        command("stream?Streamed%20while%20typing")
        watch("\(name): a reply streams with the keyboard up", atEnd: true, seconds: 5)

        // A tap on the transcript closes the keyboard; the draft stays.
        if inRoom {
            transcriptPoint(dx: composer.frame.minX + 40, dy: composer.frame.minY - 70).tap()
        } else {
            transcriptPoint(dx: composer.frame.midX, dy: composer.frame.minY - 40).tap()
        }
        expectKeyboard(false, "\(name): tap")
        watch("\(name): tap closed the keyboard", atEnd: true)
        expectDraft("\(name): tap")

        // A swipe down closes it too.
        composerField.tap()
        expectKeyboard(true, "\(name): keyboard up 2")
        let start = inRoom ? transcriptPoint(dx: composer.frame.maxX - 16, dy: composer.frame.minY - 80)
            : transcriptPoint(dx: composer.frame.midX, dy: composer.frame.minY - 60)
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 300)))
        expectKeyboard(false, "\(name): swipe down")
        watch("\(name): swipe down closed the keyboard", atEnd: false)
        expectDraft("\(name): swipe down")
        command("bottom")
        watch("\(name): back at the end", atEnd: true)

        // Up in the history: nothing moves the rows but the reader.
        command("mid")
        expectPill(true, "\(name): up in the history")
        let reading = record("\(name): reading")
        shot("\(name)-reading")
        command("burst?12")
        let afterBurst = record("\(name): a burst while reading")
        moved(from: reading, to: afterBurst, "\(name): a burst while reading")
        if !pill.label.contains("new") { failures.append("\(name): the pill doesn't count new rows (\(pill.label))") }
        let watched = anchor()
        composerField.tap()
        expectKeyboard(true, "\(name): keyboard up while reading")
        record("\(name): keyboard up while reading")
        anchorMoved(watched, "\(name): keyboard up while reading")
        shot("\(name)-reading-keyboard-up")
        command("dismiss")
        expectKeyboard(false, "\(name): keyboard down while reading")
        record("\(name): keyboard down while reading")
        anchorMoved(watched, "\(name): keyboard down while reading")

        // The pill: back to the end, following again.
        pill.tap()
        expectPill(false, "\(name): jumped")
        watch("\(name): jumped to latest", atEnd: true)
        command("stream?After%20the%20jump")
        watch("\(name): a reply streams after the jump", atEnd: true, seconds: 5)
        command("draft?0")
    }

    // MARK: - Harness

    private func open(cold: Bool = true) {
        app.launchArguments = ["-skipPushPrompt", "YES", "-qaScrollLog",
            "-qaBotDemo", layout == "phone" ? "chat" : "duo", "-qaDark", "-openURL", "bbstudio://bot"]
            + (cold ? ["-qaDemoLatency", "300", "-qaDemoColdCache"] : [])
        switch layout {
        case "outer": app.launchArguments += ["-qaDuoPhone", "-qaDuoLong"] + (inRoom ? ["-qaSpacesDemo", "list", "-qaSpacesSeedOnly"] : [])
        case "split": app.launchArguments += ["-qaDuoPhone", "-qaDuoColdWide", "-qaDuoWideTitles"]
        default: break
        }
        app.launchOffline()
        if layout == "outer" { standUpTheRoom() }
        XCTAssertTrue(composerField.waitForExistence(timeout: 30))
        if layout == "outer" { command("outer") }
        bringConversationOnScreen()
        Thread.sleep(forTimeInterval: 1)
    }

    /// Launched straight into the wide window: the conversation's stack's
    /// buttons in the control strip. Its first layout was once a phone's,
    /// which left only a Back there that did nothing, until a fold.
    /// The strip is the simulator's (outer) screen's trailing column, 84 pt,
    /// whatever the window: there, one button above another.
    private func expectStrip(_ step: String) {
        let list = app.descendants(matching: .any)["listPane"].firstMatch
        guard list.waitForExistence(timeout: 10) else { return failures.append("\(step): no Conversations button in the control strip") }
        let column = list.frame.midX
        if !(466 - 84..<466).contains(column) { failures.append("\(step): Conversations' button isn't in the control strip (\(list.frame))") }
        for id in ["conversationsNew", "conversationMore"] {
            let button = app.descendants(matching: .any)[id].firstMatch
            if !button.waitForExistence(timeout: 5) { failures.append("\(step): no \(id) in the control strip"); continue }
            if abs(button.frame.midX - column) > 1 { failures.append("\(step): \(id) isn't in the control strip (\(button.frame))") }
        }
        // The conversation is its stack's root: no Back anywhere, let alone a dead one in the strip.
        let back = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'BackButton' OR (elementType == %d AND label == 'Back')",
                                                                     XCUIElement.ElementType.button.rawValue))
        if back.count > 0 { failures.append("\(step): a Back in the control strip (\(back.firstMatch.frame))") }
    }

    /// `split`: the window shifted 476 points left (`qa-duo/split-right`), so
    /// the conversation's page, right of Conversations' list, is on the
    /// simulator's screen. Again after anything that lays the window out anew.
    private func bringConversationOnScreen() {
        guard layout == "split" else { return }
        command("split-right")
        let shown = NSPredicate { _, _ in self.composer.exists && (0..<466).contains(self.composer.frame.midX) }
        expectation(for: shown, evaluatedWith: nil)
        waitForExpectations(timeout: 10) { _ in }
        Thread.sleep(forTimeInterval: 1)
    }

    private func standUpTheRoom() {
        if inRoom { XCTAssertTrue(app.waitForRoom(timeout: 30), "the conversation shows on the folded Duo") }
    }

    /// Conversations, where conversations and workers open from. In `split`
    /// it is the column beside the conversation, off the screen: there, or
    /// brought over the conversation by its button.
    private func showList() {
        if layout == "split" {
            // A cold launch can still be loading it: only then bring it over.
            if !app.conversationsList.waitForExistence(timeout: 10) { command("activate?listPane") }
            XCTAssertTrue(app.conversationsList.waitForExistence(timeout: 10), "Conversations beside the conversation")
        } else {
            app.goToConversations()
        }
        Thread.sleep(forTimeInterval: 1)
    }

    private func attach() {
        for _ in 0..<3 where !attachment.exists {
            command("attach")
            _ = attachment.waitForExistence(timeout: 5)
        }
        if !attachment.exists { failures.append("the photo didn't reach the composer") }
    }

    private func expectDraft(_ step: String) {
        let text = composerField.value as? String ?? ""
        if !text.contains("Keep this draft") { failures.append("\(step): the draft is gone (\(text))") }
        if !attachment.exists { failures.append("\(step): the photo is gone") }
    }

    private func expectKeyboard(_ shown: Bool, _ step: String) {
        let keyboard = app.keyboards.firstMatch
        _ = XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in keyboard.exists == shown }, object: nil)], timeout: 10)
        if keyboard.exists != shown { failures.append("\(step): keyboard \(shown ? "not up" : "still up")") }
    }

    private func expectPill(_ shown: Bool, _ step: String) {
        expectation(for: NSPredicate { _, _ in self.pill.exists && self.pill.isHittable == shown || !self.pill.exists && !shown },
                    evaluatedWith: nil)
        waitForExpectations(timeout: 6) { _ in }
        let visible = pill.exists && pill.isHittable
        if visible != shown {
            let all = app.buttons.matching(identifier: "jumpToLatest").allElementsBoundByIndex.map { "\($0.frame) hittable=\($0.isHittable)" }
            failures.append("\(step): the pill is \(visible ? "shown" : "hidden") (\(pill.exists ? "\(pill.frame)" : "none"); all: \(all))")
            shot("pill-" + step.replacingOccurrences(of: " ", with: "-"))
        }
    }

    /// The composer's resting gap: on the home indicator's inset (phone, outer
    /// screen; the room has no tab bar to sit 8 pt above), or 8 pt over the
    /// window's edge beside two pages.
    private func expectGap(_ step: String) {
        guard let geometry = window() else { return failures.append("\(step): no layout") }
        let below = geometry.height - composer.frame.maxY - (layout == "split" ? 0 : app.frame.minY)
        let expected: CGFloat = layout == "split" ? 8 : geometry.safeBottom
        steps.append(String(format: "%@: composer gap %.1f (expected %.1f, safe bottom %.1f)", step, below, expected, geometry.safeBottom))
        // A tab bar under the Bot chat on a phone holds the composer higher.
        if layout == "split" ? abs(below - expected) > 2 : below < expected - 2 {
            failures.append(String(format: "%@: composer gap %.1f, expected %.1f", step, below, expected))
        }
    }

    private func expectComposerOverKeyboard(_ step: String) {
        guard app.keyboards.firstMatch.exists else { return }
        // What's on screen: the composer's card, then a black band, then the
        // keyboard. Element frames don't say where either is drawn: XCUITest's
        // keyboard leaves out the suggestion bar (44 pt on iOS 27, 50 on
        // iOS 26), and on iOS 26 the keyboard frame the app is told sat 6 pt
        // off what's drawn, so the same 8 pt read as 52, 58 or 14.
        let probe = window()?.keyboardTop ?? .nan
        steps.append(String(format: "%@: frames: composer bottom %.1f, keyboard frame top %.1f, XCUITest keyboard top %.1f",
                            step, composer.frame.maxY, probe, app.keyboards.firstMatch.frame.minY))
        // The room's backdrop draws no black band to measure: then the keyboard frame the app is told.
        guard let gap = drawnGapUnderComposer() ?? (probe.isFinite ? probe - composer.frame.maxY : nil) else {
            return failures.append("\(step): no keyboard drawn under the composer")
        }
        steps.append(String(format: "%@: composer %.1f pt above the keyboard (drawn)", step, gap))
        if abs(gap - 8) > 1 { failures.append(String(format: "%@: composer %.1f pt from the keyboard, not 8", step, gap)) }
    }

    /// The black band between the composer's card and the keyboard, in
    /// points, from a screenshot (dark mode: the band is the page's black). A
    /// column through the middle of the composer's bottom row, clear of its
    /// buttons and the photo: down from inside the card to where it ends,
    /// then to where the keyboard begins.
    private func drawnGapUnderComposer() -> CGFloat? {
        let image = XCUIScreen.main.screenshot().image
        guard let cg = image.cgImage else { return nil }
        let scale = CGFloat(cg.width) / image.size.width
        let x = Int((composer.frame.midX * scale).rounded())
        let from = max(0, Int(((composer.frame.maxY - 24) * scale).rounded()))
        let to = min(cg.height, Int(((composer.frame.maxY + 80) * scale).rounded()))
        guard x >= 0, x < cg.width, to > from + 2 else { return nil }
        var column = [UInt8](repeating: 0, count: to - from)
        let drawn = column.withUnsafeMutableBytes { bytes -> Bool in
            guard let context = CGContext(data: bytes.baseAddress, width: 1, height: to - from, bitsPerComponent: 8,
                                          bytesPerRow: 1, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
                  let slice = cg.cropping(to: CGRect(x: x, y: from, width: 1, height: to - from)) else { return false }
            context.draw(slice, in: CGRect(x: 0, y: 0, width: 1, height: to - from))
            return true
        }
        guard drawn else { return nil }
        // The card's interior and the keyboard are grey; the band is black.
        guard let bandStart = column.firstIndex(where: { $0 <= 4 }),
              let bandEnd = column[bandStart...].firstIndex(where: { $0 >= 12 }) else { return nil }
        return CGFloat(bandEnd - bandStart) / scale
    }

    /// A message's text in the upper half of the screen and where it sits:
    /// what the reader sees. The content offset alone can't say: a row above
    /// that changes height (one measures in, or the keyboard changes a safe
    /// area) moves the offset and the content together, and nothing on
    /// screen moves (HeaderTapUITests, B16).
    private func anchor() -> (label: String, y: CGFloat)? {
        let screen = app.frame
        for text in app.staticTexts.allElementsBoundByIndex.prefix(80) where text.exists {
            let frame = text.frame
            let label = text.label
            guard label.count > 12, frame.minY > screen.minY + 140, frame.maxY < screen.midY,
                  app.staticTexts.matching(NSPredicate(format: "label == %@", label)).count == 1 else { continue }
            return (label, frame.minY)
        }
        return nil
    }

    /// Fails `step` when the anchor's text moved on screen (or left it).
    private func anchorMoved(_ anchor: (label: String, y: CGFloat)?, _ step: String) {
        guard let anchor else { return failures.append("\(step): no message in view to watch") }
        let text = app.staticTexts.matching(NSPredicate(format: "label == %@", anchor.label)).firstMatch
        guard text.exists else { return failures.append("\(step): \"\(anchor.label.prefix(30))\" left the screen") }
        let delta = text.frame.minY - anchor.y
        steps.append(String(format: "%@: the text on screen moved %.1f", step, delta))
        if abs(delta) > 2 { failures.append(String(format: "%@: the rows moved %.1f pt on screen", step, delta)) }
    }

    private func moved(from before: Scroll?, to after: Scroll?, _ step: String) {
        guard let before, let after else { return failures.append("\(step): no geometry") }
        // The offset may move only by what went in above; here nothing does.
        let delta = after.contentOffsetY - before.contentOffsetY
        steps.append(String(format: "%@: offset moved %.1f", step, delta))
        if abs(delta) > 2 { failures.append(String(format: "%@: the rows moved %.1f pt", step, delta)) }
    }

    private func transcriptPoint(dx: CGFloat, dy: CGFloat) -> XCUICoordinate {
        let origin = app.frame.origin
        return app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: dx - origin.x, dy: dy - origin.y))
    }

    private func expectAtRest(_ step: String) {
        if (record(step)?.past ?? 0) > 1 { failures.append("\(step): past the end") }
    }

    private func expectAtEnd(_ step: String) {
        let past = record(step)?.past ?? 0
        if past > 1 || past < -1 { failures.append(String(format: "%@: %.1f pt from the end", step, past)) }
    }

    /// Samples every 0.1 s: fails if the chat is ever past its end or wholly
    /// blank, or (`atEnd`) if it settles anywhere but its end.
    @discardableResult private func watch(_ step: String, atEnd: Bool, seconds: Double = 3) -> Scroll? {
        var samples: [String] = []
        var blank = 0
        var worst: CGFloat = -.infinity
        var settled: Scroll?
        let end = Date().addingTimeInterval(seconds)
        repeat {
            if let scroll = transcript() {
                if scroll.past >= scroll.height - scroll.adjustedTop - scroll.adjustedBottom - 1 { blank += 1 }
                worst = max(worst, scroll.past)
                samples.append(String(format: "%.0f", scroll.past))
                settled = scroll
            }
            Thread.sleep(forTimeInterval: 0.1)
        } while Date() < end
        let past = settled?.past ?? .nan
        let line = String(format: "%@: settled=%.1f worst=%.1f blank=%d samples=%@", step, past, worst, blank, samples.joined(separator: ","))
        steps.append(line)
        print("V2-STEP " + line)
        if blank > 0 { failures.append("\(step): \(blank) blank samples") }
        if worst > 1 { failures.append(String(format: "%@: %.1f pt past the end", step, worst)) }
        if atEnd, abs(past) > 1 { failures.append(String(format: "%@: settled %.1f pt from the end", step, past)) }
        return settled
    }

    @discardableResult private func record(_ step: String, seconds: Double = 2) -> Scroll? {
        var settled: Scroll?
        let end = Date().addingTimeInterval(seconds)
        repeat {
            if let scroll = transcript() {
                if scroll.past > 1 { failures.append(String(format: "%@: %.1f pt past the end", step, scroll.past)) }
                settled = scroll
            }
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < end
        let line = String(format: "%@: settled=%.1f offset=%.1f content=%.1f insets=%.1f/%.1f", step,
            settled?.past ?? .nan, settled?.contentOffsetY ?? .nan, settled?.contentHeight ?? .nan,
            settled?.adjustedTop ?? .nan, settled?.adjustedBottom ?? .nan)
        steps.append(line)
        print("V2-STEP " + line)
        return settled
    }

    private func finish() {
        print("V2-SUMMARY \(layout)\n" + steps.joined(separator: "\n"))
        XCTAssertEqual(failures, [], "\(layout):\n" + steps.joined(separator: "\n"))
    }

    private func window() -> Geometry? {
        command("layout")
        guard let value = app.windows.firstMatch.value as? String else { return nil }
        return try? JSONDecoder().decode(Geometry.self, from: Data(value.utf8))
    }

    /// The transcript: the largest scroll view over the composer.
    private func transcript() -> Scroll? {
        let mid = composer.exists ? composer.frame.midX + (layout == "split" ? 476 : 0) : nil
        let over = window()?.scrolls.filter { scroll in
            scroll.height > 200 && scroll.contentHeight > 0 && (mid.map { scroll.x <= $0 && $0 <= scroll.x + scroll.width } ?? true)
        }
        if inRoom, let over, let largest = over.map({ $0.width * $0.height }).max() {
            return over.last { $0.width * $0.height >= largest * 0.6 }
        }
        return over?.max { $0.width * $0.height < $1.width * $1.height }
    }

    private func shot(_ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["TRANSCRIPT_SHOTS"] else { return }
        command("capture?v2-\(layout)-\(name)")
        Thread.sleep(forTimeInterval: 0.5)
        try? XCUIScreen.main.screenshot().pngRepresentation
            .write(to: URL(fileURLWithPath: dir).appending(path: "screen-\(layout)-\(name).png"))
    }

    private func command(_ path: String) { XCUIDevice.shared.system.open(URL(string: "bbstudio://qa-duo/" + path)!) }

    private struct Geometry: Decodable {
        let width: CGFloat
        let height: CGFloat
        let safeBottom: CGFloat
        /// The keyboard's top in the window, or the window's height without one.
        let keyboardTop: CGFloat?
        let scrolls: [Scroll]
    }

    fileprivate struct Scroll: Decodable {
        let x: CGFloat
        let y: CGFloat
        let width: CGFloat
        let height: CGFloat
        let contentHeight: CGFloat
        let contentOffsetY: CGFloat
        let adjustedBottom: CGFloat
        let adjustedTop: CGFloat
        /// How far the bottom of what the reader sees is below the content's end.
        var past: CGFloat {
            // A chat shorter than its view rests at the top: nothing past it.
            if contentHeight + adjustedTop + adjustedBottom <= height { return 0 }
            return contentOffsetY + height - adjustedBottom - contentHeight
        }
    }
}
