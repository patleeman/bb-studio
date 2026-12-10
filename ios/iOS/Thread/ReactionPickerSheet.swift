import SwiftUI
import BBShared

/// Identifiable request for presenting `ReactionPickerSheet` on a specific message.
struct ReactionPickerRequest: Identifiable, Equatable {
    let messageId: String
    var id: String { messageId }
}

/// Loads and displays a Bufo image via `AttachmentImages.shared` (using `BBClient.baseURL`)
/// with a compact text fallback if loading fails.
struct BufoReactionImage: View {
    let shortcode: String
    var imageUrlPath: String? = nil
    let size: CGFloat
    @EnvironmentObject private var app: AppModel
    @State private var image: UIImage?
    @State private var failed = false

    private var resolvedURL: URL? {
        if let imageUrlPath {
            return app.client.reactionImageURL(for: imageUrlPath)
        }
        return ReactionPacksStore.shared.imageURL(forShortcode: shortcode, client: app.client)
    }

    private var fallbackLabel: String {
        parseBufoShortcode(shortcode) ?? shortcode
    }

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(width: size, height: size)
            } else if failed || resolvedURL == nil {
                Text(fallbackLabel)
                    .font(.caption2.weight(.medium))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: max(size * 3.2, 64), minHeight: size)
            } else {
                RoundedRectangle(cornerRadius: 4)
                    .fill(.fill.tertiary)
                    .frame(width: size, height: size)
            }
        }
        .task(id: resolvedURL?.absoluteString ?? shortcode) {
            failed = false
            guard let url = resolvedURL else {
                image = nil
                failed = true
                return
            }
            let pixels = AttachmentImages.pixels(size)
            if let hit = AttachmentImages.shared.cached(url, pixels: pixels) {
                image = hit
                return
            }
            image = nil
            if let loaded = await AttachmentImages.shared.image(url, pixels: pixels) {
                image = loaded
            } else if !Task.isCancelled {
                image = nil
                failed = true
            }
        }
    }
}

/// Curated Unicode emoji catalog for the Emoji tab of `ReactionPickerSheet`,
/// matching Studio web's `emoji-catalog.ts`.
enum ReactionEmojiCatalog {
    struct Entry: Identifiable, Hashable {
        let emoji: String
        let name: String
        let keywords: [String]
        let category: Category

        var id: String { emoji }
    }

    enum Category: String, CaseIterable, Identifiable {
        case smileys
        case hands
        case celebrations
        case objects
        case symbols

        var id: String { rawValue }

        var label: String {
            switch self {
            case .smileys: "Smileys"
            case .hands: "Hands"
            case .celebrations: "Celebrations"
            case .objects: "Objects"
            case .symbols: "Symbols"
            }
        }
    }

    static let all: [Entry] = [
        // Smileys
        Entry(emoji: "😀", name: "grinning", keywords: ["happy", "smile", "face", "grin"], category: .smileys),
        Entry(emoji: "😃", name: "smiley", keywords: ["happy", "joy", "smile"], category: .smileys),
        Entry(emoji: "😄", name: "smile", keywords: ["happy", "joy", "laugh"], category: .smileys),
        Entry(emoji: "😁", name: "grin", keywords: ["happy", "teeth", "smile"], category: .smileys),
        Entry(emoji: "😆", name: "laughing", keywords: ["laugh", "lol", "haha"], category: .smileys),
        Entry(emoji: "😅", name: "sweat smile", keywords: ["nervous", "relief", "phew", "laugh"], category: .smileys),
        Entry(emoji: "🤣", name: "rofl", keywords: ["laugh", "rolling", "lol", "hilarious"], category: .smileys),
        Entry(emoji: "😂", name: "joy", keywords: ["laugh", "cry", "tears", "lol", "haha"], category: .smileys),
        Entry(emoji: "🙂", name: "slightly smiling", keywords: ["smile", "ok"], category: .smileys),
        Entry(emoji: "🙃", name: "upside down", keywords: ["silly", "sarcasm"], category: .smileys),
        Entry(emoji: "😉", name: "wink", keywords: ["flirt", "joke"], category: .smileys),
        Entry(emoji: "😊", name: "blush", keywords: ["happy", "warm", "smile"], category: .smileys),
        Entry(emoji: "😇", name: "innocent", keywords: ["angel", "halo"], category: .smileys),
        Entry(emoji: "🥰", name: "smiling hearts", keywords: ["love", "adore", "crush"], category: .smileys),
        Entry(emoji: "😍", name: "heart eyes", keywords: ["love", "crush", "adore"], category: .smileys),
        Entry(emoji: "🤩", name: "star struck", keywords: ["wow", "excited", "amazed"], category: .smileys),
        Entry(emoji: "😘", name: "kiss", keywords: ["love", "heart"], category: .smileys),
        Entry(emoji: "😋", name: "yum", keywords: ["delicious", "tasty", "food"], category: .smileys),
        Entry(emoji: "😜", name: "winking tongue", keywords: ["playful", "joke", "crazy"], category: .smileys),
        Entry(emoji: "🤪", name: "zany", keywords: ["goofy", "wild", "crazy"], category: .smileys),
        Entry(emoji: "🤨", name: "raised eyebrow", keywords: ["skeptical", "doubt", "hmm"], category: .smileys),
        Entry(emoji: "🧐", name: "monocle", keywords: ["inspect", "curious", "detective"], category: .smileys),
        Entry(emoji: "🤓", name: "nerd", keywords: ["geek", "smart", "glasses"], category: .smileys),
        Entry(emoji: "😎", name: "sunglasses", keywords: ["cool", "awesome"], category: .smileys),
        Entry(emoji: "🥳", name: "partying", keywords: ["party", "celebrate", "birthday"], category: .smileys),
        Entry(emoji: "😏", name: "smirk", keywords: ["smug", "sly"], category: .smileys),
        Entry(emoji: "😒", name: "unamused", keywords: ["meh", "annoyed"], category: .smileys),
        Entry(emoji: "😔", name: "pensive", keywords: ["sad", "thoughtful", "sorry"], category: .smileys),
        Entry(emoji: "😕", name: "confused", keywords: ["unsure"], category: .smileys),
        Entry(emoji: "🥺", name: "pleading", keywords: ["puppy", "please"], category: .smileys),
        Entry(emoji: "😢", name: "cry", keywords: ["sad", "tear"], category: .smileys),
        Entry(emoji: "😭", name: "sob", keywords: ["crying", "tears", "sad"], category: .smileys),
        Entry(emoji: "😤", name: "triumph", keywords: ["huff", "frustrated", "proud"], category: .smileys),
        Entry(emoji: "😠", name: "angry", keywords: ["mad"], category: .smileys),
        Entry(emoji: "😡", name: "rage", keywords: ["angry", "furious", "mad"], category: .smileys),
        Entry(emoji: "🤯", name: "exploding head", keywords: ["mind", "blown", "shocked", "wow"], category: .smileys),
        Entry(emoji: "😳", name: "flushed", keywords: ["embarrassed", "surprised"], category: .smileys),
        Entry(emoji: "😱", name: "scream", keywords: ["shocked", "fear", "omg"], category: .smileys),
        Entry(emoji: "😰", name: "anxious", keywords: ["nervous", "sweat"], category: .smileys),
        Entry(emoji: "🤗", name: "hugging", keywords: ["hug", "warm"], category: .smileys),
        Entry(emoji: "🤔", name: "thinking", keywords: ["hmm", "wonder", "consider"], category: .smileys),
        Entry(emoji: "🫣", name: "peeking", keywords: ["shy", "nervous", "peek"], category: .smileys),
        Entry(emoji: "🤭", name: "hand over mouth", keywords: ["oops", "giggle"], category: .smileys),
        Entry(emoji: "🫡", name: "salute", keywords: ["respect", "sir", "yes"], category: .smileys),
        Entry(emoji: "🤫", name: "shushing", keywords: ["quiet", "secret", "shh"], category: .smileys),
        Entry(emoji: "🫠", name: "melting", keywords: ["awkward", "hot", "dissolve"], category: .smileys),
        Entry(emoji: "😬", name: "grimacing", keywords: ["awkward", "yikes", "cringe"], category: .smileys),
        Entry(emoji: "🙄", name: "rolling eyes", keywords: ["eyeroll", "whatever"], category: .smileys),
        Entry(emoji: "😮", name: "open mouth", keywords: ["wow", "surprised"], category: .smileys),
        Entry(emoji: "😴", name: "sleeping", keywords: ["zzz", "tired"], category: .smileys),
        Entry(emoji: "🤠", name: "cowboy", keywords: ["yeehaw", "hat"], category: .smileys),
        Entry(emoji: "🤡", name: "clown", keywords: ["silly", "joke"], category: .smileys),
        Entry(emoji: "👻", name: "ghost", keywords: ["spooky", "halloween"], category: .smileys),
        Entry(emoji: "💀", name: "skull", keywords: ["dead", "lol", "rip"], category: .smileys),
        Entry(emoji: "🤖", name: "robot", keywords: ["bot", "ai"], category: .smileys),
        Entry(emoji: "🐸", name: "frog", keywords: ["bufo", "toad"], category: .smileys),
        Entry(emoji: "👀", name: "eyes", keywords: ["look", "watching", "curious", "see"], category: .smileys),

        // Hands
        Entry(emoji: "👍", name: "thumbs up", keywords: ["yes", "ok", "approve", "good", "like", "+1"], category: .hands),
        Entry(emoji: "👎", name: "thumbs down", keywords: ["no", "bad", "disapprove", "-1"], category: .hands),
        Entry(emoji: "👏", name: "clap", keywords: ["applause", "bravo", "congrats"], category: .hands),
        Entry(emoji: "🙌", name: "raising hands", keywords: ["hooray", "praise", "celebrate", "yay"], category: .hands),
        Entry(emoji: "🫶", name: "heart hands", keywords: ["love", "care"], category: .hands),
        Entry(emoji: "🤝", name: "handshake", keywords: ["deal", "agree", "partner"], category: .hands),
        Entry(emoji: "🙏", name: "pray", keywords: ["please", "thanks", "grateful", "hope"], category: .hands),
        Entry(emoji: "✌️", name: "victory", keywords: ["peace", "two"], category: .hands),
        Entry(emoji: "🤞", name: "crossed fingers", keywords: ["luck", "hope"], category: .hands),
        Entry(emoji: "👌", name: "ok hand", keywords: ["perfect", "nice", "good"], category: .hands),
        Entry(emoji: "🤌", name: "pinched fingers", keywords: ["chef", "kiss", "italian"], category: .hands),
        Entry(emoji: "👋", name: "wave", keywords: ["hello", "hi", "bye"], category: .hands),
        Entry(emoji: "🤙", name: "call me", keywords: ["shaka", "chill"], category: .hands),
        Entry(emoji: "💪", name: "muscle", keywords: ["strong", "flex", "power"], category: .hands),
        Entry(emoji: "👊", name: "fist bump", keywords: ["bump", "punch", "bro"], category: .hands),
        Entry(emoji: "✍️", name: "writing hand", keywords: ["write", "note", "sign"], category: .hands),
        Entry(emoji: "🤦", name: "facepalm", keywords: ["smh", "oops"], category: .hands),
        Entry(emoji: "🤷", name: "shrug", keywords: ["idk", "dunno", "whatever"], category: .hands),
        Entry(emoji: "🙇", name: "bowing", keywords: ["sorry", "respect", "thanks"], category: .hands),
        Entry(emoji: "🧠", name: "brain", keywords: ["smart", "think", "idea"], category: .hands),

        // Celebrations
        Entry(emoji: "🩷", name: "pink heart", keywords: ["love", "like", "heart"], category: .celebrations),
        Entry(emoji: "❤️", name: "red heart", keywords: ["love", "like", "heart"], category: .celebrations),
        Entry(emoji: "🧡", name: "orange heart", keywords: ["love", "heart"], category: .celebrations),
        Entry(emoji: "💛", name: "yellow heart", keywords: ["love", "heart"], category: .celebrations),
        Entry(emoji: "💚", name: "green heart", keywords: ["love", "heart"], category: .celebrations),
        Entry(emoji: "🩵", name: "light blue heart", keywords: ["love", "heart"], category: .celebrations),
        Entry(emoji: "💙", name: "blue heart", keywords: ["love", "heart"], category: .celebrations),
        Entry(emoji: "💜", name: "purple heart", keywords: ["love", "heart"], category: .celebrations),
        Entry(emoji: "💔", name: "broken heart", keywords: ["sad", "heartbreak"], category: .celebrations),
        Entry(emoji: "❤️‍🔥", name: "heart on fire", keywords: ["love", "passion", "fire"], category: .celebrations),
        Entry(emoji: "🎉", name: "party popper", keywords: ["party", "celebrate", "tada", "congrats"], category: .celebrations),
        Entry(emoji: "🎊", name: "confetti ball", keywords: ["party", "celebrate"], category: .celebrations),
        Entry(emoji: "🥂", name: "clinking glasses", keywords: ["cheers", "toast", "celebrate"], category: .celebrations),
        Entry(emoji: "✨", name: "sparkles", keywords: ["magic", "shiny", "new", "clean", "star"], category: .celebrations),
        Entry(emoji: "🌟", name: "glowing star", keywords: ["star", "shine"], category: .celebrations),
        Entry(emoji: "⭐", name: "star", keywords: ["favorite", "rate"], category: .celebrations),
        Entry(emoji: "🏆", name: "trophy", keywords: ["win", "winner", "prize", "champion"], category: .celebrations),
        Entry(emoji: "🥇", name: "first place medal", keywords: ["gold", "win", "1st"], category: .celebrations),
        Entry(emoji: "👑", name: "crown", keywords: ["king", "queen", "boss", "royal"], category: .celebrations),
        Entry(emoji: "🔥", name: "fire", keywords: ["hot", "lit", "flame", "awesome"], category: .celebrations),
        Entry(emoji: "💥", name: "boom", keywords: ["explosion", "bang"], category: .celebrations),
        Entry(emoji: "💯", name: "hundred", keywords: ["100", "perfect", "score"], category: .celebrations),

        // Objects
        Entry(emoji: "🚀", name: "rocket", keywords: ["launch", "ship", "fast", "deploy", "space"], category: .objects),
        Entry(emoji: "🚢", name: "ship", keywords: ["deploy", "boat", "launch"], category: .objects),
        Entry(emoji: "🐛", name: "bug", keywords: ["insect", "issue", "error", "debug"], category: .objects),
        Entry(emoji: "🦄", name: "unicorn", keywords: ["magic", "rare"], category: .objects),
        Entry(emoji: "💡", name: "light bulb", keywords: ["idea", "tip", "bright"], category: .objects),
        Entry(emoji: "🔧", name: "wrench", keywords: ["fix", "tool", "config"], category: .objects),
        Entry(emoji: "🛠️", name: "hammer and wrench", keywords: ["build", "fix", "tools"], category: .objects),
        Entry(emoji: "⚙️", name: "gear", keywords: ["settings", "config"], category: .objects),
        Entry(emoji: "🧪", name: "test tube", keywords: ["experiment", "test", "lab"], category: .objects),
        Entry(emoji: "🔬", name: "microscope", keywords: ["inspect", "research", "debug"], category: .objects),
        Entry(emoji: "💻", name: "laptop", keywords: ["code", "computer", "dev"], category: .objects),
        Entry(emoji: "📱", name: "mobile phone", keywords: ["phone", "ios"], category: .objects),
        Entry(emoji: "🔒", name: "locked", keywords: ["security", "private", "lock"], category: .objects),
        Entry(emoji: "🔑", name: "key", keywords: ["secret", "auth", "access"], category: .objects),
        Entry(emoji: "🛡️", name: "shield", keywords: ["security", "protect"], category: .objects),
        Entry(emoji: "📌", name: "pushpin", keywords: ["pin", "important"], category: .objects),
        Entry(emoji: "🔖", name: "bookmark", keywords: ["save"], category: .objects),
        Entry(emoji: "📝", name: "memo", keywords: ["note", "write", "doc"], category: .objects),
        Entry(emoji: "📈", name: "chart increasing", keywords: ["growth", "up", "stonks"], category: .objects),
        Entry(emoji: "⏰", name: "alarm clock", keywords: ["time", "reminder"], category: .objects),
        Entry(emoji: "⏳", name: "hourglass", keywords: ["wait", "loading", "time"], category: .objects),
        Entry(emoji: "🔔", name: "bell", keywords: ["notify", "alert"], category: .objects),
        Entry(emoji: "🔍", name: "magnifying glass", keywords: ["search", "find"], category: .objects),
        Entry(emoji: "🎯", name: "bullseye", keywords: ["target", "goal", "exact"], category: .objects),
        Entry(emoji: "📦", name: "package", keywords: ["box", "ship", "release"], category: .objects),
        Entry(emoji: "🧹", name: "broom", keywords: ["clean", "sweep"], category: .objects),
        Entry(emoji: "☕", name: "coffee", keywords: ["caffeine", "morning"], category: .objects),
        Entry(emoji: "🍕", name: "pizza", keywords: ["food"], category: .objects),
        Entry(emoji: "💎", name: "gem", keywords: ["diamond", "precious"], category: .objects),
        Entry(emoji: "🌱", name: "seedling", keywords: ["grow", "new", "plant"], category: .objects),
        Entry(emoji: "⚡", name: "high voltage", keywords: ["lightning", "zap", "fast", "power"], category: .objects),

        // Symbols
        Entry(emoji: "✅", name: "check mark button", keywords: ["check", "done", "yes", "ok", "pass", "complete"], category: .symbols),
        Entry(emoji: "❌", name: "cross mark", keywords: ["no", "wrong", "fail", "error", "x"], category: .symbols),
        Entry(emoji: "‼️", name: "double exclamation", keywords: ["bangbang", "urgent", "important", "alert"], category: .symbols),
        Entry(emoji: "❗", name: "exclamation", keywords: ["important", "alert", "bang"], category: .symbols),
        Entry(emoji: "❓", name: "question", keywords: ["what", "why", "help"], category: .symbols),
        Entry(emoji: "⚠️", name: "warning", keywords: ["caution", "alert", "danger"], category: .symbols),
        Entry(emoji: "🚨", name: "rotating light", keywords: ["siren", "alert", "emergency"], category: .symbols),
        Entry(emoji: "🛑", name: "stop sign", keywords: ["stop", "halt"], category: .symbols),
        Entry(emoji: "🚫", name: "prohibited", keywords: ["no", "ban", "block"], category: .symbols),
        Entry(emoji: "♻️", name: "recycling", keywords: ["reuse", "refactor"], category: .symbols),
        Entry(emoji: "🔄", name: "refresh", keywords: ["sync", "reload"], category: .symbols),
        Entry(emoji: "🆕", name: "new", keywords: ["fresh"], category: .symbols),
        Entry(emoji: "🆗", name: "ok", keywords: ["yes", "fine"], category: .symbols),
        Entry(emoji: "💤", name: "zzz", keywords: ["sleep", "tired"], category: .symbols),
        Entry(emoji: "💬", name: "speech balloon", keywords: ["comment", "chat"], category: .symbols),
        Entry(emoji: "🚩", name: "red flag", keywords: ["warning", "flag"], category: .symbols),
        Entry(emoji: "🏁", name: "chequered flag", keywords: ["finish", "done", "race"], category: .symbols),
        Entry(emoji: "🟢", name: "green circle", keywords: ["ok", "go", "online"], category: .symbols),
        Entry(emoji: "🟡", name: "yellow circle", keywords: ["warn", "pending"], category: .symbols),
        Entry(emoji: "🔴", name: "red circle", keywords: ["error", "stop", "live"], category: .symbols),
    ]

    static func search(_ rawQuery: String) -> [Entry] {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return all }
        let tokens = trimmed.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        return all.filter { entry in
            if entry.emoji == trimmed { return true }
            return tokens.allSatisfy { token in
                entry.name.contains(token) || entry.keywords.contains(where: { $0.contains(token) })
            }
        }
    }
}

/// Native iOS sheet for picking a Bufo or Unicode emoji reaction on a thread message.
struct ReactionPickerSheet: View {
    let existingBadges: [MessageReactionBadge]
    let onSelect: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.look) private var look
    @EnvironmentObject private var app: AppModel

    private let packs = ReactionPacksStore.shared
    @State private var selectedPack: ReactionPackId = ReactionPacksStore.shared.defaultPack
    @State private var searchText = ""
    @State private var selectedBufoTag = "core"
    @State private var didSyncDefaultPack = false

    private static let bufoTagFilters: [(id: String, label: String)] = [
        ("core", "Core"),
        ("happy", "Happy"),
        ("approve", "Approve"),
        ("laugh", "Laugh"),
        ("sad", "Sad"),
        ("panic", "Panic"),
        ("animated", "Animated"),
        ("all", "All"),
    ]

    private var userReactedSet: Set<String> {
        Set(existingBadges.filter(\.userReacted).map(\.emoji))
    }

    private var filteredBufos: [BufoPackEntry] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let tokens = query.split(whereSeparator: { $0.isWhitespace || $0 == "-" || $0 == "_" }).map(String.init)
        return packs.bufoEntries.filter { entry in
            if !tokens.isEmpty {
                let idLower = entry.id.lowercased()
                let tagsLower = entry.tags.map { $0.lowercased() }
                return tokens.allSatisfy { token in
                    idLower.contains(token) || tagsLower.contains(where: { $0.contains(token) })
                }
            }
            if selectedBufoTag == "all" { return true }
            return entry.tags.contains { $0.caseInsensitiveCompare(selectedBufoTag) == .orderedSame }
        }
    }

    private var filteredEmojis: [ReactionEmojiCatalog.Entry] {
        ReactionEmojiCatalog.search(searchText)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                Picker("Reaction Pack", selection: $selectedPack) {
                    Text("Bufos").tag(ReactionPackId.bufo)
                    Text("Emojis").tag(ReactionPackId.emoji)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .accessibilityIdentifier("reaction-picker-pack-segment")

                quickReactRow

                searchField
                    .padding(.horizontal, 16)

                if selectedPack == .bufo {
                    bufoTagBar
                    bufoGrid
                } else {
                    emojiGrid
                }
            }
            .padding(.top, 8)
            .navigationTitle("React")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task {
            await packs.load(using: app.client)
            if !didSyncDefaultPack {
                didSyncDefaultPack = true
                selectedPack = packs.unsupported ? .emoji : packs.defaultPack
            }
        }
    }

    @ViewBuilder
    private var quickReactRow: some View {
        if selectedPack == .bufo {
            let quickBufos = packs.quickBufoEntries()
            if !quickBufos.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(quickBufos) { entry in
                            let active = userReactedSet.contains(entry.shortcode)
                            Button { pick(entry.shortcode) } label: {
                                BufoReactionImage(shortcode: entry.shortcode, imageUrlPath: entry.imageUrl, size: 28)
                                    .frame(width: 40, height: 40)
                                    .background(
                                        active ? AnyShapeStyle(look.accent.opacity(0.16)) : AnyShapeStyle(.fill.tertiary),
                                        in: .rect(cornerRadius: 10)
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10).strokeBorder(
                                            active ? look.accent.opacity(0.5) : .clear,
                                            lineWidth: 1.5
                                        )
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(entry.id.replacingOccurrences(of: "-", with: " "))
                            .accessibilityIdentifier("reaction-picker-quick-bufo-\(entry.id)")
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }
        } else {
            let quickEmojis = packs.quickEmojis()
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(quickEmojis, id: \.self) { emoji in
                        let active = userReactedSet.contains(emoji)
                        Button { pick(emoji) } label: {
                            Text(emoji)
                                .font(.title2)
                                .frame(width: 40, height: 40)
                                .background(
                                    active ? AnyShapeStyle(look.accent.opacity(0.16)) : AnyShapeStyle(.fill.tertiary),
                                    in: .rect(cornerRadius: 10)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10).strokeBorder(
                                        active ? look.accent.opacity(0.5) : .clear,
                                        lineWidth: 1.5
                                    )
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(emoji)
                        .accessibilityIdentifier("reaction-picker-quick-emoji-\(emoji)")
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
            TextField(selectedPack == .bufo ? "Search Bufos…" : "Search emojis…", text: $searchText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .accessibilityIdentifier("reaction-picker-search")
            if !searchText.isEmpty {
                Button { searchText = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(.fill.tertiary, in: .rect(cornerRadius: 10))
    }

    private var bufoTagBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(Self.bufoTagFilters, id: \.id) { tag in
                    let active = searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && selectedBufoTag == tag.id
                    Button {
                        searchText = ""
                        selectedBufoTag = tag.id
                    } label: {
                        Text(tag.label)
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .foregroundStyle(active ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
                            .background(
                                active ? AnyShapeStyle(look.accent.opacity(0.16)) : AnyShapeStyle(.fill.tertiary),
                                in: .capsule
                            )
                            .overlay(
                                Capsule().strokeBorder(
                                    active ? look.accent.opacity(0.45) : .clear,
                                    lineWidth: 1
                                )
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("reaction-picker-bufo-tag-\(tag.id)")
                }
            }
            .padding(.horizontal, 16)
        }
    }

    @ViewBuilder
    private var bufoGrid: some View {
        let results = filteredBufos
        let activeSet = userReactedSet
        if packs.isLoading && packs.bufoEntries.isEmpty {
            VStack(spacing: 8) {
                ProgressView()
                Text("Loading Bufos…")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if results.isEmpty {
            ContentUnavailableView(
                packs.bufoEntries.isEmpty ? "No Bufos Available" : "No Matching Bufos",
                systemImage: "face.smiling",
                description: Text(packs.bufoEntries.isEmpty ? "Switch to Emojis to react." : "Try another search term or tag.")
            )
        } else {
            let columns = Array(repeating: GridItem(.flexible(), spacing: 8), count: 6)
            ScrollView {
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(results) { entry in
                        let active = activeSet.contains(entry.shortcode)
                        Button { pick(entry.shortcode) } label: {
                            BufoReactionImage(shortcode: entry.shortcode, imageUrlPath: entry.imageUrl, size: 36)
                                .frame(maxWidth: .infinity, minHeight: 46)
                                .background(
                                    active ? AnyShapeStyle(look.accent.opacity(0.16)) : AnyShapeStyle(.clear),
                                    in: .rect(cornerRadius: 10)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10).strokeBorder(
                                        active ? look.accent.opacity(0.45) : .clear,
                                        lineWidth: 1.5
                                    )
                                )
                                .contentShape(.rect(cornerRadius: 10))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(entry.id.replacingOccurrences(of: "-", with: " "))
                        .accessibilityIdentifier("reaction-picker-bufo-\(entry.id)")
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
            }
        }
    }

    @ViewBuilder
    private var emojiGrid: some View {
        let results = filteredEmojis
        let activeSet = userReactedSet
        if results.isEmpty {
            ContentUnavailableView(
                "No Matching Emojis",
                systemImage: "magnifyingglass",
                description: Text("Try a different keyword.")
            )
        } else {
            let columns = Array(repeating: GridItem(.flexible(), spacing: 6), count: 7)
            ScrollView {
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(results) { entry in
                        let active = activeSet.contains(entry.emoji)
                        Button { pick(entry.emoji) } label: {
                            Text(entry.emoji)
                                .font(.title2)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .background(
                                    active ? AnyShapeStyle(look.accent.opacity(0.16)) : AnyShapeStyle(.clear),
                                    in: .rect(cornerRadius: 10)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10).strokeBorder(
                                        active ? look.accent.opacity(0.45) : .clear,
                                        lineWidth: 1.5
                                    )
                                )
                                .contentShape(.rect(cornerRadius: 10))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(entry.name)
                        .accessibilityIdentifier("reaction-picker-emoji-\(entry.emoji)")
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
            }
        }
    }

    private func pick(_ emoji: String) {
        packs.recordRecent(emoji)
        onSelect(emoji)
        dismiss()
    }
}
