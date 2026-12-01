import Foundation

/// A publisher's custom card HTML, safe by construction (the desktop's
/// `cardContent`, plugins/packages/bb-studio/src/feed/ui/CustomCard.tsx).
///
/// The HTML is never handed to WebKit. A byte scanner reads it into a flat,
/// index-based tree, bounded as it goes: at most `maxDepth` open elements
/// and `maxRawNodes` nodes, and past either the rest is left out. So a
/// hostile card (thousands of unclosed tags, a 200 KB comment) parses in
/// linear time, and nothing it builds releases recursively. The card is
/// then rebuilt from a strict allowlist: p, h1–h4, ul/ol/li,
/// strong/em/code/pre, br, hr, table elements, and img with a base64
/// data:image/(png|gif|jpeg|webp) src. The only attributes kept are alt
/// (img) and colspan (table cells). An unknown element's text stays;
/// script, style, svg, math and the like go whole. Anything left out sets
/// `dropped`, and the card says so with the item's summary. What comes out
/// is drawn as native views (`FeedHTMLBlocks`), so a parse that differs
/// from a browser's can only ever show text.
enum FeedCardHTML {
    /// One allowed node: text, or an allowed element with its kept attributes.
    /// At most `maxDepth` deep and `maxNodes` in all, so releasing it is shallow.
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
    /// Allowed nodes drawn (the desktop's cap).
    static let maxNodes = 2000
    /// Nodes the parse keeps before it stops reading.
    static let maxRawNodes = 4000
    /// Open elements at once; deeper ones are left out (and said so).
    static let maxDepth = 32
    /// Table parts and lists take no whitespace text.
    private static let noText: Set<String> = ["table", "thead", "tbody", "tfoot", "tr", "ul", "ol"]
    private static let dataImage = /^data:image\/(png|gif|jpeg|webp);base64,[a-z0-9+\/=\s]+$/.ignoresCase()

    // MARK: The card, cached

    /// Parsed once per item version (its id and updatedAt), not per redraw.
    nonisolated(unsafe) private static var cache: [String: Content] = [:]
    private static let cacheLock = NSLock()

    static func cached(key: String) -> Content? {
        cacheLock.withLock { cache[key] }
    }

    /// Parses off the main thread, then caches by `key`.
    static func load(key: String, html: String) async -> Content {
        if let content = cached(key: key) { return content }
        let content = await Task.detached(priority: .userInitiated) { Self.content(html) }.value
        cacheLock.withLock {
            if cache.count >= 32 { cache.removeAll() }
            cache[key] = content
        }
        return content
    }

    // MARK: The allowlist

    static func content(_ html: String) -> Content {
        let tree = parse(html)
        var dropped = tree.truncated
        var count = 0

        func build(_ index: Int, parent: String, depth: Int) -> [Node] {
            count += 1
            if count > maxNodes || depth > maxDepth { dropped = true; return [] }
            let node = tree.nodes[index]
            switch node.kind {
            case .text:
                return noText.contains(parent) && node.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [] : [.text(node.text)]
            case .element:
                let tag = node.tag
                if dropWhole.contains(tag) { dropped = true; return [] }
                let context = allowed.contains(tag) ? tag : parent
                let children = { node.children.flatMap { build($0, parent: context, depth: depth + 1) } }
                guard allowed.contains(tag) else { dropped = true; return children() }
                var element = Element(tag: tag)
                for (name, value) in node.attributes {
                    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                    if tag == "img", name == "alt" {
                        element.alt = String(value.prefix(300))
                    } else if tag == "img", name == "src", trimmed.wholeMatch(of: dataImage) != nil {
                        element.src = trimmed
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

        let nodes = tree.nodes[0].children.flatMap { build($0, parent: "", depth: 0) }
        return Content(nodes: nodes, dropped: dropped)
    }

    // MARK: Parsing

    /// The tree as parsed, flat: node 0 is the body; children are indexes.
    struct RawTree {
        enum Kind { case element, text }
        struct RawNode {
            var kind: Kind
            var tag = ""
            var text = ""
            var attributes: [(String, String)] = []
            var children: [Int] = []
        }

        var nodes = [RawNode(kind: .element, tag: "body")]
        /// The parse stopped short (the node ceiling) or left elements out (the depth cap).
        var truncated = false
    }

    static let voids: Set<String> = ["br", "hr", "img", "meta", "link", "input", "base", "col", "area", "wbr", "source", "embed",
                                     "param", "track", "keygen"]
    /// Their contents are text up to their own end tag.
    private static let rawText: Set<String> = ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]
    /// Opening one closes an open one of the group (an unclosed <p>, <li>, <td>…), within its table or list.
    private static let closes: [String: Set<String>] = [
        "p": ["p"], "ul": ["p"], "ol": ["p"], "table": ["p"], "pre": ["p"], "hr": ["p"],
        "h1": ["p"], "h2": ["p"], "h3": ["p"], "h4": ["p"], "li": ["li"],
        "td": ["td", "th"], "th": ["td", "th"], "tr": ["tr", "td", "th"],
        "thead": ["tbody", "tfoot", "tr", "td", "th"], "tbody": ["thead", "tfoot", "tr", "td", "th"], "tfoot": ["thead", "tbody", "tr", "td", "th"],
    ]
    private static let scopes: Set<String> = ["table", "ul", "ol"]

    /// A forgiving tokenizer and tree builder over UTF-8 bytes: tags,
    /// attributes, text, comments and entities. Linear in the input; the
    /// open-element stack never passes `maxDepth`, so every close-tag match
    /// is O(depth).
    static func parse(_ html: String) -> RawTree {
        let b = Array(html.utf8)
        let n = b.count
        var tree = RawTree()
        var stack = [0]
        /// How many of each tag are open: an unmatched close tag costs one lookup.
        var open: [String: Int] = [:]
        func pop(from at: Int) {
            for index in stack[at...] { open[tree.nodes[index].tag, default: 1] -= 1 }
            stack.removeSubrange(at...)
        }
        var textStart = -1
        var i = 0
        /// The node ceiling was reached: nothing more is read.
        var stopped = false

        @inline(__always) func lower(_ c: UInt8) -> UInt8 { c >= 65 && c <= 90 ? c + 32 : c }
        @inline(__always) func isSpace(_ c: UInt8) -> Bool { c == 32 || c == 9 || c == 10 || c == 13 || c == 12 }
        @inline(__always) func isLetter(_ c: UInt8) -> Bool { (c >= 65 && c <= 90) || (c >= 97 && c <= 122) }
        /// `literal` (lowercase ASCII) at `at`, any case; no allocation.
        func matches(_ literal: StaticString, at: Int) -> Bool {
            let count = literal.utf8CodeUnitCount
            guard at + count <= n else { return false }
            let start = literal.utf8Start
            for k in 0..<count where lower(b[at + k]) != start[k] { return false }
            return true
        }
        func matchesName(_ name: [UInt8], at: Int) -> Bool {
            guard at + name.count <= n else { return false }
            for k in 0..<name.count where lower(b[at + k]) != name[k] { return false }
            return true
        }
        func string(_ from: Int, _ to: Int) -> String { String(decoding: b[from..<to], as: UTF8.self) }
        /// Attaches a node to the open element; false past the ceiling (and the parse stops).
        func attach(_ node: RawTree.RawNode) -> Int? {
            guard tree.nodes.count < maxRawNodes else { tree.truncated = true; stopped = true; return nil }
            tree.nodes.append(node)
            let index = tree.nodes.count - 1
            tree.nodes[stack[stack.count - 1]].children.append(index)
            return index
        }
        func flush(to end: Int) -> Bool {
            defer { textStart = -1 }
            guard textStart >= 0, textStart < end else { return true }
            return attach(RawTree.RawNode(kind: .text, text: decodeEntities(string(textStart, end)))) != nil
        }

        scan: while i < n {
            guard b[i] == 60, i + 1 < n else {  // "<"
                if textStart < 0 { textStart = i }
                i += 1
                continue
            }
            if matches("<!--", at: i) {
                guard flush(to: i) else { break scan }
                var j = i + 4
                while j < n, !matches("-->", at: j) { j += 1 }
                i = min(j + 3, n)
                continue
            }
            if b[i + 1] == 33 || b[i + 1] == 63 {  // "<!" "<?"
                guard flush(to: i) else { break scan }
                var j = i + 2
                while j < n, b[j] != 62 { j += 1 }
                i = j + 1
                continue
            }
            let closing = b[i + 1] == 47  // "/"
            let nameStart = closing ? i + 2 : i + 1
            guard nameStart < n, isLetter(b[nameStart]) else {
                if textStart < 0 { textStart = i }
                i += 1
                continue
            }
            guard flush(to: i) else { break scan }
            var j = nameStart
            var nameBytes: [UInt8] = []
            while j < n, !isSpace(b[j]), b[j] != 47, b[j] != 62 { nameBytes.append(lower(b[j])); j += 1 }
            let name = String(decoding: nameBytes, as: UTF8.self)
            var attributes: [(String, String)] = []
            while j < n, b[j] != 62 {
                if isSpace(b[j]) || b[j] == 47 { j += 1; continue }
                let keyStart = j
                while j < n, !isSpace(b[j]), b[j] != 61, b[j] != 62, b[j] != 47 { j += 1 }
                let key = string(keyStart, j).lowercased()
                while j < n, isSpace(b[j]) { j += 1 }
                var value = ""
                if j < n, b[j] == 61 {  // "="
                    j += 1
                    while j < n, isSpace(b[j]) { j += 1 }
                    if j < n, b[j] == 34 || b[j] == 39 {
                        let quote = b[j]
                        let valueStart = j + 1
                        j = valueStart
                        while j < n, b[j] != quote { j += 1 }
                        value = string(valueStart, min(j, n))
                        j += 1
                    } else {
                        let valueStart = j
                        while j < n, !isSpace(b[j]), b[j] != 62 { j += 1 }
                        value = string(valueStart, j)
                    }
                }
                if !key.isEmpty, attributes.count < 32 { attributes.append((key, decodeEntities(value))) }
            }
            i = j + 1
            if closing {
                // O(depth): the stack is never deeper than maxDepth.
                if open[name, default: 0] > 0, let at = stack.lastIndex(where: { tree.nodes[$0].tag == name }), at > 0 { pop(from: at) }
                continue
            }
            if let group = closes[name], let at = stack.lastIndex(where: { group.contains(tree.nodes[$0].tag) }), at > 0,
               !stack[(at + 1)...].contains(where: { scopes.contains(tree.nodes[$0].tag) }) {
                pop(from: at)
            }
            // A raw-text element's contents run to its own end tag: `</name` then a space, "/" or ">".
            var inner: String?
            if rawText.contains(name) {
                var k = i
                while k < n {
                    if b[k] == 60, k + 1 < n, b[k + 1] == 47, matchesName(nameBytes, at: k + 2),
                       k + 2 + nameBytes.count >= n || isSpace(b[k + 2 + nameBytes.count]) || b[k + 2 + nameBytes.count] == 47 || b[k + 2 + nameBytes.count] == 62 {
                        break
                    }
                    k += 1
                }
                inner = i < k ? string(i, k) : nil
                var end = k
                while end < n, b[end] != 62 { end += 1 }
                i = end + 1
            }
            let opens = !voids.contains(name) && inner == nil && !rawText.contains(name)
            if opens, stack.count > maxDepth {
                // Too deep: left out, and said so. Its text goes to the deepest element kept.
                tree.truncated = true
                continue
            }
            guard let index = attach(RawTree.RawNode(kind: .element, tag: name, attributes: attributes)) else { break scan }
            if let inner {
                stack.append(index)
                let kept = attach(RawTree.RawNode(kind: .text, text: inner)) != nil
                stack.removeLast()
                if !kept { break scan }
            } else if opens {
                // `<form/>` opens a form all the same (only void elements self-close), as in a browser.
                stack.append(index)
                open[name, default: 0] += 1
            }
        }
        if !stopped { _ = flush(to: n) }
        return tree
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
