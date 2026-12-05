import Foundation

/// One mark of a sketch on a design screen, stored as the desktop stores it
/// (src/design/sketch.ts): arrows and boxes keep two points (start and end
/// corner), text one, a pen stroke many, all page-percent points.
public struct DesignMark: Hashable, Sendable, Codable {
    public enum Kind: String, Hashable, Sendable, Codable, CaseIterable {
        case pen, arrow, rect, text
    }

    public var kind: Kind
    public var points: [DesignPoint]
    /// What a text mark says.
    public var text: String?
    /// The mark in words, written when the sketch is saved.
    public var said: String?

    public init(kind: Kind, points: [DesignPoint], text: String? = nil, said: String? = nil) {
        self.kind = kind
        self.points = points
        self.text = text
        self.said = said
    }

    var json: JSONValue {
        var object: [String: JSONValue] = [
            "kind": .string(kind.rawValue),
            "points": .array(points.map { ["x": .number($0.x), "y": .number($0.y)] }),
        ]
        if let text { object["text"] = .string(String(text.prefix(DesignSketch.maxText))) }
        if let said { object["said"] = .string(String(said.prefix(DesignSketch.maxWords))) }
        return .object(object)
    }
}

/// What the screen found under a mark: under an arrow's or a text's start, under an
/// arrow's end, and the element a box or a stroke surrounds.
public struct DesignMarkHits: Hashable, Sendable {
    public var start: DesignElement?
    public var end: DesignElement?
    public var inside: DesignElement?
    public init(start: DesignElement? = nil, end: DesignElement? = nil, inside: DesignElement? = nil) {
        self.start = start
        self.end = end
        self.inside = inside
    }
}

public enum DesignSketch {
    public static let maxMarks = 40
    public static let maxPoints = 400
    public static let maxText = 200
    public static let maxWords = 400
    /// Pen points closer than this (frame pixels) to the last kept one are dropped.
    public static let penStep = 3.0
    /// Below this size (frame pixels) an arrow or a box is a stray touch.
    public static let smallest = 6.0
    /// The marks' red (`MARK_COLOR`).
    public static let color = 0xEF4444

    /// The box around a mark's points, in page-percent.
    public static func bounds(_ mark: DesignMark) -> (left: Double, top: Double, right: Double, bottom: Double) {
        let xs = mark.points.map(\.x), ys = mark.points.map(\.y)
        return (xs.min() ?? 0, ys.min() ?? 0, xs.max() ?? 0, ys.max() ?? 0)
    }

    private static let regions = [
        ["top-left corner", "top edge", "top-right corner"],
        ["left edge", "middle", "right edge"],
        ["bottom-left corner", "bottom edge", "bottom-right corner"],
    ]
    private static let sides = ["left side", "middle", "right side"]
    private static func third(_ percent: Double) -> Int { percent < 100.0 / 3 ? 0 : percent > 200.0 / 3 ? 2 : 1 }
    private static func round(_ value: Double) -> Int { Int(value.rounded()) }

    /// Where a page-percent point is, in words: "the top-right corner", or further down
    /// a long screen "the left side, 1660 px down the page".
    public static func regionWords(_ point: DesignPoint, frame: CGSize?) -> String {
        if point.y <= 100 { return "the \(regions[third(point.y)][third(point.x)])" }
        let down = frame.map { "\(round(point.y / 100 * $0.height)) px down the page" }
            ?? "\(String(format: "%.1f", point.y / 100)) screen heights down the page"
        return "the \(sides[third(point.x)]), \(down)"
    }

    /// An element as words, or nil when it names nothing more than the place (the page,
    /// a whole region, a box most of the frame).
    public static func elementWords(_ element: DesignElement?, frame: CGSize?) -> String? {
        guard let element else { return nil }
        let tag = DesignPins.tag(of: element.html)
        if tag == "body" || tag == "html" { return nil }
        if DesignPins.containers.contains(element.role), element.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
        if let frame, let rect = element.rect, rect.width * rect.height > frame.width * frame.height * 0.6 { return nil }
        let said = DesignPins.describe(role: element.role, name: element.name, text: element.text, html: element.html)
        return said.isEmpty ? nil : said
    }

    private static func at(_ point: DesignPoint, _ frame: CGSize?) -> String {
        guard let frame else { return "" }
        let pixels = DesignPins.pagePixels(point, frame: frame)
        return "x \(round(pixels.x)), y \(round(pixels.y))"
    }

    private static func span(_ mark: DesignMark, _ frame: CGSize?) -> String {
        guard let frame else { return "" }
        let box = bounds(mark)
        let from = DesignPins.pagePixels(DesignPoint(x: box.left, y: box.top), frame: frame)
        let to = DesignPins.pagePixels(DesignPoint(x: box.right, y: box.bottom), frame: frame)
        return "x \(round(from.x))–\(round(to.x)), y \(round(from.y))–\(round(to.y))"
    }

    private static func center(_ mark: DesignMark) -> DesignPoint {
        let box = bounds(mark)
        return DesignPoint(x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2)
    }

    private static func where_(_ detail: String) -> String { detail.isEmpty ? "" : " (\(detail))" }

    /// A mark in words, from what the screen found under it. Without the frame (the screen is gone) there are no pixels.
    public static func describe(_ mark: DesignMark, hits: DesignMarkHits, frame: CGSize?) -> String {
        let first = mark.points.first ?? DesignPoint(x: 0, y: 0)
        let last = mark.points.last ?? first
        switch mark.kind {
        case .arrow:
            let from = elementWords(hits.start, frame: frame) ?? regionWords(first, frame: frame)
            let to = elementWords(hits.end, frame: frame) ?? regionWords(last, frame: frame)
            let detail = frame != nil ? "\(at(first, frame)) → \(at(last, frame))" : ""
            return from == to ? "Arrow pointing at \(to)\(where_(detail))" : "Arrow from \(from) to \(to)\(where_(detail))"
        case .rect:
            let inside = elementWords(hits.inside, frame: frame)
            return (inside.map { "Box around \($0)" } ?? "Box around an area at \(regionWords(center(mark), frame: frame))") + where_(span(mark, frame))
        case .pen:
            let inside = elementWords(hits.inside, frame: frame)
            return (inside.map { "Pen mark over \($0)" } ?? "Pen mark at \(regionWords(center(mark), frame: frame))") + where_(span(mark, frame))
        case .text:
            let on = elementWords(hits.start, frame: frame)
            return "Text \(DesignPins.quoted(mark.text ?? "", max: maxText)) written \(on.map { "on \($0)" } ?? "at \(regionWords(first, frame: frame))")\(where_(at(first, frame)))"
        }
    }

    /// A mark's words for the agent: what was said when it was saved, or a plain description from its points.
    public static func words(_ mark: DesignMark, frame: CGSize?) -> String {
        if let said = mark.said?.trimmingCharacters(in: .whitespacesAndNewlines), !said.isEmpty { return said }
        return DesignPins.capitalized(describe(mark, hits: DesignMarkHits(), frame: frame))
    }

    /// "Sketch, 2 marks" for a comment without a note.
    public static func summary(_ marks: [DesignMark]) -> String {
        marks.isEmpty ? "" : marks.count == 1 ? "Sketch, 1 mark" : "Sketch, \(marks.count) marks"
    }

    /// Arrowheads and text scale with the frame, so they read the same at any frame size.
    public static func headLength(_ frame: CGSize) -> Double { max(14, frame.width * 0.016) }
    public static func textSize(_ frame: CGSize) -> Double { max(14, (frame.width * 0.014).rounded()) }

    /// Keeps a pen stroke's points at least `penStep` frame pixels apart, and no more than `maxPoints`.
    public static func thin(_ points: [DesignPoint], frame: CGSize) -> [DesignPoint] {
        var kept: [DesignPoint] = []
        for point in points {
            if let previous = kept.last {
                let a = DesignPins.pagePixels(previous, frame: frame), b = DesignPins.pagePixels(point, frame: frame)
                if hypot(a.x - b.x, a.y - b.y) < penStep { continue }
            }
            kept.append(point)
        }
        guard kept.count > maxPoints else { return kept }
        let every = Double(kept.count) / Double(maxPoints)
        return (0..<maxPoints).map { kept[min(kept.count - 1, Int((Double($0) * every).rounded()))] }
    }

    /// Whether a finished arrow or box is big enough to keep (a pen stroke and text always are).
    public static func keeps(_ mark: DesignMark, frame: CGSize) -> Bool {
        guard mark.kind == .arrow || mark.kind == .rect, let first = mark.points.first, let last = mark.points.last else { return true }
        let a = DesignPins.pagePixels(first, frame: frame), b = DesignPins.pagePixels(last, frame: frame)
        return abs(a.x - b.x) >= smallest || abs(a.y - b.y) >= smallest
    }
}
