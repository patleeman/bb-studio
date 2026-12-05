import SwiftUI

/// Settings › Profiles from Studio (`profiles.get`), for New conversation.
/// Loaded each time New opens (they change on the desktop); nil until they
/// load, and nil from a Studio without profiles, where New starts a plain
/// conversation as before.
@MainActor
final class AskProfilesStore: ObservableObject {
    static let shared = AskProfilesStore()
    @Published private(set) var settings: AskProfileSettings?
    /// This server answered, or failed to: until then New can't know which
    /// profile a message starts with, so it doesn't start one.
    @Published private(set) var settled = false
    private var server: URL?

    func load(_ client: BBClient) async {
        if server != client.baseURL {
            server = client.baseURL
            settings = nil
            settled = false
        }
        do {
            let loaded = try await client.askProfiles()
            guard server == client.baseURL else { return }
            settings = loaded.profiles.isEmpty ? nil : loaded
        } catch {
            // No profiles on this Studio (or it's unreachable): keep what loaded before, if anything.
        }
        if server == client.baseURL { settled = true }
    }

    #if DEBUG
    func set(_ settings: AskProfileSettings?, server: URL) {
        self.server = server
        self.settings = settings
        settled = true
    }
    #endif
}

/// The profile chip, first over New's composer: the profile's mark and name,
/// opening the profiles with their lines (Instant, Work and any from
/// Settings › Profiles). Shift+Tab in the composer moves to the next one.
struct NewProfileChip: View {
    let settings: AskProfileSettings
    let current: AskProfile
    let pick: (String) -> Void

    var body: some View {
        Menu {
            Section {
                ForEach(settings.profiles) { profile in
                    Button { pick(profile.id) } label: {
                        if profile.id == current.id {
                            Label(profile.label, systemImage: "checkmark")
                        } else {
                            Text(profile.label)
                        }
                        if !profile.description.isEmpty { Text(profile.description) }
                    }
                    .accessibilityIdentifier("profile-\(profile.id)")
                }
            }
            Section {
                Text("⇧⇥ switches profiles. Edit them on the desktop, in Settings › Profiles.")
            }
        } label: {
            HStack(spacing: 5) {
                Text(current.glyph)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(current.readOnly ? Color.orange : Color.accentColor)
                Text(current.name).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.caption2).foregroundStyle(.secondary)
            }
            .font(.subheadline)
            .foregroundStyle(.primary)
            .padding(.horizontal, 12)
            .frame(height: 32)
            .background(.fill.tertiary, in: .capsule)
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Profile: \(current.name)")
        .accessibilityIdentifier("newConversationProfile")
    }
}

/// The model button for a read-only profile: Studio picks the model for
/// each question (or the profile names one), so it shows that and explains;
/// there is nothing to pick here.
struct InstantModelMenu: View {
    let profile: AskProfile

    var body: some View {
        Menu {
            Section(profile.model.kind == "auto" ? "Studio picks a fast or a strong model for each question" : "\(profile.name) answers on this model") {
                Label(NewConversationProfile.instantLabel(profile), systemImage: "cpu")
                Label("Reads only: web search, Memex and Studio", systemImage: "lock")
            }
            Section { Text("Hand off to thread when it needs to change something.") }
        } label: {
            ComposerSettingsLabel(title: NewConversationProfile.instantLabel(profile))
        }
        .accessibilityIdentifier("newThreadAgent")
    }
}

/// What New shows above the composer: who the chat is with (the Bot's
/// avatar and name, or the profile's mark and line), and under a read-only
/// profile its recent Instant chats, which what's typed searches, as on the
/// desktop's New page. Where the keyboard leaves too little room, the
/// greeting gives way first; the list scrolls.
struct NewConversationStage: View {
    let bot: BotSpace?
    let profile: AskProfile?
    let chats: [AskChat]?
    let searching: Bool
    let open: (AskChat) -> Void

    private var instant: Bool { profile?.readOnly == true }

    var body: some View {
        if instant {
            ScrollView {
                VStack(spacing: 18) {
                    Spacer(minLength: 0)
                    ProfileGreeting(profile: profile)
                    InstantChatList(chats: chats, searching: searching, open: open)
                }
                .padding(.horizontal, 4)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.never)
        } else {
            NewConversationGreeting(bot: bot, profile: profile)
        }
    }
}

/// A read-only profile's mark, name and line.
private struct ProfileGreeting: View {
    let profile: AskProfile?

    var body: some View {
        VStack(spacing: 6) {
            HStack(spacing: 6) {
                Text(profile?.glyph ?? "ϟ").foregroundStyle(.orange)
                Text(profile?.name ?? "Instant")
            }
            .font(.title3.weight(.semibold))
            if let line = profile?.description, !line.isEmpty {
                Text(line).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
        }
        .padding(.top, 12)
        .padding(.horizontal, 28)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("newConversationWith")
    }
}

/// Recent Instant chats (and, while typing, the ones that match), each opening
/// its chat, or the thread it became once handed off.
struct InstantChatList: View {
    let chats: [AskChat]?
    let searching: Bool
    let open: (AskChat) -> Void

    var body: some View {
        if let chats, !chats.isEmpty || searching {
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(searching ? "INSTANT CHATS" : "RECENT").font(.caption2.weight(.semibold))
                    Spacer()
                    Text(searching ? "\(chats.count) found" : "type to search").font(.caption2)
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, 12)
                .padding(.bottom, 2)
                ForEach(chats.prefix(searching ? 20 : 8)) { chat in
                    Button { open(chat) } label: { InstantChatRow(chat: chat) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("newRecent-\(chat.id)")
                }
                if chats.isEmpty {
                    Text("No chat matches. Send to ask it.")
                        .font(.footnote).foregroundStyle(.secondary)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                }
            }
            .padding(.vertical, 8)
            .background(.fill.quaternary, in: .rect(cornerRadius: 18))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("newRecent")
        }
    }
}

private struct InstantChatRow: View {
    let chat: AskChat

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(chat.rowTitle).font(.subheadline.weight(.medium)).lineLimit(1)
                if !chat.detail.isEmpty {
                    Text(chat.detail).font(.footnote)
                        .foregroundStyle(chat.waiting != nil ? Color.orange : .secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            Text(Self.age(chat.updatedAt)).font(.caption).foregroundStyle(.secondary).monospacedDigit()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .contentShape(.rect)
    }

    /// "now", "4m", "2h", "3d", as the desktop's rows.
    static func age(_ at: Double, now: Date = .now) -> String {
        let seconds = max(0, now.timeIntervalSince1970 - at / 1000)
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60))m" }
        if seconds < 86_400 { return "\(Int(seconds / 3600))h" }
        return "\(Int(seconds / 86_400))d"
    }
}
