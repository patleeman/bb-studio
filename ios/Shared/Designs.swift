import Foundation

// Studio Design: UI prototypes an agent writes as HTML screens, in rounds of
// options ("1a", "1b", then "2a" …). The phone shows each screen live.
// Designs are built into Studio (`designs.*`).

public typealias StudioDesign = Studio.DesignsGetDesignOutputDesign
public typealias DesignScreen = Studio.DesignsGetDesignOutputDesignRoundsItemScreensItem

extension StudioDesign {
    public var displayName: String {
        let trimmed = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Untitled design" : trimmed
    }

    /// Every screen, newest round first, as the web canvas stacks them.
    public var screens: [DesignScreen] { (rounds ?? []).flatMap { $0.screens ?? [] } }
}

/// A comment on a design, open or resolved, with its pin's number (Studio
/// keeps it: pins count in the order comments were made, as on the desktop
/// canvas), its spot, its sketch and its replies.
public struct DesignComment: Identifiable, Hashable, Sendable {
    public var id: String
    public var screenId: String
    public var step: String
    public var selector: String
    public var elementText: String
    public var body: String
    public var createdAt: Double
    public var sent: Bool
    public var resolved: Bool
    public var number: Int
    /// The spot on the page, percent of the frame; nil for comments from before pins kept one.
    public var x: Double? = nil
    public var y: Double? = nil
    /// The spot inside the element, 0–1 of its box.
    public var elementX: Double? = nil
    public var elementY: Double? = nil
    public var elementRole = ""
    public var elementName = ""
    public var elementTag = ""
    public var marks: [DesignMark] = []
    public var replies: [DesignReply] = []

    /// The note, or "Sketch, 2 marks" for a sketch without one.
    public var summary: String { body.isEmpty ? DesignSketch.summary(marks) : body }
}

/// A reply in a comment's thread: the user's, or the agent's.
public struct DesignReply: Identifiable, Hashable, Sendable {
    public var id: String
    public var fromAgent: Bool
    public var body: String
    public var createdAt: Double
}

private protocol DesignCommentFields {
    associatedtype Mark: DesignMarkFields
    associatedtype Reply: DesignReplyFields
    var id: String? { get }
    var screenId: String? { get }
    var step: String? { get }
    var selector: String? { get }
    var elementText: String? { get }
    var body: String? { get }
    var createdAt: Double? { get }
    var sent: Bool? { get }
    var pin: Double? { get }
    var x: Double? { get }
    var y: Double? { get }
    var elementX: Double? { get }
    var elementY: Double? { get }
    var elementRole: String? { get }
    var elementName: String? { get }
    var elementTag: String? { get }
    var marks: [Mark]? { get }
    var replies: [Reply]? { get }
}

private protocol DesignMarkFields {
    associatedtype Point: DesignPointFields
    associatedtype Kind
    var kind: Kind? { get }
    var points: [Point]? { get }
    var text: String? { get }
    var said: String? { get }
}

private protocol DesignPointFields {
    var x: Double? { get }
    var y: Double? { get }
}

private protocol DesignReplyFields {
    associatedtype Author
    var id: String? { get }
    var author: Author? { get }
    var body: String? { get }
    var createdAt: Double? { get }
}

extension Studio.DesignsGetDesignOutputDesignCommentsItem: DesignCommentFields {}
extension Studio.DesignsGetDesignOutputDesignResolvedCommentsItem: DesignCommentFields {}
extension Studio.DesignsGetDesignOutputDesignCommentsItemMarksItem: DesignMarkFields {}
extension Studio.DesignsGetDesignOutputDesignResolvedCommentsItemMarksItem: DesignMarkFields {}
extension Studio.DesignsGetDesignOutputDesignCommentsItemMarksItemPointsItem: DesignPointFields {}
extension Studio.DesignsGetDesignOutputDesignResolvedCommentsItemMarksItemPointsItem: DesignPointFields {}
extension Studio.DesignsGetDesignOutputDesignCommentsItemRepliesItem: DesignReplyFields {}
extension Studio.DesignsGetDesignOutputDesignResolvedCommentsItemRepliesItem: DesignReplyFields {}

private extension DesignCommentFields {
    func comment(resolved: Bool) -> DesignComment {
        let marks: [Mark] = self.marks ?? []
        let replies: [Reply] = self.replies ?? []
        return DesignComment(
            id: id ?? "", screenId: screenId ?? "", step: step ?? "", selector: selector ?? "", elementText: elementText ?? "",
            body: body ?? "", createdAt: createdAt ?? 0, sent: sent == true, resolved: resolved, number: Int(pin ?? 0),
            x: x, y: y, elementX: elementX, elementY: elementY, elementRole: elementRole ?? "", elementName: elementName ?? "",
            elementTag: elementTag ?? "", marks: marks.compactMap(\.mark), replies: replies.map(\.reply))
    }
}

private extension DesignMarkFields {
    var mark: DesignMark? {
        // The generated enum's cases print as their names (`unknown("…")` for a kind this app doesn't know).
        guard let kind = kind.flatMap({ DesignMark.Kind(rawValue: String(describing: $0)) }) else { return nil }
        let points = (points ?? []).compactMap { point -> DesignPoint? in
            guard let x = point.x, let y = point.y else { return nil }
            return DesignPoint(x: x, y: y)
        }
        return points.isEmpty ? nil : DesignMark(kind: kind, points: points, text: text, said: said)
    }
}

private extension DesignReplyFields {
    var reply: DesignReply {
        DesignReply(id: id ?? "", fromAgent: author.map { String(describing: $0) } == "agent", body: body ?? "", createdAt: createdAt ?? 0)
    }
}

extension StudioDesign {
    /// Every comment, open and resolved, in the order they were made. Each keeps the pin
    /// number Studio gave it; a server from before pins were kept numbers them in order.
    public var allComments: [DesignComment] {
        let open = (comments ?? []).map { $0.comment(resolved: false) }
        let resolved = (resolvedComments ?? []).map { $0.comment(resolved: true) }
        return (open + resolved).sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }.enumerated().map { index, comment in
            var numbered = comment
            if numbered.number <= 0 { numbered.number = index + 1 }
            return numbered
        }
    }

    /// The number the next pin gets, as Studio keeps it; one past the pins shown for an older server.
    public var nextPinNumber: Int {
        if let nextPin, nextPin > 0 { return Int(nextPin) }
        return (allComments.map(\.number).max() ?? 0) + 1
    }

    /// The round a screen is in, newest first like `rounds`.
    public func round(of screenId: String) -> Studio.DesignsGetDesignOutputDesignRoundsItem? {
        rounds?.first { $0.screens?.contains { $0.id == screenId } == true }
    }

    public func screen(_ id: String) -> DesignScreen? { screens.first { $0.id == id } }
}

extension DesignScreen {
    /// The screen's frame as a size.
    public var frame: CGSize { CGSize(width: size.width, height: size.height) }
}

/// Studio's `VIEWPORTS` presets (packages/bb-studio/src/design/shared.ts).
let designViewports: [String: (width: Double, height: Double)] = [
    "desktop": (1280, 800), "tablet": (834, 1112), "mobile": (390, 844),
    "slide": (1920, 1080), "square": (1080, 1080), "story": (1080, 1920),
    "a4": (794, 1123), "letter": (816, 1056), "email": (600, 900),
]

/// A frame's size from its viewport: a preset name, or a custom "WIDTHxHEIGHT"
/// with sides from 200 to 4000. Anything else is desktop, as on the web.
func designFrameSize(_ viewport: String?) -> (width: Double, height: Double) {
    let text = (viewport ?? "").trimmingCharacters(in: .whitespaces).lowercased().replacingOccurrences(of: "×", with: "x")
    if let preset = designViewports[text] { return preset }
    let sides = text.split(separator: "x").compactMap { Double($0) }
    if sides.count == 2, sides.allSatisfy({ (200...4000).contains($0) }) { return (sides[0], sides[1]) }
    return designViewports["desktop"]!
}

extension DesignScreen {
    /// The width and height the screen was written for.
    public var size: (width: Double, height: Double) {
        designFrameSize(viewport)
    }
}

/// An element the design screen script picked: the anchor of a comment.
public struct DesignPick: Hashable, Sendable {
    public var selector: String
    public var html: String
    public var text: String
    public var rect: CGRect
    public var role: String
    public var name: String
    /// Where on the page it was picked; nil from a screen script that doesn't say.
    public var anchor: DesignAnchor?

    public init(selector: String, html: String, text: String, rect: CGRect, role: String = "", name: String = "", anchor: DesignAnchor? = nil) {
        self.selector = selector
        self.html = html
        self.text = text
        self.rect = rect
        self.role = role
        self.name = name
        self.anchor = anchor
    }

    /// The pick as the element under a long press, at `anchor`.
    public init(_ element: DesignElement?, anchor: DesignAnchor) {
        self.init(selector: element?.selector.isEmpty == false ? element!.selector : "body", html: element?.html ?? "<body>",
                  text: element?.text ?? "", rect: element?.rect ?? .zero, role: element?.role ?? "", name: element?.name ?? "", anchor: anchor)
    }

    /// How the comment box names what it's on: `the "Reply" button`, else the selector.
    public var phrase: String {
        let said = DesignPins.describe(role: role, name: name, text: text, html: html)
        return said.isEmpty ? selector : said
    }
}

/// One saved version of a screen: every write keeps the one before.
public struct DesignVersion: Identifiable, Hashable, Sendable {
    public var version: Int
    public var createdAt: Double
    /// "user", "agent", or "" for a screen from before versions.
    public var by: String
    public var note: String
    public var viewport: String
    public var url: String
    public var id: Int { version }

    public var frame: CGSize {
        let size = designFrameSize(viewport)
        return CGSize(width: size.width, height: size.height)
    }

    /// How far a frame scales to fit a room: never below zero (a room smaller than its margins draws nothing).
    public static func fit(_ frame: CGSize, in room: CGSize) -> CGFloat {
        guard frame.width > 0, frame.height > 0 else { return 0 }
        return max(0, min(room.width / frame.width, room.height / frame.height))
    }
}

extension BBClient {
    public func design(_ id: String) async throws -> StudioDesign? {
        let input: JSONValue = ["id": .string(id)]
        let result: Studio.DesignsGetDesignOutput = try await self.rpc("studio", Studio.Method.designs_getDesign, input)
        return result.design
    }

    /// One screen's HTML, sandboxed by Studio, at the address Studio gives it: that
    /// changes with each revision and each canvas-script version, so a cached copy never goes stale.
    public func designScreenURL(_ designId: String, _ screen: DesignScreen, step: String? = nil) -> URL {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        if let url = screen.url, let given = URLComponents(string: url), given.path.hasPrefix("/api/v1/plugins/studio/http/designs/") {
            components.path = given.path
            components.percentEncodedQuery = given.percentEncodedQuery
        } else {
            components.path = "/api/v1/plugins/studio/http/designs/screen"
            components.queryItems = [
                URLQueryItem(name: "design", value: designId),
                URLQueryItem(name: "screen", value: screen.id ?? ""),
                URLQueryItem(name: "v", value: String(Int(screen.updatedAt ?? 0))),
            ]
        }
        if let step, !step.isEmpty { components.fragment = step }
        return components.url!
    }

    public func renameDesign(_ id: String, name: String) async throws {
        let _: JSONValue = try await rpc("studio", Studio.Method.designs_renameDesign, ["id": .string(id), "name": .string(name)])
    }

    /// Resolving moves the comment to Resolved, as on desktop; `false` reopens it.
    public func resolveDesignComment(_ id: String, resolved: Bool = true) async throws {
        let _: JSONValue = try await rpc("studio", Studio.Method.designs_resolveComment, ["id": .string(id), "resolved": .bool(resolved)])
    }

    /// A comment pinned to a spot: the element the screen found there (or the page,
    /// when it found none), the spot, and any sketch's marks; `send` also posts it to
    /// the design's conversation. The fields the desktop's canvas sends.
    @discardableResult
    public func addDesignComment(_ designId: String, screenId: String, step: String, pick: DesignPick, body: String,
                                 marks: [DesignMark] = [], send: Bool) async throws -> Bool {
        struct Result: Decodable { var sent: Bool }
        var input: [String: JSONValue] = [
            "designId": .string(designId), "screenId": .string(screenId), "step": .string(step),
            // Studio's limits count UTF-16, as JavaScript does.
            "selector": .string(pick.selector.utf16Prefix(2000)), "elementHtml": .string(pick.html.utf16Prefix(5000)),
            "elementText": .string(pick.text.utf16Prefix(400)), "body": .string(body.utf16Prefix(4000)), "send": .bool(send),
            "elementRole": .string(pick.role.utf16Prefix(40)), "elementName": .string(pick.name.utf16Prefix(200)),
        ]
        if let anchor = pick.anchor { input["anchor"] = anchor.json }
        if !marks.isEmpty { input["marks"] = .array(marks.prefix(DesignSketch.maxMarks).map(\.json)) }
        let result: Result = try await rpc("studio", Studio.Method.designs_addComment, .object(input))
        return result.sent
    }

    /// Adds the user's reply to a comment's thread; Studio sends it on to the agent when the comment was sent.
    @discardableResult
    public func replyDesignComment(_ id: String, body: String) async throws -> Bool {
        struct Result: Decodable { var sent: Bool }
        let result: Result = try await rpc("studio", Studio.Method.designs_replyComment,
                                           ["id": .string(id), "body": .string(body.utf16Prefix(4000))])
        return result.sent
    }

    /// A screen's versions, newest first (the newest is the screen as it is now).
    public func designScreenVersions(_ designId: String, screenId: String) async throws -> [DesignVersion] {
        let result: Studio.DesignsScreenVersionsOutput = try await rpc("studio", Studio.Method.designs_screenVersions,
                                                                      ["designId": .string(designId), "screenId": .string(screenId)])
        return (result.versions ?? []).compactMap { version in
            version.version.map {
                DesignVersion(version: Int($0), createdAt: version.createdAt ?? 0, by: version.by.map { String(describing: $0) }.flatMap { ["user", "agent"].contains($0) ? $0 : nil } ?? "", note: version.note ?? "",
                              viewport: version.viewport ?? "", url: version.url ?? "")
            }
        }
    }

    /// Puts an older version back as the screen's newest; the versions between stay. The new version's number.
    public func restoreDesignVersion(_ designId: String, screenId: String, version: Int) async throws -> Int {
        let result: Studio.DesignsRestoreVersionOutput = try await rpc("studio", Studio.Method.designs_restoreVersion,
                                                                      ["designId": .string(designId), "screenId": .string(screenId), "version": .number(Double(version))])
        return Int(result.version ?? 0)
    }

    /// A version's own address (versions never change, so it needs no revision).
    public func designVersionURL(_ version: DesignVersion) -> URL? {
        guard let given = URLComponents(string: version.url), given.path.hasPrefix("/api/v1/plugins/studio/http/designs/"),
              var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else { return nil }
        components.path = given.path
        components.percentEncodedQuery = given.percentEncodedQuery
        return components.url
    }

    /// Saves text typed over a screen's element (inner HTML before and after). Nil when saved, else Studio's reason.
    public func editDesignText(_ designId: String, screenId: String, before: String, after: String) async throws -> String? {
        struct Result: Decodable { var ok: Bool; var reason: String? }
        let result: Result = try await rpc("studio", Studio.Method.designs_editText,
                                           ["designId": .string(designId), "screenId": .string(screenId), "before": .string(before), "after": .string(after)])
        return result.ok ? nil : (result.reason ?? "missing")
    }

    public func deleteDesign(_ id: String) async throws {
        let _: JSONValue = try await rpc("studio", Studio.Method.designs_deleteDesign, ["id": .string(id)])
    }

    /// The screen's raw HTML (`download=1`), or its steps as printable pages (`print`).
    public func designScreenFileURL(_ designId: String, _ screen: DesignScreen, print: Bool) -> URL {
        var components = URLComponents(url: designScreenURL(designId, screen), resolvingAgainstBaseURL: false)!
        if print {
            components.path = "/api/v1/plugins/studio/http/designs/print"
        } else {
            components.queryItems = (components.queryItems ?? []) + [URLQueryItem(name: "download", value: "1")]
        }
        components.fragment = nil
        return components.url!
    }

    public func deleteDesignComment(_ id: String) async throws {
        let _: JSONValue = try await rpc("studio", Studio.Method.designs_deleteComment, ["id": .string(id)])
    }

    /// Sends the comment to the design's conversation for the agent to act on.
    public func sendDesignComment(_ id: String) async throws {
        let _: JSONValue = try await rpc("studio", Studio.Method.designs_sendComment, ["id": .string(id)])
    }

    public static func isDesignId(_ value: String) -> Bool {
        let utf8 = value.utf8
        guard utf8.count == 20, value.hasPrefix("dsn_") else { return false }
        return utf8.dropFirst(4).allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
    }
}
