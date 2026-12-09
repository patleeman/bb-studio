import SwiftUI

/// New thread, and a Bot's New conversation: one composer. Who it's with
/// (any Bot, or no Bot: a plain thread in a project), the project and the
/// workspace are chips over the conversation's own composer (`ComposerBar`,
/// as `ThreadView` sets it up), whose settings button is the model, as on
/// the desktop's composer. A Bot's conversation starts on the Bot's default
/// model (Auto when that is its default) in its Main's project; a plain
/// thread on the project's defaults. A screen of its own: Home pushes it
/// (`Route.newConversation`), and `NewThreadSheet` holds it for the sheets.
/// With `keepsDraft`, its message and setup are kept under the Bot it's with (`NewConversationDraft`).
///
/// Home's New conversation (`keepsDraft`) starts every chat with a profile,
/// as the desktop's New page: Instant, Work and any others from Settings ›
/// Profiles (`profiles.get`), on the default one each time it opens (⌘N on
/// an open New goes back to it; Shift+Tab moves to the next). A read-only
/// profile (Instant) starts its chat through Studio (`ask.start`), which
/// decides how it runs; the chips give way to its recent chats. Another
/// profile starts the Bot's conversation (or a plain thread) as before, on
/// the profile's model and permission.
struct NewThreadView: View {
    @EnvironmentObject private var app: AppModel
    private let operation = ServerOperation()
    private var client: BBClient { operation.client }
    @Environment(\.dismiss) private var dismiss
    @Environment(\.look) private var look
    /// The project a plain thread last started in; a Bot's conversation starts in its Main's project.
    @AppStorage(ServerScope.key("newThreadProjectId"), store: AppGroup.defaults) private var savedProjectId = ""
    @ObservedObject private var spaces = BotSpacesStore.shared
    @ObservedObject private var profileStore = AskProfilesStore.shared
    /// The profile picked here; nil is the default for New.
    @State private var profileId: String?
    /// A read-only profile's recent chats (those matching what's typed); nil until they load.
    @State private var chats: [AskChat]?
    /// The Bot New was opened for: a profile's "primary" Bot.
    private let shownBotId: String
    /// True when opened from a specific bot's `+` button in the sidebar (switches out of read-only Instant).
    private let explicitBot: Bool
    /// Bumped to put the keyboard back in the composer after a profile switch.
    @State private var focusRequest = 0
    /// The profile New opened on (the draft's, else the default) was applied: once.
    @State private var appliedProfile = false
    /// That profile's Bot is coming in: the With switch it makes keeps the draft's picks.
    @State private var keepPicksOnSwitch = false
    @State private var projectId = ""
    @State private var projects: [Project] = []
    /// The Bot the conversation is with; empty for a plain thread.
    @State private var botId: String
    @State private var botPreset: ExecutionChoice?
    @State private var projectDefaults: ExecutionChoice?
    @State private var environments: [ThreadEnvironment] = []
    @State private var workspace = "default"
    @State private var baseBranch = ""
    /// The Bot ("" for none) the project chip was set for: the screen coming back doesn't set it again.
    @State private var seededFor: String?
    /// The project the workspace chip is for: only another project resets it.
    @State private var workspaceProject: String?
    @State private var text: String
    @State private var attachments: [PendingAttachment] = []
    @StateObject private var dictation = DictationGate()
    /// The mic: tap to dictate into the message, inline; hold to talk it in.
    @StateObject private var talk = HoldToTalk(threadId: nil)
    @State private var talkTyped: String?
    @State private var focused = false
    /// The one start: Send starts nothing more while it runs, or once it started a conversation.
    @StateObject private var starter = StartOnce()
    @State private var error: String?
    /// A Bot's conversation from its list: the room opens it there. Else the app opens what started.
    private let started: ((String, String?) -> Void)?
    /// Home's New conversation keeps its message (`NewConversationDraft`) under the Bot it's with.
    private let keepsDraft: Bool
    @State private var restored = false
    /// Sent: nothing is kept any more, even a save still waiting.
    @State private var sent = false

    // The picks. Empty means the default (the Bot's, else the project's); a model is named by its model id.
    /// The options of `loadedProvider`, which may still be another than the picker's (`models`).
    @State private var options: ExecutionOptions?
    @State private var loadedProvider: String?
    @State private var providerId = ""
    @State private var modelId = ""
    @State private var reasoning = ""
    @State private var permissionMode = ""

    init(text: String = "", botId: String? = nil, explicitBot: Bool = false, keepsDraft: Bool = false, started: ((String, String?) -> Void)? = nil) {
        _text = State(initialValue: text)
        _botId = State(initialValue: botId ?? "")
        shownBotId = botId ?? ""
        self.explicitBot = explicitBot
        self.keepsDraft = keepsDraft
        self.started = started
    }

    private var bots: [BotSpace] { spaces.spaces?.bots ?? [] }
    private var pickableBots: [BotSpace] { BotSpaces.multiThreadBots(in: bots) }
    private var bot: BotSpace? { botId.isEmpty ? nil : pickableBots.first { $0.id == botId } }
    private var defaults: ExecutionChoice? {
        var result = NewConversationChoice.defaults(bot: profilePreset, project: projectDefaults)
        if let mode = profile?.permissionMode {
            result = result ?? ExecutionChoice()
            result?.permissionMode = mode
        }
        return result
    }

    /// The profile's model (a fixed one) over the Bot's default.
    private var profilePreset: ExecutionChoice? {
        NewConversationProfile.preset(profile, bot: botId.isEmpty ? nil : botPreset)
    }

    /// Profiles are Home's New conversation's; the sheets start a plain thread as before.
    private var usesProfiles: Bool { keepsDraft }
    private var profileSettings: AskProfileSettings? { usesProfiles ? profileStore.settings : nil }
    /// The profile New starts with: the one picked, else the default.
    private var profile: AskProfile? { profileSettings?.shown(profileId) }
    /// A read-only profile: an Instant chat, which Studio starts.
    private var instant: Bool { profile?.readOnly == true }
    private var instantQuery: String { instant ? text.trimmingCharacters(in: .whitespacesAndNewlines) : "" }

    /// A chat, not a form: an empty conversation with the composer at the
    /// bottom, on the keyboard while it shows, saying who it's with. The
    /// chips are set to the defaults, so most conversations need only a message.
    var body: some View {
        NewConversationStage(bot: bot, profile: profile, chats: chats, searching: !instantQuery.isEmpty, open: openChat)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.horizontal, instant ? 12 : 0)
            .contentShape(.rect)
            .onTapGesture { focused = false }
            .safeAreaInset(edge: .bottom, spacing: 0) { composer }
            .navigationTitle(bot == nil ? "New thread" : "New conversation")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                sanitizeSingleThreadBot()
                restoreDraft()
                // On landing, as on the desktop's New page; with profiles, again once the page has drawn.
                if usesProfiles { settleFocus() } else { focused = true }
                // There's no thread to send to yet: what you say goes in the message.
                let insert: (String) -> Void = { spoken in text = TalkDraft.finished(spoken, typed: &talkTyped, draft: text) }
                talk.insert = insert
                talk.send = insert
            }
            .modifier(NewThreadDraftSaving(text: text, attachments: attachments.map(\.id), setup: setup, botId: draftBotId,
                                           saveText: saveDraftText, saveAttachments: saveDraftAttachments, saveSetup: saveDraftSetup,
                                           switchBot: switchBot))
            .modifier(TalkDraft(talk: talk, draft: $text, typed: $talkTyped))
            .onChange(of: botId) { _, _ in botChanged() }
            .onChange(of: bots) { _, _ in sanitizeSingleThreadBot() }
            .modifier(TalkLifecycle(talk: talk))
            .onChange(of: talk.error) { _, error in if let error { self.error = error } }
            // Its loads, one level of the view's type (`NewThreadLoads`).
            .modifier(NewThreadLoads(botId: botId, projectId: projectId, optionsProvider: optionsProvider,
                start: {
                    // Like desktop, a thread needs no project: it starts in the personal one.
                    if botId.isEmpty, projectId.isEmpty { projectId = NewThreadProject.resolve(saved: savedProjectId, projects: []) }
                    guard let loaded = try? await client.projects() else { return }
                    projects = loaded
                    if botId.isEmpty { projectId = NewThreadProject.resolve(saved: projectId, projects: loaded) }
                },
                bot: { await choseBot() },
                project: {
                    guard !projectId.isEmpty else { return }
                    if let shown = workspaceProject, shown != projectId { workspace = "default" }
                    workspaceProject = projectId
                    environments = (try? await client.threadEnvironments(projectId: projectId)) ?? []
                    projectDefaults = (try? await client.projectDefaults(projectId)) ?? nil
                },
                options: loadOptions))
            .modifier(NewThreadProfileLoads(on: usesProfiles, query: InstantQuery(on: instant, text: instantQuery),
                profiles: loadProfiles, chats: loadChats, newRequest: { backToDefault() }))
    }

    // MARK: Profiles

    private func loadProfiles() async {
        // The draft first: its profile is the one New opens on.
        restoreDraft()
        await profileStore.load(client)
        // That profile's Bot, once (a draft's picks stay): New opens with it.
        // When opened from a bot's `+` button (`explicitBot`), keep that botId and switch out of read-only Instant if a writable profile exists.
        guard !appliedProfile, let profile else { return }
        appliedProfile = true
        if explicitBot {
            if profile.readOnly {
                if let writable = profileSettings?.profiles.first(where: { !$0.readOnly }) {
                    profileId = writable.id
                    apply(writable, resetPicks: false, preserveBot: true)
                }
            } else {
                apply(profile, resetPicks: false, preserveBot: true)
            }
        } else {
            apply(profile, resetPicks: false)
        }
        settleFocus()
    }

    /// The recent Instant chats, or those matching what's typed, a moment after typing stops.
    private func loadChats() async {
        guard instant else { return }
        let query = instantQuery
        if !query.isEmpty {
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
        }
        guard let list = try? await client.askList(query: query), !Task.isCancelled else { return }
        chats = list
    }

    /// Another profile: its own model shows (the picks start over) and, for one that can change things, its Bot.
    private func pick(_ id: String) {
        guard let next = profileSettings?.profile(id) else { return }
        let changed = next.id != profile?.id
        profileId = id
        if changed { apply(next, resetPicks: true) }
        settleFocus()
    }

    /// The composer keeps the keyboard through a profile switch, as on the
    /// desktop: asked now, and again once the switch has drawn and a menu
    /// that closed has let go, since either can take it.
    private func settleFocus() {
        focused = true
        focusRequest += 1
        Task {
            for delay in [150, 450] {
                try? await Task.sleep(for: .milliseconds(delay))
                focused = true
                focusRequest += 1
            }
        }
    }

    private func sanitizeSingleThreadBot() {
        guard !botId.isEmpty, let current = bots.first(where: { $0.id == botId }), current.isSingleThread else { return }
        botId = BotSpaces.initialNewConversationBotId(requested: botId, shown: shownBotId, bots: bots)
    }

    private func apply(_ profile: AskProfile, resetPicks: Bool, preserveBot: Bool = false) {
        if resetPicks { picks = ExecutionChoice() }
        guard !profile.readOnly, !preserveBot else { return }
        let rawWanted = NewConversationProfile.botId(profile, shown: shownBotId)
        let wanted = BotSpaces.initialNewConversationBotId(requested: rawWanted, shown: shownBotId, bots: bots)
        // A Bot this server doesn't list: stay with the one shown.
        guard wanted.isEmpty || bots.isEmpty || pickableBots.contains(where: { $0.id == wanted }) else { return }
        if botId != wanted {
            if !resetPicks { keepPicksOnSwitch = true }
            botId = wanted
        }
    }

    /// Shift+Tab: the next profile, as on the desktop.
    private var nextProfile: (() -> Void)? {
        guard let settings = profileSettings, settings.profiles.count > 1 else { return nil }
        return {
            guard let next = settings.next(after: profile?.id) else { return }
            pick(next)
        }
    }

    /// ⌘N while New shows: the default profile again, the composer focused.
    private func backToDefault() {
        if let fallback = profileSettings?.defaultProfile, fallback.id != profile?.id {
            profileId = nil
            apply(fallback, resetPicks: true)
        } else {
            profileId = nil
        }
        settleFocus()
    }

    /// A recent chat's row: the chat, or the thread it became.
    private func openChat(_ chat: AskChat) {
        if let started { started(chat.opens, nil) } else { app.open(.conversation(chat.opens)) }
    }

    /// Once: the kept draft, with any text this screen was opened with after
    /// it, and the setup kept with its message. Without a message, a setup
    /// left from an earlier visit is dropped, not saved for a later one.
    private func restoreDraft() {
        guard !restored else { return }
        restored = true
        guard keepsDraft else { return }
        let saved = NewConversationDraft.load(botId: botId, serverURL: client.baseURL)
        let hasMessage = !(saved.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !saved.attachments.isEmpty
        text = NewConversationDraft.opening(saved: saved.text, prefill: text)
        if attachments.isEmpty { attachments = saved.attachments }
        guard hasMessage, let kept = NewConversationDraft.setup(botId: botId, serverURL: client.baseURL) else {
            NewConversationDraft.save(setup: .init(), botId: botId, serverURL: client.baseURL)
            return
        }
        picks = kept.picks
        if usesProfiles { profileId = kept.profileId }
        if let project = kept.projectId {
            projectId = project
            seededFor = botId
            workspaceProject = project
        }
        workspace = kept.workspace ?? "default"
        baseBranch = kept.baseBranch ?? ""
    }

    private var keepingDraft: Bool { keepsDraft && restored && !sent }

    /// Where the draft waits. The With chip's Bot owns the message; a
    /// profile with a Bot of its own (Chores: Home) or none (Instant) keeps
    /// it under the Bot New was opened for, so New opens on it again, with
    /// its profile.
    private var draftBotId: String {
        if let profile, profile.bot != "primary" { return shownBotId }
        return botId
    }

    /// Another Bot: the picks start over on its default, unless the profile
    /// New opened on brought it (the draft's picks stay).
    private func botChanged() {
        if keepPicksOnSwitch { keepPicksOnSwitch = false } else { picks = ExecutionChoice() }
    }

    private func saveDraftText() {
        guard keepingDraft else { return }
        NewConversationDraft.save(text: text, botId: draftBotId, serverURL: client.baseURL)
    }

    private func saveDraftAttachments() {
        guard keepingDraft else { return }
        NewConversationDraft.save(attachments: attachments, botId: draftBotId, serverURL: client.baseURL)
    }

    private func saveDraftSetup() {
        guard keepingDraft else { return }
        NewConversationDraft.save(setup: setup, botId: draftBotId, serverURL: client.baseURL)
    }

    private var setup: NewConversationDraft.Setup {
        .init(picks: picks, projectId: projectId.isEmpty ? nil : projectId,
              workspace: workspace == "default" ? nil : workspace, baseBranch: baseBranch.isEmpty ? nil : baseBranch,
              profileId: usesProfiles ? profileId : nil)
    }

    /// The draft's Bot changed (the With chip picked another): the message
    /// goes with it (`NewConversationDraft.switched`); the picks start over in
    /// `botChanged`, the project on its own (`choseBot`).
    private func switchBot(from old: String, to new: String) {
        guard keepingDraft else { return }
        let moved = NewConversationDraft.switched(text: text, attachments: attachments, from: old, to: new, serverURL: client.baseURL)
        text = moved.text
        attachments = moved.attachments
    }

    /// A Bot: its default model and its Main's project, as the desktop's New
    /// conversation seeds its composer. No Bot: the project last used. This
    /// runs again whenever the screen comes back: the picks stay, and the
    /// project is set once per Bot (`seededFor`), not over the user's.
    private func choseBot() async {
        let id = botId
        guard let bot else {
            botPreset = nil
            if seededFor != id {
                projectId = NewThreadProject.resolve(saved: savedProjectId, projects: projects)
                seededFor = id
            }
            return
        }
        if seededFor != id, let project = await botProject(bot), !Task.isCancelled, botId == id {
            projectId = project
            seededFor = id
        }
        let preset = try? await client.botDefaultModel(botId: id)
        guard !Task.isCancelled, botId == id else { return }
        botPreset = preset ?? nil
    }

    private func botProject(_ bot: BotSpace) async -> String? {
        if let project = spaces.view(for: bot.id)?.main?.projectId { return project }
        guard let main = bot.mainThreadId else { return NewThreadProject.personalId }
        return (try? await client.thread(main).projectId) ?? NewThreadProject.personalId
    }

    /// The chips, then the conversation's composer as `ThreadView` shows it
    /// in a Bot conversation: one row until focused, the field growing to its
    /// line cap and then to the room left above the keyboard, Send in its row.
    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            NewThreadChips {
                if let settings = profileSettings, let profile {
                    NewProfileChip(settings: settings, current: profile, pick: pick)
                }
                if !pickableBots.isEmpty { withChip }
                // A read-only chat has no project or workspace to pick: Studio runs it.
                if !instant {
                    projectChip
                    workspaceChip
                }
            }
            if instant, !attachments.isEmpty {
                Text("Instant reads text only. Remove the files, or switch to Work to send them.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if instant, let tooLong = AskLimits.startProblem(instantQuery) {
                Text(tooLong)
                    .font(.footnote).foregroundStyle(.red)
                    .accessibilityIdentifier("instantTooLong")
            }
            if workspace == "worktree", !instant {
                TextField("Base branch (project default)", text: $baseBranch)
                    .font(.subheadline)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 12)
                    .frame(height: 32)
                    .background(.fill.tertiary, in: .capsule)
            }
            TalkIndicator(talk: talk)
            ComposerBar(
                text: $text, focused: $focused, attachments: $attachments,
                placeholder: TalkIndicator.placeholder(talk) ?? (instant ? "Ask anything…" : bot.map { "Message \($0.name)" } ?? "What should the agent do?"),
                dictate: { talk.startDictation() }, talk: talk, clear: true, dictation: dictation,
                compact: true, micTint: look.micTint, attaches: !instant, shiftTab: nextProfile, focusRequest: focusRequest
            ) {
                if instant, let profile { InstantModelMenu(profile: profile) } else { agentMenu }
            } send: {
                Button(action: start) {
                    Group {
                        if starter.busy { ProgressView() } else { Image(systemName: "arrow.up.circle.fill").font(.title) }
                    }
                    .frame(width: ComposerRow.button, height: ComposerRow.button).contentShape(.rect)
                }
                .disabled(!canStart)
                .keyboardShortcut(.return, modifiers: .command)
                .accessibilityLabel("Start")
                .accessibilityIdentifier("newConversationStart")
            }
            .modifier(BotComposerGlass(active: true))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        // A conversation's readable measure (`ThreadView.readableWidth`).
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
    }

    /// A message, a project and a model: a provider's models still loading
    /// (or failed) leave none to name, and BB takes no empty model.
    private var canStart: Bool {
        // Until the profiles answer (or fail), which profile this starts with isn't known: a cold open can't start a Bot's conversation by mistake.
        if usesProfiles && !profileStore.settled { return false }
        if instant {
            return !instantQuery.isEmpty && attachments.isEmpty && !starter.busy && !dictation.blocksSend
                && AskLimits.startProblem(instantQuery) == nil
        }
        return (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty) && !projectId.isEmpty && !starter.busy
            && !dictation.blocksSend && choice.model != nil
    }

    /// Compact inline bot picker: any active Bot, or `Plain thread` (`botId: null`).
    /// When `instant` is active, displays "No bot" and uses Menu Buttons so tapping ANY bot
    /// (including the previously selected one) or `Plain thread` exits Instant into the first
    /// writable profile; if no writable profile exists, stays strictly read-only.
    private var withChip: some View {
        let labelText = Self.botChipTitle(instant: instant, botName: bot?.name)
        return Menu {
            ForEach(pickableBots) { each in
                Button { pickBot(each.id) } label: {
                    if !instant && botId == each.id {
                        Label(each.name, systemImage: "checkmark")
                    } else {
                        Text(each.name)
                    }
                }
            }
            Divider()
            Button { pickBot("") } label: {
                if !instant && botId.isEmpty {
                    Label("Plain thread", systemImage: "checkmark")
                } else {
                    Text("Plain thread")
                }
            }
        } label: {
            HStack(spacing: 5) {
                if !instant, let bot {
                    BotAvatar(BotLook(shape: bot.shape, color: bot.color, emoji: bot.avatar), size: 18)
                } else {
                    Image(systemName: "bubble.left").font(.caption)
                }
                Text(labelText).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption2).foregroundStyle(.secondary)
            }
            .font(.subheadline)
            .foregroundStyle(.primary)
            .padding(.horizontal, 12)
            .frame(height: 32)
            .background(.fill.tertiary, in: .capsule)
        }
        .accessibilityLabel("With \(labelText)")
        .accessibilityIdentifier("newConversationBot")
    }

    private func pickBot(_ next: String) {
        let resolution = Self.resolveBotPick(next: next, currentBotId: botId, instant: instant, profiles: profileSettings?.profiles ?? [])
        guard resolution.allowed else { return }
        if let nextProfileId = resolution.switchToProfileId {
            profileId = nextProfileId
            picks = ExecutionChoice()
        }
        botId = resolution.botId
    }

    /// Display label for the inline bot picker chip.
    static func botChipTitle(instant: Bool, botName: String?) -> String {
        if instant { return "No bot" }
        return botName ?? "Plain thread"
    }

    /// Pure transition for picking a bot (or `""` for Plain thread) in the inline bot picker.
    static func resolveBotPick(next: String, currentBotId: String, instant: Bool, profiles: [AskProfile]) -> (allowed: Bool, botId: String, switchToProfileId: String?) {
        guard instant else { return (true, next, nil) }
        guard let writable = profiles.first(where: { !$0.readOnly }) else {
            // No writable profile exists: remain strictly read-only.
            return (false, currentBotId, nil)
        }
        return (true, next, writable.id)
    }

    private var projectChip: some View {
        Menu {
            Picker("Project", selection: $projectId) {
                Text(NewThreadProject.personalLabel).tag(NewThreadProject.personalId)
                ForEach(projects) { Text($0.name).tag($0.id) }
            }
            .pickerStyle(.inline)
        } label: {
            chip(NewThreadProject.label(projectId, projects: projects), systemImage: "folder")
        }
        .accessibilityIdentifier("newThreadProject")
    }

    private var workspaceChip: some View {
        Menu {
            Picker("Workspace", selection: $workspace) {
                Text("Project default").tag("default")
                if checkoutHostId != nil { Text("Project checkout").tag("checkout") }
                if worktreeHostId != nil { Text("New worktree").tag("worktree") }
                ForEach(environments.filter { $0.status == "ready" }) { environment in
                    Text(environment.label).tag(environment.id)
                }
            }
            .pickerStyle(.inline)
        } label: {
            chip(workspaceLabel, systemImage: workspace == "worktree" ? "arrow.triangle.branch" : "desktopcomputer")
        }
        .accessibilityIdentifier("newThreadWorkspace")
    }

    private var workspaceLabel: String {
        switch workspace {
        case "default": "Default workspace"
        case "checkout": "Project checkout"
        case "worktree": "New worktree"
        default: environments.first { $0.id == workspace }?.label ?? "Workspace"
        }
    }

    /// Provider, model, reasoning and permissions, each defaulting to the
    /// Bot's, else the project's. Its label is `choice`, what Start sends.
    private var agentMenu: some View {
        Menu {
            Picker(selection: pickedProvider) {
                Text(defaultLabel(defaults?.providerId.flatMap(providerName))).tag("")
                ForEach(options?.providers.filter { $0.available != false } ?? []) {
                    Text($0.displayName).tag($0.id)
                }
            } label: { Label("Provider", systemImage: "server.rack") }
            .pickerStyle(.menu)
            Picker(selection: pickedModel) {
                Text(defaultLabel(resolved(model: "").model.map(modelName))).tag("")
                ForEach(models) { Text($0.displayName).tag($0.model) }
            } label: { Label("Model", systemImage: "cpu") }
            .pickerStyle(.menu)
            if !reasoningLevels.isEmpty {
                Picker(selection: $reasoning) {
                    Text(defaultLabel(resolved(reasoning: "").reasoningLevel)).tag("")
                    ForEach(reasoningLevels, id: \.self) { Text($0).tag($0) }
                } label: { Label("Reasoning", systemImage: "brain") }
                .pickerStyle(.menu)
            }
            Picker(selection: $permissionMode) {
                Text(defaultLabel(defaults?.permissionMode.map(permissionLabel))).tag("")
                ForEach(permissionModes, id: \.self) { Text(permissionLabel($0)).tag($0) }
            } label: { Label("Permissions", systemImage: "lock.shield") }
            .pickerStyle(.menu)
        } label: {
            ComposerSettingsLabel(title: settingsTitle)
        }
        .accessibilityIdentifier("newThreadAgent")
    }

    /// Another provider: its own model and reasoning, not the last provider's.
    private var pickedProvider: Binding<String> {
        Binding(get: { providerId }, set: { picked in
            guard picked != providerId else { return }
            providerId = picked
            modelId = ""
            reasoning = ""
        })
    }

    /// Another model: an effort it doesn't take goes back to its default.
    private var pickedModel: Binding<String> {
        Binding(get: { modelId }, set: { picked in
            modelId = picked
            let model = resolved(model: picked).model.flatMap { NewConversationChoice.option($0, in: models) }
            if !NewConversationChoice.reasoningLevels(model).contains(reasoning) { reasoning = "" }
        })
    }

    /// The model and its reasoning, as the conversation will start on them;
    /// the provider while its models load.
    private var settingsTitle: String {
        let choice = choice
        let model = choice.model.map(modelName) ?? choice.providerId.flatMap(providerName)
        return [model, choice.reasoningLevel].compactMap { $0 }.joined(separator: " · ")
    }

    private func chip(_ title: String, systemImage: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: systemImage).font(.caption)
            Text(title).lineLimit(1)
            Image(systemName: "chevron.up.chevron.down").font(.caption2).foregroundStyle(.secondary)
        }
        .font(.subheadline)
        .foregroundStyle(.primary)
        .padding(.horizontal, 12)
        .frame(height: 32)
        .background(.fill.tertiary, in: .capsule)
    }

    /// The provider the pickers offer models for: the pick, else the default's.
    private var optionsProvider: String { providerId.isEmpty ? defaults?.providerId ?? "" : providerId }

    /// One load per provider: a change of provider cancels the load before
    /// it, so a slow answer for the last provider never lands over this one's.
    private func loadOptions() async {
        let provider = optionsProvider
        do {
            let loaded = try await client.executionOptions(providerId: provider.isEmpty ? nil : provider)
            guard !Task.isCancelled else { return }
            options = loaded
            loadedProvider = provider
        } catch {
            guard !Task.isCancelled else { return }
            self.error = BBClient.describe(error, server: client.baseURL)
        }
    }

    /// The models of the provider the pickers show; none while they load.
    private var models: [ExecutionOptions.Model] {
        loadedProvider == optionsProvider ? options?.models ?? [] : []
    }

    private var picks: ExecutionChoice {
        get {
            ExecutionChoice(providerId: providerId.isEmpty ? nil : providerId, model: modelId.isEmpty ? nil : modelId,
                            reasoningLevel: reasoning.isEmpty ? nil : reasoning, permissionMode: permissionMode.isEmpty ? nil : permissionMode)
        }
        nonmutating set {
            providerId = newValue.providerId ?? ""
            modelId = newValue.model ?? ""
            reasoning = newValue.reasoningLevel ?? ""
            permissionMode = newValue.permissionMode ?? ""
        }
    }

    /// What Start creates the conversation with, and the settings label shows.
    private var choice: ExecutionChoice { resolved() }

    /// The fields of `choice` BB takes as asked; it resolves the project's defaults itself.
    private var explicit: Set<ExecutionField> {
        let preset = profilePreset?.providerId.flatMap { $0.isEmpty ? nil : $0 }
        let fromBot = preset != nil && (providerId.isEmpty || providerId == preset)
        var fields = NewConversationChoice.explicit(provider: providerId, model: modelId, reasoning: reasoning, permission: permissionMode,
                                                    fromBot: fromBot, resolved: choice)
        // The profile's permission goes as asked, as the desktop seeds its composer with it.
        if permissionMode.isEmpty, profile?.permissionMode != nil, choice.permissionMode != nil { fields.insert(.permissionMode) }
        return fields
    }

    private func resolved(model: String? = nil, reasoning: String? = nil) -> ExecutionChoice {
        NewConversationChoice.resolve(
            provider: providerId, model: model ?? modelId, reasoning: reasoning ?? self.reasoning, permission: permissionMode,
            defaults: defaults, shownProvider: options?.providers.first { $0.available != false }?.id, models: models)
    }

    private func modelName(_ id: String) -> String {
        NewConversationChoice.option(id, in: models)?.displayName ?? id
    }

    /// The model's efforts on BB's ladder: what Studio's request takes.
    private var reasoningLevels: [String] {
        NewConversationChoice.reasoningLevels(choice.model.flatMap { NewConversationChoice.option($0, in: models) })
    }

    private var permissionModes: [String] {
        let modes = options?.providers.first { $0.id == choice.providerId }?.capabilities?.permissionModes ?? []
        return PermissionMode.allowed(modes, ceiling: options?.permissionCeiling)
    }

    private func providerName(_ id: String) -> String? {
        options?.providers.first { $0.id == id }?.displayName ?? id
    }

    private func defaultLabel(_ value: String?) -> String {
        value.map { "Default (\($0))" } ?? "Default"
    }

    private func permissionLabel(_ mode: String) -> String { PermissionMode.label(mode) }

    /// Send, once (`StartOnce`): a second tap or ⌘↩, while it runs or after
    /// it started a conversation (the screen is still going), starts nothing.
    private func start() {
        guard canStart else { return }
        starter.run { await create() }
    }

    /// Whether the conversation started; a failure leaves Send to try again.
    private func create() async -> Bool {
        if instant, let profile { return await createInstant(profile) }
        let botId = bot?.id
        let draftBot = draftBotId
        if botId == nil { savedProjectId = projectId }
        do {
            try await operation.run(currentServer: { app.serverURL }, work: { client in
                let projectId = self.projectId
                let text = self.text.trimmingCharacters(in: .whitespacesAndNewlines)
                let attachments = self.attachments
                let selectedWorkspace = self.selectedWorkspace
                // What the settings label shows, taken before the upload's wait.
                let choice = self.choice
                let explicit = self.explicit
                let inputs = try await PendingAttachment.upload(attachments, projectId: projectId, client: client)
                if botId != nil || !self.bots.isEmpty {
                    return try await client.startConversation(botId: botId, projectId: projectId, text: text, choice: choice,
                                                              explicit: explicit, attachments: inputs, workspace: selectedWorkspace)
                }
                // BB's own create takes every field it's sent as asked: only the chosen ones go.
                return try await client.createThread(
                    projectId: projectId, text: text, attachments: inputs, options: choice.only(explicit), workspace: selectedWorkspace).id
            }, completion: { threadId in
                if keepsDraft {
                    sent = true
                    NewConversationDraft.clear(botId: draftBot, serverURL: client.baseURL)
                }
                dismiss()
                if let started { started(threadId, botId) } else { app.open(.conversation(threadId)) }
            })
            return true
        } catch {
            self.error = BBClient.describe(error, server: client.baseURL)
            return false
        }
    }

    /// An Instant chat: Studio starts it (`ask.start`) and sets up how it runs; it opens as a conversation.
    private func createInstant(_ profile: AskProfile) async -> Bool {
        let draftBot = draftBotId
        do {
            try await operation.run(currentServer: { app.serverURL }, work: { client in
                try await client.askStart(text: instantQuery, profileId: profile.id).threadId
            }, completion: { threadId in
                if keepsDraft {
                    sent = true
                    NewConversationDraft.clear(botId: draftBot, serverURL: client.baseURL)
                }
                dismiss()
                if let started { started(threadId, nil) } else { app.open(.conversation(threadId)) }
            })
            return true
        } catch {
            self.error = BBClient.describe(error, server: client.baseURL)
            return false
        }
    }

    private var selectedWorkspace: NewThreadWorkspace {
        if workspace == "checkout", let hostId = checkoutHostId {
            return .projectCheckout(hostId: hostId)
        }
        if workspace == "worktree", let hostId = worktreeHostId {
            let branch = baseBranch.trimmingCharacters(in: .whitespacesAndNewlines)
            return .worktree(hostId: hostId, baseBranch: branch.isEmpty ? nil : branch)
        }
        if environments.contains(where: { $0.id == workspace }) { return .reuse(workspace) }
        return .projectDefault
    }

    private var checkoutHostId: String? {
        environments.first { $0.status == "ready" && $0.environmentProviderId == "project-checkout" }?.hostId
    }

    private var worktreeHostId: String? {
        environments.first { $0.status == "ready" && $0.isGitRepo == true && $0.environmentProviderId == "project-checkout" }?.hostId
    }
}

/// One start at a time, and none after one that worked: the Task is set
/// before it runs (in the tap's own transaction, so Send is disabled at
/// once) and cleared only when its work says it didn't start anything.
@MainActor
final class StartOnce: ObservableObject {
    @Published private(set) var task: Task<Void, Never>?

    var busy: Bool { task != nil }

    /// Runs `work` unless a start is running or done; false when it didn't.
    @discardableResult
    func run(_ work: @escaping @MainActor () async -> Bool) -> Bool {
        guard task == nil else { return false }
        task = Task { [weak self] in
            if await !work() { self?.task = nil }
        }
        return true
    }
}

/// Who the new conversation is with, in the room the composer leaves: the
/// Bot's avatar and name (and the profile's line), or the open question. The bar holds the one
/// title; where the keyboard and a long message leave too little room, none
/// of it shows, rather than running under the bar.
struct NewConversationGreeting: View {
    let bot: BotSpace?
    var profile: AskProfile? = nil

    var body: some View {
        ViewThatFits(in: .vertical) {
            greeting
            Color.clear
        }
    }

    private var greeting: some View {
        VStack(spacing: 8) {
            if let bot {
                BotAvatar(BotLook(shape: bot.shape, color: bot.color, emoji: bot.avatar), size: 44)
                Text(bot.name)
                    .font(.title3.weight(.semibold))
                    .multilineTextAlignment(.center)
                profileLine
            } else if profile != nil {
                Text("What should we work on?")
                    .font(.title3.weight(.semibold))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
                profileLine
            } else {
                Text("What should we work on?")
                    .font(.title3.weight(.semibold))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 16)
        .padding(.horizontal, 32)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(bot.map { "New conversation with \($0.name)" } ?? "What should we work on?")
        .accessibilityIdentifier("newConversationWith")
    }
}

extension NewConversationGreeting {
    /// "✳ Work: A conversation with your Bot. Can change things.", as under the desktop's composer.
    @ViewBuilder fileprivate var profileLine: some View {
        if let profile {
            Text(profile.label).font(.footnote.weight(.semibold))
                + Text(profile.description.isEmpty ? "" : ": \(profile.description)").font(.footnote)
        }
    }
}

/// What New's recent Instant chats are loaded for: a read-only profile, and what's typed.
private struct InstantQuery: Hashable {
    var on: Bool
    var text: String
}

/// New's profile loads: the profiles once it shows, the recent Instant
/// chats for what's typed, and ⌘N again going back to the default profile.
private struct NewThreadProfileLoads: ViewModifier {
    let on: Bool
    let query: InstantQuery
    let profiles: @MainActor () async -> Void
    let chats: @MainActor () async -> Void
    let newRequest: @MainActor () -> Void

    func body(content: Content) -> some View {
        content
            .task { if on { await profiles() } }
            .task(id: query) { if on, query.on { await chats() } }
            .onReceive(Router.shared.$newRequests.dropFirst()) { _ in if on { newRequest() } }
    }
}

/// The chips over the composer, in one row that scrolls sideways when they
/// don't fit, inside the composer's margins.
private struct NewThreadChips<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) { content }
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }
}

/// Keeps the draft as it changes, off the keystroke: the text half a
/// second after typing stops (as `ThreadView`'s `DraftText`), at once when
/// the screen goes or the app leaves the foreground; photos and files when
/// they change, and its setup; and the message moves with a change of Bot.
private struct NewThreadDraftSaving: ViewModifier {
    let text: String
    let attachments: [UUID]
    let setup: NewConversationDraft.Setup
    let botId: String
    let saveText: () -> Void
    let saveAttachments: () -> Void
    let saveSetup: () -> Void
    let switchBot: (String, String) -> Void
    @State private var pending: Task<Void, Never>?
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .onChange(of: text) { _, _ in
                pending?.cancel()
                pending = Task {
                    do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                    pending = nil
                    saveText()
                }
            }
            .onChange(of: attachments) { _, _ in saveAttachments() }
            .onChange(of: setup) { _, _ in saveSetup() }
            .onChange(of: botId) { old, new in
                // Not saved first: `botId` is the new Bot's already, and the switch saves the message there.
                pending?.cancel()
                pending = nil
                switchBot(old, new)
            }
            .onChange(of: phase) { _, phase in if phase != .active { flush() } }
            .onDisappear { flush() }
    }

    private func flush() {
        guard let waiting = pending else { return }
        waiting.cancel()
        pending = nil
        saveText()
    }
}

/// New thread's loads, each keyed by what it loads for: the projects, the
/// Bot, the project's environments, the provider's options.
private struct NewThreadLoads: ViewModifier {
    let botId: String
    let projectId: String
    let optionsProvider: String
    let start: @MainActor () async -> Void
    let bot: @MainActor () async -> Void
    let project: @MainActor () async -> Void
    let options: @MainActor () async -> Void

    func body(content: Content) -> some View {
        content
            .task { await start() }
            .task(id: botId) { await bot() }
            .task(id: projectId) { await project() }
            .task(id: optionsProvider) { await options() }
    }
}

/// New thread over a sheet (Quick capture, a dictation, a recording's
/// transcript): its own bar, with Cancel. Home pushes `NewThreadView` instead.
struct NewThreadSheet: View {
    let text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            NewThreadView(text: text)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}
