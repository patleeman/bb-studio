import SwiftUI

/// A starred item: its icon and title, with its kind.
struct StudioStarredRow: View {
    let item: StudioItem

    var body: some View {
        let kind = StudioKind.of(item.kind)
        HStack(spacing: 12) {
            Group {
                if let emoji = item.emoji {
                    Text(emoji).font(.body)
                } else {
                    Image(systemName: kind.symbol).font(.subheadline.weight(.medium)).foregroundStyle(kind.tint)
                }
            }
            .frame(width: 30, height: 30)
            .background(kind.tint.opacity(0.12), in: .rect(cornerRadius: 8))
            Text(item.displayTitle)
                .fontWeight(.medium)
                .foregroundStyle(item.title.isEmpty ? .secondary : .primary)
                .lineLimit(1)
            Spacer(minLength: 4)
            Text(kind.label).font(.caption).foregroundStyle(Color.primary.opacity(0.75))
        }
        .accessibilityElement(children: .combine)
    }
}

struct StudioRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let item: StudioItem
    let project: String?
    var tags: [StudioTag] = []
    /// Content that matched a search, shown in place of the preview.
    var snippet: String?
    var highlight = ""

    // In parts, each a struct: the row's view type stays shallow (the 1 MB stack).
    var body: some View {
        let kind = StudioKind.of(item.kind)
        HStack(alignment: .top, spacing: 12) {
            StudioRowIcon(item: item, kind: kind)
            VStack(alignment: .leading, spacing: 3) {
                StudioRowTitle(item: item)
                if let snippet {
                    Text(Self.highlighted(snippet, highlight)).font(.subheadline).foregroundStyle(Color.primary.opacity(0.75)).lineLimit(3)
                        .accessibilityIdentifier("studioSnippet")
                } else if let preview = item.preview, !preview.isEmpty {
                    Text(preview).font(.subheadline).foregroundStyle(Color.primary.opacity(0.75))
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                }
                StudioRowFacts(item: item, kind: kind, project: project, tags: tags)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    /// The snippet with each match of the search in bold.
    static func highlighted(_ text: String, _ query: String) -> AttributedString {
        var result = AttributedString(text.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !query.isEmpty else { return result }
        var searchRange = result.startIndex..<result.endIndex
        while let found = result[searchRange].range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) {
            result[found].font = .subheadline.weight(.semibold)
            result[found].foregroundColor = .primary
            searchRange = found.upperBound..<result.endIndex
        }
        return result
    }
}

/// The row's picture: a thumbnail, the item's emoji, or its kind's symbol.
private struct StudioRowIcon: View {
    let item: StudioItem
    let kind: StudioKind

    var body: some View {
        Group {
            if let path = item.thumbnailUrl {
                StudioThumbnail(item: item, path: path, kind: kind)
            } else if let emoji = item.emoji {
                Text(emoji).font(.title3)
            } else {
                Image(systemName: kind.symbol).font(.body.weight(.medium)).foregroundStyle(kind.tint)
            }
        }
        .frame(width: item.thumbnailUrl == nil ? 36 : 52, height: item.thumbnailUrl == nil ? 36 : 52)
        .background(kind.tint.opacity(0.12), in: .rect(cornerRadius: 9))
        .clipShape(.rect(cornerRadius: 9))
    }
}

/// The title and when it changed, side by side, or stacked at accessibility sizes.
private struct StudioRowTitle: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let item: StudioItem

    var body: some View {
        let large = dynamicTypeSize.isAccessibilitySize
        (large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline))) {
            Text(item.displayTitle)
                .fontWeight(.medium)
                .foregroundStyle(item.title.isEmpty ? .secondary : .primary)
                .lineLimit(large ? nil : 2)
            if !large { Spacer(minLength: 4) }
            Text(Date(timeIntervalSince1970: item.updatedAt / 1000), format: .relative(presentation: .named, unitsStyle: .abbreviated))
                .font(.caption)
                .foregroundStyle(Color.primary.opacity(0.75))
                .lineLimit(large ? nil : 1)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Kind, project and facts, then the badge and the tags.
private struct StudioRowFacts: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let item: StudioItem
    let kind: StudioKind
    let project: String?
    let tags: [StudioTag]

    var body: some View {
        let large = dynamicTypeSize.isAccessibilitySize
        (large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 4))) {
            // Empty facts, like a task with no due day, and ones the badge already says, are left out.
            let facts = item.facts.map(\.display).filter { !$0.isEmpty && $0 != item.badge?.label }
            Text(([kind.label] + [project].compactMap { $0 } + facts).joined(separator: " · "))
                .lineLimit(large ? nil : 1)
                .fixedSize(horizontal: false, vertical: true)
            if let badge = item.badge {
                StudioChip(text: badge.label, color: Self.tone(badge.tone), weight: .semibold)
            }
            ForEach(tags) { tag in
                StudioChip(text: tag.name, color: Color(hex: tag.color), weight: .medium)
            }
        }
        .font(.caption)
        .foregroundStyle(Color.primary.opacity(0.75))
    }

    static func tone(_ tone: String) -> Color {
        switch tone {
        case "live": .red
        case "progress": .blue
        case "warning": .orange
        case "danger": .red
        case "success": .green
        default: .secondary
        }
    }
}

/// A badge or a tag: a word in its colour on a pale capsule.
private struct StudioChip: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let text: String
    let color: Color
    let weight: Font.Weight

    var body: some View {
        Text(text)
            .font(.caption2.weight(weight))
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .foregroundStyle(color)
            .background(color.opacity(0.15), in: .capsule)
            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// A drawing or image artifact's picture. Drawings come as SVG, which UIKit
/// can't show, so they're drawn from the scene instead and kept per revision.
struct StudioThumbnail: View {
    @EnvironmentObject private var app: AppModel
    private let operation = ServerOperation()
    private var client: BBClient { operation.client }
    let item: StudioItem
    let path: String
    let kind: StudioKind
    @State private var drawn: UIImage?

    @MainActor private static let drawings = NSCache<NSString, UIImage>()

    private let serverURL = ServerScope.selectedURL
    private var key: NSString { ServerScope.key("\(item.itemId):\(item.updatedAt)", serverURL: serverURL) as NSString }

    var body: some View {
        if item.pluginId == "excalidraw" {
            Group {
                if let image = drawn ?? Self.drawings.object(forKey: key) {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    Image(systemName: kind.symbol).font(.body.weight(.medium)).foregroundStyle(kind.tint)
                }
            }
            .task(id: key) { await draw() }
        } else {
            DownsampledRemoteImage(url: URL(string: path, relativeTo: client.baseURL), pixels: 180, contentMode: .fill) {
                Image(systemName: kind.symbol).font(.body.weight(.medium)).foregroundStyle(kind.tint)
            }
        }
    }

    private func draw() async {
        guard Self.drawings.object(forKey: key) == nil,
            let drawing = try? await client.drawing(item.itemId), !drawing.scene.elements.isEmpty
        else { return }
        let renderer = ImageRenderer(content: ExcalidrawCanvas(scene: drawing.scene)
            .frame(width: 160, height: 160)
            .background(.white)
            .environment(\.colorScheme, .light))
        renderer.scale = 2
        guard let image = renderer.uiImage else { return }
        Self.drawings.setObject(image, forKey: key)
        drawn = image
    }
}

extension Color {
    /// `#rrggbb`, or gray when it isn't one.
    init(hex: String) {
        let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        guard digits.count == 6, let value = UInt32(digits, radix: 16) else {
            self = .gray
            return
        }
        self.init(
            red: Double(value >> 16 & 0xFF) / 255, green: Double(value >> 8 & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }
}
