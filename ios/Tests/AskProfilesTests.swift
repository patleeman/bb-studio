import XCTest
@testable import BBShared
@testable import BBStudio

/// Profiles and Instant chats (`Shared/AskProfiles.swift`): Studio's
/// `profiles.get`, `ask.*` shapes decode (older and newer ones too), New
/// picks and presets as the desktop's New page does, the calls go to
/// Studio's methods with what they need, and a handed-off chat's divider
/// lands above the message that continued it.
final class AskProfilesTests: XCTestCase {
    private actor Calls {
        var made: [(path: String, body: [String: Any])] = []
        func append(_ path: String, _ body: Data?) {
            made.append((path, body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]))
        }
    }

    private func client(_ result: String) -> (BBClient, Calls) {
        let client = BBClient(baseURL: URL(string: "https://ask.invalid")!)
        let calls = Calls()
        client.transport = { _, path, body in
            await calls.append(path, body)
            return (200, Data(#"{"ok":true,"result":\#(result)}"#.utf8))
        }
        return (client, calls)
    }

    /// `profiles.get` as Studio answers it (src/ask/profiles.ts defaultProfiles, plus one of the user's).
    private let profilesJSON = #"""
        {"profiles":[
          {"id":"instant","name":"Instant","icon":"ϟ","description":"Quick answers with web search. Reads, never changes.",
           "model":{"kind":"auto","fast":"","strong":""},"webSearch":true,"changes":"off","bot":"none","workspace":"none","inSidebar":false,"handOffTo":"work"},
          {"id":"work","name":"Work","icon":"✳","description":"A conversation with your Bot. Can change things.",
           "model":{"kind":"bot"},"webSearch":true,"changes":"default","bot":"primary","workspace":"bot","inSidebar":true,"handOffTo":null},
          {"id":"chores","name":"Chores","icon":"⌂","description":"","model":{"kind":"fixed","providerId":"codex","model":"gpt-5.2","reasoningLevel":"low"},
           "webSearch":true,"changes":"auto","bot":"bot_home","workspace":"bot","inSidebar":true,"handOffTo":null}
        ],"newDefault":"instant","notice":null}
        """#

    func testProfilesDecodeAndNewOpensOnTheDefault() async throws {
        let (client, calls) = client(profilesJSON)
        let settings = try await client.askProfiles()
        XCTAssertEqual(settings.profiles.map(\.id), ["instant", "work", "chores"])
        XCTAssertEqual(settings.defaultProfile?.id, "instant")
        XCTAssertTrue(settings.profiles[0].readOnly)
        XCTAssertFalse(settings.profiles[1].readOnly)
        XCTAssertEqual(settings.profiles[0].label, "ϟ Instant")
        XCTAssertEqual(settings.profiles[1].label, "✳\u{FE0E} Work", "drawn as text, not the green emoji tile")
        XCTAssertEqual(settings.profiles[2].glyph, "⌂")
        XCTAssertEqual(AskProfile(id: "x", name: "X", icon: "✳️").glyph, "✳️", "written as an emoji: kept one")
        XCTAssertEqual(AskProfile(id: "x", name: "X", icon: "🍳").glyph, "🍳")
        XCTAssertEqual(AskProfile(id: "x", name: "X", icon: "").label, "• X")
        XCTAssertEqual(settings.shown(nil)?.id, "instant", "nothing picked: the default")
        XCTAssertEqual(settings.shown("gone")?.id, "instant", "a profile that's gone: the default")
        XCTAssertEqual(settings.shown("work")?.id, "work")
        let made = await calls.made
        XCTAssertEqual(made.map(\.path), ["/api/v1/plugins/studio/rpc/profiles.get"])
    }

    func testAProfileMissingFieldsStillDecodes() throws {
        let profile = try JSONDecoder().decode(AskProfile.self, from: Data(#"{"id":"x"}"#.utf8))
        XCTAssertEqual(profile.name, "x")
        XCTAssertEqual(profile.model.kind, "bot")
        XCTAssertEqual(profile.bot, "none")
        XCTAssertFalse(profile.readOnly)
    }

    func testShiftTabCyclesAndWraps() {
        let settings = AskProfileSettings.fallback
        XCTAssertEqual(settings.next(after: "instant"), "work")
        XCTAssertEqual(settings.next(after: "work"), "instant", "wraps")
        XCTAssertEqual(settings.next(after: "work", step: -1), "instant")
        XCTAssertEqual(settings.next(after: "gone"), "instant", "from an unknown one: the first")
        XCTAssertNil(AskProfileSettings(profiles: [settings.profiles[0]], newDefault: "instant").next(after: "instant"), "one profile: nothing to switch to")
    }

    func testHandOffGoesToANamedProfileThatCanChangeThings() {
        var settings = AskProfileSettings.fallback
        XCTAssertEqual(settings.handOffTarget("instant")?.id, "work")
        settings.profiles[0].handOffTo = nil
        XCTAssertEqual(settings.handOffTarget("instant")?.id, "work", "none named: the first that can change things")
    }

    func testPresetsFollowTheProfile() throws {
        let settings = try JSONDecoder().decode(AskProfileSettings.self, from: Data(profilesJSON.utf8))
        let botDefault = ExecutionChoice(providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high")
        XCTAssertEqual(NewConversationProfile.preset(settings.profile("work"), bot: botDefault), botDefault, "Work: the Bot's default model")
        XCTAssertEqual(NewConversationProfile.preset(settings.profile("chores"), bot: botDefault),
                       ExecutionChoice(providerId: "codex", model: "gpt-5.2", reasoningLevel: "low", permissionMode: "auto"),
                       "a fixed model and the profile's permission")
        XCTAssertEqual(NewConversationProfile.preset(nil, bot: botDefault), botDefault, "no profiles: as before")
        XCTAssertNil(settings.profile("work")?.permissionMode, "\"default\" leaves it to BB")
        XCTAssertEqual(NewConversationProfile.instantLabel(settings.profile("instant")!), "Auto")
        XCTAssertEqual(NewConversationProfile.botId(settings.profile("work")!, shown: "bot_juniper"), "bot_juniper", "primary: the Bot New was opened for")
        XCTAssertEqual(NewConversationProfile.botId(settings.profile("chores")!, shown: "bot_juniper"), "bot_home")
        XCTAssertEqual(NewConversationProfile.botId(settings.profile("instant")!, shown: "bot_juniper"), "")
    }

    func testStartGoesThroughStudioWithTheProfile() async throws {
        let (client, calls) = client(#"{"ask":{"id":"thr_a","title":"Roast time","question":"Roast time","summary":"","kept":false,"keptThreadId":null,"updatedAt":5},"threadId":"thr_a"}"#)
        let started = try await client.askStart(text: "Roast time", profileId: "instant")
        XCTAssertEqual(started.threadId, "thr_a")
        XCTAssertEqual(started.ask?.title, "Roast time")
        let made = await calls.made
        XCTAssertEqual(made.first?.path, "/api/v1/plugins/studio/rpc/ask.start")
        XCTAssertEqual(made.first?.body["text"] as? String, "Roast time")
        XCTAssertEqual(made.first?.body["profileId"] as? String, "instant")
        XCTAssertEqual(made.first?.body["origin"] as? String, "new")
        XCTAssertEqual(Set(made.first?.body.keys.map { $0 } ?? []), ["text", "profileId", "origin"],
                       "nothing about how it runs: Studio decides its sandbox and tools")
    }

    func testListSendsTheQueryOnlyWhenThereIsOne() async throws {
        let (client, calls) = client(#"{"asks":[{"id":"thr_a","title":"Rain","question":"Rain","summary":"100 mm","kept":true,"keptThreadId":"thr_b","updatedAt":5,"waiting":null}]}"#)
        let chats = try await client.askList()
        _ = try await client.askList(query: "  rain ")
        XCTAssertEqual(chats.first?.opens, "thr_b", "handed off: it opens as the thread it became")
        XCTAssertEqual(chats.first?.detail, "Handed off →")
        let made = await calls.made
        XCTAssertNil(made[0].body["query"], "no query: the recent ones")
        XCTAssertEqual(made[0].body["limit"] as? Int, 20)
        XCTAssertEqual(made[1].body["query"] as? String, "rain")
    }

    func testAChatRowSaysWhatItWaitsOn() throws {
        var chat = AskChat(id: "thr_a", title: "Q", summary: "An answer", updatedAt: 0)
        XCTAssertEqual(chat.detail, "An answer")
        chat.waiting = "approval"
        XCTAssertEqual(chat.detail, "Waiting for approval")
        chat.waiting = "question"
        XCTAssertEqual(chat.detail, "Waiting for your answer")
        chat.origin = "btw"
        XCTAssertEqual(chat.rowTitle, "btw: Q")
        XCTAssertEqual(chat.opens, "thr_a")
    }

    func testIsAskAndHandOff() async throws {
        let (client, calls) = client(#"{"ask":true,"instant":true,"id":"thr_a","handoff":null}"#)
        let info = try await client.askInfo(threadId: "thr_a")
        XCTAssertTrue(info.handsOff)
        XCTAssertNil(info.handoff)
        let made = await calls.made
        XCTAssertEqual(made.first?.path, "/api/v1/plugins/studio/rpc/ask.isAsk")
        XCTAssertEqual(made.first?.body["threadId"] as? String, "thr_a")

        let none = try JSONDecoder().decode(AskInfo.self, from: Data(#"{"ask":false}"#.utf8))
        XCTAssertEqual(none, .none)
        XCTAssertFalse(none.handsOff)

        let (handing, handCalls) = self.client(#"{"threadId":"thr_a","inPlace":true}"#)
        let result = try await handing.askHandOff(id: "thr_a")
        XCTAssertEqual(result.threadId, "thr_a")
        XCTAssertTrue(result.inPlace)
        let handMade = await handCalls.made
        XCTAssertEqual(handMade.first?.path, "/api/v1/plugins/studio/rpc/ask.handOff")
        XCTAssertEqual(handMade.first?.body["id"] as? String, "thr_a")
    }

    func testTheDividerReadsAsTheDesktopsAndSitsOnItsMessage() throws {
        let mark = try JSONDecoder().decode(HandoffMark.self, from: Data(#"""
            {"seq":5,"profile":{"name":"Work","icon":"✳"},"bot":"Juniper","inPlace":true,"earlier":[{"question":"Q","answer":"A"}]}
            """#.utf8))
        XCTAssertEqual(mark.text, "Handed off to Work · now a conversation with Juniper")
        XCTAssertEqual(HandoffMark(seq: 1).text, "Handed off")
        XCTAssertEqual(mark.earlier, [.init(question: "Q", answer: "A")])
        XCTAssertEqual(String(HandoffDivider.inline("**About 40 minutes** at 200 °C").characters), "About 40 minutes at 200 °C",
                       "an earlier answer's Markdown is drawn, not shown")

        let rows = try JSONDecoder().decode([TimelineRow].self, from: Data(#"""
            [{"id":"u4","kind":"conversation","role":"user","text":"old","messageSeq":3},
             {"id":"a4","kind":"conversation","role":"assistant","text":"x","messageSeq":4},
             {"id":"u5","kind":"conversation","role":"user","text":"Q","messageSeq":5}]
            """#.utf8))
        XCTAssertEqual(rows[2].messageSeq, 5, "BB's rows carry the message's sequence")
        XCTAssertEqual(mark.anchor(in: rows, startLoaded: true), "u5")
        XCTAssertNil(HandoffMark(seq: 9).anchor(in: rows, startLoaded: true), "not loaded yet: no divider")

        // An older BB without sequences: the first of yours, once the start is loaded.
        let bare = rows.map { row -> TimelineRow in var row = row; row.messageSeq = nil; return row }
        XCTAssertEqual(mark.anchor(in: bare, startLoaded: true), "u4")
        XCTAssertNil(mark.anchor(in: bare, startLoaded: false))

        let items = rows.map { TimelineItem.message($0) }
        let shown = ThreadTranscriptRow.thread(items: items, hasOlder: false, unread: nil, match: nil, editableId: nil,
                                               pending: [], interactions: [], working: false, thinking: nil, handoff: mark)
        let marked = shown.compactMap { row -> String? in
            if case .item(let item, let state) = row, state.handoff != nil { return item.id }
            return nil
        }
        XCTAssertEqual(marked, ["u5"], "the divider goes above the hand-off's message only")
    }
}
