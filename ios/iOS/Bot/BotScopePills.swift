import SwiftUI

/// Scope values and helpers for multi-bot filtering on Home, Memory, and Library.
/// Uses `"*"` (`ALL_BOTS_ID`) to match the Studio backend RPC contract.
enum BotScope {
    static let all = "*"

    /// Effective scope for Home (Feed) and Library: defaults to `"*"` (All) when multiple bots exist.
    static func defaultAll(chosen: String?, bots: [BotSpace], fallback: String) -> String {
        guard bots.count > 1 else { return fallback }
        guard let chosen else { return all }
        if chosen == all || bots.contains(where: { $0.id == chosen }) { return chosen }
        return all
    }

    /// Effective scope for Memory: defaults to the active bot, allowing the user to switch to another bot or `"*"` (All).
    static func defaultActive(chosen: String?, bots: [BotSpace], activeBotId: String?) -> String? {
        guard bots.count > 1 else { return activeBotId ?? bots.first?.id }
        if let chosen {
            if chosen == all || bots.contains(where: { $0.id == chosen }) { return chosen }
        }
        return activeBotId ?? bots.first?.id
    }
}

/// Compact horizontal pill bar (`All | <Bot 1> | <Bot 2>`) shown at the top of
/// Home, Memory, and Library when multiple bots exist. Hidden when `bots.count <= 1`.
struct BotScopePills: View {
    let bots: [BotSpace]
    @Binding var selection: String
    var includeAll: Bool = true
    var showNeedsYou: Bool = false
    var onChange: ((String) -> Void)? = nil

    var body: some View {
        if bots.count > 1 {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if includeAll {
                        pill(id: BotScope.all, title: "All", bot: nil)
                    }
                    ForEach(bots) { bot in
                        pill(id: bot.id, title: bot.name, bot: bot)
                    }
                }
            }
            .scrollClipDisabled()
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("botScopePills")
        }
    }

    private func pill(id: String, title: String, bot: BotSpace?) -> some View {
        let selected = selection == id
        return Button {
            guard selection != id else { return }
            withAnimation(.snappy) { selection = id }
            onChange?(id)
        } label: {
            HStack(spacing: 5) {
                if let bot {
                    BotAvatar(BotLook(shape: bot.shape, color: bot.color, emoji: bot.avatar), size: 14)
                }
                Text(title)
                    .fontWeight(selected ? .semibold : .regular)
                    .lineLimit(1)
                if showNeedsYou, bot?.needsYou == true {
                    NeedsYouDot()
                }
            }
            .font(.footnote)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(selected ? AnyShapeStyle(.fill.secondary) : AnyShapeStyle(.clear), in: .capsule)
            .overlay { Capsule().strokeBorder(.separator, lineWidth: selected ? 0 : 0.5) }
        }
        .buttonStyle(.plain)
        .tint(.primary)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("botScopePill-\(id == BotScope.all ? "all" : id)")
    }
}
