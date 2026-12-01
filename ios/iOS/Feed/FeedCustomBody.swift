import SwiftUI
import WebKit

/// A publisher's custom card (2f): its HTML in a sandboxed web view, inside
/// the same frame. It has a non-persistent store, no network (a content
/// security policy of `default-src 'none'`, no navigation, no windows, no
/// WebRTC) and one way out: `feed.edit({ key: value })`, which saves edits.
/// It can't act; the frame's buttons do. If it fails to load, the card
/// shows the item's title and summary instead.
struct FeedCustomBody: View {
    let context: FeedContext
    let card: FeedCustomCard
    @State private var failed = false

    var body: some View {
        if failed {
            FeedFallbackBody(item: context.item)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                FeedSandboxedCard(card: card, onEdits: save, onFailure: { failed = true })
                    .frame(height: card.height)
                    .clipShape(.rect(cornerRadius: 10))
                    .accessibilityIdentifier("feedCustomCard")
                Text("Custom card from \(context.item.publisher?.title ?? "a plugin"), sandboxed")
                    .font(.caption2).foregroundStyle(.tertiary)
            }
        }
    }

    private func save(_ edits: [String: JSONValue]) {
        for (key, value) in edits { context.store.setEdit(context.item, key, value) }
    }
}

/// The sandbox itself.
struct FeedSandboxedCard: UIViewRepresentable {
    let card: FeedCustomCard
    let onEdits: ([String: JSONValue]) -> Void
    let onFailure: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = UntrustedWeb.configuration()
        let scripts = WKUserContentController()
        scripts.addUserScript(WKUserScript(source: FeedSandbox.prelude(data: card.data), injectionTime: .atDocumentStart, forMainFrameOnly: false))
        scripts.add(WeakMessageHandler(context.coordinator), name: FeedSandbox.handler)
        configuration.userContentController = scripts
        configuration.allowsInlineMediaPlayback = false
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.isScrollEnabled = true
        view.scrollView.bounces = false
        view.loadHTMLString(FeedSandbox.document(card.html), baseURL: nil)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: FeedSandbox.handler)
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var parent: FeedSandboxedCard

        init(parent: FeedSandboxedCard) { self.parent = parent }

        /// Its own document (about:blank) and nothing else: no links, no forms, no reloads elsewhere.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            FeedSandbox.allows(action.request.url) ? .allow : .cancel
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { parent.onFailure() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { parent.onFailure() }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { parent.onFailure() }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let edits = FeedSandbox.edits(from: message.body) else { return }
            parent.onEdits(edits)
        }
    }
}

/// The sandbox's rules, apart from the view so they can be tested.
enum FeedSandbox {
    static let handler = "feed"
    /// Edits bigger than this (as JSON) are dropped.
    static let maxEditBytes = 20_000

    static let policy = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'"

    /// The card's HTML behind the policy (first in the head, so it governs everything after it).
    static func document(_ html: String) -> String {
        """
        <!doctype html><html><head>\
        <meta http-equiv="Content-Security-Policy" content="\(policy)">\
        <meta http-equiv="x-dns-prefetch-control" content="off">\
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">\
        <style>:root{color-scheme:light dark}body{margin:0;font:15px -apple-system,system-ui;background:transparent}</style>\
        </head><body>\(html)</body></html>
        """
    }

    /// Runs before the card: its data, `feed.edit`, and no WebRTC (which a policy doesn't cover).
    static func prelude(data: StudioJSONValue?) -> String {
        let json = data.flatMap { try? JSONEncoder().encode($0) }.map { String(decoding: $0, as: UTF8.self) } ?? "null"
        return """
        (() => {
          for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel"]) { try { delete window[name]; window[name] = undefined; } catch (_) {} }
          const post = (edits) => window.webkit.messageHandlers.\(handler).postMessage({ edits });
          const data = \(json);
          Object.defineProperty(window, "feed", { value: Object.freeze({ data, edit: post }), writable: false });
          // As the desktop's frame does: a "feed-data" event once the card is up.
          addEventListener("DOMContentLoaded", () => dispatchEvent(new CustomEvent("feed-data", { detail: data })));
        })();
        """
    }

    static func allows(_ url: URL?) -> Bool {
        url?.scheme?.lowercased() == "about"
    }

    /// `{ edits: { key: value } }` from the card, as JSON; nil for anything else or anything too big.
    static func edits(from body: Any) -> [String: JSONValue]? {
        guard let object = body as? [String: Any], let edits = object["edits"] as? [String: Any], !edits.isEmpty,
              JSONSerialization.isValidJSONObject(edits),
              let data = try? JSONSerialization.data(withJSONObject: edits), data.count <= maxEditBytes,
              let decoded = try? JSONDecoder().decode([String: JSONValue].self, from: data)
        else { return nil }
        return decoded
    }
}

/// Holds the coordinator weakly: the content controller retains its handlers.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) { self.target = target }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
