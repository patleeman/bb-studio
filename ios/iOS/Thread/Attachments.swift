import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// A photo or file waiting to be sent. Uploaded to the thread's project at send time.
struct PendingAttachment: Identifiable, Equatable {
    var id = UUID()
    var data: Data
    var name: String
    var mimeType: String
    var thumbnail: UIImage?

    /// BB rejects HEIC, and phone photos are large: re-encode as a JPEG at most 2048px on a side.
    static func image(_ image: UIImage, name: String = "photo.jpg") -> PendingAttachment? {
        let scale = min(1, 2048 / max(image.size.width, image.size.height))
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let resized = UIGraphicsImageRenderer(size: size).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        guard let data = resized.jpegData(compressionQuality: 0.85) else { return nil }
        let base = (name as NSString).deletingPathExtension
        return PendingAttachment(data: data, name: "\(base).jpg", mimeType: "image/jpeg", thumbnail: resized)
    }

    static func file(_ url: URL) -> PendingAttachment? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else { return nil }
        let type = UTType(filenameExtension: url.pathExtension)
        if type?.conforms(to: .image) == true, let image = UIImage(data: data) {
            return .image(image, name: url.lastPathComponent)
        }
        return PendingAttachment(
            data: data, name: url.lastPathComponent, mimeType: type?.preferredMIMEType ?? "application/octet-stream")
    }

    static let maxBytes = 35 * 1024 * 1024

    static func upload(_ items: [PendingAttachment], projectId: String, client: BBClient) async throws -> [JSONValue] {
        var inputs: [JSONValue] = []
        for item in items {
            guard item.data.count <= maxBytes else {
                throw BBError(status: 413, message: "\(item.name) is over 35 MB.")
            }
            inputs.append(try await client.upload(projectId: projectId, data: item.data, name: item.name, mimeType: item.mimeType))
        }
        return inputs
    }
}

/// Presentation flags for the attachment pickers so a stable parent (like
/// `Composer`) can host the modals even when the `+` button moves between
/// layout branches (e.g. `oneRow` ↔ expanded on keyboard focus changes).
struct AttachmentPickerPresentation: Equatable {
    var choosingPhotos = false
    var usingCamera = false
    var choosingFiles = false
}

/// Hosts the system photo library, camera, and file importer modals on a
/// stable view that does not unmount when keyboard focus changes.
private struct AttachmentPickerHost: ViewModifier {
    @Binding var items: [PendingAttachment]
    @Binding var presentation: AttachmentPickerPresentation
    @State private var photoItems: [PhotosPickerItem] = []

    func body(content: Content) -> some View {
        content
            .photosPicker(
                isPresented: $presentation.choosingPhotos,
                selection: $photoItems,
                maxSelectionCount: 6,
                matching: .images
            )
            .onChange(of: photoItems) {
                let picked = photoItems
                photoItems = []
                Task {
                    for item in picked {
                        if let data = try? await item.loadTransferable(type: Data.self),
                            let image = UIImage(data: data),
                            let attachment = PendingAttachment.image(image)
                        {
                            items.append(attachment)
                        }
                    }
                }
            }
            .fileImporter(
                isPresented: $presentation.choosingFiles,
                allowedContentTypes: [.item],
                allowsMultipleSelection: true
            ) { result in
                for url in (try? result.get()) ?? [] {
                    if let attachment = PendingAttachment.file(url) { items.append(attachment) }
                }
            }
            .fullScreenCover(isPresented: $presentation.usingCamera) {
                CameraPicker { image in
                    if let attachment = PendingAttachment.image(image) { items.append(attachment) }
                }
                .ignoresSafeArea()
            }
    }
}

extension View {
    func attachmentPickers(
        items: Binding<[PendingAttachment]>,
        presentation: Binding<AttachmentPickerPresentation>
    ) -> some View {
        modifier(AttachmentPickerHost(items: items, presentation: presentation))
    }
}

/// The paperclip menu: photo library, camera, and files.
struct AttachmentMenu: View {
    @Binding var items: [PendingAttachment]
    var symbol = "paperclip"
    var tint: Color?
    /// Live mode (hands-free voice) at the top: the only way in from a conversation (round 7).
    var handsFree: (() -> Void)? = nil
    /// Optional external presentation state hosted by a stable ancestor.
    var presentation: Binding<AttachmentPickerPresentation>? = nil
    @State private var localPresentation = AttachmentPickerPresentation()

    private var activePresentation: Binding<AttachmentPickerPresentation> {
        presentation ?? $localPresentation
    }

    var body: some View {
        let menu = Menu {
            if let handsFree {
                Section {
                    Button(action: handsFree) { Label("Live mode", systemImage: "waveform") }
                        .accessibilityIdentifier("composerHandsFree")
                }
            }
            Button { activePresentation.wrappedValue.choosingPhotos = true } label: {
                Label("Photo Library", systemImage: "photo.on.rectangle")
            }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { activePresentation.wrappedValue.usingCamera = true } label: {
                    Label("Take Photo", systemImage: "camera")
                }
            }
            Button { activePresentation.wrappedValue.choosingFiles = true } label: {
                Label("Choose File", systemImage: "folder")
            }
        } label: {
            Image(systemName: symbol)
                .font(tint == nil ? .title3 : .title3.weight(.medium))
                .foregroundStyle(tint.map(AnyShapeStyle.init) ?? AnyShapeStyle(.tint))
                .frame(width: ComposerRow.button, height: ComposerRow.button)
                .contentShape(.rect)
        }
        .accessibilityLabel("Attach")

        if presentation == nil {
            menu.attachmentPickers(items: $items, presentation: $localPresentation)
        } else {
            menu
        }
    }
}

/// Thumbnails of the attachments about to be sent, each removable.
struct AttachmentStrip: View {
    @Binding var items: [PendingAttachment]

    var body: some View {
        if !items.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(items) { item in
                        ZStack(alignment: .topTrailing) {
                            Group {
                                if let thumbnail = item.thumbnail {
                                    Image(uiImage: thumbnail).resizable().scaledToFill()
                                } else {
                                    VStack(spacing: 2) {
                                        Image(systemName: "doc")
                                        Text(item.name).font(.caption2).lineLimit(2).multilineTextAlignment(.center)
                                    }
                                    .padding(4)
                                }
                            }
                            .frame(width: 56, height: 56)
                            .background(.fill.tertiary)
                            .clipShape(.rect(cornerRadius: 8))
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(item.thumbnail != nil ? "Attached image \(item.name)" : "Attached file \(item.name)")
                            Button { items.removeAll { $0.id == item.id } } label: {
                                Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette)
                                    .foregroundStyle(.white, .black.opacity(0.6))
                            }
                            .offset(x: 6, y: -6)
                            .accessibilityLabel("Remove attachment")
                        }
                    }
                }
                .padding(.top, 6)
                .padding(.horizontal, 4)
            }
        }
    }
}

struct CameraPicker: UIViewControllerRepresentable {
    let onImage: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(
            _ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let image = info[.originalImage] as? UIImage { parent.onImage(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}
