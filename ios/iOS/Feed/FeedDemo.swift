#if DEBUG
import Foundation
import os

/// Debug builds: `-qaFeedDemo` answers the feed's RPCs offline from
/// synthetic items, one of every kind, for the UI tests and screenshots.
/// `-qaFeedDemo empty` starts with nothing open (two snoozed). Actions
/// change the items for the launch: Snooze, Done, 👎 and Undo move them, and
/// an action leaves its item Working… (`-qaFeedDemoResolve` resolves it a
/// second later; the store hears no realtime offline, so it shows on the
/// next load). It refuses a decision's primary sent with no choice. `-qaFeedDemoGone <id>`: that item's publisher is gone, so an
/// action fails with "Publisher is gone." Home (`feed.home`) places the
/// items as the server does, roughly: today's timed ones in Now & next, later
/// ones after, the rest in the Inbox, with three Handled rows; Ask answers
/// in two beats and, on an item with a draft, adds a line to it. Other
/// requests go to whatever answered before.
enum FeedDemo {
    static var variant: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let at = arguments.firstIndex(of: "-qaFeedDemo") else { return nil }
        let next = arguments.indices.contains(at + 1) ? arguments[at + 1] : ""
        return next.hasPrefix("-") || next.isEmpty ? "full" : next
    }

    static let botId = "bot_juniper"

    /// `-qaFeedOpen <id>`: the UI tests open an item once the feed has loaded, once a launch.
    @MainActor private static var opened = false
    @MainActor static func openOnLaunch() -> String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard !opened, let at = arguments.firstIndex(of: "-qaFeedOpen"), arguments.indices.contains(at + 1) else { return nil }
        opened = true
        return arguments[at + 1]
    }

    @MainActor static func install() {
        guard let variant else { return }
        var seeded: [JSONValue] = variant == "empty" ? [] : Fixtures.today() + Fixtures.items()
        if ProcessInfo.processInfo.arguments.contains("-qaMultiBotFeed") {
            seeded.append(Fixtures.homeBotItem())
        }
        let state = State(items: seeded, snoozed: Fixtures.snoozed())
        let previous = BBClient.demoTransport
        BBClient.demoTransport = { method, path, body in
            let prefix = "/api/v1/plugins/studio/rpc/"
            if method == "POST", path.hasPrefix(prefix), let answer = state.respond(String(path.dropFirst(prefix.count)), body) {
                return answer
            }
            if let previous { return try await previous(method, path, body) }
            throw URLError(.cannotConnectToHost)
        }
    }

    final class State: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [String: JSONValue] = [:]
        private var order: [String] = []
        private var handled: [JSONValue] = Fixtures.handled()
        private var cleared: Set<String> = []
        /// Asks by id: the item and when it went.
        private var asks: [String: (itemId: String, at: Date)] = [:]

        init(items: [JSONValue], snoozed: [JSONValue]) {
            for item in items + snoozed {
                guard let id = item["id"]?.stringValue else { continue }
                self.items[id] = item
                order.append(id)
            }
        }

        func respond(_ method: String, _ body: Data?) -> (Int, Data)? {
            let input = body.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) } ?? .object([:])
            let id = input["id"]?.stringValue ?? ""
            return lock.withLock {
                switch method {
                case Studio.Method.feed_overview: return ok(overview())
                case Studio.Method.feed_home: return ok(home(botId: input["botId"]?.stringValue))
                case Studio.Method.feed_badge: return ok(["count": 0])
                case Studio.Method.feed_read:
                    update(id) { $0 = Self.set($0, "unread", false) }
                    return ok(["item": items[id] ?? .null])
                case Studio.Method.feed_handled_undo:
                    handled = handled.map { $0["id"]?.stringValue == id ? Self.set($0, "undone", true) : $0 }
                    return ok(["ok": true])
                case Studio.Method.feed_handled_clear:
                    let ids = handled.compactMap { $0["id"]?.stringValue }.filter { !cleared.contains($0) }
                    cleared.formUnion(ids)
                    return ok(["ids": .array(ids.map(JSONValue.string))])
                case Studio.Method.feed_handled_restore:
                    let ids = Set((input["ids"]?.arrayValue ?? []).compactMap(\.stringValue))
                    cleared.subtract(ids)
                    return ok(["restored": .number(Double(ids.count))])
                case Studio.Method.feed_ask_threads: return ok(askThreads(id))
                case Studio.Method.feed_ask:
                    let askId = "ask_\(asks.count + 1)"
                    asks[askId] = (id, Date())
                    let thread = input["threadId"]?.stringValue
                    let title = thread == "thr_demo_main" ? "Main" : thread == "new" ? "Pricing question" : publisher(id)
                    return ok(["threadId": .string(thread == "new" ? "thr_demo_new" : thread ?? "thr_demo_owner"), "title": .string(title),
                               "askId": .string(askId)])
                case Studio.Method.feed_ask_reply: return ok(askReply(input["askId"]?.stringValue ?? ""))
                case Studio.Method.feed_item_get: return ok(["item": items[id] ?? .null])
                case Studio.Method.feed_act:
                    if let refusal = refusal(id, input) { return refused(refusal) }
                    if id == Self.argument("-qaFeedDemoGone") {
                        update(id) { $0 = Self.set($0, "outcome", ["ok": false, "note": "Publisher is gone.", "at": .number(Self.now), "gone": true]) }
                        return ok(["item": items[id] ?? .null])
                    }
                    // As the server: a close action (Won't do, Handled) closes the item at once, with its outcome.
                    let actionId = input["actionId"]?.stringValue
                    if case .array(let list)? = items[id]?["actions"],
                       let action = list.first(where: { $0["id"]?.stringValue == actionId }), action["type"]?.stringValue == "close" {
                        update(id) { $0 = Self.set(Self.set($0, "state", .string(actionId == "wont_do" ? "wont_do" : "done")), "closedAs", action["outcome"] ?? .null) }
                        return ok(["item": items[id] ?? .null])
                    }
                    let resolve = ProcessInfo.processInfo.arguments.contains("-qaFeedDemoResolve")
                    update(id) {
                        $0 = Self.set($0, "outcome", .null)
                        $0 = Self.set($0, "working", ["actionId": input["actionId"] ?? .null, "at": .number(Self.now)])
                        if let edits = input["edits"] { $0 = Self.set($0, "edits", edits) }
                    }
                    if resolve {
                        DispatchQueue.global().asyncAfter(deadline: .now() + 1) { [self] in
                            lock.withLock { update(id) { $0 = Self.set(Self.set($0, "working", .null), "state", "done") } }
                        }
                    }
                    return ok(["item": items[id] ?? .null])
                case Studio.Method.feed_edit:
                    update(id) { item in
                        var edits: [String: JSONValue] = [:]
                        if case .object(let saved)? = item["edits"] { edits = saved }
                        if case .object(let next)? = input["edits"] { for (k, v) in next { edits[k] = v } }
                        item = Self.set(item, "edits", .object(edits))
                        // As the server: a failed note goes once the answer changes.
                        if item["outcome"]?["ok"] == .bool(false) { item = Self.set(item, "outcome", .null) }
                    }
                    return ok(["item": items[id] ?? .null])
                case Studio.Method.feed_snooze:
                    update(id) { $0 = Self.set(Self.set($0, "state", "snoozed"), "snoozeUntil", input["until"] ?? .null) }
                    return ok(["item": items[id] ?? .null])
                case Studio.Method.feed_done:
                    update(id) { $0 = Self.set($0, "state", "done") }
                    return ok(["item": items[id] ?? .null])
                case Studio.Method.feed_dismiss:
                    update(id) { $0 = Self.set($0, "state", "dismissed") }
                    return ok(["item": items[id] ?? .null])
                case Studio.Method.feed_reopen:
                    update(id) { $0 = Self.set(Self.set($0, "state", "new"), "snoozeUntil", .null) }
                    return ok(["item": items[id] ?? .null])
                case Studio.Method.feed_feedback:
                    update(id) { $0 = Self.set($0, "feedback", input["value"] ?? .null) }
                    return ok(["item": items[id] ?? .null, "probation": false])
                default:
                    return nil
                }
            }
        }

        private func overview() -> JSONValue {
            let all = order.compactMap { items[$0] }
            let open = all.filter { $0["state"]?.stringValue == "new" }
            let snoozed = all.filter { $0["state"]?.stringValue == "snoozed" }
            let done = all.filter { $0["state"]?.stringValue == "done" }.count
            return ["botId": .string(FeedDemo.botId), "items": .array(open), "held": [], "snoozed": .array(snoozed),
                    "doneToday": .number(Double(done + 7))]
        }

        /// Home as the server places it (src/feed/home.ts), simplified: when an item happens
        /// (an event's start, a task's due, a snooze's end) puts it in Now & next or after it.
        private func home(botId: String? = nil) -> JSONValue {
            let calendar = Calendar.current
            let start = calendar.startOfDay(for: Date())
            let ms = { (date: Date) in (date.timeIntervalSince1970 * 1000).rounded() }
            let end = calendar.date(byAdding: .day, value: 1, to: start) ?? start
            let tomorrowEnd = calendar.date(byAdding: .day, value: 2, to: start) ?? start
            var next: [(Double, JSONValue)] = [], later: [(Double, JSONValue)] = [], inbox: [JSONValue] = []
            for item in order.compactMap({ items[$0] }) {
                if let botId, botId != "*", item["botId"]?.stringValue != botId { continue }
                let state = item["state"]?.stringValue
                guard state == "new" || state == "snoozed" else { continue }
                let kind = item["kind"]?.stringValue ?? ""
                let snoozed = state == "snoozed"
                let at = snoozed ? item["snoozeUntil"]?.numberValue : Self.when(item, kind: kind)
                var row: [String: JSONValue] = ["item": item, "overdue": false, "snoozed": .bool(snoozed), "toAnswer": .bool(kind == "invite"),
                                                "filters": .array(Self.filters(kind).map(JSONValue.string))]
                guard let at else { inbox.append(.object(row)); continue }
                row["at"] = .number(at)
                if let finish = item["payload"]?["end"]?.numberValue { row["end"] = .number(finish) }
                if at < ms(end) {
                    row["overdue"] = .bool(kind == "task" && at < State.now)
                    next.append((at, .object(row)))
                } else {
                    later.append((at, .object(row)))
                }
            }
            let isOverdue = { (row: JSONValue) in row["overdue"] == .bool(true) }
            let sortedNext = next.sorted { isOverdue($0.1) != isOverdue($1.1) ? isOverdue($0.1) : $0.0 < $1.0 }.map(\.1)
            // By priority, then as listed (newest first).
            let high = { (row: JSONValue) in row["item"]?["priority"]?.stringValue == "high" }
            let sortedInbox = inbox.enumerated().sorted { lhs, rhs in
                high(lhs.element) != high(rhs.element) ? high(lhs.element) : lhs.offset < rhs.offset
            }.map(\.element)
            let rows = sortedNext + sortedInbox
            let count = { (filter: String) in rows.filter { ($0["filters"]?.arrayValue ?? []).contains(.string(filter)) }.count }
            let tomorrow = later.filter { $0.0 < ms(tomorrowEnd) }.count
            var filters: [JSONValue] = [
                ["id": "email", "name": "Email", "icon": "Mail", "count": .number(Double(count("email")))],
                ["id": "calendar", "name": "Calendar", "icon": "Calendar", "count": .number(Double(count("calendar")))],
            ]
            if count("home_ops") > 0 {
                filters.append(["id": "home_ops", "name": "Home ops", "icon": "House", "count": .number(Double(count("home_ops")))])
            }
            return [
                "botId": .string(botId ?? FeedDemo.botId), "now": .number(State.now),
                "day": ["start": .number(ms(start)), "end": .number(ms(end)), "tomorrowEnd": .number(ms(tomorrowEnd)),
                        "timeZone": .string(TimeZone.current.identifier)],
                "next": .array(sortedNext), "later": .array(later.sorted { $0.0 < $1.0 }.map(\.1)), "tomorrow": .number(Double(tomorrow)),
                "inbox": .array(sortedInbox), "held": [],
                "handled": .array(handled.filter { !cleared.contains($0["id"]?.stringValue ?? "") }),
                "filters": .array(filters),
            ]
        }

        private static func when(_ item: JSONValue, kind: String) -> Double? {
            switch kind {
            case "event", "invite": item["payload"]?["start"]?.numberValue
            case "task": item["payload"]?["due"]?.numberValue
            default: nil
            }
        }

        private static func filters(_ kind: String) -> [String] {
            switch kind {
            case "email": ["email"]
            case "event", "invite": ["calendar"]
            case "home_ops": ["home_ops"]
            default: []
            }
        }

        private func publisher(_ id: String) -> String { items[id]?["publisher"]?["title"]?.stringValue ?? "Main" }

        private func askThreads(_ id: String) -> JSONValue {
            let owner = publisher(id)
            return [
                "target": ["threadId": "thr_demo_owner", "title": .string(owner), "via": "owner"],
                "threads": [
                    ["threadId": "thr_demo_owner", "title": .string(owner), "role": "owner"],
                    ["threadId": "thr_demo_main", "title": "Main", "role": "main"],
                ],
            ]
        }

        /// Half the answer after a second, all of it after two; then, on an item with a draft, the draft gains a line.
        private func askReply(_ askId: String) -> JSONValue {
            guard let ask = asks[askId] else { return ["text": "", "done": true] }
            let elapsed = Date().timeIntervalSince(ask.at)
            let full = "Yes, up to 15% off year two. I added a line to the draft."
            if elapsed < 1 { return ["text": "", "done": false] }
            if elapsed < 2 { return ["text": .string(String(full.prefix(28))), "done": false] }
            if let body = items[ask.itemId]?["payload"]?["draft"]?["body"]?.stringValue, !body.hasSuffix(Self.addedLine) {
                update(ask.itemId) { item in
                    guard case .object(var payload)? = item["payload"] else { return }
                    payload["draft"] = ["body": .string(body + Self.addedLine)]
                    item = Self.set(item, "payload", .object(payload))
                }
            }
            return ["text": .string(full), "done": true]
        }

        static let addedLine = " If you renew for two years, we can take 15% off year two."

        private func update(_ id: String, _ change: (inout JSONValue) -> Void) {
            guard var item = items[id] else { return }
            change(&item)
            item = Self.set(item, "updatedAt", .number(Self.now))
            items[id] = item
        }

        static var now: Double { (Date().timeIntervalSince1970 * 1000).rounded() }

        static func set(_ item: JSONValue, _ key: String, _ value: JSONValue) -> JSONValue {
            guard case .object(var fields) = item else { return item }
            fields[key] = value
            return .object(fields)
        }

        /// The server's check (`primaryBlocked`): a decision's primary needs a choice.
        /// Stricter than the server, it doesn't fill in the recommended option,
        /// so the UI tests see whether the phone sent what it shows chosen.
        private func refusal(_ id: String, _ input: JSONValue) -> String? {
            guard let item = items[id], let decoded = Studio.FeedItem.decode(Studio.FeedItem.self, from: .from(item)),
                  input["actionId"]?.stringValue == decoded.cardActions.first?.id else { return nil }
            var edits = (decoded.edits ?? [:]).mapValues(\.json)
            if case .object(let sent)? = input["edits"] { for (key, value) in sent { edits[key] = value } }
            return decoded.primaryBlocked(edits)
        }

        static func argument(_ flag: String) -> String? {
            let arguments = ProcessInfo.processInfo.arguments
            guard let at = arguments.firstIndex(of: flag), arguments.indices.contains(at + 1) else { return nil }
            return arguments[at + 1]
        }

        private func refused(_ message: String) -> (Int, Data) {
            let data = (try? JSONEncoder().encode(["ok": false, "error": ["message": .string(message)]] as JSONValue)) ?? Data()
            return (400, data)
        }

        private func ok(_ result: JSONValue) -> (Int, Data) {
            let data = (try? JSONEncoder().encode(["ok": true, "result": result] as JSONValue)) ?? Data()
            return (200, data)
        }
    }
}

extension FeedDemo {
    /// The synthetic items: made-up people and companies, one of every kind.
    enum Fixtures {
        static let minute = 60_000.0
        static let hour = 3_600_000.0

        static func at(_ offset: Double) -> JSONValue { .number(State.now + offset) }

        /// Today at `hour`:`minute`, as ms.
        static func today(_ hourOfDay: Int, _ minute: Int = 0, days: Int = 0) -> JSONValue {
            let calendar = Calendar.current
            let day = calendar.date(byAdding: .day, value: days, to: calendar.startOfDay(for: Date())) ?? Date()
            let date = calendar.date(bySettingHour: hourOfDay, minute: minute, second: 0, of: day) ?? day
            return .number((date.timeIntervalSince1970 * 1000).rounded())
        }

        /// A long text card shaped like a daily brief: headings, lists of bold titles with links, paragraphs.
        static let changelog = """
            The **December changelog** is drafted and checked. Publishing puts it on the site.

            ## Sync

            Two fixes for people with big vaults. Both are on by default.

            - **Offline edits survive a conflict** A note edited on two devices keeps both versions and asks which to keep. [PR](https://example.com/pr/219)
            - **Faster first sync** Large vaults finish in about half the time: attachments download after the notes. [PR](https://example.com/pr/482)

            ## Editor

            - **Tables you can sort** Tap a header to sort; tap again to reverse. [PR](https://example.com/pr/471)
            - **Code blocks keep their indent** Pasting from a terminal no longer flattens leading spaces. [PR](https://example.com/pr/455)
            - **`Cmd-K` links the selection** The link box opens with the selected text filled in. [PR](https://example.com/pr/460)

            ## Mobile

            1. **Share sheet saves to any folder** Pick the folder before you save.
            2. **Widgets show today's notes** Long-press the Home Screen to add one.

            That's 31 merged PRs; the small fixes are listed on the full page.
            """

        /// A status update's HTML body, as the server cleaned it (plugins/packages/bb-studio/src/feed/test/update.ts).
        static let statusUpdateHTML = #"""
            <h2>Where it stands</h2>
            <p>The release candidate built and staged overnight. <span class="badge green">On track</span> <span class="badge amber">1 risk</span></p>
            <div class="stats">
              <div class="stat"><span class="label">Tests passing</span><span class="value green">1,284</span></div>
              <div class="stat"><span class="label">Failing</span><span class="value red">2</span></div>
              <div class="stat"><span class="label">Open PRs</span><span class="value">7</span></div>
              <div class="stat"><span class="label">p95 latency</span><span class="value">212 ms</span></div>
            </div>
            <figure><img src="https://example.com/atlas/latency.png" alt="p95 latency over the week" loading="lazy" decoding="async" referrerpolicy="no-referrer"><figcaption>p95 latency, last 7 days.</figcaption></figure>
            <div class="callout warn"><p><strong>Risk:</strong> the payments migration needs a 10-minute write freeze. It is planned for Thursday at 06:00 UTC.</p></div>
            <h3>What changed</h3>
            <ul><li>Search results stream in as they arrive.</li><li>Exports keep the column order you set. <span class="badge blue">UI</span></li><li>Sync retries back off for up to <code>5m</code>.</li></ul>
            <h3>Checks</h3>
            <table><thead><tr><th>Suite</th><th>Status</th><th>Time</th></tr></thead><tbody><tr><td>Unit</td><td><span class="badge green">Passed</span></td><td>4m 12s</td></tr><tr><td>Integration</td><td><span class="badge red">2 failed</span></td><td>11m 40s</td></tr><tr><td>End to end</td><td><span class="badge gray">Queued</span></td><td>—</td></tr></tbody></table>
            <div class="cols">
              <div><h4>Owners</h4><div class="kv"><span>Release</span><span>Release team</span><span>Payments</span><span>Platform team</span></div></div>
              <div><h4>Links</h4><ul><li><a href="https://example.com/atlas/releases/2.4" target="_blank" rel="noopener noreferrer nofollow">Release notes</a></li><li><a href="https://example.com/atlas/ci/1842" target="_blank" rel="noopener noreferrer nofollow">CI run 1842</a></li></ul></div>
            </div>
            <p><span class="muted">Next update after the freeze.</span></p>
            """#

        static func item(_ id: String, kind: String, publisher: String, reason: String?, title: String, summary: String,
                         payload: JSONValue, primary: (String, String), secondary: [(String, String, String?)] = [],
                         doneLabel: String? = nil, link: (String, String)? = nil, priority: String = "normal",
                         state: String = "new", snoozeUntil: JSONValue = .null, age: Double = 0,
                         actions: [JSONValue]? = nil, finish: String? = nil, swipe: [String]? = nil, confirm: String? = nil) -> JSONValue {
            var item: JSONValue = [
                "id": .string(id), "botId": .string(FeedDemo.botId),
                "publisher": ["type": "thread", "id": .string("thr_demo_\(publisher.lowercased().replacingOccurrences(of: " ", with: "_"))"), "title": .string(publisher)],
                "key": .string(id), "kind": .string(kind), "title": .string(title), "summary": .string(summary),
                "reason": reason.map(JSONValue.string) ?? .null, "payload": payload,
                "primary": ["id": .string(primary.0), "label": .string(primary.1), "confirm": confirm.map(JSONValue.string) ?? .null],
                "secondary": .array(secondary.map { s in
                    var action: [String: JSONValue] = ["id": .string(s.0), "label": .string(s.1)]
                    if let href = s.2 { action["href"] = .string(href) }
                    return .object(action)
                }),
                "doneLabel": doneLabel.map(JSONValue.string) ?? .null,
                "link": link.map { ["label": .string($0.0), "href": .string($0.1)] } ?? .null,
                "priority": .string(priority), "state": .string(state), "snoozeUntil": snoozeUntil, "expiresAt": .null,
                "createdAt": at(-age), "updatedAt": at(-age), "feedback": .null, "edits": [:], "working": .null, "outcome": .null,
                "unread": .bool(kind == "email" || kind == "waiting"),
            ]
            // A server with actions sends the resolved list; without them the phone reads primary / secondary / doneLabel.
            if let actions {
                item = State.set(item, "actions", .array(actions))
                item = State.set(item, "finish", finish.map(JSONValue.string) ?? .null)
                item = State.set(item, "swipe", .array((swipe ?? []).map(JSONValue.string)))
            }
            return item
        }

        /// One resolved action, as the server sends it (src/feed/actions.ts).
        static func action(_ id: String, _ label: String, _ type: String = "agent", outcome: String? = nil, key: String? = nil, asks: String? = nil,
                           confirm: String? = nil) -> JSONValue {
            var fields: [String: JSONValue] = ["id": .string(id), "label": .string(label), "type": .string(type)]
            if let confirm { fields["confirm"] = .string(confirm) }
            if let outcome { fields["outcome"] = .string(outcome) }
            if let key { fields["key"] = .string(key) }
            if let asks { fields["asks"] = .string(asks) }
            return .object(fields)
        }

        /// An email's defaults with a draft: Send reply, Archive (the finish), Forward, Snooze, Mark read, Won't reply.
        static let emailActions: [JSONValue] = [
            action("send", "Send reply", outcome: "sent"),
            action("archive", "Archive", outcome: "archived", key: "a"),
            action("forward", "Forward", outcome: "forwarded", key: "f", asks: "recipients"),
            action("snooze", "Snooze", "snooze", key: "s"),
            action("read", "Mark read", outcome: "read", key: "m"),
            action("wont_do", "Won't reply", "close", outcome: "wont_do", key: "w", asks: "reason"),
        ]

        /// A waiting item's: Send nudge (the publisher confirms it first), Not waiting (the finish), Snooze, Won't do.
        static let waitingActions: [JSONValue] = [
            action("nudge", "Send nudge", outcome: "sent", confirm: "Send the nudge to Sam?"),
            action("not_waiting", "Not waiting", "close", outcome: "done"),
            action("snooze", "Snooze", "snooze", key: "s"),
            action("wont_do", "Won't do", "close", outcome: "wont_do", key: "w", asks: "reason"),
        ]

        /// A brief's defaults: OK (the finish), Save as page, Snooze, Won't do.
        static let briefActions: [JSONValue] = [
            action("read", "OK", "close", outcome: "read"),
            action("save_page", "Save as page", outcome: "saved", key: "p"),
            action("snooze", "Snooze", "snooze", key: "s"),
            action("wont_do", "Won't do", "close", outcome: "wont_do", key: "w", asks: "reason"),
        ]

        /// A long made-up news brief: six sections, fourteen items (plugins' src/feed/test/brief.ts).
        static var brief: JSONValue {
            func story(_ title: String, _ summary: String, _ source: String, _ links: [(String, String)] = []) -> JSONValue {
                ["title": .string(title), "summary": .string(summary), "source": .string(source),
                 "links": .array(links.map { ["label": .string($0.0), "url": .string($0.1)] })]
            }
            func section(_ label: String, _ accent: String, _ items: [JSONValue]) -> JSONValue {
                ["label": .string(label), "accent": .string(accent), "items": .array(items)]
            }
            return [
                "lead": "An open 70B model tops the coding leaderboard, and the new export rules land next week.",
                "sections": [
                    section("AI labs", "violet", [
                        story("Northwind releases an open 70B coding model", "It beats last month's leader on **three of four** coding suites and ships under a permissive license. Weights and a [technical report](https://example.com/northwind/report) are out today.", "Northwind blog", [("Announcement", "https://example.com/northwind"), ("Weights", "https://example.com/northwind/weights")]),
                        story("Lumen Labs cuts API prices by 40%", "The cut applies to the small and medium tiers. Batch calls drop *another* 50% overnight.", "Lumen pricing page", [("Pricing", "https://example.com/lumen/pricing")]),
                        story("A new eval for long agent runs", "Researchers propose `long-horizon-bench`, 120 tasks that each take an agent over an hour. Current models finish about a third.", "arXiv", [("Paper", "https://example.com/papers/long-horizon"), ("Code", "https://example.com/code/long-horizon")]),
                        story("Kestrel open-sources its tokenizer", "A byte-level tokenizer tuned for code and CJK text, with a 15% shorter average sequence on mixed repositories.", "Kestrel on X", [("Thread", "https://example.com/kestrel/thread")]),
                    ]),
                    section("Abroad", "blue", [
                        story("Harbor AI ships a 1M-token context model", "Priced at a fifth of comparable models. Local developers report strong retrieval but slower first tokens.", "Tech press", [("Story", "https://example.com/harbor")]),
                        story("A national compute fund opens applications", "Startups can apply for subsidized GPU hours from January; the first round covers **2,000** teams.", "Ministry notice", [("Notice", "https://example.com/compute-fund")]),
                        story("Developers debate a new agent framework", "Forum threads compare it with the older orchestration libraries: easier tools, weaker tracing.", "Developer forum", [("Thread", "https://example.com/forum/agents")]),
                    ]),
                    section("Policy", "amber", [
                        story("Chip export rules take effect Dec 10", "The update tightens limits on high-bandwidth memory and adds licensing for cloud access. Vendors expect *some* delays.", "Federal register", [("Rule text", "https://example.com/rules/export"), ("Analysis", "https://example.com/analysis/export")]),
                        story("A draft AI disclosure bill clears committee", "It would require labels on synthetic media in political ads from next summer.", "Statehouse news", [("Bill", "https://example.com/bill/ai-disclosure")]),
                    ]),
                    section("Security", "red", [
                        story("Patch your SSH agent forwarding", "A flaw lets a malicious server reuse forwarded keys. Fixed in **9.9p2**; turn forwarding off until you update.", "Security advisory", [("Advisory", "https://example.com/advisory/ssh")]),
                        story("A popular npm package shipped a token stealer", "Version 4.2.1 of a logging helper was compromised for six hours. Check lockfiles for it.", "Package registry", [("Report", "https://example.com/report/npm"), ("Check script", "https://example.com/check/npm")]),
                    ]),
                    section("Markets", "green", [
                        story("GPU rental prices fall again", "Spot H-class hours are down 18% this quarter as new capacity comes online.", "Compute index", [("Index", "https://example.com/compute-index")]),
                        story("Two AI infrastructure IPOs filed", "Both list in Q1; one sells inference hardware, the other a vector database.", "Markets desk"),
                    ]),
                    section("Outside my lane", "gray", [
                        story("A new e-ink tablet with a color screen", "Thinner than last year's and with a pen that needs no charging.", "Gadget review", [("Review", "https://example.com/review/eink")]),
                    ]),
                ],
            ]
        }

        static func items() -> [JSONValue] {
            [
                item("fd_email", kind: "email", publisher: "Comms runner", reason: "She needs pricing before Friday",
                     title: "Ines asked 3 questions about the renewal", summary: "Reply drafted",
                     payload: [
                        "from": ["name": "Ines Varga", "address": "Northpine Labs"],
                        "subject": "Renewal questions for next year", "received": at(-2 * hour),
                        "body": "Before our budget call on Friday, could you confirm three things: does the 20-seat tier keep this year's price, can seats move between teams, and is the export API extra?",
                        "threadSize": 3,
                        "draft": ["body": "Hi Ines, yes to all three: the 20-seat tier keeps this year's price if you renew before Jan 15; seats move freely and billing follows the count on the 1st; the export API is in the base plan."],
                        "replyTo": [["name": "Northpine billing", "address": "billing@example.com"]],
                        "forwardTo": [["name": "Sam Ortiz", "address": "sam@example.com"], ["name": "Ada Brenner", "address": "ada@example.com"]],
                     ],
                     primary: ("send", "Send reply"), secondary: [("read", "Mark read", nil)],
                     doneLabel: "Archive", link: ("Open thread", "bb://page/pg_duo_launch"), priority: "high", age: 2 * hour,
                     actions: emailActions, finish: "archive", swipe: ["archive"]),
                item("fd_invite", kind: "invite", publisher: "Calendar", reason: "Invitation from Theo Lindqvist",
                     title: "Design sync clashes with the dentist", summary: "Thu 2:00 · everyone free at 4:00",
                     payload: [
                        "title": "Design sync", "start": today(14, days: 2), "end": today(14, 45, days: 2), "location": "Room 4B or video",
                        "organizer": ["name": "Theo Lindqvist"], "attendees": [["name": "Sam Ortiz"], ["name": "Ada Brenner"]],
                        "conflict": ["title": "Dentist", "start": today(14, 30, days: 2), "end": today(15, 30, days: 2)],
                     ],
                     primary: ("propose", "Propose 4:00"), secondary: [("accept", "Accept", nil)], doneLabel: "Decline", age: 3 * hour),
                item("fd_event", kind: "event", publisher: "Calendar", reason: "Prep notes from your last two 1:1s",
                     title: "1:1 with Mara at 10:00", summary: "Tomorrow · prep notes ready",
                     payload: [
                        "title": "1:1 with Mara Okafor", "start": today(10, days: 1), "end": today(10, 30, days: 1),
                        "attendees": [["name": "Mara Okafor"]],
                        "notes": "She asked for a call on the Q1 roadmap; it's still open. Her PR #471 has waited 3 days for review.",
                     ],
                     primary: ("prep", "Open prep"), age: 4 * hour),
                item("fd_pr", kind: "github_pr", publisher: "PR watcher", reason: "He's holding the merge until this is answered",
                     title: "Theo asked why the cache moved", summary: "PR #482 · reply drafted",
                     payload: [
                        "repo": "fieldnote/app", "number": 482, "title": "Move vault cache into the store", "state": "open",
                        "comment": ["author": "Theo Lindqvist", "path": "sync/store.ts", "line": 87, "body": "Why does the cache live in the store now? This looks like it doubles memory on big vaults."],
                        "checks": ["passed": 12, "failed": 0, "pending": 1],
                        "draft": ["body": "So the store can drop entries when a vault closes. Memory stays flat: this PR deletes the old cache."],
                     ],
                     primary: ("post", "Post reply"), age: 5 * hour),
                item("fd_decision", kind: "decision", publisher: "Changelog writer", reason: "Paused until you choose",
                     title: "Changelog format?", summary: "Changelog writer is paused",
                     payload: [
                        "question": "Which format should the December changelog use?",
                        "context": "There are 31 merged PRs. Grouping by area reads better.",
                        "options": [
                            ["id": "area", "label": "Group by area", "detail": "Sync, Editor, Mobile, Fixes. About 1 page."],
                            ["id": "week", "label": "Group by week", "detail": "Same as November."],
                            ["id": "highlights", "label": "Highlights only", "detail": "The 6 user-facing changes."],
                        ],
                        "recommended": "area", "allowOther": true,
                     ],
                     primary: ("choose", "Choose"), age: 6 * hour),
                item("fd_schedule", kind: "suggested_schedule", publisher: "Chief of Staff", reason: "Spotted in your last 4 Fridays",
                     title: "Make the metrics recap weekly?", summary: "You asked 4 Fridays in a row",
                     payload: [
                        "pattern": "You asked for the Friday metrics recap 4 times.", "schedule": "Weekly on Friday at 4:30 PM",
                        "prompt": "Pull this week's signups, activation and churn, compare them with last week, and post a five-line recap.",
                        "examples": [["at": at(-7 * 24 * hour), "text": "Recap"], ["at": at(-14 * 24 * hour), "text": "Recap"]],
                     ],
                     primary: ("create", "Create schedule"), age: 7 * hour),
                item("fd_task", kind: "task", publisher: "Inbox sweep", reason: "Due in 3 days, from an email",
                     title: "Sign and return the lease addendum", summary: "Due Fri",
                     payload: [
                        "text": "Sign and return the lease addendum", "due": today(17, days: 3),
                        "checklist": [["text": "Read the addendum", "done": true], ["text": "Sign page 2", "done": false]],
                     ],
                     primary: ("open", "Open addendum"), doneLabel: "Complete", age: 8 * hour),
                item("fd_waiting", kind: "waiting", publisher: "Comms runner", reason: "No reply in 4 days",
                     title: "Sam hasn't sent the Q4 budget numbers", summary: "Nudge drafted",
                     payload: [
                        "who": ["name": "Sam Ortiz"], "what": "Could you send the Q4 numbers by Wednesday so I can finish the plan?",
                        "since": at(-4 * 24 * hour),
                        "draft": ["body": "Hi Sam, a quick check on the Q4 numbers. Even a rough cut by Thursday would let me finish the plan. Thanks!"],
                     ],
                     primary: ("nudge", "Send nudge"), secondary: [("not_waiting", "Not waiting", nil)], age: 9 * hour,
                     actions: waitingActions, finish: "not_waiting", swipe: ["not_waiting"]),
                item("fd_digest", kind: "digest", publisher: "Chief of Staff", reason: nil,
                     title: "A quiet night", summary: "23 new emails; the 4 that need you are in this feed.",
                     payload: [
                        "period": "Overnight",
                        "entries": [
                            ["id": "e1", "text": "Archived 14 newsletters and promos", "undoable": true],
                            ["id": "e2", "text": "Filed 3 receipts to Library", "undoable": true],
                            ["id": "e3", "text": "Accepted Friday's team lunch, per your rule", "undoable": true],
                        ],
                     ],
                     primary: ("ok", "Looks good"), secondary: [("undo", "Undo", nil)], age: 10 * hour),
                item("fd_diff", kind: "diff", publisher: "Tracker", reason: "Friday's release is blocked on it",
                     title: "FLD-219 is blocking Friday's release", summary: "Assign it and raise it",
                     payload: [
                        "target": ["label": "FLD-219 · Offline edits lost after sync conflict"],
                        "changes": [
                            ["field": "Assignee", "before": .null, "after": "Ada Brenner"],
                            ["field": "Status", "before": "Triage", "after": "In progress"],
                            ["field": "Priority", "before": "Medium", "after": "High"],
                        ],
                     ],
                     primary: ("apply", "Apply changes"), age: 11 * hour, confirm: "Apply 3 changes to FLD-219?"),
                item("fd_text", kind: "text", publisher: "Launch site", reason: nil,
                     title: "The changelog page is ready to publish", summary: "Publish it?",
                     payload: ["markdown": .string(changelog)],
                     primary: ("publish", "Publish"), age: 12 * hour),
                item("fd_update", kind: "text", publisher: "Release desk", reason: "Release status",
                     title: "Atlas 2.4 release: on track", summary: "1,284 tests passing, 2 failing; one risk: a 10-minute payments write freeze on Thursday.",
                     payload: [
                        "markdown": "**Atlas 2.4 is on track.** 1,284 tests passing, 2 failing. Risk: the payments migration needs a 10-minute write freeze on Thursday at 06:00 UTC.",
                        "html": .string(statusUpdateHTML),
                     ],
                     primary: ("read", "OK"), age: 12.2 * hour, actions: briefActions, finish: "read", swipe: ["read"]),
                item("fd_brief", kind: "brief", publisher: "Morning desk", reason: "Your daily brief",
                     title: "Morning brief · Thu Dec 3", summary: "Open-weight models, a chip export update and two security fixes.",
                     payload: brief, primary: ("read", "OK"), age: 12.5 * hour,
                     actions: briefActions, finish: "read", swipe: ["read"]),
                item("fd_custom", kind: "custom", publisher: "Deliveries", reason: "Someone needs to be home to sign",
                     title: "Halden Outfitters package arrives Thu", summary: "Signature needed, 10 AM – 2 PM",
                     payload: [
                        "card": ["type": "html", "html": "<h3>Halden Outfitters · 2 items</h3><table><tr><th>Carrier</th><td>Swiftline</td></tr><tr><th>Window</th><td>Thu, 10 AM – 2 PM</td></tr></table><p><em>Signature required.</em></p>"],
                        "data": ["carrier": "Swiftline"],
                     ],
                     primary: ("redirect", "Leave with a neighbor"), age: 13 * hour),
                item("fd_broken", kind: "email", publisher: "Inbox sweep", reason: nil,
                     title: "A message that didn't parse", summary: "Its payload is missing the sender",
                     payload: ["subject": "No sender"], primary: ("open", "Open"), priority: "low", age: 14 * hour),
            ]
        }

        /// A second bot's feed item for multi-bot UI tests (`-qaMultiBotFeed`).
        static func homeBotItem() -> JSONValue {
            var base = item("fd_home_quote", kind: "text", publisher: "Home ops", reason: "Quote ready",
                            title: "Plumber quote ready for approval", summary: "Two options attached",
                            payload: ["markdown": "Two plumber quotes are ready."],
                            primary: ("read", "OK"), priority: "high", age: 1.5 * hour, actions: briefActions, finish: "read", swipe: ["read"])
            base = State.set(base, "botId", .string("bot_home"))
            return base
        }

        /// Today's timed items: an overdue task and a meeting in 12 minutes.
        static func today() -> [JSONValue] {
            [
                item("fd_overdue", kind: "task", publisher: "Household", reason: "From last week's mail",
                     title: "Forward the tax voucher", summary: "Due yesterday",
                     payload: ["text": "Forward the tax voucher to the accountant", "due": at(-20 * hour)],
                     primary: ("open", "Open voucher"), doneLabel: "Complete", age: 30 * hour),
                item("fd_meeting", kind: "event", publisher: "Calendar", reason: "Notes from last week's sync",
                     title: "Design sync", summary: "In 12 minutes",
                     payload: ["title": "Design sync", "start": at(12 * minute), "end": at(42 * minute), "location": "Zoom",
                               "attendees": [["name": "Mara Okafor"], ["name": "Rui Tanaka"], ["name": "Ana Silva"]]],
                     primary: ("join", "Join call"), age: 26 * hour),
            ]
        }

        /// What publishers did on their own today.
        static func handled() -> [JSONValue] {
            [
                ["id": "fd_digest:e1", "text": "Archived 14 newsletters and promos", "who": "Chief of Staff", "at": at(-3 * hour), "undo": true],
                ["id": "fd_digest:e2", "text": "Filed 3 receipts to Library", "who": "Chief of Staff", "at": at(-2 * hour), "undo": true,
                 "link": ["label": "Open", "href": "bb://page/pg_duo_launch"]],
                ["id": "fd_digest:e3", "text": "Accepted Friday's team lunch, per your rule", "who": "Calendar", "at": at(-1 * hour), "undo": false],
            ]
        }

        static func snoozed() -> [JSONValue] {
            [
                item("fd_snoozed1", kind: "text", publisher: "Chief of Staff", reason: nil, title: "Renew the domain",
                     summary: "Expires next month", payload: ["markdown": "Renew it for two years?"], primary: ("renew", "Renew"),
                     state: "snoozed", snoozeUntil: today(9, days: 1), age: 20 * hour),
                item("fd_snoozed2", kind: "text", publisher: "Inbox sweep", reason: nil, title: "Answer the alumni directory update",
                     summary: "Optional", payload: ["markdown": "They asked for a new photo."], primary: ("reply", "Reply"),
                     state: "snoozed", snoozeUntil: today(9, days: 2), age: 30 * hour),
            ]
        }
    }
}
#endif
