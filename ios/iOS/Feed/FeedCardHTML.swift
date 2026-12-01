import Foundation

/// A publisher's custom card HTML, safe by construction (the desktop's
/// `cardContent`, plugins/packages/bb-studio/src/feed/ui/CustomCard.tsx).
///
/// The HTML is never handed to WebKit. A small tokenizer and tree builder
/// read it, and the card is rebuilt from a strict allowlist: p, h1–h4,
/// ul/ol/li, strong/em/code/pre, br, hr, table elements, and img with a
/// base64 data:image/(png|gif|jpeg|webp) src. The only attributes kept are
/// alt (img) and colspan (table cells). An unknown element's text stays;
/// script, style, svg, math and the like go whole. Past 2000 nodes the rest
/// is left out. Anything left out sets `dropped`, and the card says so with
/// the item's summary. What comes out is drawn as native views
/// (`FeedCardHTMLView`), so a parse that differs from a browser's can only
/// ever show text.
enum FeedCardHTML {
    /// One allowed node: text, or an allowed element with its kept attributes.
    indirect enum Node: Equatable {
        case text(String)
        case element(Element)
    }

    struct Element: Equatable {
        var tag: String
        var children: [Node] = []
        /// td/th only, 1–99.
        var colspan: Int?
        /// img only: a base64 data:image src, and its alt.
        var src: String?
        var alt: String?
    }

    struct Content: Equatable {
        var nodes: [Node]
        var dropped: Bool
    }

    static let allowed: Set<String> = ["p", "h1", "h2", "h3", "h4", "ul", "ol", "li", "strong", "em", "code", "pre", "br", "hr",
                                       "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "img"]
    /// Dropped with everything inside: their contents aren't card text.
    static let dropWhole: Set<String> = ["script", "style", "svg", "math", "template", "iframe", "frame", "frameset", "object", "embed",
                                         "noscript", "head", "title", "textarea", "select", "option", "button", "form", "video", "audio",
                                         "canvas", "portal", "link", "meta", "base"]
    static let maxNodes = 2000
    /// Deeper nesting is left out (and said so): no card needs it, and drawing it recurses.
    static let maxDepth = 32
    /// Table parts and lists take no whitespace text.
    private static let noText: Set<String> = ["table", "thead", "tbody", "tfoot", "tr", "ul", "ol"]
    private static let dataImage = /^data:image\/(png|gif|jpeg|webp);base64,[A-Za-z0-9+\/=\s]+$/

    /// Parsed once per HTML: a card redraws often, its HTML rarely changes.
    nonisolated(unsafe) private static var cache: [String: Content] = [:]
    private static let cacheLock = NSLock()

    static func cached(_ html: String) -> Content {
        if let content = cacheLock.withLock({ cache[html] }) { return content }
        let content = content(html)
        cacheLock.withLock {
            if cache.count >= 32 { cache.removeAll() }
            cache[html] = content
        }
        return content
    }

    static func content(_ html: String) -> Content {
        var dropped = false
        var count = 0

        func build(_ node: RawNode, parent: String, depth: Int) -> [Node] {
            count += 1
            if count > maxNodes || depth > maxDepth { dropped = true; return [] }
            switch node {
            case .comment:
                return []
            case .text(let text):
                return noText.contains(parent) && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [] : [.text(text)]
            case .element(let raw):
                let tag = raw.tag
                if dropWhole.contains(tag) { dropped = true; return [] }
                let context = allowed.contains(tag) ? tag : parent
                let children = { raw.children.flatMap { build($0, parent: context, depth: depth + 1) } }
                guard allowed.contains(tag) else { dropped = true; return children() }
                var element = Element(tag: tag)
                for (name, value) in raw.attributes {
                    if tag == "img", name == "alt" {
                        element.alt = String(value.prefix(300))
                    } else if tag == "img", name == "src", value.trimmingCharacters(in: .whitespacesAndNewlines).wholeMatch(of: dataImage) != nil {
                        element.src = value.trimmingCharacters(in: .whitespacesAndNewlines)
                    } else if tag == "td" || tag == "th", name == "colspan", value.wholeMatch(of: /\d{1,2}/) != nil, let span = Int(value), span >= 1 {
                        element.colspan = span
                    } else {
                        dropped = true
                    }
                }
                if tag == "img" {
                    guard element.src != nil else { dropped = true; return [] }
                    return [.element(element)]
                }
                if !voids.contains(tag) { element.children = children() }
                return [.element(element)]
            }
        }

        let nodes = parse(html).flatMap { build($0, parent: "", depth: 0) }
        return Content(nodes: nodes, dropped: dropped)
    }

    // MARK: Parsing

    /// The tree as parsed, before the allowlist.
    indirect enum RawNode {
        case text(String)
        case comment
        case element(RawElement)
    }

    final class RawElement {
        let tag: String
        let attributes: [(String, String)]
        var children: [RawNode] = []

        init(tag: String, attributes: [(String, String)]) {
            self.tag = tag
            self.attributes = attributes
        }
    }

    static let voids: Set<String> = ["br", "hr", "img", "meta", "link", "input", "base", "col", "area", "wbr", "source", "embed",
                                     "param", "track", "keygen"]
    /// Their contents are text up to their own end tag.
    private static let rawText: Set<String> = ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]
    /// Opening one closes an open one of the same group (an unclosed <p>, <li>, <td>…).
    private static let closes: [String: Set<String>] = [
        "p": ["p"], "ul": ["p"], "ol": ["p"], "table": ["p"], "pre": ["p"], "hr": ["p"],
        "h1": ["p"], "h2": ["p"], "h3": ["p"], "h4": ["p"], "li": ["li"], "td": ["td", "th"], "th": ["td", "th"], "tr": ["tr", "td", "th"],
        "thead": ["tbody", "tfoot", "tr", "td", "th"], "tbody": ["thead", "tfoot", "tr", "td", "th"], "tfoot": ["thead", "tbody", "tr", "td", "th"],
    ]

    /// A forgiving tokenizer and tree builder: tags, attributes, text, comments and entities.
    static func parse(_ html: String) -> [RawNode] {
        let s = Array(html.unicodeScalars)
        let root = RawElement(tag: "body", attributes: [])
        var stack = [root]
        var text = ""
        var i = 0

        func flush() {
            guard !text.isEmpty else { return }
            stack[stack.count - 1].children.append(.text(decodeEntities(text)))
            text = ""
        }
        func isLetter(_ c: Unicode.Scalar) -> Bool { CharacterSet.letters.contains(c) && c.isASCII }
        func isSpace(_ c: Unicode.Scalar) -> Bool { c == " " || c == "\n" || c == "\t" || c == "\r" || c == "\u{0C}" }
        func starts(_ prefix: String, at index: Int) -> Bool {
            let p = Array(prefix.lowercased().unicodeScalars)
            guard index + p.count <= s.count else { return false }
            return (0..<p.count).allSatisfy { Character(s[index + $0]).lowercased() == String(p[$0]) }
        }

        while i < s.count {
            let c = s[i]
            guard c == "<", i + 1 < s.count else { text.unicodeScalars.append(c); i += 1; continue }
            if starts("<!--", at: i) {
                flush()
                var j = i + 4
                while j < s.count, !starts("-->", at: j) { j += 1 }
                stack[stack.count - 1].children.append(.comment)
                i = min(j + 3, s.count)
                continue
            }
            if s[i + 1] == "!" || s[i + 1] == "?" {
                flush()
                var j = i + 2
                while j < s.count, s[j] != ">" { j += 1 }
                i = j + 1
                continue
            }
            let closing = s[i + 1] == "/"
            let nameStart = closing ? i + 2 : i + 1
            guard nameStart < s.count, isLetter(s[nameStart]) else { text.unicodeScalars.append(c); i += 1; continue }
            flush()
            var j = nameStart
            var name = ""
            while j < s.count, !isSpace(s[j]), s[j] != "/", s[j] != ">" { name.unicodeScalars.append(s[j]); j += 1 }
            name = name.lowercased()
            var attributes: [(String, String)] = []
            var selfClosing = false
            while j < s.count, s[j] != ">" {
                if isSpace(s[j]) { j += 1; continue }
                if s[j] == "/" { selfClosing = true; j += 1; continue }
                var key = ""
                while j < s.count, !isSpace(s[j]), s[j] != "=", s[j] != ">", s[j] != "/" {
                    key.unicodeScalars.append(s[j]); j += 1
                }
                while j < s.count, isSpace(s[j]) { j += 1 }
                var value = ""
                if j < s.count, s[j] == "=" {
                    j += 1
                    while j < s.count, isSpace(s[j]) { j += 1 }
                    if j < s.count, s[j] == "\"" || s[j] == "'" {
                        let quote = s[j]
                        j += 1
                        while j < s.count, s[j] != quote { value.unicodeScalars.append(s[j]); j += 1 }
                        j += 1
                    } else {
                        while j < s.count, !isSpace(s[j]), s[j] != ">" { value.unicodeScalars.append(s[j]); j += 1 }
                    }
                }
                if !key.isEmpty { attributes.append((key.lowercased(), decodeEntities(value))) }
                selfClosing = false
            }
            i = j + 1
            if closing {
                if let at = stack.lastIndex(where: { $0.tag == name }), at > 0 { stack.removeSubrange(at...) }
                continue
            }
            if let group = closes[name], let at = stack.lastIndex(where: { group.contains($0.tag) }), at > 0,
               !stack[at...].contains(where: { ["table", "ul", "ol"].contains($0.tag) && $0 !== stack[at] }) {
                stack.removeSubrange(at...)
            }
            let element = RawElement(tag: name, attributes: attributes)
            stack[stack.count - 1].children.append(.element(element))
            if rawText.contains(name) {
                var k = i
                while k < s.count, !starts("</\(name)", at: k) { k += 1 }
                let inner = String(String.UnicodeScalarView(s[min(i, s.count)..<k]))
                if !inner.isEmpty { element.children.append(.text(inner)) }
                var end = k
                while end < s.count, s[end] != ">" { end += 1 }
                i = end + 1
                continue
            }
            if !voids.contains(name), !selfClosing { stack.append(element) }
        }
        flush()
        return root.children
    }

    private static let named: [String: String] = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": "\u{00A0}",
                                                  "mdash": "—", "ndash": "–", "hellip": "…", "rsquo": "’", "lsquo": "‘",
                                                  "rdquo": "”", "ldquo": "“", "middot": "·", "copy": "©", "times": "×"]

    static func decodeEntities(_ text: String) -> String {
        guard text.contains("&") else { return text }
        var out = ""
        var rest = Substring(text)
        while let amp = rest.firstIndex(of: "&") {
            out += rest[..<amp]
            let after = rest[rest.index(after: amp)...]
            if let semi = after.prefix(12).firstIndex(of: ";") {
                let name = after[..<semi]
                var decoded: String?
                if name.hasPrefix("#x") || name.hasPrefix("#X") {
                    decoded = UInt32(name.dropFirst(2), radix: 16).flatMap(Unicode.Scalar.init).map { String(Character($0)) }
                } else if name.hasPrefix("#") {
                    decoded = UInt32(name.dropFirst()).flatMap(Unicode.Scalar.init).map { String(Character($0)) }
                } else {
                    decoded = named[String(name)]
                }
                if let decoded {
                    out += decoded
                    rest = after[after.index(after: semi)...]
                    continue
                }
            }
            out += "&"
            rest = after
        }
        return out + rest
    }
}
