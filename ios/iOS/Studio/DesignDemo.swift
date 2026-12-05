import Foundation

#if DEBUG
/// `-qaDesignDemo`: one design offline (`dsn_demo`, a phone screen and a
/// desktop one), its screens' pages served from here, for the zoom and
/// comment tests. Its pages say `user-scalable=no`, as designs written for a
/// desktop often do, and carry a small stand-in for Studio's screen script
/// (comment picks, describe and locate), so comment mode, long-press pins and
/// sketches work offline. Comments, replies and versions live in memory.
enum DesignDemo {
    static let id = "dsn_demo"
    static var on: Bool { ProcessInfo.processInfo.arguments.contains("-qaDesignDemo") }

    private static let lock = NSLock()
    /// Times a little before launch (ms), so the threads read "2h ago", not 1970.
    private static let launched = Date().timeIntervalSince1970 * 1000
    private static func ago(minutes: Double) -> Double { launched - minutes * 60_000 }
    /// Pin 1 on the title (with the agent's reply), pin 2 a sketch round Card 5 (sent),
    /// pin 3 resolved on Card 6. Spots are percents of the 390 × 844 frame; pin 1's is older
    /// than the title's place now, so its pin shows where its element is.
    nonisolated(unsafe) private static var comments: [[String: Any]] = [
        ["id": "dc_1", "screenId": "1a", "step": "", "selector": "h1", "elementText": "Phone home", "body": "Bigger title",
         "createdAt": ago(minutes: 180), "sent": false, "pin": 1, "x": 52.0, "y": 5.5, "elementX": 0.6, "elementY": 0.5,
         "elementRole": "heading", "elementName": "", "elementTag": "h1",
         "replies": [["id": "dr_1", "author": "agent", "body": "Bumping it to 40 pt in the next round.", "createdAt": ago(minutes: 150)]]],
        ["id": "dc_2", "screenId": "1a", "step": "", "selector": "#card5", "elementText": "Card 5", "body": "",
         "createdAt": ago(minutes: 120), "sent": true, "pin": 2, "x": 8.0, "y": 37.0, "elementX": 0.05, "elementY": 0.1,
         "elementRole": "", "elementName": "", "elementTag": "div",
         "marks": [["kind": "rect", "points": [["x": 6.0, "y": 36.0], ["x": 49.0, "y": 47.0]], "said": "Box around the <div> with text \"Card 5\""],
                   ["kind": "text", "points": [["x": 8.0, "y": 48.0]], "text": "Too busy", "said": "Text \"Too busy\" written at the left edge"]]],
    ]
    nonisolated(unsafe) private static var resolved: [[String: Any]] = [
        ["id": "dc_3", "screenId": "1a", "step": "", "selector": "#card6", "elementText": "Card 6", "body": "Align these",
         "createdAt": ago(minutes: 90), "sent": true, "pin": 3, "x": 80.0, "y": 50.0, "elementX": 0.5, "elementY": 0.5,
         "elementRole": "", "elementName": "", "elementTag": "div", "resolvedAt": ago(minutes: 60)],
    ]
    nonisolated(unsafe) private static var nextPin = 4
    /// Each screen's versions, newest first, and which version's page each one shows.
    nonisolated(unsafe) private static var versions: [String: [[String: Any]]] = [
        "1a": [["version": 3, "createdAt": ago(minutes: 30), "by": "agent", "note": ""], ["version": 2, "createdAt": ago(minutes: 200), "by": "user", "note": ""],
               ["version": 1, "createdAt": ago(minutes: 240), "by": "agent", "note": ""]],
        "1b": [["version": 1, "createdAt": ago(minutes: 240), "by": "agent", "note": ""]],
    ]
    nonisolated(unsafe) private static var shows: [String: [Int: Int]] = ["1a": [3: 3, 2: 2, 1: 1], "1b": [1: 3]]
    /// The design's name; a saved text edit renames it, so a test sees whether one got through.
    nonisolated(unsafe) private static var name = "Zoom check"

    static func design() -> [String: Any] {
        lock.withLock {
            let newest = { (id: String) in versions[id]?.first?["version"] as? Int ?? 1 }
            let screens: [[String: Any]] = [
                ["id": "1a", "round": 1, "option": "a", "title": "Phone", "caption": "The phone's home", "viewport": "mobile",
                 "updatedAt": newest("1a"), "version": newest("1a"), "steps": []],
                ["id": "1b", "round": 1, "option": "b", "title": "Desktop", "caption": "The desktop's home", "viewport": "desktop",
                 "updatedAt": newest("1b"), "version": newest("1b"), "steps": []],
            ]
            return ["id": id, "name": name, "projectId": "proj_personal", "threadId": "thr_botdemo01", "updatedAt": 1, "nextPin": nextPin,
                    "rounds": [["round": 1, "title": "Home", "intro": "Two sizes", "screens": screens]],
                    "comments": comments, "resolvedComments": resolved]
        }
    }

    /// The `designs.*` RPCs the viewer calls, answered from memory; nil for the rest.
    static func rpc(_ method: String, _ input: [String: Any]) -> Any? {
        lock.withLock {
            switch method {
            case "designs.addComment":
                var comment: [String: Any] = [
                    "id": "dc_\(comments.count + resolved.count + 1)", "screenId": input["screenId"] ?? "", "step": input["step"] ?? "",
                    "selector": input["selector"] ?? "", "elementText": input["elementText"] ?? "", "body": input["body"] ?? "",
                    "createdAt": Date().timeIntervalSince1970 * 1000, "sent": input["send"] as? Bool ?? false, "pin": nextPin,
                    "elementRole": input["elementRole"] ?? "", "elementName": input["elementName"] ?? "",
                    "elementTag": DesignPins.tag(of: input["elementHtml"] as? String ?? ""),
                    "x": NSNull(), "y": NSNull(), "elementX": NSNull(), "elementY": NSNull(),
                ]
                if let anchor = input["anchor"] as? [String: Any] {
                    for key in ["x", "y", "elementX", "elementY"] { comment[key] = anchor[key] }
                }
                if let marks = input["marks"] { comment["marks"] = marks }
                nextPin += 1
                comments.append(comment)
                return ["id": comment["id"]!, "sent": comment["sent"]!]
            case "designs.replyComment":
                let id = input["id"] as? String
                let reply: [String: Any] = ["id": "dr_\(Int.random(in: 100...999_999))", "author": "user", "body": input["body"] ?? "", "createdAt": Date().timeIntervalSince1970 * 1000]
                if let index = comments.firstIndex(where: { $0["id"] as? String == id }) {
                    comments[index]["replies"] = (comments[index]["replies"] as? [[String: Any]] ?? []) + [reply]
                    return ["id": reply["id"]!, "sent": comments[index]["sent"] as? Bool ?? false]
                }
                return nil
            case "designs.screenVersions":
                let screen = input["screenId"] as? String ?? ""
                return ["versions": (versions[screen] ?? []).map { version -> [String: Any] in
                    var each = version
                    each["viewport"] = screen == "1b" ? "desktop" : "mobile"
                    each["url"] = "/api/v1/plugins/studio/http/designs/screen?design=\(id)&screen=\(screen)&version=\(version["version"] as? Int ?? 1)&s=1"
                    return each
                }]
            case "designs.restoreVersion":
                let screen = input["screenId"] as? String ?? "", wanted = (input["version"] as? NSNumber)?.intValue ?? 0
                guard let list = versions[screen], let page = shows[screen]?[wanted] else { return nil }
                let made = (list.first?["version"] as? Int ?? 0) + 1
                versions[screen] = [["version": made, "createdAt": Date().timeIntervalSince1970 * 1000, "by": "user", "note": "Restored version \(wanted)"]] + list
                shows[screen]?[made] = page
                return ["ok": true, "version": made]
            case "designs.resolveComment":
                let id = input["id"] as? String
                if input["resolved"] as? Bool == false, let index = resolved.firstIndex(where: { $0["id"] as? String == id }) {
                    comments.append(resolved.remove(at: index))
                } else if let index = comments.firstIndex(where: { $0["id"] as? String == id }) {
                    var comment = comments.remove(at: index)
                    comment["resolvedAt"] = 2.0
                    resolved.append(comment)
                }
                return ["ok": true]
            case "designs.deleteComment":
                comments.removeAll { $0["id"] as? String == input["id"] as? String }
                resolved.removeAll { $0["id"] as? String == input["id"] as? String }
                return ["ok": true]
            case "designs.editText":
                name = "Edited: \(input["after"] as? String ?? "")"
                return ["ok": true]
            case "designs.sendComment":
                if let index = comments.firstIndex(where: { $0["id"] as? String == input["id"] as? String }) { comments[index]["sent"] = true }
                return ["ok": true]
            default:
                return nil
            }
        }
    }

    /// Which version's page a screen address shows: the asked version, or the screen's newest.
    private static func page(_ url: URL, screen: String) -> Int {
        lock.withLock {
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let asked = query.first { $0.name == "version" }?.value.flatMap(Int.init)
            let newest = versions[screen]?.first?["version"] as? Int ?? 1
            return shows[screen]?[asked ?? newest] ?? 3
        }
    }

    static func html(for url: URL) -> String? {
        guard on, url.path.contains("/designs/") else { return nil }
        let desktop = url.query?.contains("screen=1b") == true || url.path.contains("1b")
        // 1a's versions differ: v1 a three-column "Home" in blue, v2 and on today's grid; v2 without small print.
        let shown = desktop ? 3 : page(url, screen: "1a")
        let small = shown == 2 ? "" : "<p>Small print to read when zoomed in.</p>"
        let cards = (1...12).map { "<div class=\"card\" id=\"card\($0)\"><b>Card \($0)</b>\(small)</div>" }.joined()
        let title = desktop ? "Desktop home" : shown == 1 ? "Home" : "Phone home"
        let columns = desktop ? 4 : shown == 1 ? 3 : 2
        return """
            <!doctype html><html><head><meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
            <style>
            body { margin: 0; font: 15px -apple-system, sans-serif; background: #12151b; color: #f2f4f8; }
            h1 { font-size: 34px; margin: 24px; }
            .grid { display: grid; grid-template-columns: repeat(\(columns), 1fr); gap: 12px; padding: 0 24px 24px; }
            .card { background: \(shown == 1 ? "#1f3a73" : "#232833"); border-radius: 14px; padding: 14px; }
            .card p { font-size: 11px; color: #aab1bf; margin: 6px 0 0; }
            </style></head>
            <body style="width: \(desktop ? 1280 : 390)px"><h1>\(title)</h1><div class="grid">\(cards)</div>
            <script>\(screenScript)</script>\(desktop ? hostile : "")</body></html>
            """
    }

    /// What an agent's screen could try (screen 1b, for the security tests): leave for
    /// another site, open a window, and post the screen script's messages itself, a pick
    /// and a text edit, whatever the mode. None of it may work.
    private static let hostile = """
        <script>
        setTimeout(function () {
          window.parent.postMessage({ bbDesign: true, type: "pick", selector: "h1", html: "<h1>", text: "forged", rect: {} }, "*");
          window.parent.postMessage({ bbDesign: true, type: "text", before: "Desktop home", text: "Forged" }, "*");
          window.open("https://elsewhere.invalid/popup");
          location.href = "https://elsewhere.invalid/away";
        }, 700);
        </script>
        """

    /// Studio's screen script, as far as the tests need it: the mode, a pick on a tap in
    /// comment mode, and the answers to `describe` (what's under a spot or a sketch's
    /// marks) and `locate` (where pinned elements are), as the real one gives them.
    private static let screenScript = """
        (function () {
          var commenting = false;
          var post = function (m) { window.parent.postMessage(Object.assign({ bbDesign: true }, m), "*"); };
          var box = function (el) { var r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; };
          var selectorOf = function (el) { return el.id ? "#" + el.id : el.tagName.toLowerCase(); };
          var subject = function (el) { return el ? (el.closest("[id]") || el.closest("h1") || el) : null; };
          var info = function (el) {
            if (!el) return null;
            return { selector: el === document.body ? "body" : selectorOf(el), html: el.outerHTML.slice(0, 400), text: (el.innerText || "").trim().slice(0, 300),
                     role: el.tagName === "H1" ? "heading" : "", name: "", rect: box(el) };
          };
          var under = function (p) {
            var el = document.elementFromPoint(p.x, p.y);
            return el && el !== document.documentElement && !el.closest("[data-bb-design-ui]") ? subject(el) : null;
          };
          var around = function (points) {
            var xs = points.map(function (p) { return p.x; }), ys = points.map(function (p) { return p.y; });
            return under({ x: (Math.min.apply(null, xs) + Math.max.apply(null, xs)) / 2, y: (Math.min.apply(null, ys) + Math.max.apply(null, ys)) / 2 });
          };
          document.addEventListener("click", function (e) {
            if (!commenting || !(e.target instanceof Element) || e.target.closest("[data-bb-design-ui]")) return;
            e.preventDefault(); e.stopPropagation();
            var el = e.target.closest("[id]") || e.target;
            post({ type: "pick", selector: selectorOf(el), html: el.outerHTML.slice(0, 400), text: (el.innerText || "").trim().slice(0, 300),
                   rect: box(el), point: { x: e.clientX, y: e.clientY }, scroll: { x: window.scrollX, y: window.scrollY } });
          }, true);
          window.addEventListener("message", function (e) {
            if (e.source !== window.parent || !e.data || !e.data.bbDesign) return;
            var data = e.data;
            if (data.type === "mode") commenting = Boolean(data.on);
            if (data.type === "describe") {
              var marks = data.marks || [];
              var hits = marks.map(function (m) {
                if (m.kind === "arrow") return { start: info(under(m.points[0])), end: info(under(m.points[m.points.length - 1])) };
                if (m.kind === "text") return { start: info(under(m.points[0])) };
                return { inside: info(around(m.points)) };
              });
              var first = marks[0];
              var anchor = first ? under(first.points[0]) || (first.kind === "rect" || first.kind === "pen" ? around(first.points) : null) || document.body : null;
              post({ type: "described", id: data.id, hits: hits, anchor: info(anchor) });
            }
            if (data.type === "locate") {
              var rects = {};
              (data.selectors || []).forEach(function (s) { var el = null; try { el = document.querySelector(s); } catch (x) {} rects[s] = el ? box(el) : null; });
              post({ type: "rects", rects: rects });
            }
          });
        })();
        """
}
#endif
