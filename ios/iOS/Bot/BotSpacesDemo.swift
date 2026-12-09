#if DEBUG
import Foundation
import os

enum BotSpacesDemo {
    static var variant: String? {
        let arguments = ProcessInfo.processInfo.arguments
        // `-qaBotDemo` alone means the real home around its chat: there's no other shell.
        guard let index = arguments.firstIndex(of: "-qaSpacesDemo") else { return BotDemo.variant != nil ? "list" : nil }
        return arguments.indices.contains(index + 1) && !arguments[index + 1].hasPrefix("-") ? arguments[index + 1] : "list"
    }

    static let sideThreadId = "thr_demo_side_m3"

    /// `-qaNestedWorkersDemo`: the Bot's view nests more workers (a worker's worker, runners under Main).
    static var nestedWorkers: Bool { ProcessInfo.processInfo.arguments.contains("-qaNestedWorkersDemo") }


    static var late: Duration? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-qaSpacesLate") else { return nil }
        let value = arguments.indices.contains(index + 1) ? Int(arguments[index + 1]) : nil
        return value.map { .milliseconds($0) } ?? .seconds(86_400)
    }

    @MainActor static func install(_ store: BotSpacesStore) {
        guard variant != nil else { return }
        let state = State.shared
        let previous = BBClient.demoTransport
        let pages = PageQA.shared
        let late = late
        let answered = OSAllocatedUnfairLock(initialState: late == nil)
        // `-qaProfilesDelay <seconds>`: Studio slow to answer `profiles.get` (New waits for it to start anything).
        let arguments = ProcessInfo.processInfo.arguments
        let profilesDelay = arguments.firstIndex(of: "-qaProfilesDelay").flatMap { arguments.indices.contains($0 + 1) ? Double(arguments[$0 + 1]) : nil }
        if !ProcessInfo.processInfo.arguments.contains("-qaSpacesSeedOnly") {
            BBClient.demoTransport = { method, path, body in
                try await pages.delay(path)
                if let profilesDelay, path.hasSuffix("/profiles.get") { try await Task.sleep(for: .seconds(profilesDelay)) }
                if path.hasSuffix("/bot_spaces"), !answered.withLock({ $0 }) { throw URLError(.notConnectedToInternet) }
                if let answer = state.respond(method, path, body) { return answer }
                if let previous { return try await previous(method, path, body) }
                throw URLError(.cannotConnectToHost)
            }
        }
        let decoder = JSONDecoder()
        guard let spaces = try? decoder.decode(Studio.BotSpacesOutput.self, from: state.spacesJSON()) else { return }
        var views: [String: BotThreadsView] = [:]
        for botId in ["bot_juniper", "bot_home", "bot_research"] {
            if let wire = try? decoder.decode(Studio.BotThreadsViewOutput.self, from: state.viewJSON(botId)) { views[botId] = BotThreadsView(wire) }
        }
        if let late {
            store.seedUnknownForDemo()
            Task { @MainActor in
                try? await Task.sleep(for: late)
                answered.withLock { $0 = true }
                store.seedForDemo(BotSpaces(spaces), views: views)
            }
            return
        }
        guard ProcessInfo.processInfo.arguments.contains("-qaDemoCachedBot"),
              let cached = try? decoder.decode(Studio.BotSpacesOutput.self, from: Data(String(decoding: state.spacesJSON(), as: UTF8.self)
                  .replacingOccurrences(of: "bot_juniper", with: "bot_cached_before_cutover").utf8))
        else { return store.seedForDemo(BotSpaces(spaces), views: views) }
        var cachedViews = views
        cachedViews["bot_cached_before_cutover"] = views["bot_juniper"]
        store.seedForDemo(BotSpaces(cached), views: cachedViews)
        pages.cutover = { store.seedForDemo(BotSpaces(spaces), views: views) }
    }

    static func themed(_ json: String, chosen: String? = nil) -> String {
        let arguments = ProcessInfo.processInfo.arguments
        let given = arguments.firstIndex(of: "-qaBotTheme").flatMap { arguments.indices.contains($0 + 1) && arguments[$0 + 1] != "none" ? arguments[$0 + 1] : nil }
        guard let theme = chosen ?? given else { return json }
        return json.replacingOccurrences(of: #""id":"bot_juniper","#, with: #""id":"bot_juniper","appearance":{"themeId":"\#(theme)"},"#)
    }

    /// The pages' network, for the UI tests: `-qaDemoPageLatency <ms>` slows
    /// Memory's, the Library's and Archive's calls; `-qaDemoPageFail
    /// memory,library` fails them until `qa-duo/pages?recover-<page>`; with
    /// `-qaDemoCachedBot`, `qa-duo/pages?cutover` swaps in the loaded Bot list.
    /// By command, not on the first call: Home's Bot header asks for Memory's usage first.
    final class PageQA: @unchecked Sendable {
        static let shared = PageQA()
        let latency: Int?
        private var failing: Set<String>
        private let lock = NSLock()
        /// The Bot list's cutover (`-qaDemoCachedBot`).
        @MainActor var cutover: (() -> Void)?

        init(arguments: [String] = ProcessInfo.processInfo.arguments) {
            func value(_ flag: String) -> String? {
                arguments.firstIndex(of: flag).flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
            }
            latency = value("-qaDemoPageLatency").flatMap(Int.init)
            failing = Set((value("-qaDemoPageFail") ?? "").split(separator: ",").map(String.init))
        }

        static func page(_ path: String) -> String? {
            if MemoryDemo.methods.contains(where: { path.hasSuffix("/rpc/\($0)") }) { return "memory" }
            if path.hasSuffix("/rpc/bot_library") { return "library" }
            if path.hasSuffix("/rpc/bot_threads_older") { return "archive" }
            return nil
        }

        func delay(_ path: String) async throws {
            guard let page = Self.page(path) else { return }
            if let latency { try await Task.sleep(for: .milliseconds(latency)) }
            if lock.withLock({ failing.contains(page) }) { throw URLError(.timedOut) }
        }

        /// A failing page ("memory", "library") answers again.
        func recover(_ page: String) {
            _ = lock.withLock { failing.remove(page) }
        }
    }

    final class State: @unchecked Sendable {
        static let shared = State()

        struct Conversation {
            var id: String
            var title: String
            var main = false
            var at: Double
            var latest: String
            var parent: (threadId: String, messageId: String, title: String)? = nil
            var running = false
            var needs: String? = nil
            /// What New conversation started it on (provider, model name); the demo's own rows name theirs below.
            var model: (providerId: String, name: String)? = nil
        }

        struct Side {
            var threadId: String
            var sourceThreadId: String
            var messageId: String
            var replies: Int
            var lastReplyAt: Double?
            var lastReplyRole: String?
        }

        struct Thread {
            var title: String
            var rows: [[String: Any]]
            var status = "idle"
        }

        struct Worker {
            var id: String
            var title: String
            var status: String
            var owner: (threadId: String, title: String)
            var ago: Double
            var branch: String?
            var waitingOn: String? = nil
            /// The schedule that wakes it: its badge, and its next run this long from now.
            var schedule: (label: String, inMs: Double)? = nil
        }

        private let lock = NSLock()
        private let needs = BotSpacesDemo.variant == "needs"
        private var conversations: [String: [Conversation]] = [:]
        private var sides: [Side] = []
        private var threads: [String: Thread] = [:]
        private var finished: Set<String> = ["thr_demo_lisbon"]
        private var gone: Set<String> = []
        /// Studio's Recently deleted: what each soft delete hid, to restore it as it was.
        private var trashed: [String: (title: String, at: Double, wasFinished: Bool)] = [:]
        /// `-qaNoSoftDelete`: a Studio from before Recently deleted (the phone falls back to BB's delete).
        private static let softDelete = !ProcessInfo.processInfo.arguments.contains("-qaNoSoftDelete")
        private var finishedAt: [String: (at: Double, summary: String)] = [:]
        private var made = 0
        /// Each conversation New conversation started: the model it asked for, as the list and header name it.
        private var startedModels: [String: (providerId: String, name: String)] = [:]
        /// And the model and reasoning it asked for, as the conversation's Model sheet shows them.
        private var startedExecutions: [String: [String: Any]] = [:]
        private var workers: [Worker] = []
        /// Studio's Instant chats (`ask.*`), newest first, and each handed-off one's divider.
        private var asks: [[String: Any]] = []
        private var handoffs: [String: [String: Any]] = [:]
        /// `-qaProfiles instant|work|off`: the profile New opens with (Work by default, so the older
        /// New conversation tests run on a Bot's conversation), or a Studio without profiles.
        static let profilesMode: String = {
            let arguments = ProcessInfo.processInfo.arguments
            guard let at = arguments.firstIndex(of: "-qaProfiles"), arguments.indices.contains(at + 1) else { return "work" }
            return arguments[at + 1]
        }()
        private(set) var asked: [(threadId: String, text: String)] = []
        private var approvalPending = BotSpacesDemo.variant == "needs" && !ProcessInfo.processInfo.arguments.contains("-qaNoDemoApprovals")
        static let approvalId = "int_demo_push"

        private static var now: Double { Date().timeIntervalSince1970 * 1000 }

        init() {
            let now = Self.now
            let main = (BotDemo.threadId, "Main")
            conversations["bot_juniper"] = [
                Conversation(id: BotDemo.threadId, title: "Main", main: true, at: now - 30_000, latest: "Lisbon checks in tonight. Passport is in the bag.",
                             needs: needs ? "Push bb-studio-native to origin?" : nil),
                Conversation(id: "thr_demo_thread", title: "Budget sign-off", at: now - 900_000, latest: "Sent Dana the numbers",
                             parent: (main.0, "msg_demo", main.1)),
                Conversation(id: "thr_demo_interview", title: "Launch prep", at: now - 7_200_000, latest: "Mock with Sam moved to Friday 10:00"),
                Conversation(id: "thr_demo_trunc", title: "Tree truncation", at: now - 18_000_000, latest: "Cut titles at the end, keep the date", running: true),
                Conversation(id: "thr_demo_speech", title: "Train a model for silent speech", at: now - 280_000_000, latest: "Very few are things people already say"),
            ]
            conversations["bot_home"] = [
                Conversation(id: "thr_home_main", title: "Main", main: true, at: now - 600_000, latest: "Groceries are ordered", needs: "Approve the plumber's quote?"),
            ]
            conversations["bot_research"] = [
                Conversation(id: "thr_research_main", title: "Main", main: true, at: now - 86_400_000, latest: "Three papers worth reading"),
            ]
            threads["thr_home_main"] = Thread(title: "Main", rows: [
                Self.row("home-u1", "user", "Check the plumber quote.", now - 660_000, seq: 1),
                Self.row("home-a1", "assistant", "Groceries are ordered. Plumber quote is ready for your OK.", now - 600_000, seq: 2),
            ])
            threads["thr_research_main"] = Thread(title: "Main", rows: [
                Self.row("res-u1", "user", "Summarize this week's papers.", now - 86_500_000, seq: 1),
                Self.row("res-a1", "assistant", "Three papers worth reading on compact reasoning models.", now - 86_400_000, seq: 2),
            ])
            workers = [
                Worker(id: "thr_demo_w1", title: "Studio-native BB fork", status: needs ? "needs-you" : "done", owner: main, ago: 60_000,
                       branch: "bb-studio-native", waitingOn: needs ? "approval" : nil),
                Worker(id: "thr_demo_w2", title: "Theme stills renderer", status: "running", owner: main, ago: 120_000, branch: "theme-stills"),
                Worker(id: "thr_demo_w3", title: "Mock question bank", status: "failed", owner: ("thr_demo_interview", "Launch prep"), ago: 3_600_000),
                Worker(id: "thr_demo_w4", title: "Release notes", status: "done", owner: main, ago: 86_400_000),
                // A runner between runs: done last time, back in 40 minutes, so it stays in the list.
                Worker(id: "thr_demo_r3", title: "Inbox sweep", status: "done", owner: main, ago: 80_000_000, schedule: ("every 2h", 2_400_000)),
            ]
            for worker in workers { threads[worker.id] = Self.workerThread(worker, now: now) }
            threads["thr_demo_interview"] = Thread(title: "Launch prep", rows: [
                Self.row("int-u1", "user", "Help me prep for Friday's interview with Sam.", now - 7_400_000, seq: 1),
                Self.row("int-a1", "assistant", "Mock with Sam moved to Friday 10:00. I asked a worker for a question bank.", now - 7_200_000, seq: 2),
            ])
            conversations["bot_juniper", default: []].append(
                Conversation(id: "thr_demo_lisbon", title: "Lisbon trip planning", at: now - 172_800_000, latest: "Booked the Alfama flat"))
            finishedAt["thr_demo_lisbon"] = (now - 86_400_000, """
                **Decisions**
                - Booked the Alfama flat for 14–18 Nov.
                - Took the 09:40 flight out.
                **Left open**
                - Dinner on the last night.
                **Made**
                - The Lisbon itinerary page.
                """)
            threads["thr_demo_lisbon"] = Thread(title: "Lisbon trip planning", rows: [
                Self.row("lis-u1", "user", "Plan the Lisbon trip.", now - 180_000_000, seq: 1),
                Self.row("lis-a1", "assistant", "Booked the Alfama flat for 14–18 Nov.", now - 172_800_000, seq: 2),
            ])
            threads["thr_demo_kitchen"] = Thread(title: "Kitchen remodel quotes", rows: [
                Self.row("kit-a1", "assistant", "Three quotes in. The middle one is the best value.", now - 2_000_000_000, seq: 1),
            ])
            seedAsks(now: now)
            threads["thr_demo_w9"] = Self.workerThread(Worker(id: "thr_demo_w9", title: "Flaky fixture hunt", status: "failed", owner: main, ago: 900_000_000), now: now)
            sides = [Side(threadId: BotSpacesDemo.sideThreadId, sourceThreadId: BotDemo.threadId, messageId: "m3",
                          replies: 2, lastReplyAt: now - 300_000, lastReplyRole: "assistant")]
            threads[BotSpacesDemo.sideThreadId] = Thread(title: "PR review", rows: [
                Self.row("side-src", "assistant", BotDemo.current?.rows.first { $0.id == "m3" }?.text ?? "On it.", now - 86_000_000, seq: 1),
                Self.row("side-u1", "user", "Which of the two is riskier?", now - 360_000, seq: 2),
                Self.row("side-a1", "assistant", "The release workflow fix. It changes how tags are pushed, so I'll hold it for your OK.", now - 300_000, seq: 3),
            ])
            // Project threads that belong to no Bot, for the one list's Projects.
            for (id, title, text) in [("thr_site_form", "Fix the contact form", "The form posts twice on Safari."),
                                      ("thr_site_mobile", "Check the form on mobile", "Looks right on a small screen now."),
                                      ("thr_studio_icons", "Redraw the app icons", "Three directions are in the design."),
                                      ("thr_plain_receipts", "Sort the tax receipts", "Filed by month.")] {
                threads[id] = Thread(title: title, rows: [Self.row("\(id)-u", "user", title, now - 7_200_000, seq: 1),
                                                          Self.row("\(id)-a", "assistant", text, now - 7_100_000, seq: 2)])
            }
        }

        /// New conversation's choices: two providers,
        /// their models, two projects, the project's defaults and no workspaces yet.
        static func composerOptions(_ path: String) -> Any? {
            let bare = path.split(separator: "?").first.map(String.init) ?? path
            let query = path.split(separator: "?").dropFirst().first.map(String.init) ?? ""
            switch bare {
            case "/api/v1/system/execution-options":
                let modes: [String: Any] = ["permissionModes": ["accept-edits", "auto", "full"]]
                let providers: [[String: Any]] = [
                    ["id": "claude-code", "displayName": "Claude Code", "available": true, "capabilities": modes],
                    ["id": "codex", "displayName": "Codex", "available": true, "capabilities": modes],
                ]
                let efforts: [[String: Any]] = ["low", "medium", "high", "xhigh"].map { ["reasoningEffort": $0] }
                func model(_ id: String, _ name: String, isDefault: Bool = false) -> [String: Any] {
                    ["id": id, "model": id, "displayName": name, "supportedReasoningEfforts": efforts, "defaultReasoningEffort": "medium",
                     "isDefault": isDefault]
                }
                let models: [[String: Any]]
                if query.contains("providerId=codex") {
                    models = [model("gpt-5.2", "GPT-5.2", isDefault: true)]
                } else {
                    models = [model("claude-opus-5-5", "Opus 5.5", isDefault: true), model("claude-sonnet-5-5", "Sonnet 5.5")]
                }
                return ["providers": providers, "models": models, "permissionCeiling": "full"]
            case "/api/v1/projects":
                return [["id": "proj_studio", "name": "BB Studio"], ["id": "proj_site", "name": "Website"]]
            case "/api/v1/environments":
                return [Any]()
            case "/api/v1/sidebar-bootstrap":
                return sidebarJSON()
            case "/api/v1/plugins" where !ProcessInfo.processInfo.arguments.contains("-qaStudioDemo"):
                // Automations running, for the Schedules place's All automations (Studio's demo answers its own list).
                return ["plugins": [["id": "studio", "status": "running"], ["id": "automations", "status": "running"]]]
            default:
                guard bare.hasPrefix("/api/v1/projects/"), bare.hasSuffix("/default-execution-options") else { return nil }
                return ["providerId": "claude-code", "model": "claude-opus-5-5", "reasoningLevel": "high", "permissionMode": "auto"]
            }
        }

        /// BB's thread list: two projects with threads of no Bot, and the personal project, where the Bot's own
        /// threads (its Main, a conversation, a worker, and a thread a conversation started) sit beside one of no Bot.
        static func sidebarJSON() -> [String: Any] {
            let now = Self.now
            func thread(_ id: String, _ title: String, _ project: String, ago: Double, parent: String? = nil) -> [String: Any] {
                ["id": id, "projectId": project, "title": title, "status": "idle", "createdAt": now - ago - 60_000, "updatedAt": now - ago,
                 "parentThreadId": parent ?? NSNull()]
            }
            return [
                "sections": [Any](),
                "projects": [
                    ["id": "proj_site", "name": "Website", "threads": [
                        thread("thr_site_form", "Fix the contact form", "proj_site", ago: 3_600_000),
                        thread("thr_site_mobile", "Check the form on mobile", "proj_site", ago: 3_000_000, parent: "thr_site_form"),
                    ]],
                    ["id": "proj_studio", "name": "BB Studio", "threads": [
                        thread("thr_studio_icons", "Redraw the app icons", "proj_studio", ago: 86_400_000),
                    ]],
                ],
                "personalProject": ["id": "proj_personal", "name": "Personal", "threads": [
                    thread(BotDemo.threadId, "Juniper", "proj_personal", ago: 60_000),
                    thread("thr_demo_interview", "Launch prep", "proj_personal", ago: 7_200_000),
                    thread("thr_demo_w2", "Theme stills renderer", "proj_personal", ago: 120_000, parent: BotDemo.threadId),
                    thread("thr_bot_child", "Draft the questions", "proj_personal", ago: 7_000_000, parent: "thr_demo_interview"),
                    thread("thr_plain_receipts", "Sort the tax receipts", "proj_personal", ago: 172_800_000),
                ]],
            ]
        }

        /// The provider and model name a New conversation request named.
        static func startedModel(_ request: [String: Any]?) -> (providerId: String, name: String) {
            switch request?["providerId"] as? String {
            case "codex": return ("codex", "GPT-5.2")
            default: return ("claude-code", request?["model"] as? String == "claude-sonnet-5-5" ? "Sonnet 5.5" : "Opus 5.5")
            }
        }

        func spacesJSON() -> Data {
            let oneBot = ProcessInfo.processInfo.arguments.contains("-qaOneBot")
            let singleThreadResearch = ProcessInfo.processInfo.arguments.contains("-qaSingleThreadResearch")
            let (approval, state, order, theme, deleted, archived) = lock.withLock { (approvalPending, juniperState, botOrder, chosenTheme, deletedBots, archivedBots) }
            let singleThreadSuffix = singleThreadResearch ? #","singleThread":true"# : ""
            let entries: [(id: String, json: String)] = [
                ("bot_juniper", ##"{"id":"bot_juniper","name":"Juniper","avatar":"🌿","shape":"blob","color":"#2ba59a","primary":true,"mainThreadId":"\##(BotDemo.threadId)","needsYou":\##(approval),"activity":{"turn":false,"workers":1},"state":"\##(state)"}"##),
                ("bot_home", ##"{"id":"bot_home","name":"Home","avatar":"🏠","shape":"star","color":"#e0803a","primary":false,"mainThreadId":"thr_home_main","needsYou":true,"activity":{"turn":false,"workers":0}}"##),
                ("bot_research", ##"{"id":"bot_research","name":"Research","avatar":"🔭","shape":"hexagon","color":"#5b6ee1","primary":false,"mainThreadId":"thr_research_main","needsYou":false,"activity":{"turn":false,"workers":0}\##(singleThreadSuffix)}"##),
            ]
            let filtered = (oneBot ? [entries[0]] : entries).filter { !deleted.contains($0.id) && archived[$0.id] == nil }
            let byId = Dictionary(uniqueKeysWithValues: filtered.map { ($0.id, $0.json) })
            var orderedJSON: [String] = []
            var seen: Set<String> = []
            for id in order {
                guard let item = byId[id], seen.insert(id).inserted else { continue }
                orderedJSON.append(item)
            }
            for entry in filtered where seen.insert(entry.id).inserted {
                orderedJSON.append(entry.json)
            }
            let json = #"{"bots":[\#(orderedJSON.joined(separator: ","))],"currentBotId":"bot_juniper"}"#
            return Data(BotSpacesDemo.themed(json, chosen: theme).utf8)
        }

        private func botRecord(_ botId: String, state: String, archivedAt: Double?) -> [String: Any]? {
            switch botId {
            case "bot_juniper":
                return [
                    "id": "bot_juniper", "name": "Juniper", "avatar": "🌿", "shape": "blob", "color": "#2ba59a",
                    "primary": true, "state": state, "threadId": BotDemo.threadId, "archivedAt": archivedAt ?? NSNull(),
                ]
            case "bot_home":
                return [
                    "id": "bot_home", "name": "Home", "avatar": "🏠", "shape": "star", "color": "#e0803a",
                    "primary": false, "state": archivedAt != nil ? "stopped" : "active", "threadId": "thr_home_main",
                    "archivedAt": archivedAt ?? NSNull(),
                ]
            case "bot_research":
                return [
                    "id": "bot_research", "name": "Research", "avatar": "🔭", "shape": "hexagon", "color": "#5b6ee1",
                    "primary": false, "state": archivedAt != nil ? "stopped" : "active", "threadId": "thr_research_main",
                    "archivedAt": archivedAt ?? NSNull(),
                ]
            default:
                return nil
            }
        }

        private var chosenTheme: String?
        private var botOrder: [String] = []
        /// Bots deleted via `bot_remove` during a demo session.
        private var deletedBots: Set<String> = []
        /// Bots archived via `bot_archive` during a demo session (`botId -> archivedAtMs`).
        private var archivedBots: [String: Double] = [:]
        /// Juniper's state for Pause, Resume and Stop (`-qaSpacesDemo`).
        private var juniperState = "active"
        private(set) var mainMadeFrom: String?



        private(set) var appearanceCalls: [[String: Any]] = []

        func viewJSON(_ botId: String) -> Data {
            lock.withLock {
                let now = Self.now
                let one = ProcessInfo.processInfo.arguments.contains("-qaOneConversation")
                let list = (conversations[botId] ?? []).filter { !finished.contains($0.id) && $0.parent == nil && (!one || $0.main) }.map { conversation -> [String: Any] in
                    [
                        "threadId": conversation.id, "title": conversation.title, "isMain": conversation.main,
                        "forkedFrom": conversation.parent.map { ["threadId": $0.threadId, "messageId": $0.messageId, "title": $0.title] } ?? NSNull(),
                        "projectId": "proj_personal", "updatedAt": conversation.at, "latest": conversation.latest, "running": conversation.running,
                        "needsYou": conversation.needs.map { ["reason": $0, "at": now - 30_000] } ?? NSNull(), "mirrored": false,
                        "providerId": conversation.model?.providerId ?? (conversation.id == "thr_demo_interview" ? "codex" : "claude-code"),
                        "modelName": conversation.model?.name ?? (conversation.id == "thr_demo_interview" ? "GPT-5.2" : "Opus 5.5"),
                    ]
                }
                func worker(_ id: String, _ title: String, _ status: String, owner: (String, String), ago: Double) -> [String: Any] {
                    ["threadId": id, "title": title, "status": status, "ownerConversationId": owner.0, "ownerTitle": owner.1,
                     "updatedAt": now - ago, "mirrored": false, "sameTitle": 1, "providerId": id.hasSuffix("2") || id.hasSuffix("6") ? "codex" : "claude-code"]
                }
                var workers: [[String: Any]] = botId == "bot_juniper" ? self.workers.map { each in
                    var out = worker(each.id, each.title, each.status, owner: each.owner, ago: each.ago)
                    out["branch"] = each.branch ?? NSNull()
                    out["schedule"] = each.schedule.map { ["label": $0.label, "nextRunAt": now + $0.inMs] } ?? NSNull()
                    return out
                } : []
                // `-qaNestedWorkersDemo`: a worker a worker started, a runner's thread under Main, and a second running worker.
                if botId == "bot_juniper", BotSpacesDemo.nestedWorkers {
                    let main = (BotDemo.threadId, "Main")
                    var crop = worker("thr_demo_w5", "Crop stills", "done", owner: main, ago: 300_000)
                    crop["spawnedBy"] = "thr_demo_w2"
                    workers.insert(worker("thr_demo_w6", "Disk scan", "running", owner: main, ago: 90_000), at: 1)
                    workers.append(crop)
                    workers.append(worker("thr_demo_r1", "Morning check-in", "done", owner: main, ago: 26_000_000))
                    workers.append(worker("thr_demo_r2", "Inbox sweep", "done", owner: main, ago: 30_000_000))
                }
                let view: [String: Any] = ["botId": botId, "conversations": list, "workers": workers,
                                           "hiddenWorkers": 0, "hiddenToday": 0, "olderConversations": 0]
                return (try? JSONSerialization.data(withJSONObject: view)) ?? Data()
            }
        }

        func respond(_ method: String, _ path: String, _ body: Data?) -> (Int, Data)? {
            let input = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            let rpc = "/api/v1/plugins/studio/rpc/"
            if method == "POST", path.hasPrefix(rpc) {
                return studio(String(path.dropFirst(rpc.count)), input)
            }
            if method == "GET", let answer = Self.composerOptions(path) { return json(answer) }
            if method == "POST", path == "/api/v1/threads/cascade", let ids = input["threadIds"] as? [String] {
                return lock.withLock {
                    json(["threads": ids.map { id in ["threadId": id, "cascadeThreadIds": workers.filter { $0.owner.threadId == id && !gone.contains($0.id) }.map(\.id)] }])
                }
            }
            let prefix = "/api/v1/threads/"
            guard path.hasPrefix(prefix) else { return nil }
            let rest = path.dropFirst(prefix.count).split(separator: "?").first.map(String.init) ?? ""
            let parts = rest.split(separator: "/").map(String.init)
            if method == "DELETE", parts.count == 1, let id = parts.first {
                return lock.withLock {
                    guard input["childThreadsConfirmed"] as? Bool == true else {
                        return (409, Data(#"{"error":{"message":"This thread has child threads"}}"#.utf8))
                    }
                    gone.insert(id)
                    for key in conversations.keys { conversations[key]?.removeAll { $0.id == id } }
                    finished.remove(id)
                    threads[id] = nil
                    return json(["ok": true])
                }
            }
            guard let id = parts.first, lock.withLock({ threads[id] != nil }) else { return nil }
            switch (method, parts.dropFirst().first) {
            case ("GET", nil): return json(thread(id))
            case ("GET", "timeline"): return json(timeline(id))
            case ("GET", "interactions"): return json([Any]())
            case ("GET", "default-execution-options"):
                return json(lock.withLock { startedExecutions[id] } ?? ["model": "claude-opus-5-5", "reasoningLevel": "high"])
            case ("POST", "read"): return json([String: Any]())
            case ("POST", "send"): return send(id, input)
            default: return (404, Data(#"{"error":{"message":"Not in the demo"}}"#.utf8))
            }
        }

        private func studio(_ name: String, _ input: [String: Any]) -> (Int, Data)? {
            let threadId = input["threadId"] as? String ?? ""
            switch name {
            case "bot_spaces":
                return envelope(raw: spacesJSON())
            case "bot_reorder":
                let ids = input["botIds"] as? [String] ?? []
                guard !ids.isEmpty else { return (400, Data(#"{"error":{"message":"No known Bot IDs to reorder."}}"#.utf8)) }
                lock.withLock { botOrder = ids }
                return ok(["ok": true])
            case "bot_set_appearance":
                let appearance = input["appearance"] as? [String: Any] ?? [:]
                lock.withLock {
                    chosenTheme = appearance["themeId"] as? String
                    appearanceCalls.append(input)
                }
                return ok(["bot": ["id": input["botId"] ?? "bot_juniper", "name": "Juniper"]])
            case "bot_threads_view":
                return envelope(raw: viewJSON(input["botId"] as? String ?? "bot_juniper"))
            case "bot_side_threads":
                return lock.withLock {
                    let list = sides.filter { $0.sourceThreadId == threadId }.map { side -> [String: Any] in
                        ["messageId": side.messageId, "threadId": side.threadId, "botId": "bot_juniper", "replies": side.replies,
                         "lastReplyAt": side.lastReplyAt ?? NSNull(), "lastReplyRole": side.lastReplyRole ?? NSNull(), "working": false,
                         "kind": side.threadId.hasPrefix("thr_demo_fork") ? "fork" : "reply", "conversations": 1]
                    }
                    return ok(["chat": true, "threads": list])
                }
            case "bot_thread_reply":
                let messageId = input["messageId"] as? String ?? ""
                return lock.withLock {
                    if let side = sides.last(where: { $0.sourceThreadId == threadId && $0.messageId == messageId }) {
                        return ok(["threadId": side.threadId, "projectId": "proj_personal", "created": false])
                    }
                    made += 1
                    let id = "thr_demo_reply\(made)"
                    sides.append(Side(threadId: id, sourceThreadId: threadId, messageId: messageId, replies: 0, lastReplyAt: nil, lastReplyRole: nil))
                    threads[id] = Thread(title: "Thread", rows: [source(threadId, messageId, id: "\(id)-src")])
                    return ok(["threadId": id, "projectId": "proj_personal", "created": true])
                }
            case "bot_fork_conversation":
                let messageId = input["messageId"] as? String ?? ""
                return lock.withLock {
                    made += 1
                    let id = "thr_demo_fork\(made)"
                    sides.append(Side(threadId: id, sourceThreadId: threadId, messageId: messageId, replies: 0, lastReplyAt: nil, lastReplyRole: nil))
                    let parentTitle = conversations.values.flatMap { $0 }.first { $0.id == threadId }?.title ?? "Main"
                    threads[id] = Thread(title: "\(parentTitle) · fork", rows: [source(threadId, messageId, id: "\(id)-src")])
                    conversations["bot_juniper", default: []].insert(
                        Conversation(id: id, title: "\(parentTitle) · fork", at: Self.now, latest: "Forked here", parent: (threadId, messageId, parentTitle)), at: 1)
                    return ok(["threadId": id, "projectId": "proj_personal"])
                }
            case "bot_conversation_start":
                let request = input["request"] as? [String: Any]
                let text = ((request?["input"] as? [[String: Any]])?.first?["text"] as? String) ?? "New conversation"
                let model = Self.startedModel(request)
                let targetBotId = input["botId"] as? String
                return lock.withLock {
                    made += 1
                    let id = "thr_demo_new\(made)"
                    let title = String(text.prefix(40))
                    threads[id] = Thread(title: title, rows: [Self.row("\(id)-u", "user", text, Self.now, seq: 1)])
                    startedModels[id] = model
                    startedExecutions[id] = ["providerId": request?["providerId"] ?? NSNull(), "model": request?["model"] ?? NSNull(),
                                             "reasoningLevel": request?["reasoningLevel"] ?? NSNull()]
                    if let targetBotId, !targetBotId.isEmpty {
                        conversations[targetBotId, default: []].insert(
                            Conversation(id: id, title: title, at: Self.now, latest: text, model: model), at: 1)
                    }
                    return ok(["threadId": id, "projectId": request?["projectId"] as? String ?? "proj_personal"])
                }
            case "thread_model":
                if let started = lock.withLock({ startedModels[threadId] }) {
                    return ok(["model": ["providerId": started.providerId, "model": started.providerId, "reasoningLevel": "high", "modelName": started.name]])
                }
                return ok(["model": ["providerId": "claude-code", "model": "claude-opus-5-5", "reasoningLevel": "high", "modelName": "Opus 5.5"]])
            case "bot_finish":
                return lock.withLock {
                    finished.insert(threadId)
                    return ok(["state": "finished"])
                }
            case "bot_thread_info":
                return lock.withLock {
                    guard let worker = workers.first(where: { $0.id == threadId }) else { return ok(["info": NSNull()]) }
                    return ok(["info": [
                        "threadId": worker.id, "botId": "bot_juniper", "botName": "Juniper", "kind": "worker", "isMain": false,
                        "title": worker.title, "forkedFrom": NSNull(), "owner": ["threadId": worker.owner.threadId, "title": worker.owner.title],
                        "status": worker.status, "waitingOn": worker.waitingOn ?? NSNull(), "startedAt": Self.now - worker.ago - 600_000,
                        "tag": NSNull(), "branch": worker.branch ?? NSNull(), "archivedAt": NSNull(), "finishedSummary": NSNull(),
                        "finishing": false, "needsYou": NSNull(), "workers": [Any](),
                    ] as [String: Any]])
                }
            case "bot_worker_ask":
                let text = (input["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                return lock.withLock {
                    guard let worker = workers.first(where: { $0.id == threadId }) else {
                        return (400, Data(#"{"ok":false,"error":{"message":"That thread isn't a worker."}}"#.utf8))
                    }
                    asked.append((threadId, text))
                    let owner = worker.owner.threadId
                    if var thread = threads[owner] {
                        let seq = thread.rows.count
                        let now = Self.now
                        thread.rows.append(Self.row("\(owner)-ask\(seq)", "user", "About the worker [\(worker.title)](/threads/\(worker.id)): \(text)", now, seq: seq + 1))
                        thread.rows.append(Self.row("\(owner)-ans\(seq)", "assistant", "\(worker.title) stopped on a bad fixture. I'll restart it with the fix.", now + 1_000, seq: seq + 2))
                        threads[owner] = thread
                    }
                    return ok(["conversationId": owner, "projectId": "proj_personal"])
                }
            case "bot_conversation_approvals":
                return lock.withLock {
                    guard approvalPending, threadId == BotDemo.threadId,
                          let worker = workers.first(where: { $0.id == "thr_demo_w1" }) else { return ok(["approvals": [Any]()]) }
                    return ok(["approvals": [[
                        "worker": ["threadId": worker.id, "title": worker.title, "projectId": "proj_personal"],
                        "approval": approvalView("pending"),
                    ] as [String: Any]]])
                }
            case Studio.Method.pages_create:
                // `-qaPageDemo`: a new page is the demo page (Library's + New page).
                guard ProcessInfo.processInfo.arguments.contains("-qaPageDemo") else { return nil }
                return ok(["page": ["id": PageDemo.id, "title": "Untitled", "icon": "", "position": 0, "createdAt": Self.now, "archived": false] as [String: Any]])
            case "bot_pause", "bot_resume", "bot_stop":
                lock.withLock { juniperState = name == "bot_resume" ? "active" : name == "bot_pause" ? "paused" : "stopped" }
                return ok(["id": "bot_juniper", "name": "Juniper", "state": lock.withLock { juniperState }])
            case "bot_list":
                let includeArchived = input["includeArchived"] as? Bool ?? false
                let oneBot = ProcessInfo.processInfo.arguments.contains("-qaOneBot")
                return lock.withLock {
                    let ids = oneBot ? ["bot_juniper"] : ["bot_juniper", "bot_home", "bot_research"]
                    let bots: [[String: Any]] = ids.compactMap { id in
                        guard !deletedBots.contains(id) else { return nil }
                        let archivedAt = archivedBots[id]
                        if archivedAt != nil && !includeArchived { return nil }
                        return botRecord(id, state: juniperState, archivedAt: archivedAt)
                    }
                    return ok(["bots": bots])
                }
            case "bot_archive":
                let botId = (input["botId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !botId.isEmpty else {
                    return (400, Data(#"{"ok":false,"error":{"message":"botId is required."}}"#.utf8))
                }
                if botId == "bot_juniper" {
                    return (400, Data(#"{"ok":false,"error":{"message":"The primary Bot cannot be archived."}}"#.utf8))
                }
                return lock.withLock {
                    guard ["bot_home", "bot_research"].contains(botId), !deletedBots.contains(botId) else {
                        return (404, Data(#"{"ok":false,"error":{"message":"Bot not found."}}"#.utf8))
                    }
                    let archivedAt = Self.now
                    archivedBots[botId] = archivedAt
                    guard let bot = botRecord(botId, state: juniperState, archivedAt: archivedAt) else {
                        return (404, Data(#"{"ok":false,"error":{"message":"Bot not found."}}"#.utf8))
                    }
                    return ok(["bot": bot, "run": NSNull()])
                }
            case "bot_unarchive":
                let botId = (input["botId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !botId.isEmpty else {
                    return (400, Data(#"{"ok":false,"error":{"message":"botId is required."}}"#.utf8))
                }
                return lock.withLock {
                    guard ["bot_home", "bot_research"].contains(botId), !deletedBots.contains(botId) else {
                        return (404, Data(#"{"ok":false,"error":{"message":"Bot not found."}}"#.utf8))
                    }
                    archivedBots.removeValue(forKey: botId)
                    guard let bot = botRecord(botId, state: juniperState, archivedAt: nil) else {
                        return (404, Data(#"{"ok":false,"error":{"message":"Bot not found."}}"#.utf8))
                    }
                    return ok(["bot": bot, "run": NSNull()])
                }
            case "bot_remove":
                let botId = (input["botId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !botId.isEmpty else {
                    return (400, Data(#"{"ok":false,"error":{"message":"botId is required."}}"#.utf8))
                }
                if botId == "bot_juniper" {
                    return (400, Data(#"{"ok":false,"error":{"message":"The primary Bot cannot be deleted."}}"#.utf8))
                }
                return lock.withLock {
                    guard ["bot_home", "bot_research"].contains(botId), !deletedBots.contains(botId) else {
                        return (404, Data(#"{"ok":false,"error":{"message":"Bot not found."}}"#.utf8))
                    }
                    deletedBots.insert(botId)
                    archivedBots.removeValue(forKey: botId)
                    conversations.removeValue(forKey: botId)
                    return ok(["deleted": true, "botId": botId, "archivedThreads": 1])
                }
            case "bot_make_main", "bot_new_main":
                lock.withLock { mainMadeFrom = threadId.isEmpty ? "new" : threadId }
                return ok(["id": "bot_juniper", "name": "Juniper"])
            case "bot_worker_approval_resolve":
                let decision = input["decision"] as? String ?? ""
                return lock.withLock {
                    guard approvalPending, threadId == "thr_demo_w1", input["interactionId"] as? String == Self.approvalId else {
                        return (400, Data(#"{"ok":false,"error":{"message":"That approval isn't waiting any more."}}"#.utf8))
                    }
                    approvalPending = false
                    if let index = workers.firstIndex(where: { $0.id == threadId }) {
                        workers[index].status = decision == "deny" ? "failed" : "running"
                        workers[index].waitingOn = nil
                        workers[index].ago = 0
                    }
                    if let index = conversations["bot_juniper"]?.firstIndex(where: { $0.main }) {
                        conversations["bot_juniper"]?[index].needs = nil
                    }
                    return ok(["approval": approvalView(decision == "deny" ? "denied" : "approved")])
                }
            case "bot_library":
                let requested = input["botId"] as? String ?? "bot_juniper"
                return ok(["botId": requested, "items": libraryJSON(botId: requested)])
            case "bot_threads_older":
                return lock.withLock {
                    let now = Self.now
                    let finishedRows = conversations.values.flatMap { $0 }.filter { finished.contains($0.id) && trashed[$0.id] == nil }.map { conversation -> [String: Any] in
                        let info = finishedAt[conversation.id] ?? (now, "")
                        return ["threadId": conversation.id, "title": conversation.title, "finishedAt": info.at, "summary": info.summary]
                    }
                    let older: [[String: Any]] = gone.contains("thr_demo_kitchen") || trashed["thr_demo_kitchen"] != nil ? [] : [[
                        "threadId": "thr_demo_kitchen", "title": "Kitchen remodel quotes", "isMain": false, "forkedFrom": NSNull(), "projectId": "proj_personal",
                        "updatedAt": now - 2_000_000_000, "latest": "Three quotes in", "running": false, "needsYou": NSNull(), "mirrored": false,
                    ]]
                    let workers: [[String: Any]] = [
                        ["threadId": "thr_demo_w9", "title": "Flaky fixture hunt", "status": "failed", "ownerConversationId": BotDemo.threadId, "ownerTitle": "Main",
                         "projectId": "proj_personal", "updatedAt": now - 900_000_000, "tag": NSNull(), "branch": NSNull(), "mirrored": false, "sameTitle": 1],
                        ["threadId": "thr_demo_w4", "title": "Release notes", "status": "done", "ownerConversationId": BotDemo.threadId, "ownerTitle": "Main",
                         "projectId": "proj_personal", "updatedAt": now - 300_000_000, "tag": "v0.2", "branch": NSNull(), "mirrored": false, "sameTitle": 1],
                    ]
                    return ok(["botId": "bot_juniper", "conversations": older, "workers": workers, "finished": finishedRows])
                }
            case "bot_finished":
                return lock.withLock {
                    guard finished.contains(threadId), let conversation = conversations.values.flatMap({ $0 }).first(where: { $0.id == threadId }) else {
                        return ok(["finished": NSNull()])
                    }
                    let info = finishedAt[threadId] ?? (Self.now, "")
                    return ok(["finished": ["threadId": threadId, "botId": "bot_juniper", "title": conversation.title, "summary": info.summary,
                                            "startedAt": info.at - 200_000_000, "finishedAt": info.at, "records": 2, "memoryHref": NSNull(), "archived": true] as [String: Any]])
                }
            case "bot_delete_preview" where Self.softDelete:
                return lock.withLock { ok(["workers": workers.filter { $0.owner.threadId == threadId }.count, "keepDays": 30]) }
            case "bot_delete" where Self.softDelete:
                return lock.withLock {
                    let title = conversations.values.flatMap { $0 }.first { $0.id == threadId }?.title ?? "Kitchen remodel quotes"
                    let at = Self.now
                    if trashed[threadId] == nil { trashed[threadId] = (title, at, finished.contains(threadId)) }
                    finished.insert(threadId)
                    return ok(["deleted": ["threadId": threadId, "botId": "bot_juniper", "title": title, "deletedAt": at, "purgeAt": at + 30 * 86_400_000, "workers": 0] as [String: Any]])
                }
            case "bot_restore" where Self.softDelete:
                return lock.withLock {
                    guard let entry = trashed.removeValue(forKey: threadId) else {
                        return (400, Data(#"{"ok":false,"error":{"message":"That conversation isn't in Recently deleted."}}"#.utf8))
                    }
                    if !entry.wasFinished { finished.remove(threadId) }
                    return ok(["ok": true])
                }
            case "bot_deleted" where Self.softDelete:
                return lock.withLock {
                    let list = trashed.sorted { $0.value.at > $1.value.at }.map { id, entry -> [String: Any] in
                        ["threadId": id, "botId": "bot_juniper", "title": entry.title, "deletedAt": entry.at, "purgeAt": entry.at + 30 * 86_400_000, "workers": 0]
                    }
                    return ok(["botId": "bot_juniper", "keepDays": 30, "conversations": list])
                }
            case "bot_delete_preview", "bot_delete", "bot_restore", "bot_deleted":
                return (404, Data(#"{"ok":false,"error":{"message":"Unknown method"}}"#.utf8))
            case "bot_reopen":
                return lock.withLock {
                    finished.remove(threadId)
                    if let index = conversations["bot_juniper"]?.firstIndex(where: { $0.id == threadId }) {
                        conversations["bot_juniper"]?[index].at = Self.now
                    }
                    return ok(["ok": true])
                }
            case "links.resolve":
                let kind = input["kind"] as? String ?? ""
                let id = input["id"] as? String ?? ""
                return lock.withLock {
                    switch kind {
                    case "conversation", "worker":
                        // The burst demo's busy thread is served by its own fixture.
                        if BurstDemo.enabled, id == BurstDemo.threadId { return ok(["found": true, "title": "Busy thread", "spec": NSNull()]) }
                        let title = threads[id]?.title ?? conversations.values.flatMap { $0 }.first { $0.id == id }?.title
                        return ok(["found": title != nil, "title": title ?? NSNull(), "spec": NSNull()])
                    default:
                        return ok(["found": true, "title": NSNull(), "spec": NSNull()])
                    }
                }
            case "designs.getDesign" where DesignDemo.on:
                let design: Any = input["id"] as? String == DesignDemo.id ? DesignDemo.design() : NSNull()
                return ok(["design": design])
            case let method where DesignDemo.on && method.hasPrefix("designs."):
                return DesignDemo.rpc(method, input).map(ok)
            case "bot_get":
                // Home's default is Codex; Research names none, so it starts on the project's defaults.
                switch input["botId"] as? String {
                case "bot_home": return ok(["bot": ["defaultModel": ["providerId": "codex", "model": "gpt-5.2", "reasoningLevel": NSNull()]]])
                case "bot_research": return ok(["bot": ["defaultModel": NSNull()]])
                default: return ok(["bot": ["defaultModel": ["providerId": "claude-code", "model": "claude-opus-5-5", "reasoningLevel": "high"]]])
                }
            case _ where name.hasPrefix("ask.") || name.hasPrefix("profiles."):
                return ask(name, input)
            case _ where MemoryDemo.methods.contains(name):
                return MemoryDemo.shared.respond(name, input, history: lock.withLock { memoryHistory() })
            default:
                return nil
            }
        }

        // MARK: Profiles and Instant chats (Studio's Ask)

        private func seedAsks(now: Double) {
            func ask(_ id: String, _ question: String, _ summary: String, ago: Double, kept: Bool = false) -> [String: Any] {
                ["id": id, "title": question, "question": question, "summary": summary, "used": NSNull(), "tier": "fast",
                 "providerId": "codex", "model": "gpt-5.2", "modelLabel": "GPT-5.2", "tools": ["web"], "contextThreadId": NSNull(),
                 "contextTitle": NSNull(), "origin": "new", "turns": 1, "kept": kept, "keptThreadId": kept ? id : NSNull(),
                 "profileId": "instant", "handedOffTo": kept ? "work" : NSNull(), "waiting": NSNull(), "addedTo": [String](),
                 "createdAt": now - ago - 60_000, "updatedAt": now - ago]
            }
            asks = [
                ask("thr_demo_ask_pan", "Is a carbon steel pan oven safe?", "Yes, to about 315 °C. Skip pans with wooden handles.", ago: 1_200_000),
                ask("thr_demo_ask_rain", "Does it rain much in Lisbon in November?", "About 100 mm, over 10 wet days.", ago: 90_000_000),
                ask("thr_demo_handed", "Draft the release notes for 1.4", "Grouped by what people will notice.", ago: 180_000_000, kept: true),
            ]
            threads["thr_demo_ask_pan"] = Thread(title: "Is a carbon steel pan oven safe?", rows: [
                Self.message("pan-u1", "user", "Is a carbon steel pan oven safe?", now - 1_260_000, seq: 1),
                Self.row("pan-a1", "assistant", "**Yes, to about 315 °C.** Carbon steel has no coating to burn off, so the pan itself is fine; the handle is the limit. Skip pans with wooden or plastic handles.", now - 1_200_000, seq: 2),
            ])
            threads["thr_demo_ask_rain"] = Thread(title: "Does it rain much in Lisbon in November?", rows: [
                Self.message("rain-u1", "user", "Does it rain much in Lisbon in November?", now - 90_060_000, seq: 1),
                Self.row("rain-a1", "assistant", "About 100 mm over roughly 10 wet days. It's the wettest month, but most showers pass quickly.", now - 90_000_000, seq: 2),
            ])
            threads["thr_demo_handed"] = Thread(title: "Draft the release notes for 1.4", rows: [
                Self.message("rel-h-u", "user", "Draft the release notes for 1.4", now - 180_060_000, seq: 5),
                Self.row("rel-h-a", "assistant", "Here's a first draft in the repo's CHANGELOG, grouped by what people will notice. I left the migration note for you to check.", now - 180_000_000, seq: 6),
            ])
            handoffs["thr_demo_handed"] = ["seq": 5, "profile": ["name": "Work", "icon": "✳"], "bot": "Juniper", "inPlace": true,
                                           "earlier": [["question": "Draft the release notes for 1.4",
                                                        "answer": "I can only read here. Hand off to thread and I'll write them into CHANGELOG.md."]]]
        }

        private static func profilesJSON() -> [String: Any] {
            ["profiles": [
                ["id": "instant", "name": "Instant", "icon": "ϟ", "description": "Quick answers with web search. Reads, never changes.",
                 "model": ["kind": "auto", "fast": "", "strong": ""], "webSearch": true, "changes": "off", "bot": "none",
                 "workspace": "none", "inSidebar": false, "handOffTo": "work"],
                ["id": "work", "name": "Work", "icon": "✳", "description": "A conversation with your Bot. Can change things.",
                 "model": ["kind": "bot"], "webSearch": true, "changes": "default", "bot": "primary", "workspace": "bot",
                 "inSidebar": true, "handOffTo": NSNull()],
                ["id": "chores", "name": "Chores", "icon": "⌂", "description": "Errands with the Home Bot, on GPT-5.2.",
                 "model": ["kind": "fixed", "providerId": "codex", "model": "gpt-5.2", "reasoningLevel": "low"], "webSearch": true,
                 "changes": "auto", "bot": "bot_home", "workspace": "bot", "inSidebar": true, "handOffTo": NSNull()],
            ], "newDefault": profilesMode == "instant" ? "instant" : "work", "notice": NSNull()]
        }

        private func ask(_ name: String, _ input: [String: Any]) -> (Int, Data)? {
            switch name {
            case "profiles.get":
                return Self.profilesMode == "off" ? nil : ok(Self.profilesJSON())
            case "ask.list":
                let words = (input["query"] as? String ?? "").lowercased().split(separator: " ").map(String.init)
                return lock.withLock {
                    let found = asks.filter { ask in
                        let text = ["title", "question", "summary"].compactMap { ask[$0] as? String }.joined(separator: " ").lowercased()
                        return words.allSatisfy { text.contains($0) }
                    }
                    return ok(["asks": Array(found.prefix(input["limit"] as? Int ?? 20))])
                }
            case "ask.start":
                let text = (input["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let answer = text.lowercased().contains("squash")
                    ? "**About 40 minutes** at 200 °C, cut side down, until a knife slides in easily.\n\nSmaller wedges take 25 to 30 minutes."
                    : "Here's the short answer, from three sources on the web."
                return lock.withLock {
                    made += 1
                    let id = "thr_demo_ask\(made)"
                    let now = Self.now
                    threads[id] = Thread(title: String(text.prefix(80)), rows: [
                        Self.message("\(id)-u1", "user", text, now, seq: 1),
                        Self.row("\(id)-a1", "assistant", answer, now + 1_000, seq: 2),
                    ])
                    let view: [String: Any] = ["id": id, "title": String(text.prefix(80)), "question": text, "summary": "About 40 minutes",
                                               "origin": "new", "kept": false, "keptThreadId": NSNull(), "profileId": input["profileId"] ?? "instant",
                                               "createdAt": now, "updatedAt": now]
                    asks.insert(view, at: 0)
                    asked.append((id, text))
                    return ok(["ask": view, "threadId": id])
                }
            case "ask.isAsk":
                let threadId = input["threadId"] as? String ?? ""
                return lock.withLock {
                    guard let ask = asks.first(where: { $0["id"] as? String == threadId }) else { return ok(["ask": false]) }
                    let kept = ask["kept"] as? Bool == true
                    return ok(["ask": true, "instant": !kept, "id": threadId, "handoff": kept ? handoffs[threadId] ?? NSNull() : NSNull()])
                }
            case "ask.handOff":
                let id = input["id"] as? String ?? ""
                return lock.withLock {
                    guard let index = asks.firstIndex(where: { $0["id"] as? String == id }) else {
                        return (404, Data(#"{"error":{"message":"No ask."}}"#.utf8))
                    }
                    let question = asks[index]["question"] as? String ?? ""
                    let answer = threads[id]?.rows.last { $0["role"] as? String == "assistant" }?["text"] as? String ?? ""
                    asks[index]["kept"] = true
                    asks[index]["keptThreadId"] = id
                    let now = Self.now
                    let seq = (threads[id]?.rows.count ?? 0) + 1
                    // BB's timeline starts again at the move: the hand-off's message, and Work's answer.
                    threads[id] = Thread(title: threads[id]?.title ?? question, rows: [
                        Self.message("\(id)-h-u", "user", question, now, seq: seq),
                        Self.row("\(id)-h-a", "assistant", "Picked this up as Juniper. I'll carry on in this conversation and can change things now.", now + 1_000, seq: seq + 1),
                    ])
                    handoffs[id] = ["seq": seq, "profile": ["name": "Work", "icon": "✳"], "bot": "Juniper", "inPlace": true,
                                    "earlier": [["question": question, "answer": answer]]]
                    conversations["bot_juniper", default: []].insert(
                        Conversation(id: id, title: threads[id]?.title ?? question, at: now, latest: "Picked this up as Juniper."), at: 1)
                    return ok(["threadId": id, "inPlace": true])
                }
            default:
                return nil
            }
        }

        /// A user's message with its own event sequence, as BB's timeline rows carry it.
        private static func message(_ id: String, _ role: String, _ text: String, _ at: Double, seq: Int) -> [String: Any] {
            row(id, role, text, at, seq: seq).merging(["messageSeq": seq]) { $1 }
        }

        /// The Bot's conversations as Memory's History lists them; under the lock.
        private func memoryHistory() -> [MemoryDemo.Conversation] {
            (conversations["bot_juniper"] ?? []).filter { !gone.contains($0.id) && trashed[$0.id] == nil }.map { conversation in
                let done = finished.contains(conversation.id) ? finishedAt[conversation.id] : nil
                let text = (threads[conversation.id]?.rows ?? []).compactMap { $0["text"] as? String }
                return MemoryDemo.Conversation(id: conversation.id, title: conversation.title, main: conversation.main, at: conversation.at,
                                               latest: conversation.latest, archivedAt: done?.at, summary: done?.summary, messages: text)
            }
        }

        private func approvalView(_ state: String) -> [String: Any] {
            ["id": Self.approvalId, "state": state, "title": "Push to origin", "short": "git push origin bb-studio-native",
             "lines": ["Command: git push origin bb-studio-native", "Cwd: ~/code/bb-studio-native"], "decisions": ["deny", "allow_once"]]
        }

        private func source(_ threadId: String, _ messageId: String, id: String) -> [String: Any] {
            let text = threads[threadId]?.rows.first { $0["id"] as? String == messageId }?["text"] as? String
                ?? BotDemo.current?.rows.first { $0.id == messageId }?.text ?? ""
            return Self.row(id, "assistant", text, Self.now - 60_000, seq: 1)
        }

        /// A Bot's conversation has no parent thread, as in Studio (a thread with one is an agent's); the rest hang off Main.
        private func parent(of id: String) -> Any {
            let conversation = id == "thr_demo_kitchen" || conversations.values.contains { list in list.contains { $0.id == id } }
                || asks.contains { $0["id"] as? String == id }
            return conversation ? NSNull() : BotDemo.threadId
        }

        private func thread(_ id: String) -> [String: Any] {
            lock.withLock {
                ["id": id, "projectId": "proj_personal", "providerId": "claude-code", "title": threads[id]?.title ?? "Thread",
                 "status": threads[id]?.status ?? "idle", "createdAt": 1, "updatedAt": Self.now, "parentThreadId": parent(of: id)]
            }
        }

        private func timeline(_ id: String) -> [String: Any] {
            lock.withLock {
                let rows = threads[id]?.rows ?? []
                return ["rows": rows, "maxSeq": rows.count, "timelinePage": ["hasOlderRows": false]]
            }
        }

        private func send(_ id: String, _ input: [String: Any]) -> (Int, Data) {
            let text = (input["input"] as? [[String: Any]])?.compactMap { $0["text"] as? String }.first ?? ""
            lock.withLock {
                let now = Self.now
                var thread = threads[id] ?? Thread(title: "Thread", rows: [])
                let seq = thread.rows.count
                thread.rows.append(Self.row("\(id)-u\(seq)", "user", text, now, seq: seq + 1))
                thread.rows.append(Self.row("\(id)-a\(seq)", "assistant", "Noted. I'll keep this here so Main stays clear.", now + 1_000, seq: seq + 2))
                threads[id] = thread
                if let index = sides.firstIndex(where: { $0.threadId == id }) {
                    sides[index].replies += 2
                    sides[index].lastReplyAt = now + 1_000
                    sides[index].lastReplyRole = "assistant"
                }
            }
            return json(["ok": true, "delivery": "sent"])
        }

        private static func workerThread(_ worker: Worker, now: Double) -> Thread {
            let start = now - worker.ago - 600_000
            func command(_ id: String, _ command: String, _ output: String, _ at: Double, status: String = "completed") -> [String: Any] {
                ["id": id, "kind": "work", "workKind": "command", "status": status, "title": "Ran a command", "command": command,
                 "output": output, "createdAt": at]
            }
            var rows: [[String: Any]] = [
                ["id": "\(worker.id)-brief", "kind": "conversation", "role": "user", "initiator": "agent", "createdAt": start, "sourceSeqEnd": 1,
                 "text": "\(worker.title): work on it in its own branch, keep the old routes working, and ask before pushing."],
                row("\(worker.id)-a1", "assistant", "Reading the code first.", start + 60_000, seq: 2),
                ["id": "\(worker.id)-t1", "kind": "work", "workKind": "tool", "toolName": "Read", "title": "Read 14 files", "status": "completed", "createdAt": start + 90_000],
                command("\(worker.id)-c1", "pnpm gen:contracts", "367 methods", start + 200_000),
            ]
            switch worker.status {
            case "running":
                rows.append(command("\(worker.id)-c2", "scripts/render-stills.sh", "", now - 30_000, status: "running"))
                return Thread(title: worker.title, rows: rows, status: "active")
            case "failed":
                rows.append(command("\(worker.id)-c2", "scripts/test.sh", "212 passed, 3 failed", now - worker.ago - 60_000, status: "failed"))
                rows.append(row("\(worker.id)-a2", "assistant", "Three tests fail on the question fixture. Stopping here.", now - worker.ago, seq: 3))
                return Thread(title: worker.title, rows: rows, status: "error")
            default:
                rows.append(command("\(worker.id)-c2", "scripts/test.sh", "212 passed", now - worker.ago - 60_000))
                rows.append(row("\(worker.id)-a2", "assistant", "The bridge is on the Studio contract. Old routes map through the new router.", now - worker.ago, seq: 3))
                return Thread(title: worker.title, rows: rows)
            }
        }

        private func libraryJSON(botId: String = "bot_juniper") -> [[String: Any]] {
            let now = Self.now
            func item(_ plugin: String, _ id: String, _ title: String, _ kind: String, _ type: String, _ ago: Double, botId owner: String, madeIn: (String, String, String, String?, String?)?) -> [String: Any] {
                let segment = ["page", "whiteboard", "design"].contains(kind) ? "pages" : "apps"
                return ["pluginId": plugin, "id": id, "title": title, "kind": kind, "type": type, "href": "/plugins/studio/studio/\(segment)/\(id)",
                        "updatedAt": now - ago, "createdAt": now - ago - 60_000, "botId": owner,
                        "madeIn": madeIn.map { m -> Any in ["threadId": m.0, "title": m.1, "kind": m.2, "conversationId": m.3.map { $0 as Any } ?? NSNull(), "conversationTitle": m.4.map { $0 as Any } ?? NSNull()] } ?? NSNull()]
            }
            let main = (BotDemo.threadId, "Main", "conversation", Optional(BotDemo.threadId), Optional("Main"))
            let worker = ("thr_demo_w2", "Theme stills renderer", "worker", Optional(BotDemo.threadId), Optional("Main"))
            let interview = ("thr_demo_interview", "Launch prep", "conversation", Optional("thr_demo_interview"), Optional("Launch prep"))
            let homeMain = ("thr_home_main", "Main", "conversation", Optional("thr_home_main"), Optional("Main"))
            let all: [[String: Any]] = [
                item("pages", "pg_demo_trip", "Lisbon itinerary", "page", "doc", 600_000, botId: "bot_juniper", madeIn: main),
                item("pages", "pg_demo_groceries", "Weekly groceries", "page", "doc", 900_000, botId: "bot_home", madeIn: homeMain),
                item("artifacts", "art_demo_still1", "Event Horizon still 1.png", "artifact", "artifact", 1_200_000, botId: "bot_juniper", madeIn: worker),
                item("artifacts", "art_demo_still2", "Event Horizon still 2.png", "artifact", "artifact", 1_300_000, botId: "bot_juniper", madeIn: worker),
                item("artifacts", "art_demo_still3", "Event Horizon still 3.png", "artifact", "artifact", 1_400_000, botId: "bot_juniper", madeIn: worker),
                item("design", "dsn_demo_home", "Phone home screen", "design", "design", 5_000_000, botId: "bot_juniper", madeIn: main),
                item("pages", "pg_demo_questions", "Mock interview questions", "page", "doc", 7_000_000, botId: "bot_juniper", madeIn: interview),
                item("excalidraw", "drw_demo_arch", "System design sketch", "whiteboard", "whiteboard", 8_000_000, botId: "bot_juniper", madeIn: interview),
                item("minis", "mini_demo_pack", "Packing list", "app", "mini", 100_000_000, botId: "bot_juniper", madeIn: nil),
            ]
            if botId == "*" { return all }
            return all.filter { ($0["botId"] as? String) == botId }
        }

        private static func row(_ id: String, _ role: String, _ text: String, _ at: Double, seq: Int) -> [String: Any] {
            ["id": id, "kind": "conversation", "role": role, "text": text, "createdAt": at, "sourceSeqEnd": seq]
        }

        private func ok(_ result: Any) -> (Int, Data) { json(["ok": true, "result": result]) }

        private func envelope(raw: Data) -> (Int, Data) {
            (200, Data(#"{"ok":true,"result":"#.utf8) + raw + Data("}".utf8))
        }

        private func json(_ value: Any) -> (Int, Data) {
            (200, (try? JSONSerialization.data(withJSONObject: value)) ?? Data("{}".utf8))
        }
    }
}
#endif
