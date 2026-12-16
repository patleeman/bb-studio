import Foundation

extension BBClient {
    public func editablePageMarkdown(_ id: String) async throws -> String {
        try await rpcField("studio", Studio.Method.pages_editableMarkdown, ["id": .string(id)], field: "markdown")
    }

    /// Saves the whole page as plain Markdown; returns the page with block ids as it now is.
    public func editPageDocument(_ id: String, expected: String, markdown: String) async throws -> String {
        let input: JSONValue = ["id": .string(id), "expected": .string(expected), "markdown": .string(markdown)]
        return try await rpcField("studio", Studio.Method.pages_editDocument, input, field: "markdown")
    }

    public func pageRequests(_ id: String) async throws -> [PageRequest] {
        try await rpcField("studio", Studio.Method.pages_requests, ["pageId": .string(id)], field: "requests")
    }
}
