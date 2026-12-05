import UIKit
import WebKit

/// What a screen says is under a sketch's marks, and the element the comment pins to.
struct DesignDescribed: Equatable {
    var hits: [DesignMarkHits]
    var anchor: DesignElement?
}

/// Asks a design screen what is where, as the desktop canvas asks its frames:
/// the screen loaded once, unseen, at its own width and its whole page's height
/// (as its still is drawn), and Studio's screen script answers over
/// `postMessage`: `describe` names the element under a point or a sketch's
/// marks, `locate` finds pinned elements. Points and boxes are page pixels.
/// Loaded only when asked (a long press, a sketch's Done, a pin with no spot);
/// the page stays held to its own address while it lives.
@MainActor
final class DesignScreenProbe {
    private var page: WKWebView?
    private var guardian: UntrustedWebGuard?
    private var loadedURL: URL?
    private var loading: Task<Bool, Never>?

    isolated deinit { page?.removeFromSuperview() }

    /// Loads `url` (once per address) and lays it out at the still's size; false when it didn't load.
    func prepare(_ url: URL, size: CGSize) async -> Bool {
        if loadedURL == url, let loading { return await loading.value }
        close()
        loadedURL = url
        let task = Task<Bool, Never> { [weak self] in
            guard let host = DesignThumbnails.host() else { return false }
            let configuration = UntrustedWeb.configuration()
            let page = WKWebView(frame: CGRect(origin: .zero, size: size), configuration: configuration)
            page.isUserInteractionEnabled = false
            page.accessibilityElementsHidden = true
            page.scrollView.contentInsetAdjustmentBehavior = .never
            host.insertSubview(page, at: 0)
            self?.page = page
            guard await UntrustedPageLoad.run(page, url: url), !Task.isCancelled, self != nil else { return false }
            // Held to its own page from here on: it stays loaded, unseen.
            let guardian = UntrustedWebGuard(allowed: url)
            page.navigationDelegate = guardian
            page.uiDelegate = guardian
            self?.guardian = guardian
            let script = """
                if (document.fonts) { await document.fonts.ready; }
                return Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
                """
            let measured = (try? await page.callAsyncJavaScript(script, contentWorld: .defaultClient)) as? Double
            page.frame.size.height = min(8000, max(size.height, CGFloat(measured ?? Double(size.height))))
            try? await Task.sleep(for: .milliseconds(50))
            return !Task.isCancelled
        }
        loading = task
        let loaded = await task.value
        // A page that didn't load isn't kept: the next ask (another long press) loads it again.
        if !loaded, loading == task { close() }
        return loaded
    }

    /// The address loaded or loading; nil once closed or after a failed load.
    var loadingURL: URL? { loadedURL }

    func close() {
        loading?.cancel()
        loading = nil
        page?.stopLoading()
        page?.removeFromSuperview()
        page = nil
        guardian = nil
        loadedURL = nil
    }

    /// The element under each mark, and the one the comment pins to (the page's body when
    /// there's none); nil when the screen didn't answer (an old script, a busy page).
    func describe(_ marks: [DesignMark], frame: CGSize) async -> DesignDescribed? {
        guard let page, !marks.isEmpty else { return nil }
        let request: [String: Any] = [
            "type": "describe",
            "marks": marks.map { mark in
                ["kind": mark.kind.rawValue,
                 "points": mark.points.map { point -> [String: Double] in
                     let pixels = DesignPins.pagePixels(point, frame: frame)
                     return ["x": Double(pixels.x), "y": Double(pixels.y)]
                 }] as [String: Any]
            },
        ]
        guard let answer = await ask(page, request, answer: "described") else { return nil }
        let hits = (answer["hits"] as? [Any] ?? []).map { item -> DesignMarkHits in
            let hit = item as? [String: Any] ?? [:]
            return DesignMarkHits(start: Self.element(hit["start"]), end: Self.element(hit["end"]), inside: Self.element(hit["inside"]))
        }
        return DesignDescribed(hits: hits, anchor: Self.element(answer["anchor"]))
    }

    /// The element under a point on the page; nil when there's none or the screen didn't answer.
    func element(at point: CGPoint, frame: CGSize) async -> DesignElement? {
        let mark = DesignMark(kind: .text, points: [DesignPins.pagePercent(point, frame: frame)])
        return await describe([mark], frame: frame)?.anchor
    }

    /// Where each selector's element is on the page now; nil for one that finds nothing.
    func locate(_ asked: [String]) async -> [String: CGRect?] {
        let selectors = Array(Set(asked)).sorted()
        guard let page, !selectors.isEmpty else { return [:] }
        guard let answer = await ask(page, ["type": "locate", "selectors": selectors], answer: "rects"),
              let rects = answer["rects"] as? [String: Any], Self.answers(rects, selectors) else { return [:] }
        var found: [String: CGRect?] = [:]
        for selector in selectors { found[selector] = Self.rect(rects[selector]) }
        return found
    }

    /// Posts a request to the screen script from the app's own script world and waits for its answer.
    private func ask(_ page: WKWebView, _ request: [String: Any], answer: String) async -> [String: Any]? {
        let script = """
            return await new Promise(function (resolve) {
              var id = "probe" + Math.random().toString(36).slice(2);
              var done = function (value) { window.removeEventListener("message", on); clearTimeout(timer); resolve(value); };
              var asked = (request.selectors || []).slice().sort().join("\\n");
              var on = function (event) {
                var data = event.data;
                if (event.source !== window || !data || !data.bbDesign || data.type !== answer) return;
                if (answer === "described" && data.id !== id) return;
                // The script also posts rects as the page scrolls or resizes, for what it was asked before:
                // only an answer for exactly these selectors counts.
                if (answer === "rects" && Object.keys(data.rects || {}).sort().join("\\n") !== asked) return;
                done(JSON.stringify(data));
              };
              var timer = setTimeout(function () { done(null); }, 2500);
              window.addEventListener("message", on);
              window.postMessage(Object.assign({}, request, { bbDesign: true, id: id }), "*");
            });
            """
        guard let text = (try? await page.callAsyncJavaScript(script, arguments: ["request": request, "answer": answer], contentWorld: .defaultClient)) as? String,
              let data = text.data(using: .utf8), data.count < 2_000_000,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return json
    }

    /// Whether a `rects` answer is for exactly the selectors asked (the script also posts
    /// rects as the page scrolls, for whatever it was asked last).
    nonisolated static func answers(_ rects: [String: Any], _ selectors: [String]) -> Bool { Set(rects.keys) == Set(selectors) }

    /// The page is untrusted: every field is read as what it should be, and cut to size.
    static func element(_ value: Any?) -> DesignElement? {
        guard let object = value as? [String: Any] else { return nil }
        let string = { (key: String, max: Int) in (object[key] as? String ?? "").utf16Prefix(max) }
        return DesignElement(selector: string("selector", 2000), html: string("html", 5000), text: string("text", 400),
                             role: string("role", 40), name: string("name", 200), rect: rect(object["rect"]))
    }

    static func rect(_ value: Any?) -> CGRect? {
        guard let box = value as? [String: Any], let x = box["x"] as? Double, let y = box["y"] as? Double,
              let width = box["width"] as? Double, let height = box["height"] as? Double,
              [x, y, width, height].allSatisfy(\.isFinite) else { return nil }
        return CGRect(x: x, y: y, width: width, height: height)
    }
}
