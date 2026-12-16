import SwiftUI
import WebKit

/// The fallback for everything without a native screen: BB's own web app.
/// When `sandboxed` is true (e.g. agent-written pages), uses a non-persistent data store
/// and transparent background apart from the app's BB web session.
struct WebView: UIViewRepresentable {
    let url: URL
    var sandboxed: Bool = false

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        if sandboxed { configuration.websiteDataStore = .nonPersistent() }
        configuration.allowsInlineMediaPlayback = true
        let view = WKWebView(frame: .zero, configuration: configuration)
        if sandboxed {
            view.isOpaque = false
            view.backgroundColor = .clear
        } else {
            view.allowsBackForwardNavigationGestures = true
        }
        view.load(URLRequest(url: url))
        context.coordinator.loaded = url
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        guard context.coordinator.loaded != url else { return }
        context.coordinator.loaded = url
        view.load(URLRequest(url: url))
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        var loaded: URL?
    }
}

/// A modal sheet presenting a `WebView` with a Done button.
struct WebSheet: View {
    let url: URL
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            WebView(url: url)
                .ignoresSafeArea(edges: .bottom)
                .toolbar { Button("Done") { dismiss() } }
        }
    }
}
