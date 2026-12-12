import XCTest
@testable import BBShared
@testable import BBStudio

/// The posture from the window, the screen and the hinge; Home beside or
/// over the conversation; and the Router's tabs (round 8).
final class ShellPostureTests: XCTestCase {
    private let iPhone = CGSize(width: 402, height: 874)
    private let outer = ShellPosture.foldedScreen
    private let inner = CGSize(width: 951, height: 669)
    private let upright = CGSize(width: 669, height: 951)

    func testPostureFromTheWindowScreenAndHinge() {
        XCTAssertEqual(ShellPosture.resolve(window: iPhone, screen: iPhone, phone: true, hinge: nil), .phone)
        XCTAssertEqual(ShellPosture.resolve(window: outer, screen: outer, phone: true, hinge: .closed), .folded)
        // Review S4: turned sideways, still the folded Duo (not an iPhone).
        let sideways = CGSize(width: outer.height, height: outer.width)
        XCTAssertEqual(ShellPosture.resolve(window: sideways, screen: sideways, phone: true, hinge: nil), .folded)
        XCTAssertEqual(ShellPosture.resolve(window: inner, screen: inner, phone: true, hinge: .partiallyOpen), .book)
        XCTAssertEqual(ShellPosture.resolve(window: inner, screen: inner, phone: true, hinge: .fullyOpen), .flat)
        XCTAssertEqual(ShellPosture.resolve(window: inner, screen: inner, phone: true, hinge: nil), .book,
                       "no hinge to read: the half-open book, the Duo's resting posture")
        XCTAssertEqual(ShellPosture.resolve(window: upright, screen: upright, phone: true, hinge: .fullyOpen), .vertical)
        XCTAssertEqual(ShellPosture.resolve(window: CGSize(width: 468, height: 669), screen: inner, phone: true, hinge: .fullyOpen), .phone,
                       "beside another app in iOS's split: one column")
        XCTAssertEqual(ShellPosture.resolve(window: CGSize(width: 1180, height: 820), screen: .zero, phone: false, hinge: nil), .flat,
                       "a wide iPad")
        XCTAssertEqual(ShellPosture.resolve(window: inner, screen: inner, phone: true, hinge: nil, forced: .flat), .flat, "-qaPosture")
    }

    func testWhatEachPostureLaysOut() {
        XCTAssertEqual(ShellPosture.allCases.filter(\.splitsWorkbench), [.book, .flat])
        XCTAssertEqual(ShellPosture.allCases.filter(\.largeType), [.vertical])
    }

    /// Review B1: anything pushed (not only a conversation) closes the
    /// Conversations list over the conversation, through `Router.path`.
    @MainActor func testEveryPushClosesTheListOverTheConversation() {
        for route: Route in [.place(.memory), .thread(id: "thr_w"), .settings, .studio, .conversation(id: "thr_c")] {
            let router = Router()
            router.listPane.toggle(fits: false)
            XCTAssertTrue(router.listPane.shown(fits: false))
            router.path = [route]
            XCTAssertFalse(router.listPane.shown(fits: false), "\(route) closes the list over the conversation")
        }
        let router = Router()
        router.path = [.conversation(id: "thr_c")]
        router.listPane.toggle(fits: false)
        router.openConversation("thr_c")
        XCTAssertFalse(router.listPane.shown(fits: false), "the same conversation picked again")
        router.listPane.toggle(fits: false)
        router.path = []
        XCTAssertTrue(router.listPane.shown(fits: false), "back to the list keeps the list")
    }

    /// Library is a tab; Memory is a place inside Conversations, as on the
    /// desktop: it pushes on Conversations' stack, and what it opens pushes
    /// over it, never twice in a row.
    @MainActor func testMemoryPushesOnConversationsAndLibraryIsATab() {
        XCTAssertEqual(ShellTab.allCases, [.new, .home, .conversations, .library, .search], "no Memory tab")
        let router = Router()
        router.tab = .search
        router.open(item: .page(.memory))
        XCTAssertEqual(router.tab, .conversations)
        XCTAssertEqual(router.path, [.place(.memory)], "pushed over Conversations")
        router.push(.memorySkill(botId: "b", name: "s"))
        XCTAssertEqual(router.path, [.place(.memory), .memorySkill(botId: "b", name: "s")])
        router.push(.memorySkill(botId: "b", name: "s"))
        XCTAssertEqual(router.path.count, 2, "a double tap pushes once")
        router.path.removeLast(2)
        XCTAssertEqual(router.path, [], "Back twice returns to the list")
        router.open(item: .page(.library))
        XCTAssertEqual(router.tab, .library)
        XCTAssertEqual(router.path, [], "not pushed over Conversations")
        router.open(item: .page(.archive))
        XCTAssertEqual(router.tab, .conversations)
        XCTAssertEqual(router.path, [.place(.archive)], "Archive opens over Conversations")
        router.tab = .library
        router.openConversation("thr_c")
        XCTAssertEqual(router.tab, .conversations, "a conversation opens in Conversations, a push's too")
        XCTAssertEqual(router.path, [.conversation(id: "thr_c")])
    }

    /// Home is the feed alone: an item opens over it (one replaces another),
    /// and `bbstudio://feed` opens Home, with the item when it names one.
    @MainActor func testFeedItemsOpenOnHome() {
        let router = Router()
        router.tab = .conversations
        router.follow(.route(.feedItem(id: "fd_1")), store: BotSpacesStore(serverURL: URL(string: "http://feed-home.test")!))
        XCTAssertEqual(router.tab, .home)
        XCTAssertEqual(router.feedPath, [.feedItem(id: "fd_1")])
        XCTAssertEqual(router.path, [], "Conversations' stack untouched")
        router.feed("fd_2")
        XCTAssertEqual(router.feedPath, [.feedItem(id: "fd_2")], "one item replaces another")
        router.feed(nil)
        XCTAssertEqual(router.feedPath, [], "just the feed")
        XCTAssertEqual(AppModel.destination(URL(string: "bbstudio://feed/fd_3")!, id: "fd_3"), .feed("fd_3"))
        XCTAssertEqual(AppModel.destination(URL(string: "bbstudio://feed")!, id: nil), .feed(nil))
    }

    /// A list's row on the shown tab sets the screen over the list, replacing the one before.
    @MainActor func testARowReplacesTheScreenOverItsList() {
        let router = Router()
        router.tab = .library
        router.select(.page(id: "p1"))
        router.select(.page(id: "p2"))
        XCTAssertEqual(router.libraryPath, [.page(id: "p2")])
        XCTAssertEqual(router.selected, .page(id: "p2"))
    }

    /// The Bot menu's Memory item: Core's budget and the skills Memory has, quietly.
    func testTheBotMenusMemoryLine() {
        let core = MemoryCore(skills: [], chars: 1420, cap: 2000, over: false)
        let skill = { (name: String, state: String?) in MemorySkill(name: name, description: "", updatedAt: 0, state: state) }
        let core1 = MemorySkill(name: "core", description: "", updatedAt: 0, alwaysOn: true)
        let skills = (0..<12).map { skill("s\($0)", nil) } + [skill("old", "archived"), core1]
        XCTAssertEqual(MemoryBudget.summary(core: core, skills: skills), "1,420 / 2,000 · 12 skills")
        XCTAssertEqual(MemoryBudget.summary(core: nil, skills: [skill("one", "stale")]), "1 skill")
        XCTAssertEqual(MemoryBudget.summary(core: core, skills: nil), "1,420 / 2,000")
        XCTAssertNil(MemoryBudget.summary(core: nil, skills: nil), "nothing loaded yet: the name alone")
    }

    /// The menu warns from 95% of Core's cap, so a full Core isn't lost behind a tap.
    func testTheBotMenuWarnsWhenMemoryIsNearlyFull() {
        let core = { (chars: Int) in MemoryCore(skills: [], chars: chars, cap: 2000, over: chars > 2000) }
        XCTAssertNil(MemoryBudget.warning(nil), "nothing loaded yet")
        XCTAssertNil(MemoryBudget.warning(core(1899)), "under 95%")
        XCTAssertEqual(MemoryBudget.warning(core(1900)), "Nearly full")
        XCTAssertEqual(MemoryBudget.warning(core(1971)), "Nearly full")
        XCTAssertEqual(MemoryBudget.warning(core(2000)), "Nearly full", "at the cap")
        XCTAssertEqual(MemoryBudget.warning(core(2001)), "Over the limit")
        XCTAssertNil(MemoryBudget.warning(MemoryCore(skills: [], chars: 0, cap: 0, over: false)), "no cap")
        let skills = [MemorySkill(name: "one", description: "", updatedAt: 0)]
        XCTAssertEqual(MemoryBudget.menuLine(core: core(1420), skills: skills), "1,420 / 2,000 · 1 skill", "the usage")
        XCTAssertEqual(MemoryBudget.menuLine(core: core(1971), skills: skills), "Nearly full · 1,971 / 2,000", "one line: no skill count")
        XCTAssertEqual(MemoryBudget.menuLine(core: core(2050), skills: nil), "Over the limit · 2,050 / 2,000")
        XCTAssertNil(MemoryBudget.menuLine(core: nil, skills: nil))
    }

    func testHomeBesideOrOverTheConversation() {
        var pane = ShellListPane()
        XCTAssertTrue(pane.shown(fits: true), "Home shows where it fits")
        XCTAssertFalse(pane.shown(fits: false), "and waits for its button where it doesn't")
        pane.toggle(fits: false)
        XCTAssertTrue(pane.shown(fits: false), "the bar's Home brings it over the conversation")
        pane.pushed()
        XCTAssertFalse(pane.shown(fits: false), "a pick closes it")
        pane.toggle(fits: true)
        XCTAssertFalse(pane.shown(fits: true), "hidden by hand where it fits")
        pane.layoutChanged()
        XCTAssertFalse(pane.shown(fits: true), "a Home you hid yourself stays hidden")
        pane.toggle(fits: false)
        pane.layoutChanged()
        XCTAssertFalse(pane.shown(fits: false), "Home over the conversation ends with the layout")
    }

    func testTheComposersStatusLine() {
        let now = Date(timeIntervalSince1970: 1_000)
        XCTAssertEqual(ComposerStatus.working(since: 1_000_000 - 40_000, now: now), "Working · 40s")
        XCTAssertEqual(ComposerStatus.working(since: 1_000_000 - 72_000, now: now), "Working · 1m 12s")
        XCTAssertEqual(ComposerStatus.working(since: nil, now: now), "Working")
        XCTAssertFalse(ComposerStatus(running: false, since: nil, queued: 0).shown)
        XCTAssertTrue(ComposerStatus(running: false, since: nil, queued: 2).shown, "the queue alone shows the line")
        let work = BackgroundWork(id: "b", taskType: "local_bash", workflowName: nil, description: "Run the test suite", status: "running",
                                  startedAt: 1_000_000 - 123_000)
        let idle = ComposerStatus(running: false, since: nil, queued: 0, background: [work])
        XCTAssertTrue(idle.shown, "background work alone shows the line")
        XCTAssertEqual(idle.backgroundText, "1 in background")
        XCTAssertNil(ComposerStatus(running: true, since: nil, queued: 0).backgroundText)
        XCTAssertEqual(ComposerStatus.line(work, now: now), "Run the test suite · 2m 3s")
        var named = work
        named.workflowName = "review"
        named.startedAt = nil
        XCTAssertEqual(ComposerStatus.line(named, now: now), "review", "a workflow by its name; no start, no time")
        named.workflowName = ""
        named.description = nil
        XCTAssertEqual(named.name, "Background task")
        // A server's odd start never traps.
        XCTAssertEqual(ComposerStatus.duration(since: .nan, now: now), "0s")
        XCTAssertEqual(ComposerStatus.duration(since: -.infinity, now: now), "0s")
        XCTAssertEqual(ComposerStatus.duration(since: 1e30, now: now), "0s", "in the future")
        XCTAssertEqual(ComposerStatus.duration(since: -1e30, now: now), "876000h 0m", "centuries ago: clamped")
    }

    /// The inner screen comes from the screen, not the window: beside another
    /// app in iOS's split our window is a page wide.
    func testTheInnerScreen() {
        for (screen, phone, inner) in [
            (CGSize(width: 951, height: 669), true, true),     // Duo inner screen
            (CGSize(width: 669, height: 951), true, false),    // inner screen, portrait
            (CGSize(width: 466, height: 678), true, false),    // Duo outer screen
            (CGSize(width: 402, height: 874), true, false),    // iPhone 18 Pro
            (CGSize(width: 956, height: 440), true, false),    // iPhone Pro Max, landscape
            (CGSize(width: 1366, height: 1024), false, false), // iPad, landscape
        ] {
            XCTAssertEqual(ShellGeometry.isInnerScreen(screen, phone: phone), inner, "\(screen) phone \(phone)")
        }
    }
}
