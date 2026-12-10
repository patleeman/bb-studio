import SwiftUI

extension ThreadView {
    /// The screen and its sheets, type-erased: `body`'s chain of modifiers
    /// stays about half as deep as one type (see `screen`).
    var withSheets: AnyView {
        AnyView(withSheetsContent)
    }

    private var withSheetsContent: some View {
        withConversation
        .sheet(isPresented: $showingWeb) {
            if let thread = model.thread {
                NavigationStack {
                    WebView(url: client.webURL(forThread: thread))
                        .ignoresSafeArea(edges: .bottom)
                        .toolbar { Button("Done") { showingWeb = false } }
                }
            }
        }
        .sheet(isPresented: $showingQueue) {
            NavigationStack {
                ScrollView {
                    ThreadShelf(model: model, shelf: ThreadModel.Shelf(), queued: model.queued, showsBackground: false, expandsQueue: true)
                        .padding()
                }
                .navigationTitle("Queued")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Done") { showingQueue = false } }
            }
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showingTodos) {
            NavigationStack {
                ScrollView { TodoCard(items: model.shelf.todos, expandedAtStart: true).padding() }
                    .navigationTitle("Todos")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { Button("Done") { showingTodos = false } }
            }
            .presentationDetents([.medium, .large])
        }
        .sheet(item: $reviewingPlan, onDismiss: { Task { await model.loadPlanReview() } }) { review in
            PlanReviewSheet(review: review) { await model.loadPlanReview() }
        }
        .sheet(isPresented: $pickingSendTime) {
            SendTimePicker { date in
                pickingSendTime = false
                send(at: date)
            }
        }
        .sheet(item: $openingFile) { file in
            NavigationStack {
                if let environmentId = model.thread?.environmentId {
                    WorkspaceFileView(environmentId: environmentId, path: file.path, threadId: model.threadId)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) { Button("Done") { openingFile = nil } }
                        }
                } else {
                    ContentUnavailableView("No workspace", systemImage: "folder.badge.questionmark",
                        description: Text("This thread has no environment to read \(file.path) from."))
                }
            }
        }
        .sheet(isPresented: $showingFiles) {
            if let environmentId = model.thread?.environmentId {
                FilesView(environmentId: environmentId)
            }
        }
        .sheet(item: $savingFiles) { SaveToStudioSheet(request: $0) }
        .sheet(item: $pickingReaction) { request in
            ReactionPickerSheet(existingBadges: model.reactions.badges(for: request.messageId)) { emoji in
                Task { await model.reactions.toggle(messageId: request.messageId, emoji: emoji) }
            }
        }
        .sheet(isPresented: $showingHistory) {
            PromptHistoryView(threadId: model.threadId) { text in
                showingHistory = false
                draft = text
                composerFocused = true
            }
        }
        .sheet(isPresented: $showingContext) { ThreadContextView(threadId: model.threadId) }
    }

    /// Alerts, dialogs and the sheets that edit the draft.
    var withDialogs: some View {
        withSheets
        .alert("Rename thread", isPresented: $renaming) {
            TextField("Title", text: $newTitle)
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                model.thread?.title = title.isEmpty ? nil : title
                Task { await model.perform { try await $0.rename($1, title: title.isEmpty ? nil : title) } }
            }
        }
        .confirmationDialog("Compact this thread?", isPresented: $confirmingCompact, titleVisibility: .visible) {
            Button("Compact") { Task { await model.run { try await $0.compact(model.threadId) } } }
        } message: {
            Text("The agent summarizes the conversation so far to free up context.")
        }
        .deleteConversationSheet($deleting) { _, plan in delete(plan) }
        .confirmationDialog("Clear this thread's context?", isPresented: $confirmingClearContext, titleVisibility: .visible) {
            Button("Clear context", role: .destructive) {
                Task { await model.run { try await $0.clearContext(model.threadId) } }
            }
        } message: {
            Text("The agent will start its next turn without this conversation's context.")
        }
        // Never for an Instant chat: Studio runs it; only Hand off changes it.
        .sheet(isPresented: Binding(get: { choosingModel && !session.askLocked }, set: { choosingModel = $0 })) {
            ExecutionSheet(threadId: model.threadId, providerId: model.thread?.providerId, handoff: handOff)
        }
        // Again after the sheet closes, in case it changed them.
        .task(id: "\(model.threadId) \(model.thread?.providerId ?? "") \(choosingModel)") {
            guard !choosingModel else { return }
            async let executionTask = try? app.client.execution(model.threadId)
            async let optionsTask = try? app.client.executionOptions(providerId: model.thread?.providerId, cachedFor: .seconds(300))
            guard let execution = await executionTask else { return }
            let options = await optionsTask
            let name = execution.model.map { id in options?.models.first { $0.id == id || $0.model == id }?.displayName ?? id }
            executionLabel = [name, execution.reasoningLevel].compactMap { $0 }.joined(separator: " · ")
        }
        .fullScreenCover(item: $notes.editing) { note in
            PageEditor(pageId: note.pageId ?? "", note: NoteDoneActions(note: note, notes: notes)) { await notes.refresh() }
        }
        .sheet(isPresented: $editingFull) {
            FullComposer(text: $draftText.value, canSend: canSend, send: {
                editingFull = false
                send()
            })
        }
    }
}

/// A file tapped in a message, shown in a sheet.
struct OpenFile: Identifiable {
    let path: String
    var id: String { path }
}
