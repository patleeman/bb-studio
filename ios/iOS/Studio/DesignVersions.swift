import SwiftUI

/// A screen's versions, as the desktop's v# view: every write keeps the one
/// before. Pick two to compare, with a slider over one frame (the default) or
/// side by side, and restore the older one as the newest version (the versions
/// between stay). Reloads when the screen gets a new version.
struct DesignVersionsSheet: View {
    @ObservedObject var model: DesignModel
    let screen: DesignScreen
    let done: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var versions: [DesignVersion]?
    @State private var before: Int?
    @State private var after: Int?
    @State private var sideBySide = false
    @State private var restoring = false
    @State private var confirming = false
    @State private var error: String?
    /// The newest version shown, so After follows a new one only while it was on the newest.
    @State private var shownNewest: Int?

    private var screenId: String { screen.id ?? "" }
    /// The screen as it is now, from the model, so a new version reloads the list.
    private var current: Int { Int(model.design?.screen(screenId)?.version ?? screen.version ?? 0) }
    private var newest: Int? { versions?.first?.version }
    private var left: DesignVersion? { versions?.first { $0.version == before } }
    private var right: DesignVersion? { versions?.first { $0.version == after } }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let error { Text(error).font(.footnote).foregroundStyle(.red).padding(.horizontal).padding(.top, 8) }
                content
            }
            .navigationTitle("\(screenId) versions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .principal) {
                    Picker("Compare", selection: $sideBySide) {
                        Text("Slider").tag(false)
                        Text("Side by Side").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .fixedSize()
                    .accessibilityIdentifier("designCompareMode")
                }
            }
            .confirmationDialog(left.map { "Restore v\($0.version) as the newest version?" } ?? "", isPresented: $confirming, titleVisibility: .visible) {
                Button(left.map { "Restore v\($0.version)" } ?? "Restore") { restore() }
            } message: {
                Text("The screen goes back to it as a new version, v\((newest ?? 0) + 1). The versions after it stay.")
            }
            .task(id: current) { await load() }
        }
    }

    @ViewBuilder private var content: some View {
        if let versions {
            if versions.count < 2 {
                ContentUnavailableView("One version so far", systemImage: "clock.arrow.circlepath",
                                       description: Text("Each change to the screen keeps the one before here."))
            } else if let left, let right {
                compare(left, right)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color(.secondarySystemBackground))
                controls(versions)
            }
        } else {
            ProgressView("Loading versions…").frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    @ViewBuilder private func compare(_ left: DesignVersion, _ right: DesignVersion) -> some View {
        if sideBySide {
            DesignVersionsSideBySide(model: model, before: left, after: right)
        } else {
            DesignVersionsSlider(model: model, before: left, after: right)
        }
    }

    /// Before and After, each a menu of every version, and Restore for Before.
    private func controls(_ versions: [DesignVersion]) -> some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                picker("Before", selection: $before, versions)
                Image(systemName: "arrow.right").foregroundStyle(.secondary).accessibilityHidden(true)
                picker("After", selection: $after, versions)
            }
            Button { confirming = true } label: {
                Label(left.map { "Restore v\($0.version)" } ?? "Restore", systemImage: "arrow.counterclockwise")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(left == nil || left?.version == newest || restoring)
            .accessibilityIdentifier("designRestore")
            if left?.version == newest {
                Text("Before is the screen as it is now; pick an older version to restore.")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(16)
        .background(.bar)
    }

    private func picker(_ label: String, selection: Binding<Int?>, _ versions: [DesignVersion]) -> some View {
        Menu {
            Picker(label, selection: selection) {
                ForEach(versions) { version in
                    Text(Self.label(version)).tag(Optional(version.version))
                }
            }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(label).font(.caption).foregroundStyle(.secondary)
                HStack(spacing: 4) {
                    Text(versions.first { $0.version == selection.wrappedValue }.map(Self.short) ?? "—")
                        .font(.subheadline.weight(.semibold)).lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down").font(.caption2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Color(.tertiarySystemFill), in: .rect(cornerRadius: 10))
        }
        .accessibilityLabel("\(label) version")
        .accessibilityValue(versions.first { $0.version == selection.wrappedValue }.map(Self.label) ?? "")
        .accessibilityIdentifier("designVersion\(label)")
    }

    /// "v3 · Agent · 2m ago · Restored version 1", as the desktop labels a version.
    static func label(_ version: DesignVersion) -> String {
        let by = version.by == "agent" ? "Agent" : version.by == "user" ? "You" : ""
        return ["v\(version.version)", by, RelativeTime.ago(version.createdAt, now: Date().timeIntervalSince1970 * 1000), version.note]
            .filter { !$0.isEmpty }.joined(separator: " · ")
    }

    static func short(_ version: DesignVersion) -> String {
        let by = version.by == "agent" ? "Agent" : version.by == "user" ? "You" : ""
        return ["v\(version.version)", by].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private func load() async {
        do {
            let list = try await model.api.designScreenVersions(model.id, screenId: screenId)
            let known = { (version: Int?) in version.map { wanted in list.contains { $0.version == wanted } } ?? false }
            let top = list.first?.version
            after = known(after) && after != shownNewest ? after : top
            before = known(before) ? before : list.count > 1 ? list[1].version : top
            shownNewest = top
            versions = list
            error = nil
        } catch {
            self.error = BBClient.describe(error, plugin: "Studio", server: model.api.baseURL)
            if versions == nil { versions = [] }
        }
    }

    private func restore() {
        guard let left else { return }
        restoring = true
        Task {
            do {
                let made = try await model.api.restoreDesignVersion(model.id, screenId: screenId, version: left.version)
                await model.load()
                done("Restored version \(left.version) as version \(made).")
                dismiss()
            } catch {
                self.error = BBClient.describe(error, plugin: "Studio", server: model.api.baseURL)
            }
            restoring = false
        }
    }
}

/// One version's frame as a picture (drawn once and kept: versions never change).
private struct DesignVersionImage: View {
    @ObservedObject var model: DesignModel
    let version: DesignVersion
    let height: CGFloat

    var body: some View {
        if let url = model.api.designVersionURL(version) {
            DesignThumbnailImage(url: url, size: version.frame, height: height)
        } else {
            Image(systemName: "rectangle.dashed").foregroundStyle(.tertiary)
        }
    }
}

/// The frame drawn sharp enough to compare: its own height, at most 900 points wide.
private func compareHeight(_ frame: CGSize) -> CGFloat {
    min(frame.height, 900 * frame.height / max(1, frame.width)).rounded()
}

/// Before over After, cut at a handle: drag it (or swipe up and down with VoiceOver).
private struct DesignVersionsSlider: View {
    @ObservedObject var model: DesignModel
    let before: DesignVersion
    let after: DesignVersion
    @State private var split = 0.5

    var body: some View {
        GeometryReader { room in
            // One scale for both, so a pixel of v1 lies over the same pixel of v2; each is drawn
            // at its own frame's size, in a box that holds the larger of the two.
            let union = CGSize(width: max(before.frame.width, after.frame.width), height: max(before.frame.height, after.frame.height))
            let scale = DesignVersion.fit(union, in: CGSize(width: room.size.width - 32, height: room.size.height - 32))
            let size = CGSize(width: union.width * scale, height: union.height * scale)
            ZStack(alignment: .topLeading) {
                picture(after, scale: scale)
                picture(before, scale: scale)
                    .frame(width: size.width, height: size.height, alignment: .topLeading)
                    .mask(alignment: .leading) { Rectangle().frame(width: size.width * split) }
                handle(height: size.height).offset(x: size.width * split - 22)
                tag("v\(before.version)").padding(8)
                tag("v\(after.version)").padding(8).frame(width: size.width, alignment: .trailing)
            }
            .frame(width: size.width, height: size.height)
            .clipShape(.rect(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(.separator))
            .contentShape(.rect)
            .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                split = min(1, max(0, value.location.x / max(1, size.width)))
            })
            .position(x: room.size.width / 2, y: room.size.height / 2)
            .accessibilityElement()
            .accessibilityLabel("Compare v\(before.version) and v\(after.version)")
            .accessibilityValue("\(Int((split * 100).rounded())) percent v\(before.version)")
            .accessibilityAdjustableAction { direction in
                split = min(1, max(0, split + (direction == .increment ? 0.1 : -0.1)))
            }
            .accessibilityIdentifier("designCompareSlider")
        }
    }

    private func picture(_ version: DesignVersion, scale: CGFloat) -> some View {
        let frame = version.frame
        let height = compareHeight(frame)
        return DesignVersionImage(model: model, version: version, height: height)
            .scaleEffect(frame.height * scale / height, anchor: .topLeading)
            .frame(width: frame.width * scale, height: frame.height * scale, alignment: .topLeading)
    }

    private func handle(height: CGFloat) -> some View {
        ZStack {
            Rectangle().fill(.white).frame(width: 2, height: height).shadow(color: .black.opacity(0.4), radius: 2)
            Image(systemName: "arrow.left.and.right")
                .font(.caption.weight(.bold))
                .foregroundStyle(.black)
                .frame(width: 32, height: 32)
                .background(.white, in: .circle)
                .shadow(color: .black.opacity(0.3), radius: 3)
        }
        .frame(width: 44, height: height)
    }

    private func tag(_ text: String) -> some View {
        Text(text).font(.caption.weight(.semibold).monospacedDigit())
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(.ultraThinMaterial, in: .capsule)
    }
}

/// The two versions next to each other: in a row for a tall screen, one above the other for a wide one.
private struct DesignVersionsSideBySide: View {
    @ObservedObject var model: DesignModel
    let before: DesignVersion
    let after: DesignVersion

    var body: some View {
        GeometryReader { room in
            let frame = after.frame
            let wide = frame.width > frame.height
            let cell = wide ? CGSize(width: room.size.width - 32, height: (room.size.height - 80) / 2)
                : CGSize(width: (room.size.width - 44) / 2, height: room.size.height - 64)
            let layout = wide ? AnyLayout(VStackLayout(spacing: 12)) : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
            layout {
                side(before, scale: DesignVersion.fit(before.frame, in: cell))
                side(after, scale: DesignVersion.fit(after.frame, in: cell))
            }
            .frame(width: room.size.width, height: room.size.height)
        }
        .accessibilityIdentifier("designCompareSides")
    }

    private func side(_ version: DesignVersion, scale: CGFloat) -> some View {
        let frame = version.frame
        let height = compareHeight(frame)
        return VStack(spacing: 6) {
            DesignVersionImage(model: model, version: version, height: height)
                .scaleEffect(frame.height * scale / height, anchor: .topLeading)
                .frame(width: frame.width * scale, height: frame.height * scale, alignment: .topLeading)
                .clipShape(.rect(cornerRadius: 6))
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(.separator))
            Text(DesignVersionsSheet.short(version)).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        }
    }
}
