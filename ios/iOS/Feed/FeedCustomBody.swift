import SwiftUI
import UIKit

/// A publisher's own card (2f; the contract's `custom`): its HTML rebuilt
/// from the allowlist (`FeedCardHTML`) as native views, never run and
/// never framed. It can't edit or act; the frame's buttons do. When
/// anything was left out, the card says so and shows the item's summary.
struct FeedCustomBody: View {
    let context: FeedContext
    /// The item's version: the parse is cached by it.
    let key: String
    let html: String
    /// The last parse that finished, with the version it was for.
    @State private var loaded: (key: String, content: FeedCardHTML.Content)?

    var body: some View {
        Group {
            if let content = Self.shown(key: key, cached: FeedCardHTML.cached(key: key), loaded: loaded) {
                FeedCustomContent(context: context, content: content)
            } else {
                ProgressView().frame(maxWidth: .infinity, minHeight: 44)
            }
        }
        .task(id: key) {
            let content = await FeedCardHTML.load(key: key, html: html)
            // A newer version (or the card leaving) cancelled this parse: its result isn't this card's.
            guard !Task.isCancelled else { return }
            loaded = (key, content)
        }
    }

    /// What to draw for `key`: the cache's parse, else a finished parse of this same version; never an older one.
    static func shown(key: String, cached: FeedCardHTML.Content?, loaded: (key: String, content: FeedCardHTML.Content)?) -> FeedCardHTML.Content? {
        if let cached { return cached }
        guard let loaded, loaded.key == key else { return nil }
        return loaded.content
    }
}

/// The card, rebuilt: its blocks, and the note when part of it was left out.
struct FeedCustomContent: View {
    let context: FeedContext
    let content: FeedCardHTML.Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedHTMLBlocks(nodes: content.nodes, style: .body)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("feedCustomCard")
            if content.dropped {
                Text("Part of this card isn't shown. \(context.item.summary ?? "")")
                    .font(.footnote).foregroundStyle(.secondary)
                    .accessibilityIdentifier("feedCustomDropped")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A mini app card: the title and summary with Open (mini apps don't run inside the feed).
struct FeedMiniBody: View {
    let context: FeedContext
    let miniId: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedFallbackBody(item: context.item)
            if context.full {
                Button { Router.shared.push(.mini(id: miniId)) } label: { Label("Open", systemImage: "square.on.square") }
                    .buttonStyle(.bordered).buttonBorderShape(.capsule)
                    .accessibilityIdentifier("feedMiniOpen")
            }
        }
    }
}

/// The text style a container gives the runs inside it.
enum FeedHTMLStyle {
    case body, h1, h2, h3, h4, header, pre

    var font: Font {
        switch self {
        case .body: .subheadline
        case .h1: .title3.weight(.semibold)
        case .h2: .headline
        case .h3: .subheadline.weight(.semibold)
        case .h4, .header: .subheadline.weight(.medium)
        case .pre: .footnote.monospaced()
        }
    }

    static func of(_ tag: String, inherited: FeedHTMLStyle) -> FeedHTMLStyle {
        switch tag {
        case "h1": .h1
        case "h2": .h2
        case "h3": .h3
        case "h4": .h4
        case "th": .header
        case "pre": .pre
        default: inherited
        }
    }
}

/// Nodes as blocks: runs of inline nodes become one text; the rest draw as themselves.
struct FeedHTMLBlocks: View {
    let nodes: [FeedCardHTML.Node]
    let style: FeedHTMLStyle

    /// One piece of a container: a run of inline nodes, or one block element.
    enum Piece {
        case inline([FeedCardHTML.Node])
        case block(FeedCardHTML.Element)
    }

    static let inlineTags: Set<String> = ["strong", "em", "code", "br"]

    static func pieces(_ nodes: [FeedCardHTML.Node]) -> [Piece] {
        var pieces: [Piece] = []
        var run: [FeedCardHTML.Node] = []
        func close() {
            if run.contains(where: { if case .text(let t) = $0 { !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } else { true } }) {
                pieces.append(.inline(run))
            }
            run = []
        }
        for node in nodes {
            switch node {
            case .text: run.append(node)
            case .element(let element) where inlineTags.contains(element.tag): run.append(node)
            case .element(let element):
                close()
                pieces.append(.block(element))
            }
        }
        close()
        return pieces
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(Self.pieces(nodes).enumerated()), id: \.offset) { _, piece in
                switch piece {
                case .inline(let run): Text(FeedHTMLInline.string(run)).font(style.font).fixedSize(horizontal: false, vertical: true)
                case .block(let element): FeedHTMLBlock(element: element, style: style)
                }
            }
        }
    }
}

/// One block element, behind AnyView so nested cards keep a shallow type.
struct FeedHTMLBlock: View {
    let element: FeedCardHTML.Element
    let style: FeedHTMLStyle

    var body: some View { view }

    private var view: AnyView {
        let inner = FeedHTMLStyle.of(element.tag, inherited: style)
        switch element.tag {
        case "hr": return AnyView(Divider())
        case "img": return AnyView(FeedHTMLImage(src: element.src ?? "", alt: element.alt))
        case "ul", "ol": return AnyView(FeedHTMLList(element: element, style: style))
        case "table": return AnyView(FeedHTMLTable(element: element))
        case "pre":
            return AnyView(ScrollView(.horizontal) {
                Text(FeedHTMLInline.string(element.children, preserve: true)).font(FeedHTMLStyle.pre.font).padding(8)
            }.background(.fill.quaternary, in: .rect(cornerRadius: 8)))
        default: return AnyView(FeedHTMLBlocks(nodes: element.children, style: inner))
        }
    }
}

struct FeedHTMLList: View {
    let element: FeedCardHTML.Element
    let style: FeedHTMLStyle

    var body: some View {
        let items = element.children.compactMap { node -> FeedCardHTML.Element? in
            if case .element(let item) = node { return item }
            return nil
        }
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(element.tag == "ol" ? "\(index + 1)." : "•").font(style.font).monospacedDigit()
                    FeedHTMLBlocks(nodes: item.tag == "li" ? item.children : [.element(item)], style: style)
                }
            }
        }
    }
}

/// A table: its caption, then rows of cells (thead/tbody/tfoot flattened), colspan kept.
struct FeedHTMLTable: View {
    let element: FeedCardHTML.Element

    private var caption: FeedCardHTML.Element? {
        element.children.lazy.compactMap { if case .element(let e) = $0, e.tag == "caption" { e } else { nil } }.first
    }

    private var rows: [[FeedCardHTML.Element]] {
        func elements(_ nodes: [FeedCardHTML.Node]) -> [FeedCardHTML.Element] {
            nodes.compactMap { if case .element(let e) = $0 { e } else { nil } }
        }
        return elements(element.children).flatMap { part -> [FeedCardHTML.Element] in
            ["thead", "tbody", "tfoot"].contains(part.tag) ? elements(part.children) : [part]
        }
        .filter { $0.tag == "tr" }
        .map { elements($0.children).filter { $0.tag == "td" || $0.tag == "th" } }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let caption { FeedHTMLBlocks(nodes: caption.children, style: .header) }
            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, cells in
                    GridRow {
                        ForEach(Array(cells.enumerated()), id: \.offset) { _, cell in
                            FeedHTMLBlocks(nodes: cell.children, style: cell.tag == "th" ? .header : .body)
                                .gridCellColumns(cell.colspan ?? 1)
                        }
                    }
                    Divider()
                }
            }
        }
    }
}

/// A data: image, decoded on the phone; nothing is fetched.
struct FeedHTMLImage: View {
    let src: String
    let alt: String?

    var body: some View {
        if let image = Self.decode(src) {
            Image(uiImage: image).resizable().scaledToFit()
                .frame(maxWidth: min(image.size.width, 600), alignment: .leading)
                .accessibilityLabel(alt ?? "Image")
        }
    }

    /// Decoded once per src (NSCache: bounded, and it lets go under memory pressure).
    nonisolated(unsafe) private static let images: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 64
        return cache
    }()

    static func decode(_ src: String) -> UIImage? {
        if let image = images.object(forKey: src as NSString) { return image }
        guard let comma = src.firstIndex(of: ",") else { return nil }
        let base64 = src[src.index(after: comma)...].filter { !$0.isWhitespace }
        guard let image = Data(base64Encoded: String(base64), options: .ignoreUnknownCharacters).flatMap(UIImage.init(data:)) else { return nil }
        images.setObject(image, forKey: src as NSString)
        return image
    }
}

/// Inline runs as one attributed string: bold, italic, code, line breaks.
enum FeedHTMLInline {
    /// `preserve`: a pre's text keeps its spaces and line breaks.
    static func string(_ nodes: [FeedCardHTML.Node], bold: Bool = false, italic: Bool = false, code: Bool = false, preserve: Bool = false) -> AttributedString {
        var out = AttributedString()
        for node in nodes {
            switch node {
            case .text(let text):
                var run = AttributedString(preserve ? text : text.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression))
                var intent: InlinePresentationIntent = []
                if bold { intent.insert(.stronglyEmphasized) }
                if italic { intent.insert(.emphasized) }
                if code { intent.insert(.code) }
                if !intent.isEmpty { run.inlinePresentationIntent = intent }
                out += run
            case .element(let element):
                switch element.tag {
                case "br": out += AttributedString("\n")
                case "img": break
                default:
                    out += string(element.children, bold: bold || element.tag == "strong" || element.tag == "th",
                                  italic: italic || element.tag == "em", code: code || element.tag == "code", preserve: preserve)
                }
            }
        }
        return out
    }
}
