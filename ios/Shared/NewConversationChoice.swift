import Foundation

/// The model a new conversation starts on, as the desktop's composer picks
/// it: a Bot's conversation starts on the Bot's default model (which may be
/// Auto, the model router), else on the project's defaults; whatever the user
/// picks in the composer wins.
public enum NewConversationChoice {
    /// BB's provider id for Auto, the model router's picker entry (`EXPERIMENTAL_AUTO_PROVIDER_ID`).
    public static let auto = "auto"

    /// What the pickers show as Default: the Bot's model over the project's
    /// defaults (the project still gives the permission mode when the Bot names none).
    public static func defaults(bot: ExecutionChoice?, project: ExecutionChoice?) -> ExecutionChoice? {
        guard var bot, let provider = bot.providerId, !provider.isEmpty else { return project }
        if bot.permissionMode == nil { bot.permissionMode = project?.permissionMode }
        return bot
    }

    /// What the conversation is created with, and so what its composer's
    /// label shows: each pick, else the default (the Bot's, else the
    /// project's), else what the provider offers first. A picked model is
    /// named by its model id (`models` are the provider's options, tagged by
    /// option id). The provider's own default reasoning fills in when nothing
    /// else names one. Auto's one model is Auto, with no reasoning.
    public static func resolve(provider: String, model: String, reasoning: String, permission: String,
                               defaults: ExecutionChoice?, shownProvider: String?, models: [ExecutionOptions.Model]) -> ExecutionChoice {
        let providerId = provider.isEmpty ? (defaults?.providerId ?? shownProvider) : provider
        let permissionMode = permission.isEmpty ? defaults?.permissionMode : permission
        if providerId == auto { return ExecutionChoice(providerId: auto, model: auto, permissionMode: permissionMode) }
        let followsDefault = provider.isEmpty || provider == defaults?.providerId
        let picked = model.isEmpty ? nil : (option(model, in: models)?.model ?? model)
        let offered = models.first { $0.isDefault == true } ?? models.first
        let modelId = picked ?? (followsDefault ? defaults?.model : nil) ?? offered?.model
        let reasoningLevel = reasoning.isEmpty
            ? ((followsDefault ? defaults?.reasoningLevel : nil) ?? modelId.flatMap { option($0, in: models)?.defaultReasoningEffort })
            : reasoning
        return ExecutionChoice(providerId: providerId, model: modelId, reasoningLevel: reasoningLevel, permissionMode: permissionMode)
    }

    /// The option a model names, by option id or model id.
    public static func option(_ id: String, in models: [ExecutionOptions.Model]) -> ExecutionOptions.Model? {
        models.first { $0.id == id || $0.model == id }
    }
}
