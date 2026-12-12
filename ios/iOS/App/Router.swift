import SwiftUI

/// Everywhere the app can be sent. Pushes, Spotlight, links, widgets, Siri,
/// quick actions, the Watch and the app's own buttons all go through
/// `Router.open`, so the same thing opens the same way from anywhere.
enum Destination: Hashable {
    /// A Bot's conversation, or any BB thread: pushed over Conversations.
    case conversation(String)
    /// A worker's thread, pushed over Conversations.
    case worker(String)
    /// One of the Bot's places (Memory, Library, Schedules, Archive).
    case place(BotPage, botId: String?)
    /// A screen pushed on what shows: a page, an automation, a memory record…
    case route(Route)
    /// Home: the feed, with an item opened over it (nil: just the feed).
    case feed(String?)
    /// The Conversations list.
    case list
    /// New conversation, its message prefilled.
    case compose(String)
    /// A Bot's Main conversation (nil: the current Bot).
    case bot(String?)
    /// Studio's list (with a kind filter), or one item over it.
    case studio(kind: String?, Route?)
    case settings
    /// A sheet over everything (capture, dictation, hands-free voice…).
    case sheet(Sheet)
}

/// The app's top-level places: the tab bar's tabs. Each has its own stack.
/// Home is the feed alone; Conversations is the desktop's sidebar (the Bot,
/// its conversations and workers, Projects, Archive), with Memory and the
/// Bot's other places pushed over it.
enum ShellTab: String, Hashable, CaseIterable {
    case new, home, conversations, library, search
}

/// All of the app's navigation in one place (round 8, as Atlas's
/// Navigator): the tab showing, and one stack per tab. Home's stack holds
/// the feed's items; Conversations' stack the conversations and everything
/// opened from them. Beside two Duo pages the conversation is a column of
/// its own, the Conversations list's detail page: `conversation` is the one
/// it shows, and `path` past it is what's pushed over it.
@MainActor
final class Router: ObservableObject {
    static let shared = Router()

    @Published var tab: ShellTab = .new
    /// New tab's stack.
    @Published var newPath: [Route] = []
    /// Home's stack: a feed item, and what it opens.
    @Published var feedPath: [Route] = []
    /// Conversations' stack: a conversation, a worker, a page, Settings…
    /// Anything pushed closes the list over the conversation column (it shows in that column).
    @Published var path: [Route] = [] {
        didSet { if !path.isEmpty, listPane.overlaid { listPane.pushed() } }
    }
    @Published var libraryPath: [Route] = []
    @Published var searchPath: [Route] = []
    /// The conversation on screen (or last on screen): the conversation
    /// column beside two pages, and the list's selected row.
    @Published private(set) var conversation: String?
    @Published var sheet: Sheet?
    /// Set by `bbstudio://reply/<id>`; that thread focuses its composer.
    @Published var replyThreadId: String?
    /// Reply threads opened from their conversation's messages: pushed, they say Reply….
    var replyThreads: Set<String> = []
    /// Studio's kind filter; nil for everything.
    @Published var studioKind: String?
    /// A destination that came before Studio's Bots loaded: taken once they have.
    @Published private(set) var pending: Destination?
    @Published var shownBotId: String? {
        didSet { BotSpacesStore.shared.shownBotId = shownBotId }
    }
    /// Active bot scope for Home (Feed): "*" (all bots) or a specific botId. Nil resolves to "*" when multi-bot.
    @Published var feedScope: String?
    @Published var themeOverride: [String: String] = [:]
    /// The Conversations list's pane beside the conversation on the open Duo.
    @Published var listPane = ShellListPane()
    /// Bumped to put the keyboard in the conversation's composer.
    @Published private(set) var focusRequests = 0
    /// Bumped each time New conversation is asked for (⌘N, the New button):
    /// an open New goes back to the default profile with its composer focused, as on the desktop.
    @Published private(set) var newRequests = 0

    private(set) var landed = false

    /// The one way in: everything that opens something calls this.
    func open(_ destination: Destination) {
        switch destination {
        case .sheet(let next):
            sheet = next
        default:
            pending = destination
        }
    }

    /// Onto the shown tab's stack, so Back returns where you were. A second
    /// tap on what's already on top (a quick double tap) pushes nothing.
    func push(_ route: Route) {
        switch tab {
        case .new: Self.push(route, on: &newPath)
        case .home: Self.push(route, on: &feedPath)
        case .conversations: Self.push(route, on: &path)
        case .library: Self.push(route, on: &libraryPath)
        case .search: Self.push(route, on: &searchPath)
        }
    }

    /// A list's row on the shown tab: its screen, alone over the list (on the
    /// open Duo, the right page's first screen, replacing the one before).
    func select(_ route: Route) {
        switch tab {
        case .new: newPath = [route]
        case .home: feedPath = [route]
        case .conversations: path = [route]
        case .library: libraryPath = [route]
        case .search: searchPath = [route]
        }
    }

    /// The first screen over the shown tab's list: the row a column shows selected.
    var selected: Route? {
        switch tab {
        case .new: newPath.first
        case .home: feedPath.first
        case .conversations: path.first
        case .library: libraryPath.first
        case .search: searchPath.first
        }
    }

    private static func push(_ route: Route, on stack: inout [Route]) {
        if stack.last != route { stack.append(route) }
    }

    /// One of the Bot's places: Library is a tab; Memory, Schedules and Archive open over Conversations.
    func show(_ page: BotPage) {
        switch page {
        case .library:
            tab = .library
            libraryPath = []
        case .memory, .automations, .archive:
            conversations([.place(page)])
        }
    }

    /// The Conversations tab, with this stack.
    func conversations(_ stack: [Route]) {
        tab = .conversations
        path = stack
    }

    /// Home's tab, with a feed item opened (or just the feed). One item
    /// replaces another on top, so moving between items doesn't pile up a stack.
    func feed(_ itemId: String?) {
        tab = .home
        guard let itemId else { return feedPath = [] }
        if case .feedItem? = feedPath.last {
            feedPath[feedPath.count - 1] = .feedItem(id: itemId)
        } else {
            feedPath = [.feedItem(id: itemId)]
        }
    }

    /// Takes the waiting destination once Studio's Bots are loaded. True when one was followed.
    @discardableResult
    func consume(_ store: BotSpacesStore) -> Bool {
        guard store.spaces != nil, let destination = pending else { return false }
        pending = nil
        follow(destination, store: store)
        return true
    }

    func follow(_ destination: Destination, store: BotSpacesStore) {
        landed = true
        switch destination {
        case .conversation(let id):
            if let owner = store.botId(forThreadId: id) { shownBotId = owner }
            if Self.isConversation(id, store: store) { openConversation(id) } else { conversations([.thread(id: id)]) }
        case .worker(let id):
            if let owner = store.botId(forThreadId: id) { shownBotId = owner }
            conversations([.thread(id: id)])
        case .place(let page, let botId):
            // Every place is a Bot's: with none, a link to one has nothing to open.
            guard store.spaces?.bots.isEmpty == false else { return }
            if let botId, store.spaces?.bots.contains(where: { $0.id == botId }) == true { show(botId, store: store) }
            show(page)
        case .route(.feedItem(let id)):
            feed(id)
        case .route(let route):
            push(route)
        case .feed(let id):
            feed(id)
        case .list:
            conversations([])
        case .compose(let text):
            newRequests += 1
            conversations([.newConversation(text: text)])
        case .bot(let id):
            let botId = id ?? store.spaces?.bots.first(where: \.primary)?.id ?? store.spaces?.current?.id
            guard let botId, let bot = store.spaces?.bots.first(where: { $0.id == botId }) else { return }
            show(bot.id, store: store)
            if let main = BotShell.mainThreadId(bot, view: store.view(for: bot.id)) {
                openConversation(main)
                focusInput()
            }
        case .studio(let kind, let route):
            if let kind { studioKind = StudioKind.family(kind) }
            conversations([.studio] + (route.map { [$0] } ?? []))
        case .settings:
            conversations([.settings])
        case .sheet(let next):
            sheet = next
        }
    }

    /// One of the shown Bot's conversations (else any thread, pushed as one).
    static func isConversation(_ id: String, store: BotSpacesStore) -> Bool {
        store.views.values.contains { $0.conversations.contains { $0.threadId == id } }
    }

    /// A conversation over the Conversations list, which Back returns to.
    func openConversation(_ threadId: String) {
        landed = true
        conversation = threadId
        conversations([.conversation(id: threadId)])
    }

    /// Memory, Library, a worker…: from the list's rows and the Bot's pages.
    func open(item: BotShellItem) {
        switch item {
        case .conversation(let id): openConversation(id)
        case .worker(let id): conversations([.thread(id: id)])
        case .page(let page): show(page)
        }
    }

    /// Opens an item belonging to a specific Bot, syncing `shownBotId` automatically.
    func open(item: BotShellItem, botId: String) {
        shownBotId = botId
        open(item: item)
    }

    /// The conversation a stack shows, for the column beside two pages.
    func shown(_ threadId: String) {
        if conversation != threadId { conversation = threadId }
    }

    /// Once the Bots load: stay on the New tab (the first tab) unless a deep
    /// link is pending, with the last conversation (or Main) as the open Duo's
    /// conversation column.
    func land(_ store: BotSpacesStore, opening: (BotSpace, String) -> String) {
        guard !landed, let bot = BotShell.shownBot(store.spaces, chosen: shownBotId),
              let main = BotShell.mainThreadId(bot, view: store.view(for: bot.id))
        else { return }
        landed = true
        shownBotId = bot.id
        conversation = opening(bot, main)
    }

    /// Another Bot: its feed and its conversations, nothing pushed.
    func show(_ botId: String, store: BotSpacesStore) {
        let previous = BotShell.shownBot(store.spaces, chosen: shownBotId)?.id
        guard botId != previous, store.spaces?.bots.contains(where: { $0.id == botId }) == true else { return }
        if let previous, previous != store.spaces?.current?.id { store.unwatch(previous) }
        store.watch(botId)
        shownBotId = botId
        landed = true
        conversation = nil
        feedPath = []
        path = []
        libraryPath = []
        searchPath = []
    }

    /// New conversation: when no specific Bot or draft text is passed, switch
    /// straight to the New tab; otherwise push over Conversations so Back returns there.
    func newConversation(botId: String? = nil, text: String = "") {
        newRequests += 1
        if botId == nil && text.isEmpty {
            newPath = []
            tab = .new
            return
        }
        if let botId { shownBotId = botId }
        tab = .conversations
        push(.newConversation(text: text, botId: botId))
    }

    /// Reset the New tab's composer after a conversation starts from it.
    func resetNewTab() {
        newRequests += 1
        newPath = []
    }

    func focusInput() {
        focusRequests += 1
    }

    /// Reconciles navigation after a Bot is deleted or archived: switches away from
    /// the removed Bot to the primary Bot (or remaining current Bot) and clears stale routes/scope.
    func didRemoveBot(_ botId: String, store: BotSpacesStore) {
        let fallback = store.spaces?.bots.first(where: \.primary)?.id ?? store.spaces?.current?.id
        if shownBotId == botId {
            shownBotId = fallback
            conversation = nil
            path = []
        }
        if feedScope == botId {
            feedScope = nil
        }
    }

    /// Reconciles navigation after a Bot is archived.
    func didArchiveBot(_ botId: String, store: BotSpacesStore) {
        didRemoveBot(botId, store: store)
    }

    /// Another server: nothing of the last one's navigation carries over.
    func reset() {
        studioKind = nil
        sheet = nil
        replyThreadId = nil
        pending = nil
        shownBotId = nil
        feedScope = nil
        conversation = nil
        tab = .new
        newPath = []
        feedPath = []
        path = []
        libraryPath = []
        searchPath = []
        landed = false
        listPane = ShellListPane()
    }
}

