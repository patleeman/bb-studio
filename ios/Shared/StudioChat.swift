import Foundation

/// Studio's item chat: threads about a Studio item. The agent's first message
/// carries a pill for the item, which the plugin turns into a pointer to it
/// and the tools that read it. Pages go through Pages, so they stay in the page's chats.
extension BBClient {
    /// A started item chat, and whether it had to use the standard settings.
    public struct StudioChatStart: Sendable, Equatable {
        public var threadId: String
        /// The project's defaults couldn't be read, so the chat uses the standard settings.
        public var usedStandardSettings: Bool
    }

    /// Starts a thread about the item with the project's default agent. When the
    /// defaults can't be read, it starts with the standard settings and says so.
    public func startStudioChat(pluginId: String, itemId: String, projectId: String, text: String) async throws -> StudioChatStart {
        struct Result: Decodable { var threadId: String }
        var standard = false
        let choice: ExecutionChoice
        do {
            choice = try await projectDefaults(projectId) ?? ExecutionChoice()
        } catch where !Self.isCancellation(error) {
            choice = ExecutionChoice()
            standard = true
        }
        let request = Self.studioExecutionRequest(projectId: projectId, text: text, mentions: [], choice: choice)
        let input: JSONValue = ["item": ["pluginId": .string(pluginId), "id": .string(itemId)], "request": request]
        let result: Result = try await rpc("studio", Studio.Method.chat_start, input)
        return StudioChatStart(threadId: result.threadId, usedStandardSettings: standard)
    }

    /// The execution options shared by item chats and page work. Studio's
    /// request names every field; BB takes only those marked explicit and the
    /// project's defaults for the rest, so each one the choice names is
    /// explicit. A reasoning effort off BB's ladder is left to the provider.
    static func studioExecutionRequest(projectId: String, text: String, mentions: [Mention], choice: ExecutionChoice) -> JSONValue {
        let provider = choice.providerId.flatMap { $0.isEmpty ? nil : $0 }
        let model = choice.model.flatMap { $0.isEmpty ? nil : $0 }
        let reasoning = choice.reasoningLevel.flatMap(ReasoningLevel.onLadder)
        let permission = choice.permissionMode.flatMap { PermissionMode.all.contains($0) ? $0 : nil }
        var sources: [String: JSONValue] = [:]
        if provider != nil { sources["providerId"] = "explicit" }
        if model != nil { sources["model"] = "explicit" }
        if reasoning != nil { sources["reasoningLevel"] = "explicit" }
        if permission != nil { sources["permissionMode"] = "explicit" }
        return [
            "projectId": .string(projectId),
            "providerId": .string(provider ?? "claude-code"),
            "model": .string(model ?? ""),
            "reasoningLevel": .string(reasoning ?? "medium"),
            "permissionMode": .string(permission ?? "auto"),
            "executionInputSources": .object(sources),
            "environment": ["type": "project-default"],
            "input": [["type": "text", "text": .string(text), "mentions": .array(Mention.ranges(in: text, mentions))]],
        ]
    }

    /// The item's current home thread, if one is still linked.
    public func lastStudioChat(pluginId: String, itemId: String) async throws -> String? {
        let input: JSONValue = ["pluginId": .string(pluginId), "id": .string(itemId)]
        let result: Studio.ChatHomeOutput = try await rpc("studio", Studio.Method.chat_home, input)
        return result.thread?.threadId
    }
}
