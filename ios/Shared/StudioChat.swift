import Foundation

/// Studio's item chat: threads about a Studio item. The agent's first message
/// carries a pill for the item, which the plugin turns into a pointer to it
/// and the tools that read it. Pages go through Pages, so they stay in the page's chats.
extension BBClient {
    /// Starts a thread about the item with the project's default agent. The
    /// project's defaults name the model Studio's request needs; none of it is
    /// explicit, so BB resolves the agent itself. Without them (or a model in
    /// them) nothing starts: BB takes no empty model.
    public func startStudioChat(pluginId: String, itemId: String, projectId: String, text: String) async throws -> String {
        struct Result: Decodable { var threadId: String }
        let defaults: ExecutionChoice?
        do {
            defaults = try await projectDefaults(projectId)
        } catch where !Self.isCancellation(error) {
            throw BBError(status: 0, message: "Couldn't read this project's default settings, so the chat didn't start.")
        }
        let request = try Self.studioExecutionRequest(projectId: projectId, text: text, mentions: [], choice: defaults ?? ExecutionChoice(),
                                                      explicit: [])
        let input: JSONValue = ["item": ["pluginId": .string(pluginId), "id": .string(itemId)], "request": request]
        let result: Result = try await rpc("studio", Studio.Method.chat_start, input)
        return result.threadId
    }

    /// The execution options shared by item chats, page work and a Bot's
    /// conversations. Studio's request names every field, but BB takes only
    /// those in `explicit` and resolves the rest itself: the values sent for
    /// those are placeholders it ignores. A reasoning effort off BB's ladder
    /// is never explicit (the provider's own default). Studio needs a model
    /// and BB takes no empty one, so without a model nothing is sent.
    static func studioExecutionRequest(projectId: String, text: String, mentions: [Mention], choice: ExecutionChoice,
                                       explicit: Set<ExecutionField>) throws -> JSONValue {
        guard let model = choice.model, !model.isEmpty else {
            throw BBError(status: 0, message: "There's no model to start on. Set the project's default model on your Mac.")
        }
        let provider = choice.providerId.flatMap { $0.isEmpty ? nil : $0 }
        let reasoning = choice.reasoningLevel.flatMap(ReasoningLevel.onLadder)
        let permission = choice.permissionMode.flatMap { PermissionMode.all.contains($0) ? $0 : nil }
        let named: [ExecutionField: Bool] = [.providerId: provider != nil, .model: true, .reasoningLevel: reasoning != nil,
                                             .permissionMode: permission != nil]
        let sources = explicit.filter { named[$0] == true }.map { ($0.rawValue, JSONValue.string("explicit")) }
        return [
            "projectId": .string(projectId),
            "providerId": .string(provider ?? "claude-code"),
            "model": .string(model),
            "reasoningLevel": .string(reasoning ?? "medium"),
            "permissionMode": .string(permission ?? "auto"),
            "executionInputSources": .object(Dictionary(uniqueKeysWithValues: sources)),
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
