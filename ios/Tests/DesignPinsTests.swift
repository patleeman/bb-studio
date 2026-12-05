import XCTest
@testable import BBShared
@testable import BBStudio

/// Design comments round 2: the Swift port of Studio's pins.ts and sketch.ts
/// gives the desktop's numbers and words (the cases are pins.test.ts's and
/// sketch.test.ts's), comments decode with their pins, sketches and replies,
/// and a new comment sends the fields the desktop's canvas sends.
final class DesignPinsTests: XCTestCase {
    private let frame = CGSize(width: 1440, height: 900)
    private let button = CGRect(x: 1000, y: 300, width: 200, height: 40)

    func testAnchorsKeepTheSpotAsAPercentOfTheFrameAndAFractionOfTheElement() {
        XCTAssertEqual(DesignPins.anchor(point: CGPoint(x: 1050, y: 310), rect: button, frame: frame),
                       DesignAnchor(x: 72.9, y: 34.4, elementX: 0.25, elementY: 0.25))
        XCTAssertEqual(DesignPins.anchor(point: CGPoint(x: 1210, y: -4), rect: button, frame: frame),
                       DesignAnchor(x: 84, y: 0, elementX: 1, elementY: 0), "clamped to the element and the page")
        // On a long screen: 1350 px down the page is a screenful and a half below the top.
        XCTAssertEqual(DesignPins.anchor(point: CGPoint(x: 1050, y: 1660), rect: button.offsetBy(dx: 0, dy: 1350), frame: frame),
                       DesignAnchor(x: 72.9, y: 184.4, elementX: 0.25, elementY: 0.25))
        let empty = DesignPins.anchor(point: CGPoint(x: 10, y: 10), frame: frame)
        XCTAssertEqual(empty.elementX, 0.5)
        XCTAssertEqual(empty.elementY, 0.5)
    }

    func testPinsSitAtTheirElementElseTheirSpotElseTheElementsCorner() {
        var pinned = comment()
        (pinned.x, pinned.y, pinned.elementX, pinned.elementY) = (72.9, 34.4, 0.25, 0.25)
        XCTAssertEqual(DesignPins.pagePoint(pinned, rect: button, frame: frame), CGPoint(x: 1050, y: 310), "where it was pressed")
        XCTAssertEqual(DesignPins.pagePoint(pinned, rect: CGRect(x: 200, y: 600, width: 400, height: 80), frame: frame),
                       CGPoint(x: 300, y: 620), "following its element when the screen reflows")
        let spot = DesignPins.pagePoint(pinned, rect: nil, frame: frame)!
        XCTAssertEqual(spot.x, 0.729 * 1440, accuracy: 0.01, "the spot when the element is gone")
        XCTAssertEqual(spot.y, 0.344 * 900, accuracy: 0.01)
        let legacy = comment()
        XCTAssertEqual(DesignPins.pagePoint(legacy, rect: button, frame: frame), CGPoint(x: 1200, y: 300), "from before spots: the top right corner")
        XCTAssertNil(DesignPins.pagePoint(legacy, rect: nil, frame: frame))
    }

    func testElementsAreNamedAsTheDesktopNamesThem() {
        XCTAssertEqual(DesignPins.describe(role: "button", name: "", text: "Hand off to thread", html: "<button>"), #"the "Hand off to thread" button"#)
        XCTAssertEqual(DesignPins.describe(role: "textbox", name: "Email", text: "", html: "<input>"), #"the "Email" text field"#)
        XCTAssertEqual(DesignPins.describe(role: "img", name: "", text: "", html: "<img>"), "an image")
        XCTAssertEqual(DesignPins.describe(role: "main", name: "", text: "Venue contract, final draft", html: "<main>"), "the main area")
        XCTAssertEqual(DesignPins.describe(role: "navigation", name: "Mail folders", text: "Inbox", html: "<nav>"), #"the "Mail folders" navigation"#)
        XCTAssertEqual(DesignPins.describe(role: "", name: "", text: "Phone home", html: "<h1 class=\"t\">"), #"the "Phone home" heading"#)
        XCTAssertEqual(DesignPins.describe(role: "", name: "", text: "Total", html: "<div>"), #"the <div> with text "Total""#)
        XCTAssertEqual(DesignPins.quoted(#"Too "loud""#), #""Too \"loud\"""#)
        XCTAssertEqual(DesignPins.tag(of: #"  <Button class="x">"#), "button")
    }

    // sketch.test.ts
    private let screen = CGSize(width: 1280, height: 800)
    private let reply = DesignElement(html: #"<button id="reply">"#, text: "Reply", role: "button", rect: CGRect(x: 900, y: 100, width: 80, height: 32))
    private let deposit = DesignElement(html: #"<div class="row">"#, text: "Deposit $2,400", rect: CGRect(x: 300, y: 400, width: 600, height: 60))
    private let main = DesignElement(html: "<main>", text: "Everything on the page", role: "main", rect: CGRect(x: 0, y: 0, width: 1280, height: 800))

    private func mark(_ kind: DesignMark.Kind, _ points: [(Double, Double)], text: String? = nil) -> DesignMark {
        DesignMark(kind: kind, points: points.map { DesignPoint(x: $0.0, y: $0.1) }, text: text)
    }

    func testMarksAreWordedAsTheDesktopWordsThem() {
        XCTAssertEqual(DesignSketch.describe(mark(.arrow, [(73.4, 14.5), (97, 2)]), hits: DesignMarkHits(start: reply), frame: screen),
                       #"Arrow from the "Reply" button to the top-right corner (x 940, y 116 → x 1242, y 16)"#)
        XCTAssertEqual(DesignSketch.describe(mark(.rect, [(22.7, 49), (71.1, 58.5)]), hits: DesignMarkHits(inside: deposit), frame: screen),
                       #"Box around the <div> with text "Deposit $2,400" (x 291–910, y 392–468)"#)
        XCTAssertEqual(DesignSketch.describe(mark(.rect, [(2, 80), (20, 95)]), hits: DesignMarkHits(inside: main), frame: screen),
                       "Box around an area at the bottom-left corner (x 26–256, y 640–760)")
        XCTAssertEqual(DesignSketch.describe(mark(.pen, [(70, 12), (77, 18), (72, 20)]), hits: DesignMarkHits(inside: reply), frame: screen),
                       #"Pen mark over the "Reply" button (x 896–986, y 96–160)"#)
        XCTAssertEqual(DesignSketch.describe(mark(.text, [(40, 50)], text: #"Too "loud""#), hits: DesignMarkHits(start: deposit), frame: screen),
                       #"Text "Too \"loud\"" written on the <div> with text "Deposit $2,400" (x 512, y 400)"#)
        XCTAssertTrue(DesignSketch.describe(mark(.arrow, [(71, 13), (75, 15)]), hits: DesignMarkHits(start: reply, end: reply), frame: screen)
            .hasPrefix(#"Arrow pointing at the "Reply" button"#))
        XCTAssertEqual(DesignSketch.regionWords(DesignPoint(x: 10, y: 250), frame: screen), "the left side, 2000 px down the page")
        XCTAssertEqual(DesignSketch.regionWords(DesignPoint(x: 90, y: 250), frame: nil), "the right side, 2.5 screen heights down the page")
        XCTAssertEqual(DesignSketch.regionWords(DesignPoint(x: 50, y: 50), frame: screen), "the middle")
        var said = mark(.rect, [(1, 1), (5, 5)])
        said.said = "Box around the logo"
        XCTAssertEqual(DesignSketch.words(said, frame: screen), "Box around the logo")
        XCTAssertEqual(DesignSketch.words(mark(.arrow, [(10, 10), (90, 90)]), frame: nil), "Arrow from the top-left corner to the bottom-right corner")
    }

    func testStrokesAreThinnedAndStrayTouchesDropped() {
        let dense = (0..<50).map { DesignPoint(x: Double($0) * 0.01, y: 0) }
        XCTAssertLessThan(DesignSketch.thin(dense, frame: screen).count, 5)
        let long = (0..<2000).map { DesignPoint(x: Double($0 % 100), y: Double($0 / 100) * 5) }
        XCTAssertEqual(DesignSketch.thin(long, frame: screen).count, 400)
        XCTAssertFalse(DesignSketch.keeps(mark(.rect, [(10, 10), (10.2, 10.2)]), frame: screen), "a tap with the box tool")
        XCTAssertTrue(DesignSketch.keeps(mark(.arrow, [(10, 10), (20, 10)]), frame: screen))
        XCTAssertEqual(DesignPins.pagePercent(CGPoint(x: 640, y: 1200), frame: screen), DesignPoint(x: 50, y: 150))
    }

    func testCommentsDecodeWithTheirPinsSketchesAndReplies() throws {
        let json = """
            {"id":"dsn_0123456789abcdef","name":"D","nextPin":7,"rounds":[],"comments":[
              {"id":"dc_b","screenId":"1a","step":"","selector":"#go","elementText":"Go","body":"","createdAt":20,"sent":true,"pin":5,
               "x":10,"y":20,"elementX":0.5,"elementY":0.25,"elementRole":"button","elementName":"","elementTag":"button",
               "marks":[{"kind":"rect","points":[{"x":1,"y":2},{"x":3,"y":4}],"said":"Box"},{"kind":"blob","points":[{"x":1,"y":1}]}],
               "replies":[{"id":"r1","author":"agent","body":"Done","createdAt":30},{"id":"r2","author":"user","body":"Thanks","createdAt":40}]}],
             "resolvedComments":[{"id":"dc_a","screenId":"1a","step":"","selector":"h1","elementText":"","body":"Old","createdAt":10,"sent":false,
               "pin":2,"x":null,"y":null,"elementX":null,"elementY":null,"elementRole":"","elementName":"","elementTag":"","resolvedAt":50}]}
            """
        let design = try JSONDecoder().decode(StudioDesign.self, from: Data(json.utf8))
        let comments = design.allComments
        XCTAssertEqual(comments.map(\.id), ["dc_a", "dc_b"])
        XCTAssertEqual(comments.map(\.number), [2, 5], "Studio's pin numbers")
        XCTAssertEqual(design.nextPinNumber, 7)
        let sketch = comments[1]
        XCTAssertEqual(sketch.marks, [DesignMark(kind: .rect, points: [DesignPoint(x: 1, y: 2), DesignPoint(x: 3, y: 4)], said: "Box")], "an unknown kind is dropped")
        XCTAssertEqual(sketch.summary, "Sketch, 1 mark")
        XCTAssertEqual(sketch.replies.map(\.fromAgent), [true, false])
        XCTAssertEqual(DesignPins.label(sketch), #"The "Go" button"#)
        XCTAssertTrue(comments[0].resolved)
        XCTAssertNil(comments[0].x)
    }

    func testALivePickKeepsItsSpotOnThePage() {
        let event = DesignLiveFrame.event(["type": "pick", "selector": "#go", "html": "<button>", "text": "Go", "role": "button", "name": "",
                                           "rect": ["x": 100.0, "y": 50.0, "width": 40.0, "height": 20.0],
                                           "point": ["x": 110.0, "y": 55.0], "scroll": ["x": 0.0, "y": 844.0]],
                                          frame: CGSize(width: 390, height: 844))
        guard case .pick(let pick) = event else { return XCTFail("a pick") }
        XCTAssertEqual(pick.anchor, DesignAnchor(x: 28.2, y: 106.5, elementX: 0.25, elementY: 0.25), "scroll included, as the desktop counts it")
        XCTAssertEqual(pick.role, "button")
        XCTAssertEqual(pick.phrase, #"the "Go" button"#)
        XCTAssertEqual(DesignPick(nil, anchor: DesignAnchor(x: 1, y: 2, elementX: 0.5, elementY: 0.5)).selector, "body", "no element: the page itself")
    }

    func testANewCommentSendsTheDesktopsFields() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DesignRPCStub.self]
        DesignRPCStub.reply = #"{"ok":true,"result":{"id":"dc_9","sent":true}}"#
        let client = BBClient(baseURL: URL(string: "https://design.invalid")!, session: URLSession(configuration: configuration))
        let pick = DesignPick(selector: "#go", html: "<button>Go</button>", text: "Go", rect: .zero, role: "button", name: "Go",
                              anchor: DesignAnchor(x: 10, y: 20, elementX: 0.5, elementY: 0.25))
        let marks = [DesignMark(kind: .arrow, points: [DesignPoint(x: 1, y: 2), DesignPoint(x: 3, y: 4)], said: "Arrow")]
        let sent = try await client.addDesignComment("dsn_0123456789abcdef", screenId: "1a", step: "", pick: pick, body: "", marks: marks, send: true)
        XCTAssertTrue(sent)
        let input = try XCTUnwrap(DesignRPCStub.lastBody.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        XCTAssertEqual(input["selector"] as? String, "#go")
        XCTAssertEqual(input["elementRole"] as? String, "button")
        XCTAssertEqual(input["elementName"] as? String, "Go")
        XCTAssertEqual(input["anchor"] as? [String: Double], ["x": 10, "y": 20, "elementX": 0.5, "elementY": 0.25])
        let mark = try XCTUnwrap((input["marks"] as? [[String: Any]])?.first)
        XCTAssertEqual(mark["kind"] as? String, "arrow")
        XCTAssertEqual(mark["said"] as? String, "Arrow")
        XCTAssertEqual(mark["points"] as? [[String: Double]], [["x": 1, "y": 2], ["x": 3, "y": 4]])
    }

    func testTextIsCutByUTF16CountAndNeverSplitsACharacter() {
        let flags = String(repeating: "🇯🇵", count: 3)  // 4 UTF-16 units each
        XCTAssertEqual(flags.utf16Prefix(9), "🇯🇵🇯🇵", "a flag that doesn't fit is left out whole")
        XCTAssertEqual("ab".utf16Prefix(5), "ab")
        let long = String(repeating: "👍", count: 300)  // 600 units, 300 characters
        XCTAssertLessThanOrEqual(long.utf16Prefix(DesignSketch.maxText).utf16.count, DesignSketch.maxText)
        let quoted = DesignPins.quoted(String(repeating: "😀", count: 50), max: 80)
        XCTAssertLessThanOrEqual(quoted.utf16.count, 80 + 2, "the cut counts as JavaScript does: \(quoted.utf16.count)")
        XCTAssertTrue(quoted.hasSuffix("…\""))
        let mark = DesignMark(kind: .text, points: [DesignPoint(x: 1, y: 1)], text: long, said: long + long)
        guard case .object(let json) = mark.json, case .string(let text) = json["text"], case .string(let said) = json["said"] else {
            return XCTFail("a text mark's fields")
        }
        XCTAssertLessThanOrEqual(text.utf16.count, DesignSketch.maxText)
        XCTAssertLessThanOrEqual(said.utf16.count, DesignSketch.maxWords)
    }

    func testAnEmojiNoteFitsTheSchema() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DesignRPCStub.self]
        DesignRPCStub.reply = #"{"ok":true,"result":{"id":"dc_9","sent":false}}"#
        let client = BBClient(baseURL: URL(string: "https://design.invalid")!, session: URLSession(configuration: configuration))
        let pick = DesignPick(selector: "#go", html: "<button>Go</button>", text: String(repeating: "🎉", count: 300), rect: .zero,
                              role: "button", name: String(repeating: "🎉", count: 150), anchor: nil)
        _ = try await client.addDesignComment("dsn_0123456789abcdef", screenId: "1a", step: "", pick: pick,
                                              body: String(repeating: "🎉", count: 2500), marks: [], send: false)
        let input = try XCTUnwrap(DesignRPCStub.lastBody.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        XCTAssertLessThanOrEqual((input["body"] as? String)?.utf16.count ?? .max, 4000)
        XCTAssertLessThanOrEqual((input["elementText"] as? String)?.utf16.count ?? .max, 400)
        XCTAssertLessThanOrEqual((input["elementName"] as? String)?.utf16.count ?? .max, 200)
    }

    func testTheBarePageIsNoElement() {
        XCTAssertTrue(DesignElement(selector: "body", html: "<body class=\"app\">").isPage)
        XCTAssertTrue(DesignElement(selector: "html", html: "<html lang=\"en\">").isPage)
        XCTAssertTrue(DesignElement(selector: "main > div", html: "<BODY>").isPage)
        XCTAssertFalse(DesignElement(selector: "#card5", html: "<div class=\"card\">").isPage)
    }

    func testVersionsFitTheirRoomAndNeverScaleBelowZero() {
        XCTAssertEqual(DesignVersion.fit(CGSize(width: 390, height: 844), in: CGSize(width: 195, height: 1000)), 0.5)
        XCTAssertEqual(DesignVersion.fit(CGSize(width: 1440, height: 900), in: CGSize(width: 2000, height: 450)), 0.5)
        XCTAssertEqual(DesignVersion.fit(CGSize(width: 390, height: 844), in: CGSize(width: -16, height: 300)), 0, "a room smaller than its margins")
        XCTAssertEqual(DesignVersion.fit(.zero, in: CGSize(width: 100, height: 100)), 0)
    }

    func testAProbeTakesOnlyTheAnswerToWhatItAsked() {
        XCTAssertTrue(DesignScreenProbe.answers(["#a": NSNull(), "#b": ["x": 1]], ["#b", "#a"]))
        XCTAssertFalse(DesignScreenProbe.answers(["#a": NSNull()], ["#a", "#b"]), "an answer to another ask")
        XCTAssertFalse(DesignScreenProbe.answers([:], ["#a"]), "a stray post with no boxes")
    }

    @MainActor
    func testAProbeForgetsAPageThatDidNotLoad() async {
        let probe = DesignScreenProbe()
        let loaded = await probe.prepare(URL(string: "https://probe.invalid/")!, size: CGSize(width: 390, height: 844))
        XCTAssertFalse(loaded)
        XCTAssertNil(probe.loadingURL, "the next long press loads it again")
    }

    private func comment() -> DesignComment {
        DesignComment(id: "dc_1", screenId: "1a", step: "", selector: "#go", elementText: "", body: "Hi", createdAt: 1,
                      sent: false, resolved: false, number: 1)
    }
}

/// Answers every request with `reply` and keeps the last request's body.
private final class DesignRPCStub: URLProtocol {
    nonisolated(unsafe) static var reply = ""
    nonisolated(unsafe) static var lastBody: Data?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var body = request.httpBody
        if body == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            stream.close()
            body = data
        }
        Self.lastBody = body
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.reply.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
