import SwiftUI

extension BBClient {
    /// Pause, resume or stop a Bot of the spaces (`bot_pause`, `bot_resume`, `bot_stop`); `bot_spaces` then says its state.
    public func setBotSpaceState(_ action: BotInfo.Action, botId: String) async throws {
        let method = switch action {
        case .pause: Studio.Method.bot_pause
        case .resume: Studio.Method.bot_resume
        case .stop: Studio.Method.bot_stop
        }
        let _: JSONValue = try await rpc("studio", method, ["botId": .string(botId)])
    }

    /// Make this the Main: a conversation of the Bot becomes its Main; the old Main stays an ordinary conversation.
    public func makeMain(botId: String, threadId: String) async throws {
        let _: JSONValue = try await rpc("studio", Studio.Method.bot_make_main, ["botId": .string(botId), "threadId": .string(threadId)])
    }

    /// Start a new Main: a fresh conversation becomes the Main; the old one stays an ordinary conversation.
    public func newMain(botId: String) async throws {
        let _: JSONValue = try await rpc("studio", Studio.Method.bot_new_main, ["botId": .string(botId)])
    }
}

/// The Bot's controls, as on the desktop's header and Bot settings: Memory
/// (with its usage), Pause or Resume, Stop… (it also stops the threads the
/// Bot started and its schedules), Archive Bot and Delete Bot (non-primary Bots
/// only), the Main conversation picker, and New Main.
struct BotControlsMenu: View {
    let bot: BotSpace
    let view: BotThreadsView?
    var store: BotSpacesStore = .shared
    var role: String? = nil
    var refresh: () async -> Void
    var onReorder: (() -> Void)? = nil
    var identifier: String = "botControls"
    @EnvironmentObject private var app: AppModel
    @State private var stopping = false
    @State private var startingMain = false
    @State private var archiving = false
    @State private var archivingInFlight = false
    @State private var archiveError: String?
    @State private var deleting = false
    @State private var deletingInFlight = false
    @State private var deleteError: String?

    private var mainId: String? { view?.main?.threadId ?? bot.mainThreadId }
    private var actionInFlight: Bool { archivingInFlight || deletingInFlight }
    private var displayRole: String? { BotInfo.trimmedRole(role ?? store.role(for: bot.id)) }

    var body: some View {
        Menu {
            if let displayRole {
                Section(displayRole) {
                    MemoryMenuItem(botId: bot.id, id: "botMemory")
                    if let onReorder {
                        Button(action: onReorder) { Label("Reorder Bots", systemImage: "arrow.up.arrow.down") }
                            .accessibilityIdentifier("botReorder")
                    }
                }
            } else {
                MemoryMenuItem(botId: bot.id, id: "botMemory")
                if let onReorder {
                    Button(action: onReorder) { Label("Reorder Bots", systemImage: "arrow.up.arrow.down") }
                        .accessibilityIdentifier("botReorder")
                }
            }
            Divider()
            if bot.paused {
                Button { act(.resume) } label: { Label("Resume \(bot.name)", systemImage: "play") }
                    .accessibilityIdentifier("botResume")
            } else {
                Button { act(.pause) } label: { Label("Pause \(bot.name)", systemImage: "pause") }
                    .accessibilityIdentifier("botPause")
            }
            Button(role: .destructive) { stopping = true } label: { Label("Stop…", systemImage: "stop") }
                .accessibilityIdentifier("botStop")
            if !bot.primary {
                Button { archiving = true } label: { Label("Archive Bot", systemImage: "archivebox") }
                    .accessibilityIdentifier("botArchive")
                Button(role: .destructive) { deleting = true } label: { Label("Delete Bot", systemImage: "trash") }
                    .accessibilityIdentifier("botDelete")
            }
            if !bot.isSingleThread {
                Divider()
                Menu {
                    ForEach(view?.conversations.filter { $0.forkedFrom == nil || $0.isMain } ?? []) { conversation in
                        Button {
                            guard conversation.threadId != mainId else { return }
                            run("It didn't change the Main") { try await app.client.makeMain(botId: bot.id, threadId: conversation.threadId) }
                        } label: {
                            if conversation.threadId == mainId {
                                Label(conversation.title.isEmpty ? "Main" : conversation.title, systemImage: "checkmark")
                            } else {
                                Text(conversation.title.isEmpty ? "Untitled" : conversation.title)
                            }
                        }
                    }
                } label: { Label("Main conversation", systemImage: "star") }
                    .accessibilityIdentifier("botMainPicker")
                Button { startingMain = true } label: { Label("New Main", systemImage: "plus.bubble") }
                    .accessibilityIdentifier("botNewMain")
            }
        } label: {
            Image(systemName: "ellipsis.circle").frame(width: 44, height: 44).contentShape(.rect)
        }
        .disabled(actionInFlight)
        .accessibilityLabel("\(bot.name) settings")
        .accessibilityIdentifier(identifier)
        .confirmationDialog("Stop \(bot.name)?", isPresented: $stopping, titleVisibility: .visible) {
            Button("Stop", role: .destructive) { act(.stop) }
        } message: {
            Text("It pauses, stops the threads it started and turns off its schedules. Nothing is deleted; Resume brings it back.")
        }
        .confirmationDialog("Start a new Main?", isPresented: $startingMain, titleVisibility: .visible) {
            Button("New Main") { run("It didn't start a new Main") { try await app.client.newMain(botId: bot.id) } }
        } message: {
            Text("A fresh conversation becomes the Main. The current one stays as an ordinary conversation.")
        }
        .alert("Archive \(bot.name)?", isPresented: $archiving) {
            Button("Cancel", role: .cancel) {}
            Button("Archive Bot") { archiveBot() }
                .accessibilityIdentifier("botArchiveConfirm")
        } message: {
            Text("Stops \(bot.name) and hides it from your Bot list. All its data is kept and you can restore it anytime.")
        }
        .alert("Couldn't archive \(bot.name)", isPresented: Binding(get: { archiveError != nil }, set: { if !$0 { archiveError = nil } })) {
            Button("OK", role: .cancel) { archiveError = nil }
        } message: {
            Text(archiveError ?? "")
        }
        .alert("Delete \(bot.name)?", isPresented: $deleting) {
            Button("Cancel", role: .cancel) {}
            Button("Delete Bot", role: .destructive) { removeBot() }
                .accessibilityIdentifier("botDeleteConfirm")
        } message: {
            Text("Stops \(bot.name), archives its conversations in BB, removes its Feed items, and removes it from your Bot list. Library items are kept.")
        }
        .alert("Couldn't delete \(bot.name)", isPresented: Binding(get: { deleteError != nil }, set: { if !$0 { deleteError = nil } })) {
            Button("OK", role: .cancel) { deleteError = nil }
        } message: {
            Text(deleteError ?? "")
        }
    }

    private func act(_ action: BotInfo.Action) {
        run(action == .resume ? "It didn't resume" : action == .pause ? "It didn't pause" : "It didn't stop") {
            try await app.client.setBotSpaceState(action, botId: bot.id)
        }
    }

    private func archiveBot() {
        guard !actionInFlight else { return }
        archivingInFlight = true
        let botId = bot.id
        let botName = bot.name
        let serverURL = app.client.baseURL
        Task {
            do {
                _ = try await store.archiveBot(botId: botId)
                Router.shared.didArchiveBot(botId, store: store)
                BotCollapseStore.shared.setCollapsed(botId, false)
            } catch {
                let message = BBClient.describe(error, server: serverURL)
                archiveError = message
                app.flash("It didn't archive \(botName): \(message)")
            }
            archivingInFlight = false
        }
    }

    private func removeBot() {
        guard !actionInFlight else { return }
        deletingInFlight = true
        let botId = bot.id
        let botName = bot.name
        let serverURL = app.client.baseURL
        Task {
            do {
                _ = try await store.removeBot(botId: botId)
                Router.shared.didRemoveBot(botId, store: store)
                BotCollapseStore.shared.setCollapsed(botId, false)
            } catch {
                let message = BBClient.describe(error, server: serverURL)
                deleteError = message
                app.flash("It didn't delete \(botName): \(message)")
            }
            deletingInFlight = false
        }
    }

    private func run(_ failure: String, _ work: @escaping () async throws -> Void) {
        Task {
            do {
                try await work()
                await refresh()
            } catch {
                app.flash(failure + ": " + BBClient.describe(error, server: app.client.baseURL))
            }
        }
    }
}

/// A line above the composer while the Bot is paused or stopped, with Resume.
struct BotPausedBanner: View {
    let botId: String
    let botName: String
    let stopped: Bool
    var refresh: () async -> Void
    @EnvironmentObject private var app: AppModel
    @State private var resuming = false
    @Environment(\.look) private var look

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: stopped ? "stop.circle" : "pause.circle").foregroundStyle(.secondary)
            Text(stopped ? "\(botName) is stopped" : "\(botName) is paused").font(.footnote).lineLimit(1)
            Spacer(minLength: 4)
            Button("Resume") {
                resuming = true
                Task {
                    do {
                        try await app.client.setBotSpaceState(.resume, botId: botId)
                        await refresh()
                    } catch {
                        app.flash("It didn't resume: " + BBClient.describe(error, server: app.client.baseURL))
                    }
                    resuming = false
                }
            }
            .font(.footnote.weight(.semibold))
            .disabled(resuming)
            .accessibilityIdentifier("botPausedResume")
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 40)
        .background(look.stackFill, in: .rect(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("botPausedBanner")
    }
}
