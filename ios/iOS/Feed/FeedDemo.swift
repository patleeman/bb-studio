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
/// action fails with "Publisher is gone." Other requests go to whatever
/// answered before.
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
        let state = State(items: variant == "empty" ? [] : Fixtures.items(), snoozed: Fixtures.snoozed())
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

        static func item(_ id: String, kind: String, publisher: String, reason: String?, title: String, summary: String,
                         payload: JSONValue, primary: (String, String), secondary: [(String, String, String?)] = [],
                         doneLabel: String? = nil, link: (String, String)? = nil, priority: String = "normal",
                         state: String = "new", snoozeUntil: JSONValue = .null, age: Double = 0,
                         actions: [JSONValue]? = nil, finish: String? = nil, swipe: [String]? = nil) -> JSONValue {
            var item: JSONValue = [
                "id": .string(id), "botId": .string(FeedDemo.botId),
                "publisher": ["type": "thread", "id": .string("thr_demo_\(publisher.lowercased().replacingOccurrences(of: " ", with: "_"))"), "title": .string(publisher)],
                "key": .string(id), "kind": .string(kind), "title": .string(title), "summary": .string(summary),
                "reason": reason.map(JSONValue.string) ?? .null, "payload": payload,
                "primary": ["id": .string(primary.0), "label": .string(primary.1)],
                "secondary": .array(secondary.map { s in
                    var action: [String: JSONValue] = ["id": .string(s.0), "label": .string(s.1)]
                    if let href = s.2 { action["href"] = .string(href) }
                    return .object(action)
                }),
                "doneLabel": doneLabel.map(JSONValue.string) ?? .null,
                "link": link.map { ["label": .string($0.0), "href": .string($0.1)] } ?? .null,
                "priority": .string(priority), "state": .string(state), "snoozeUntil": snoozeUntil, "expiresAt": .null,
                "createdAt": at(-age), "updatedAt": at(-age), "feedback": .null, "edits": [:], "working": .null, "outcome": .null,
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
        static func action(_ id: String, _ label: String, _ type: String = "agent", outcome: String? = nil, key: String? = nil, asks: String? = nil) -> JSONValue {
            var fields: [String: JSONValue] = ["id": .string(id), "label": .string(label), "type": .string(type)]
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
                     primary: ("send", "Send nudge"), secondary: [("not_waiting", "Not waiting", nil)], age: 9 * hour),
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
                     primary: ("apply", "Apply changes"), age: 11 * hour),
                item("fd_text", kind: "text", publisher: "Launch site", reason: nil,
                     title: "The changelog page is ready to publish", summary: "Publish it?",
                     payload: ["markdown": "The **December changelog** is drafted and checked. Publishing puts it on the site."],
                     primary: ("publish", "Publish"), age: 12 * hour),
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
