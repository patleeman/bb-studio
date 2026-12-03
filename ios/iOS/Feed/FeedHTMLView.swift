import SwiftUI
import UIKit
import WebKit

/// The page a text card's HTML body is drawn in (the contract's `text.html`).
///
/// The server cleaned the HTML with the feed's allowlist
/// (plugins/packages/bb-studio/src/feed/html.ts); the page styles it with
/// the feed's one stylesheet, the desktop's own (`FeedHTMLStyleSheet`,
/// written by gen:contracts), so the same HTML looks the same everywhere.
/// The look's colors become the stylesheet's tokens, so it follows the
/// app's theme, light and dark, and the text size is Dynamic Type's
/// subheadline, so the whole body scales with it.
///
/// The page runs nothing: content JavaScript is off, and its CSP lets in
/// only its own two style blocks (by nonce: no `style` attribute, no
/// `<style>` from the HTML). It never navigates: a link opens in the browser.
///
/// Images are off until the user taps Load images: a remote image tells its
/// server the card was read. Until then the CSP is `img-src 'none'` and each
/// image is a placeholder that names its host; after the tap the page loads
/// again with `img-src https:` and the images. Nothing is remembered.
enum FeedHTMLPage {
    /// The stylesheet's tokens from a look: the desktop's names, `#rrggbb` values.
    struct Tokens: Equatable {
        var dark: Bool
        var values: [(String, String)]

        static func == (a: Tokens, b: Tokens) -> Bool {
            a.dark == b.dark && a.values.map(\.0) == b.values.map(\.0) && a.values.map(\.1) == b.values.map(\.1)
        }
    }

    static func tokens(_ look: Look) -> Tokens {
        let t = look.tokens
        let pairs = [
            ("--foreground", t.ink), ("--muted-foreground", t.muted), ("--primary", t.accent),
            ("--success", t.success), ("--success-foreground", t.successText),
            ("--warning", t.warning), ("--warning-text", t.warningText),
            ("--destructive", t.error), ("--destructive-text", t.errorText),
        ]
        // Only plain hex colors reach the page's CSS.
        return Tokens(dark: look.colorScheme == .dark, values: pairs.filter { $0.1.wholeMatch(of: /#[0-9a-fA-F]{3,8}/) != nil })
    }

    /// The body text's size: Dynamic Type's subheadline, as the phone's other cards.
    static func fontSize(_ size: DynamicTypeSize) -> CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(size))
        return UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traits).pointSize
    }

    /// The whole page: the CSP, the tokens, the stylesheet, and the HTML in a `.feed-html` block. Its images load only when `images`.
    static func document(html: String, tokens: Tokens, fontSize: CGFloat, images: Bool = false, nonce: String = UUID().uuidString.replacingOccurrences(of: "-", with: "")) -> String {
        let vars = tokens.values.map { "\($0.0):\($0.1);" }.joined()
        let size = String(format: "%.2f", fontSize)
        let body = images ? html : imagesOff(html)
        return """
        <!doctype html><html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src \(images ? "https:" : "'none'"); style-src 'nonce-\(nonce)'">
        <style nonce="\(nonce)">:root{color-scheme:\(tokens.dark ? "dark" : "light");\(vars)}html,body{margin:0;padding:0;background:transparent;-webkit-touch-callout:default}.feed-html{--fh-size:\(size)px}</style>
        <style nonce="\(nonce)">\(FeedHTMLStyleSheet.css)</style>
        </head><body><div class="feed-html">\(body)</div></body></html>
        """
    }

    /// An `<img>` tag in the server's cleaned HTML: there, every `<`, `>` and `"` in a value is an entity.
    private static let imageTag = /<img\b[^>]*>/.ignoresCase()

    static func hasImages(_ html: String) -> Bool { html.contains(imageTag) }

    /// Each image as its placeholder: "Image from <host>" (the stylesheet's `.img-off`).
    static func imagesOff(_ html: String) -> String {
        html.replacing(imageTag) { match in
            let src = String(match.output).firstMatch(of: /\ssrc="([^"]*)"/).map { String($0.output.1) } ?? ""
            return #"<span class="img-off">Image from "# + escape(imageHost(entities(src))) + "</span>"
        }
    }

    /// The host an image would load from, with its port, as the desktop names it.
    static func imageHost(_ src: String) -> String {
        guard let url = URL(string: src), let host = url.host(percentEncoded: false), !host.isEmpty else { return "the web" }
        return url.port.map { "\(host):\($0)" } ?? host
    }

    private static func entities(_ text: String) -> String {
        text.replacingOccurrences(of: "&quot;", with: "\"").replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">").replacingOccurrences(of: "&amp;", with: "&")
    }

    private static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
    }

    enum Decision: Equatable {
        case allow
        case open(URL)
        case cancel
    }

    /// What a navigation does: the page's own load goes on; a tapped https link opens in the browser; nothing else loads.
    static func decide(url: URL?, linkActivated: Bool, mainFrame: Bool) -> Decision {
        guard let url else { return .cancel }
        if url.scheme?.lowercased() == "https", linkActivated || !mainFrame { return .open(url) }
        if url.absoluteString == "about:blank", !linkActivated { return .allow }
        return .cancel
    }
}

/// A text card's HTML body, as tall as its content: the screen's own scroll
/// view scrolls it, and text selects as in Safari. Its images are off until
/// the user taps Load images (this card, this time).
struct FeedHTMLView: View {
    let html: String
    @Environment(\.look) private var look
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.openURL) private var openURL
    @State private var height: CGFloat = 0
    /// The HTML whose images the user loaded: new HTML starts with them off again.
    @State private var loadedFor: String?

    var body: some View {
        let images = loadedFor == html
        let document = FeedHTMLPage.document(html: html, tokens: FeedHTMLPage.tokens(look), fontSize: FeedHTMLPage.fontSize(typeSize), images: images, nonce: Self.nonce)
        VStack(alignment: .leading, spacing: 10) {
            if !images, FeedHTMLPage.hasImages(html) {
                HStack(spacing: 6) {
                    Text("Images are off.").foregroundStyle(look.muted)
                    Button("Load images") { loadedFor = html }
                        .fontWeight(.semibold)
                        .accessibilityIdentifier("feedHTMLLoadImages")
                }
                .font(.footnote)
            }
            FeedHTMLWebView(document: document, height: $height, open: { openURL($0) })
                .frame(maxWidth: .infinity)
                .frame(height: max(height, 1))
                .opacity(height > 0 ? 1 : 0)
        }
    }

    /// One per launch: the page's own style blocks carry it; nothing in the HTML can.
    private static let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "")
}

/// The web view: no content JavaScript, no data kept, no link previews, no scrolling of its own.
struct FeedHTMLWebView: UIViewRepresentable {
    let document: String
    @Binding var height: CGFloat
    let open: (URL) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> MeasuredWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.dataDetectorTypes = []
        config.mediaTypesRequiringUserActionForPlayback = .all
        config.allowsInlineMediaPlayback = false
        let view = MeasuredWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 1), configuration: config)
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        view.scrollView.bounces = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.allowsLinkPreview = false
        view.allowsBackForwardNavigationGestures = false
        view.isInspectable = false
        view.accessibilityIdentifier = "feedHTML"
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.onResize = { [weak coordinator = context.coordinator] in coordinator?.measure() }
        context.coordinator.webView = view
        context.coordinator.observe(view)
        return view
    }

    func updateUIView(_ view: MeasuredWebView, context: Context) {
        context.coordinator.parent = self
        guard context.coordinator.loaded != document else { return }
        context.coordinator.loaded = document
        view.loadHTMLString(document, baseURL: nil)
    }

    static func dismantleUIView(_ view: MeasuredWebView, coordinator: Coordinator) {
        coordinator.sizeObservation = nil
        view.stopLoading()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: FeedHTMLWebView
        var loaded: String?
        weak var webView: WKWebView?
        var sizeObservation: NSKeyValueObservation?

        init(_ parent: FeedHTMLWebView) { self.parent = parent }

        /// Images that load later change the height: measure again when the content's size does.
        func observe(_ view: WKWebView) {
            sizeObservation = view.scrollView.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
                Task { @MainActor in self?.measure() }
            }
        }

        /// The content's height, read by the app (the page itself runs no script).
        func measure() {
            guard let webView, loaded != nil else { return }
            webView.evaluateJavaScript("document.querySelector('.feed-html').getBoundingClientRect().height", in: nil, in: .defaultClient) { [weak self] result in
                guard let self, case .success(let value) = result, let number = value as? NSNumber else { return }
                let height = ceil(CGFloat(truncating: number))
                if height > 0, abs(height - self.parent.height) >= 1 { self.parent.height = height }
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { measure() }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            switch FeedHTMLPage.decide(url: action.request.url, linkActivated: action.navigationType == .linkActivated, mainFrame: action.targetFrame?.isMainFrame ?? false) {
            case .allow: decisionHandler(.allow)
            case .open(let url):
                parent.open(url)
                decisionHandler(.cancel)
            case .cancel: decisionHandler(.cancel)
            }
        }

        /// A `target="_blank"` link asks for a new window: it opens in the browser instead.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if case .open(let url) = FeedHTMLPage.decide(url: action.request.url, linkActivated: true, mainFrame: false) { parent.open(url) }
            return nil
        }
    }
}

/// A web view that says when its width changes, so its height is measured again (the text rewraps).
final class MeasuredWebView: WKWebView {
    var onResize: (() -> Void)?
    private var lastWidth: CGFloat = 0

    override func layoutSubviews() {
        super.layoutSubviews()
        guard abs(bounds.width - lastWidth) >= 1 else { return }
        lastWidth = bounds.width
        onResize?()
    }
}
