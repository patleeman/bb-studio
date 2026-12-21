import Foundation

extension BBClient {
    /// Pause, resume or stop a Bot of the spaces (`bot_pause`, `bot_resume`, `bot_stop`); `bot_spaces` then says its state.
    public func setBotSpaceState(_ action: BotInfo.Action, botId: String) async throws {
        let method = switch action {
        case .pause: Studio.Method.bot_pause
        case .resume: Studio.Method.bot_resume
        case .stop: Studio.Method.bot_stop
        }
        try await rpcVoid("studio", method, ["botId": .string(botId)])
    }

    /// Make this the Main: a conversation of the Bot becomes its Main; the old Main stays an ordinary conversation.
    public func makeMain(botId: String, threadId: String) async throws {
        try await rpcVoid("studio", Studio.Method.bot_make_main, ["botId": .string(botId), "threadId": .string(threadId)])
    }

    /// Start a new Main: a fresh conversation becomes the Main; the old one stays an ordinary conversation.
    public func newMain(botId: String) async throws {
        try await rpcVoid("studio", Studio.Method.bot_new_main, ["botId": .string(botId)])
    }
}
