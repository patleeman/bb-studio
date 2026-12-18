import SwiftUI

/// After the Bots load: fetch agent-made presences, and write each Bot's four
/// presence stills to the app group for its widgets and Live Activity.
@MainActor
enum LookExport {
    /// Appearance-only bot fingerprint so volatile fields (`activity`, `needsYou`)
    /// don't re-trigger widget still exports on every streaming/status update.
    struct BotAppearanceKey: Hashable {
        var id: String
        var presence: BotSpace.Presence?
        var appearance: Studio.BotSpacesOutputBotsItemAppearance?
        var primary: Bool

        init(_ bot: BotSpace) {
            id = bot.id
            presence = bot.presence
            appearance = bot.appearance
            primary = bot.primary
        }
    }

    static func taskKey(for spaces: BotSpaces?) -> [BotAppearanceKey] {
        (spaces?.bots ?? []).map(BotAppearanceKey.init)
    }

    static func run(store: BotSpacesStore, client: BBClient, looks: LookStore = .shared) async {
        guard let bots = store.spaces?.bots, !bots.isEmpty else { return }
        await PresenceCatalog.shared.refresh(client: client)
        for bot in bots {
            let theme = looks.theme(for: bot)
            let look = Look(theme: theme, scheme: theme.fixedScheme ?? .dark)
            await PresenceStills.shared.exportForWidgets(bot: bot, look: look, custom: PresenceCatalog.shared.entry(bot.presence?.form))
            if Task.isCancelled { return }
        }
    }
}
