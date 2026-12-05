import Foundation

// Where a design comment's pin sits and how its element and a sketch's marks
// read to an agent: Studio's src/design/pins.ts and sketch.ts in Swift, so a
// pin or a sketch made on the phone is stored, placed and worded exactly as
// the desktop does it. Points on the page are a percent of the screen's frame
// (scroll included: past 100 further down a long screen).

/// A point on a design screen's page as a percent of the frame's width and height.
public struct DesignPoint: Hashable, Sendable, Codable {
    public var x: Double
    public var y: Double
    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

/// What a pin stores about where it was dropped: the point on the page (percent
/// of the frame) and the point inside its element (0–1 of its box).
public struct DesignAnchor: Hashable, Sendable {
    public var x: Double
    public var y: Double
    public var elementX: Double
    public var elementY: Double
    public init(x: Double, y: Double, elementX: Double, elementY: Double) {
        self.x = x
        self.y = y
        self.elementX = elementX
        self.elementY = elementY
    }

    var json: JSONValue { ["x": .number(x), "y": .number(y), "elementX": .number(elementX), "elementY": .number(elementY)] }
}

/// An element a screen found: under a long press, or under a sketch's mark.
public struct DesignElement: Hashable, Sendable {
    public var selector: String
    public var html: String
    public var text: String
    public var role: String
    public var name: String
    /// Its box on the page, in page pixels; nil when it shows nothing.
    public var rect: CGRect?
    public init(selector: String = "", html: String = "", text: String = "", role: String = "", name: String = "", rect: CGRect? = nil) {
        self.selector = selector
        self.html = html
        self.text = text
        self.role = role
        self.name = name
        self.rect = rect
    }

    /// The page itself (its body or document), not an element on it.
    public var isPage: Bool {
        let tag = DesignPins.tag(of: html)
        return tag == "body" || tag == "html" || selector == "body" || selector == "html"
    }
}

extension String {
    /// At most `max` UTF-16 code units (how Studio's schema and JavaScript count a string's
    /// length), cut between characters, so an emoji is kept whole or left out.
    public func utf16Prefix(_ max: Int) -> String {
        guard utf16.count > max else { return self }
        var count = 0
        var end = startIndex
        for index in indices {
            let width = self[index].utf16.count
            if count + width > max { break }
            count += width
            end = self.index(after: index)
        }
        return String(self[..<end])
    }
}

public enum DesignPins {
    /// Furthest a point reaches down or across a long screen, in percent of the frame (kit/design-contract.ts).
    public static let maxPagePercent = 10_000.0

    private static func clamp(_ value: Double, _ low: Double, _ high: Double) -> Double { min(high, max(low, value)) }
    private static func round(_ value: Double, _ places: Int) -> Double {
        let scale = pow(10, Double(places))
        return (value * scale).rounded() / scale
    }

    /// Where a press at `point` (page pixels) on an element at `rect` pins, on a screen of `frame` size.
    public static func anchor(point: CGPoint, rect: CGRect, frame: CGSize) -> DesignAnchor {
        DesignAnchor(
            x: round(clamp(frame.width > 0 ? Double(point.x / frame.width) * 100 : 0, 0, maxPagePercent), 1),
            y: round(clamp(frame.height > 0 ? Double(point.y / frame.height) * 100 : 0, 0, maxPagePercent), 1),
            elementX: round(rect.width > 0 ? clamp(Double((point.x - rect.minX) / rect.width), 0, 1) : 0.5, 3),
            elementY: round(rect.height > 0 ? clamp(Double((point.y - rect.minY) / rect.height), 0, 1) : 0.5, 3))
    }

    /// A press on no element (or before the screen answered): the spot alone, the element's middle.
    public static func anchor(point: CGPoint, frame: CGSize) -> DesignAnchor {
        anchor(point: point, rect: CGRect(origin: point, size: .zero), frame: frame)
    }

    /// Where a comment's pin shows on the whole page, in page pixels: at its element
    /// when the screen found it (`rect`), else at its stored spot; a comment from
    /// before pins kept a spot sits at its element's top right corner. Nil when it can't be placed.
    public static func pagePoint(_ comment: DesignComment, rect: CGRect?, frame: CGSize) -> CGPoint? {
        if let rect, let ex = comment.elementX, let ey = comment.elementY {
            return CGPoint(x: rect.minX + rect.width * ex, y: rect.minY + rect.height * ey)
        }
        if let x = comment.x, let y = comment.y {
            return CGPoint(x: x / 100 * frame.width, y: y / 100 * frame.height)
        }
        if let rect { return CGPoint(x: rect.maxX, y: rect.minY) }
        return nil
    }

    /// A page-pixel point as a page-percent one (two decimals, as the canvas keeps marks).
    public static func pagePercent(_ point: CGPoint, frame: CGSize) -> DesignPoint {
        let keep = { (value: Double) in (clamp(value, 0, maxPagePercent) * 100).rounded() / 100 }
        return DesignPoint(x: keep(frame.width > 0 ? Double(point.x / frame.width) * 100 : 0),
                           y: keep(frame.height > 0 ? Double(point.y / frame.height) * 100 : 0))
    }

    /// A page-percent point in page pixels.
    public static func pagePixels(_ point: DesignPoint, frame: CGSize) -> CGPoint {
        CGPoint(x: point.x / 100 * frame.width, y: point.y / 100 * frame.height)
    }

    // MARK: Elements in words

    /// Readable words for ARIA roles an agent would otherwise have to decode.
    static let roleWords: [String: String] = [
        "textbox": "text field", "searchbox": "search field", "combobox": "dropdown", "listbox": "list", "listitem": "list item",
        "menuitem": "menu item", "img": "image", "banner": "header", "contentinfo": "footer", "complementary": "sidebar",
        "navigation": "navigation", "region": "section", "main": "main area", "gridcell": "cell", "columnheader": "column header",
        "rowheader": "row header", "tabpanel": "tab panel", "progressbar": "progress bar",
    ]
    /// Roles whose text is a whole region's, not a name.
    static let containers: Set<String> = ["main", "navigation", "banner", "contentinfo", "complementary", "region", "form", "list", "table",
                                          "article", "dialog", "tabpanel", "listbox", "grid", "group", "toolbar", "menu", "tablist"]
    static let tagRoles: [String: String] = ["button": "button", "a": "link", "img": "img", "input": "textbox", "textarea": "textbox",
                                             "select": "combobox", "nav": "navigation", "li": "listitem", "p": "paragraph"]

    /// An element's tag from its markup: `<button class="x">` gives "button".
    public static func tag(of html: String) -> String {
        guard let match = html.firstMatch(of: /^\s*<([a-zA-Z][a-zA-Z0-9-]*)/) else { return "" }
        return String(match.1).lowercased()
    }

    /// Text in double quotes, its own quotes escaped, cut to `max` characters.
    public static func quoted(_ text: String, max: Int = 80) -> String {
        let clean = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let cut = clean.utf16.count > max ? clean.utf16Prefix(max - 1) + "…" : clean
        return "\"" + cut.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
    }

    /// The element as a person would name it: `the "Reply" button`, `a text field`,
    /// `the <div> with text "Total"`. Empty when nothing is known.
    public static func describe(role rawRole: String, name rawName: String, text: String, html: String) -> String {
        let tag = tag(of: html)
        let heading = tag.count == 2 && tag.hasPrefix("h") && ("1"..."6").contains(String(tag.last!))
        let trimmedRole = rawRole.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let role = !trimmedRole.isEmpty ? trimmedRole : tagRoles[tag] ?? (heading ? "heading" : "")
        let ownName = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = !ownName.isEmpty ? ownName : containers.contains(role) ? "" : text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !role.isEmpty {
            let word = roleWords[role] ?? role
            if name.isEmpty, containers.contains(role) { return "the \(word)" }
            if !name.isEmpty { return "the \(quoted(name)) \(word)" }
            return "\("aeiou".contains(word.first ?? "x") ? "an" : "a") \(word)"
        }
        if tag.isEmpty { return name.isEmpty ? "" : "the element with text \(quoted(name))" }
        return name.isEmpty ? "the <\(tag)> element" : "the <\(tag)> with text \(quoted(name))"
    }

    /// The desktop's label for a comment's element: `The "Reply" button`, else its selector.
    public static func label(_ comment: DesignComment) -> String {
        let said = describe(role: comment.elementRole, name: comment.elementName, text: comment.elementText,
                            html: comment.elementTag.isEmpty ? "" : "<\(comment.elementTag)>")
        return said.isEmpty ? comment.selector : capitalized(said)
    }

    public static func capitalized(_ text: String) -> String { text.prefix(1).uppercased() + text.dropFirst() }
}
