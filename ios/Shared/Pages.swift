import Foundation

/// A BB Page's metadata, as the pages plugin's `tree`, `get` and `search` return it.
public struct PageMeta: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    /// Nil for global pages.
    public var projectId: String?
    public var parentId: String?
    public var title: String?
    /// An emoji, or empty.
    public var icon: String?
    public var position: Double?
    public var createdAt: Double?
    public var updatedAt: Double?
    public var updatedBy: String?
    public var archived: Bool?

    public init(
        id: String,
        projectId: String? = nil,
        parentId: String? = nil,
        title: String? = nil,
        icon: String? = nil,
        position: Double? = nil,
        createdAt: Double? = nil,
        updatedAt: Double? = nil,
        updatedBy: String? = nil,
        archived: Bool? = nil
    ) {
        self.id = id
        self.projectId = projectId
        self.parentId = parentId
        self.title = title
        self.icon = icon
        self.position = position
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.updatedBy = updatedBy
        self.archived = archived
    }

    public var displayTitle: String {
        let title = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return title.isEmpty ? "Untitled" : title
    }

    public var emoji: String? { icon.flatMap { $0.isEmpty ? nil : $0 } }
}


public struct PageRequest: Decodable, Identifiable, Sendable {
    public var id: String
    public var botName: String
    public var kind: String
    public var summary: String
    public var status: String
    public var result: String?
    public var error: String?
    public var updatedAt: Double
}

/// `pages.linkPreview`: what a bookmark embed shows for its link.
public struct LinkPreview: Decodable, Hashable, Sendable {
    public var title: String
    public var description: String
    public var image: String
}

/// One file of an `exportItem`, its bytes in base64.
public struct ExportedFile: Decodable, Sendable {
    public var name: String
    public var mime: String
    public var data: String
}

/// A saved version of a page.
public struct PageSnapshot: Decodable, Identifiable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var actor: String
    public var createdAt: Double
}

/// A "Work with this page" thread.
public struct PageChat: Decodable, Hashable, Sendable {
    public var threadId: String
    public var createdAt: Double
}

/// A comment thread on a page, anchored to text in one block.
public struct PageCommentThread: Decodable, Identifiable, Hashable, Sendable {
    public struct Comment: Decodable, Identifiable, Hashable, Sendable {
        public var id: String
        /// `user` for you, `bot:<id>` or `agent:<thread id>` otherwise.
        public var author: String
        public var authorName: String
        public var text: String
        public var createdAt: Double

        public init(id: String, author: String, authorName: String, text: String, createdAt: Double) {
            self.id = id
            self.author = author
            self.authorName = authorName
            self.text = text
            self.createdAt = createdAt
        }
    }

    public var id: String
    public var resolved: Bool
    public var blockId: String?
    /// The commented text.
    public var quote: String
    public var comments: [Comment]
    public var updatedAt: Double

    public init(id: String, resolved: Bool, blockId: String? = nil, quote: String, comments: [Comment], updatedAt: Double) {
        self.id = id
        self.resolved = resolved
        self.blockId = blockId
        self.quote = quote
        self.comments = comments
        self.updatedAt = updatedAt
    }
}

/// A block with text that a new comment can be anchored to.
public struct PageTextBlock: Decodable, Identifiable, Hashable, Sendable {
    public var id: String
    public var text: String

    public init(id: String, text: String) {
        self.id = id
        self.text = text
    }
}

/// The last page tree, for opening instantly and offline.
public struct PagesSnapshot: Codable, Sendable {
    public static let cacheKey = "pages-tree"
    public var pages: [PageMeta]
    public var projectNames: [String: String]

    public init(pages: [PageMeta], projectNames: [String: String]) {
        self.pages = pages
        self.projectNames = projectNames
    }
}

// MARK: Pages

extension BBClient {
    /// Every page, global and in all projects, archived ones left out.
    public func pages() async throws -> [PageMeta] {
        struct Tree: Decodable { var pages: [PageMeta] }
        let tree: Tree = try await self.rpc("studio", Studio.Method.pages_tree, [:])
        return tree.pages.filter { $0.archived != true }
    }

    public func page(_ id: String) async throws -> PageMeta? {
        struct Envelope: Decodable { var page: PageMeta? }
        let envelope: Envelope = try await self.rpc("studio", Studio.Method.pages_get, ["id": .string(id)])
        return envelope.page
    }

    public func pageMarkdown(_ id: String) async throws -> String {
        struct Envelope: Decodable { var markdown: String }
        let envelope: Envelope = try await self.rpc("studio", Studio.Method.pages_markdown, ["id": .string(id)])
        return envelope.markdown
    }

    /// Title and content search.
    public func searchPages(_ query: String) async throws -> [PageMeta] {
        struct Envelope: Decodable { var pages: [PageMeta] }
        let envelope: Envelope = try await self.rpc("studio", Studio.Method.pages_search, ["query": .string(String(query.prefix(200)))])
        return envelope.pages.filter { $0.archived != true }
    }

    /// Starts an agent thread about the page.
    public func workWithPage(_ id: String, projectId: String, text: String, mentions: [Mention] = [], choice: ExecutionChoice,
                             explicit: Set<ExecutionField> = [])
        async throws -> (threadId: String, botName: String?)
    {
        struct Result: Decodable {
            var threadId: String
            var botName: String?
        }
        let request = try Self.studioExecutionRequest(projectId: projectId, text: text, mentions: mentions, choice: choice, explicit: explicit)
        let result: Result = try await self.rpc("studio", Studio.Method.pages_work, ["id": .string(id), "request": request])
        return (result.threadId, result.botName)
    }

    public func pageChats(_ id: String) async throws -> [PageChat] {
        struct Result: Decodable { var chats: [PageChat] }
        let result: Result = try await self.rpc("studio", Studio.Method.pages_chats, ["pageId": .string(id)])
        return result.chats
    }

    /// The page a thread was started from with "Work with this page".
    public func chatPage(_ threadId: String) async throws -> PageMeta? {
        struct Result: Decodable { var page: PageMeta? }
        let result: Result = try await self.rpc("studio", Studio.Method.pages_chatPage, ["threadId": .string(threadId)])
        return result.page
    }

    /// `expectedTitle` guards a rename: Studio refuses it when someone renamed the page meanwhile.
    /// `parentId: .some(nil)` moves the page to the top level.
    public func updatePage(_ id: String, title: String? = nil, expectedTitle: String? = nil, icon: String? = nil,
                           parentId: String?? = nil, archived: Bool? = nil) async throws {
        var input: [String: JSONValue] = ["id": .string(id)]
        if let title { input["title"] = .string(String(title.prefix(200))) }
        if let expectedTitle { input["expectedTitle"] = .string(String(expectedTitle.prefix(200))) }
        if let icon { input["icon"] = .string(String(icon.prefix(16))) }
        if let parentId { input["parentId"] = parentId.map(JSONValue.string) ?? .null }
        if let archived { input["archived"] = .bool(archived) }
        let _: JSONValue = try await self.rpc("studio", Studio.Method.pages_update, .object(input))
    }

    /// A new empty page, inside `parentId` when given.
    public func createPage(projectId: String?, parentId: String?, title: String = "") async throws -> PageMeta {
        struct Envelope: Decodable { var page: PageMeta }
        let input: JSONValue = ["projectId": projectId.map(JSONValue.string) ?? .null, "parentId": parentId.map(JSONValue.string) ?? .null,
                                "title": .string(String(title.prefix(200)))]
        let envelope: Envelope = try await self.rpc("studio", Studio.Method.pages_create, input)
        return envelope.page
    }

    /// Deletes the page and every page inside it; returns their ids.
    public func removePage(_ id: String) async throws -> [String] {
        struct Result: Decodable { var deleted: [String] }
        let result: Result = try await self.rpc("studio", Studio.Method.pages_remove, ["id": .string(id)])
        return result.deleted
    }

    /// A web link's title, description and image, as the bookmark embed shows it.
    public func linkPreview(_ url: URL) async throws -> LinkPreview {
        try await self.rpc("studio", Studio.Method.pages_linkPreview, ["url": .string(url.absoluteString)])
    }

    /// Adds a file to the page (15 MB at most); returns the address to put in its Markdown.
    public func uploadPageFile(_ pageId: String, name: String, mime: String, data: Data) async throws -> String {
        struct Result: Decodable { var url: String }
        let body: JSONValue = ["pageId": .string(pageId), "name": .string(name), "mime": .string(mime),
                               "dataBase64": .string(data.base64EncodedString())]
        let result: Result = try await post("/api/v1/plugins/studio/http/pages/upload", body)
        return result.url
    }

    /// A Studio item exported as files (`markdown`, `html` or `pdf` for a page).
    public func exportItem(pluginId: String, id: String, format: String) async throws -> [ExportedFile] {
        struct Result: Decodable { var files: [ExportedFile] }
        let result: Result = try await self.rpc("studio", Studio.Method.exportItem,
                                                ["pluginId": .string(pluginId), "id": .string(id), "format": .string(format)])
        return result.files
    }

    public func pageSnapshots(_ id: String) async throws -> [PageSnapshot] {
        struct Result: Decodable { var snapshots: [PageSnapshot] }
        let result: Result = try await self.rpc("studio", Studio.Method.pages_snapshots, ["id": .string(id)])
        return result.snapshots
    }

    public func snapshotPage(_ id: String, label: String?) async throws {
        var input: [String: JSONValue] = ["id": .string(id)]
        if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            input["label"] = .string(String(label.prefix(120)))
        }
        let _: JSONValue = try await self.rpc("studio", Studio.Method.pages_snapshot, .object(input))
    }

    public func restorePage(snapshotId: String) async throws {
        let _: JSONValue = try await self.rpc("studio", Studio.Method.pages_restore, ["snapshotId": .string(snapshotId)])
    }

    /// Every comment thread, resolved ones included.
    public func pageComments(_ id: String) async throws -> [PageCommentThread] {
        struct Result: Decodable { var threads: [PageCommentThread] }
        let result: Result = try await self.rpc("studio", Studio.Method.pages_comments, ["id": .string(id), "includeResolved": .bool(true)])
        return result.threads
    }

    public func pageCommentBlocks(_ id: String) async throws -> [PageTextBlock] {
        struct Result: Decodable { var blocks: [PageTextBlock] }
        let result: Result = try await self.rpc("studio", Studio.Method.pages_commentBlocks, ["id": .string(id)])
        return result.blocks
    }

    /// Starts a page comment thread as you.
    /// `quote` is the exact text in the block the comment marks; nil marks the whole block.
    public func commentOnPage(_ id: String, block: String, quote: String? = nil, text: String) async throws {
        var input: [String: JSONValue] = ["id": .string(id), "block": .string(block), "text": .string(String(text.prefix(8000)))]
        if let quote, !quote.isEmpty { input["quote"] = .string(String(quote.prefix(500))) }
        let _: JSONValue = try await self.rpc("studio", Studio.Method.pages_commentCreate, .object(input))
    }

    public func replyToPageComment(_ id: String, thread: String, text: String) async throws {
        let _: JSONValue = try await self.rpc("studio", Studio.Method.pages_commentReply, ["id": .string(id), "thread": .string(thread), "text": .string(String(text.prefix(8000)))])
    }

    public func resolvePageComment(_ id: String, thread: String, resolved: Bool) async throws {
        let _: JSONValue = try await self.rpc("studio", Studio.Method.pages_commentResolve, ["id": .string(id), "thread": .string(thread), "resolved": .bool(resolved)])
    }

    /// The ids of plugins installed and running on the server.
    public func runningPlugins() async throws -> Set<String> {
        struct List: Decodable {
            struct Plugin: Decodable {
                var id: String
                var status: String?
            }
            var plugins: [Plugin]
        }
        let list: List = try await get("/api/v1/plugins")
        return Set(list.plugins.filter { $0.status == "running" }.map(\.id))
    }

    public func webURL(forPage id: String) -> URL {
        URL(string: "/plugins/studio/studio/pages/\(id)", relativeTo: baseURL)!
    }
}
