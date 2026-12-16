import SwiftUI
import UIKit

/// New thread, and a Bot's New conversation: one composer. Who it's with
/// (any Bot, or no Bot: a plain thread in a project), the project and the
/// workspace are chips over the conversation's own composer (`ComposerBar`,
/// as `ThreadView` sets it up), whose settings button is the model, as on
/// the desktop's composer. A Bot's conversation starts on the Bot's default
/// model (Auto when that is its default) in its Main's project; a plain
/// thread on the project's defaults. A screen of its own: Home pushes it
/// (`Route.newConversation`), and `NewThreadSheet` holds it for the sheets.
/// With `keepsDraft`, its message and setup are kept under the Bot it's with (`NewConversationDraft`).
struct NewThreadView: View {
    @EnvironmentObject private var app: AppModel
    private let operation = ServerOperation()
    private var client: BBClient { operation.client }
    @Environment(\.dismiss) private var dismiss
    @Environment(\.look) private var look
    /// The project a plain thread last started in; a Bot's conversation starts in its Main's project.
    @AppStorage(ServerScope.key("newThreadProjectId"), store: AppGroup.defaults) private var savedProjectId = ""
    @ObservedObject private var spaces = BotSpacesStore.shared
    /// The Bot New was opened for.
    private let shownBotId: String
    /// True when opened from a specific bot's `+` button in the sidebar.
    private let explicitBot: Bool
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
    /// Whether to pop open the keyboard immediately on appear (false on the root New tab).
    private let autoFocus: Bool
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
    // Council mode state
    @State private var councilMode = false
    @State private var councilPresets: [CouncilPreset] = []
    @State private var councilProviders: [CouncilProviderOption] = []
    @State private var selectedCouncilPresetId: String?
    @State private var councilMembers: [CouncilMemberSpec] = []
    @State private var councilPickerOpen = false

    init(text: String = "", botId: String? = nil, explicitBot: Bool = false, keepsDraft: Bool = false, autoFocus: Bool = true, started: ((String, String?) -> Void)? = nil) {
        _text = State(initialValue: text)
        _botId = State(initialValue: explicitBot ? (botId ?? "") : "")
        shownBotId = botId ?? ""
        self.explicitBot = explicitBot
        self.keepsDraft = keepsDraft
        self.autoFocus = autoFocus
        self.started = started
    }

    private var bots: [BotSpace] { spaces.spaces?.bots ?? [] }
    private var pickableBots: [BotSpace] { BotSpaces.multiThreadBots(in: bots) }
    private var bot: BotSpace? { botId.isEmpty ? nil : pickableBots.first { $0.id == botId } }
    private var defaults: ExecutionChoice? {
        NewConversationChoice.defaults(bot: botId.isEmpty ? nil : botPreset, project: projectDefaults)
    }

    /// A chat, not a form: an empty conversation with the composer at the
    /// bottom, on the keyboard while it shows, saying who it's with. The
    /// chips are set to the defaults, so most conversations need only a message.
    var body: some View {
        NewConversationGreeting(bot: bot)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(.rect)
            .onTapGesture { dismissKeyboard() }
            .simultaneousGesture(
                DragGesture(minimumDistance: 16)
                    .onEnded { value in
                        if value.translation.height > 20 && abs(value.translation.height) > abs(value.translation.width) {
                            dismissKeyboard()
                        }
                    }
            )
            .safeAreaInset(edge: .bottom, spacing: 0) { composer }
            .navigationTitle(councilMode ? "New council" : (bot == nil ? "New thread" : "New conversation"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if focused {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            dismissKeyboard()
                        } label: {
                            Image(systemName: "keyboard.chevron.compact.down")
                        }
                        .accessibilityLabel("Dismiss keyboard")
                        .accessibilityIdentifier("newConversationDismissKeyboard")
                    }
                }
            }
            .sheet(isPresented: $councilPickerOpen) {
                CouncilPresetPickerSheet(
                    presets: councilPresets,
                    providers: councilProviders,
                    selectedPresetId: $selectedCouncilPresetId,
                    members: $councilMembers,
                    onSavedPreset: { Task { await loadCouncilPresets() } }
                )
                .environmentObject(app)
            }
            .task(id: councilMode) {
                if councilMode && councilPresets.isEmpty {
                    await loadCouncilPresets()
                }
            }
            .onAppear {
                sanitizeSingleThreadBot()
                restoreDraft()
                if autoFocus { focused = true }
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
    }

    private func dismissKeyboard() {
        focused = false
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    private func sanitizeSingleThreadBot() {
        guard !botId.isEmpty, let current = bots.first(where: { $0.id == botId }), current.isSingleThread else { return }
        botId = BotSpaces.initialNewConversationBotId(requested: botId, shown: shownBotId, bots: bots)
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
        if let project = kept.projectId {
            projectId = project
            seededFor = botId
            workspaceProject = project
        }
        workspace = kept.workspace ?? "default"
        baseBranch = kept.baseBranch ?? ""
    }

    private var keepingDraft: Bool { keepsDraft && restored && !sent }

    /// Where the draft waits: the With chip's Bot owns the message.
    private var draftBotId: String { botId }

    /// Another Bot: the picks start over on its default.
    private func botChanged() {
        picks = ExecutionChoice()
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
              workspace: workspace == "default" ? nil : workspace, baseBranch: baseBranch.isEmpty ? nil : baseBranch)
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
            if !pickableBots.isEmpty || councilMode {
                NewThreadChips {
                    if !councilMode && !pickableBots.isEmpty {
                        withChip
                    }
                    councilModeChip
                    if councilMode {
                        councilMembersChip
                    }
                }
            } else {
                NewThreadChips {
                    councilModeChip
                }
            }
            TalkIndicator(talk: talk)
            ComposerBar(
                text: $text, focused: $focused, attachments: $attachments,
                placeholder: TalkIndicator.placeholder(talk) ?? (councilMode ? "Ask the council anything…" : (bot.map { "Message \($0.name)" } ?? "Ask anything…")),
                dictate: { talk.startDictation() }, talk: talk, clear: true, dictation: dictation,
                compact: true, micTint: look.micTint, attaches: true, shiftTab: nil
            ) {
                agentMenu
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
        if councilMode {
            return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !starter.busy && !dictation.blocksSend
        }
        return (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty) && !projectId.isEmpty && !starter.busy
            && !dictation.blocksSend && choice.model != nil
    }

    private var councilModeChip: some View {
        Button {
            withAnimation(.snappy) { councilMode.toggle() }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: councilMode ? "person.2.fill" : "person.2")
                    .font(.caption)
                Text("Council")
                    .lineLimit(1)
            }
            .font(.subheadline)
            .foregroundStyle(councilMode ? Color(uiColor: .systemBackground) : .primary)
            .padding(.horizontal, 12)
            .frame(height: 32)
            .background(councilMode ? AnyShapeStyle(.primary) : AnyShapeStyle(.fill.tertiary), in: .capsule)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(councilMode ? "Council mode active" : "Switch to Council mode")
    }

    private var councilMembersChip: some View {
        let names = councilMembers.map(\.name).joined(separator: ", ")
        let label = names.isEmpty ? "Configure" : names
        return Button {
            councilPickerOpen = true
        } label: {
            HStack(spacing: 5) {
                Text(label).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption2).foregroundStyle(.secondary)
            }
            .font(.subheadline)
            .foregroundStyle(.primary)
            .padding(.horizontal, 12)
            .frame(height: 32)
            .background(.fill.tertiary, in: .capsule)
        }
        .buttonStyle(.plain)
    }

    private func loadCouncilPresets() async {
        guard let res = try? await client.councilPresets() else { return }
        councilPresets = res.presets
        councilProviders = res.providers
        if councilMembers.isEmpty, let def = res.presets.first(where: \.isDefault) ?? res.presets.first {
            selectedCouncilPresetId = def.id
            councilMembers = def.members
        }
    }

    /// Compact inline bot picker: any active Bot, or `Plain thread` (`botId: null`).
    /// When `instant` is active, displays "No bot" and uses Menu Buttons so tapping ANY bot
    /// (including the previously selected one) or `Plain thread` exits Instant into the first
    /// writable profile; if no writable profile exists, stays strictly read-only.
    private var withChip: some View {
        let labelText = bot?.name ?? "Threads"
        return Menu {
            Button { pickBot("") } label: {
                if botId.isEmpty {
                    Label("Threads", systemImage: "checkmark")
                } else {
                    Text("Threads")
                }
            }
            Divider()
            ForEach(pickableBots) { each in
                Button { pickBot(each.id) } label: {
                    if botId == each.id {
                        Label(each.name, systemImage: "checkmark")
                    } else {
                        Text(each.name)
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                if let bot {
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
        .accessibilityLabel("Destination \(labelText)")
        .accessibilityIdentifier("newConversationBot")
    }

    private func pickBot(_ next: String) {
        botId = next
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
    /// If the requested default provider is disabled or unavailable, fall back
    /// to the server's active default provider instead of dead-ending.
    private func loadOptions() async {
        let provider = optionsProvider
        do {
            let loaded = try await client.executionOptions(providerId: provider.isEmpty ? nil : provider)
            guard !Task.isCancelled else { return }
            options = loaded
            loadedProvider = provider
            error = nil
        } catch {
            guard !Task.isCancelled else { return }
            if !provider.isEmpty, let fallback = try? await client.executionOptions(providerId: nil) {
                guard !Task.isCancelled else { return }
                let availableIds = Set(fallback.providers.filter { $0.available != false }.map(\.id))
                if !availableIds.contains(provider) {
                    if providerId == provider { providerId = ""; modelId = "" }
                    if projectDefaults?.providerId == provider { projectDefaults = nil }
                    if botPreset?.providerId == provider { botPreset = nil }
                    options = fallback
                    loadedProvider = ""
                    self.error = nil
                    return
                }
            }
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
        let preset = (botId.isEmpty ? nil : botPreset)?.providerId.flatMap { $0.isEmpty ? nil : $0 }
        let fromBot = preset != nil && (providerId.isEmpty || providerId == preset)
        return NewConversationChoice.explicit(provider: providerId, model: modelId, reasoning: reasoning, permission: permissionMode,
                                              fromBot: fromBot, resolved: choice)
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
        if councilMode {
            let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !prompt.isEmpty else { return false }
            do {
                let council = try await client.councilConvene(
                    prompt: prompt,
                    presetId: selectedCouncilPresetId,
                    members: councilMembers.isEmpty ? nil : councilMembers,
                    projectId: projectId.isEmpty ? nil : projectId,
                    botId: bot?.id
                )
                sent = true
                dismiss()
                Router.shared.path = [.council(id: council.id)]
                return true
            } catch {
                self.error = BBClient.describe(error, server: client.baseURL)
                return false
            }
        }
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
