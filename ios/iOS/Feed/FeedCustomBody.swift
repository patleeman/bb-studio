import SwiftUI
import WebKit

/// A publisher's own card (2f; the contract's `custom`): its HTML in a
/// sandboxed web view inside the same frame, never run. JavaScript is off,
/// the store is non-persistent, a content security policy of
/// `default-src 'none'` (data: images only) keeps it off the network, and
/// it can't navigate or open windows. It can't edit or act; the frame's
/// buttons do. It takes its content's height, capped. If it fails to load,
/// the card shows the item's title and summary instead.
struct FeedCustomBody: View {
    let context: FeedContext
    let card: FeedCustomCard
    @State private var failed = false
    @State private var height: CGFloat = 60

    var body: some View {
        if failed {
            FeedFallbackBody(item: context.item)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                FeedSandboxedCard(html: card.html, height: $height, onFailure: { failed = true })
                    .frame(height: min(height, FeedCustomCard.maxHeight))
                    .clipShape(.rect(cornerRadius: 10))
                    .accessibilityIdentifier("feedCustomCard")
                Text("Custom card from \(context.item.publisher?.title ?? "a plugin")")
                    .font(.caption2).foregroundStyle(.tertiary)
            }
        }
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

/// The sandbox itself.
struct FeedSandboxedCard: UIViewRepresentable {
    let html: String
    @Binding var height: CGFloat
    let onFailure: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = UntrustedWeb.configuration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.allowsInlineMediaPlayback = false
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.bounces = false
        context.coordinator.watch(view.scrollView)
        view.loadHTMLString(FeedSandbox.document(html), baseURL: nil)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: FeedSandboxedCard
        private var observation: NSKeyValueObservation?

        init(parent: FeedSandboxedCard) { self.parent = parent }

        /// The content's height, for the frame (capped by the card).
        func watch(_ scrollView: UIScrollView) {
            observation = scrollView.observe(\.contentSize, options: [.new]) { [weak self] _, change in
                guard let height = change.newValue?.height, height > 0 else { return }
                DispatchQueue.main.async {
                    guard let self, abs(self.parent.height - height) > 0.5 else { return }
                    self.parent.height = max(height, CGFloat(FeedCustomCard.minHeight))
                }
            }
        }

        /// Its own document (about:) and nothing else: no links, no forms, no reloads elsewhere.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            FeedSandbox.allows(action.request.url) ? .allow : .cancel
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { parent.onFailure() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { parent.onFailure() }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { parent.onFailure() }
    }
}

/// The sandbox's rules, apart from the view so they can be tested.
enum FeedSandbox {
    /// No script source at all: the card is drawn, never run (and JavaScript is off besides).
    static let policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; form-action 'none'; base-uri 'none'"

    /// The card's HTML behind the policy (first in the head, so it governs everything after it).
    static func document(_ html: String) -> String {
        """
        <!doctype html><html><head><meta charset="utf-8">\
        <meta http-equiv="Content-Security-Policy" content="\(policy)">\
        <meta http-equiv="x-dns-prefetch-control" content="off">\
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">\
        <style>:root{color-scheme:light dark}body{margin:0;padding:2px 0;font:15px/1.4 -apple-system,system-ui;background:transparent}</style>\
        </head><body>\(html)</body></html>
        """
    }

    static func allows(_ url: URL?) -> Bool {
        url?.scheme?.lowercased() == "about"
    }
}
