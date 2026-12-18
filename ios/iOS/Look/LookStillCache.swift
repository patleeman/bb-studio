import UIKit

/// Shared memory + disk image cache for rendered Look stills (both scenes and presences).
@MainActor
final class LookStillCache {
    enum Format {
        case png
        case jpeg(quality: CGFloat)

        var fileExtension: String {
            switch self {
            case .png: "png"
            case .jpeg: "jpg"
            }
        }

        func encode(_ image: UIImage) -> Data? {
            switch self {
            case .png: image.pngData()
            case .jpeg(let quality): image.jpegData(compressionQuality: quality)
            }
        }
    }

    let directory: URL
    private let format: Format
    private let memory: NSCache<NSString, UIImage>

    init(directory: URL, format: Format, totalCostLimit: Int) {
        self.directory = directory
        self.format = format
        let cache = NSCache<NSString, UIImage>()
        cache.totalCostLimit = totalCostLimit
        self.memory = cache
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    nonisolated static func defaultDirectory(named folder: String) -> URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appending(path: folder, directoryHint: .isDirectory)
    }

    private static func imageCost(_ image: UIImage) -> Int {
        Int(image.size.width * image.size.height * image.scale * image.scale * 4)
    }

    /// Memory-only lookup, safe to call synchronously from SwiftUI `body`.
    func memoryCached(_ key: String) -> UIImage? {
        memory.object(forKey: key as NSString)
    }

    /// Memory lookup, falling back to an off-main-thread disk read and decode.
    func loadCached(_ key: String, scale: CGFloat? = nil) async -> UIImage? {
        let cacheKey = key as NSString
        if let image = memory.object(forKey: cacheKey) { return image }
        let url = directory.appending(path: "\(key).\(format.fileExtension)")
        let image = await Task.detached(priority: .userInitiated) { () -> UIImage? in
            guard let data = try? Data(contentsOf: url) else { return nil }
            return scale.map { UIImage(data: data, scale: $0) } ?? UIImage(data: data)
        }.value
        if let image {
            memory.setObject(image, forKey: cacheKey, cost: Self.imageCost(image))
        }
        return image
    }

    func cached(_ key: String, scale: CGFloat? = nil) -> UIImage? {
        let cacheKey = key as NSString
        if let image = memory.object(forKey: cacheKey) { return image }
        let url = directory.appending(path: "\(key).\(format.fileExtension)")
        guard let data = try? Data(contentsOf: url),
              let image = scale.map({ UIImage(data: data, scale: $0) }) ?? UIImage(data: data)
        else { return nil }
        memory.setObject(image, forKey: cacheKey, cost: Self.imageCost(image))
        return image
    }

    func store(_ image: UIImage, forKey key: String) async {
        memory.setObject(image, forKey: key as NSString, cost: Self.imageCost(image))
        let target = directory.appending(path: "\(key).\(format.fileExtension)")
        let format = self.format
        await Task.detached(priority: .utility) {
            if let data = format.encode(image) { try? data.write(to: target, options: .atomic) }
        }.value
    }

    func clearMemory() {
        memory.removeAllObjects()
    }

    static func decode(_ dataURL: String, scale: CGFloat = 1) -> UIImage? {
        guard let comma = dataURL.firstIndex(of: ","), dataURL.hasPrefix("data:image/"),
              let data = Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...])),
              let decoded = UIImage(data: data, scale: 1) else { return nil }
        if scale == 1 { return decoded }
        return decoded.cgImage.map { UIImage(cgImage: $0, scale: scale, orientation: .up) }
    }
}
