import Foundation
import os

/// Finished segments wait here on disk until `segment_put` succeeds, so audio
/// recorded on a flaky connection (or before a crash) still reaches Talk.
/// `segment_put` is idempotent per session and index, so retries are safe.
@MainActor
final class TalkOutbox: ObservableObject {
    static let shared = TalkOutbox(asyncRecovery: true)
    private static let log = Logger(subsystem: "nyc.plee.bbgo", category: "talk")

    struct Persistence: @unchecked Sendable {
        var move: (URL, URL) throws -> Void = { try FileManager.default.moveItem(at: $0, to: $1) }
        var writeMetadata: (Data, URL) throws -> Void = { try $0.write(to: $1, options: .atomic) }
    }

    private struct Entry: Codable, Sendable {
        var recordingId: String
        var sessionId: String
        var index: Int
        var startedAt: Int
        var durationMs: Int
        var serverURL: URL?
        var mimeType: String?
        var failure: String?
    }

    private struct Finish: Codable, Hashable, Sendable {
        var recordingId: String
        var serverURL: URL?
    }

    private struct RecoverySnapshot: Sendable {
        var items: [(String, Entry)]
        var sessionsToFinish: [Finish]
        var recoveryFiles: [URL]
        var recoveryError: String?
    }

    @Published private(set) var pending = 0
    @Published private(set) var legacyPending = 0
    @Published private(set) var recoveryError: String?
    @Published private(set) var recoveryFiles: [URL] = []
    let captureJournal: TalkCaptureJournal
    private let activeSessionsLock = OSAllocatedUnfairLock(initialState: Set<String>())

    private let currentClient: @MainActor () -> BBClient
    private let defaults: UserDefaults
    private let directory: URL
    private let persistence: Persistence
    private let automaticUploads: Bool
    private let ioQueue = DispatchQueue(label: "talk.outbox.io", qos: .utility)
    private var recoveryReady = true
    private var running: Task<Void, Never>?

    init(directory: URL? = nil, defaults: UserDefaults = .standard, persistence: Persistence = Persistence(), automaticUploads: Bool = true, journal: TalkCaptureJournal? = nil,
         asyncRecovery: Bool = false,
         currentClient: @escaping @MainActor () -> BBClient = { AppModel.shared.client }) {
        self.currentClient = currentClient
        self.defaults = defaults
        self.persistence = persistence
        self.automaticUploads = automaticUploads
        self.directory = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("TalkOutbox", isDirectory: true)
        self.captureJournal = journal ?? TalkCaptureJournal(directory: self.directory.appendingPathComponent("Captures", isDirectory: true))
        // Legacy data has no trustworthy origin. Keep it untouched until the
        // user selects its server and explicitly resumes it in Settings.
        if defaults.data(forKey: "talkFinishAfterUploadByServer") == nil {
            finishing = Set((defaults.stringArray(forKey: "talkFinishAfterUpload") ?? []).map {
                Finish(recordingId: $0, serverURL: nil)
            })
        }
        if asyncRecovery {
            recoveryReady = false
            Task { [weak self] in
                await self?.recoverCapturesAsync()
            }
        } else {
            try? FileManager.default.createDirectory(at: self.directory, withIntermediateDirectories: true)
            recoverCaptures()
            updateCounts()
        }
    }

    func add(_ segment: CapturedSegment, recordingId: String, sessionId: String, serverURL: URL) throws {
        // A late segment from a discarded push-to-talk: keep nothing.
        if discarded.contains(Finish(recordingId: recordingId, serverURL: serverURL)) {
            captureJournal.discardEmpty(segment.url)
            return
        }
        try Self.commitSegmentToDisk(
            segment, recordingId: recordingId, sessionId: sessionId, serverURL: serverURL,
            directory: directory, persistence: persistence, captureJournal: captureJournal)
        updateCounts()
        kick()
    }

    /// Offloads segment PCM→WAV conversion, atomic staged writes, and directory
    /// scanning off `@MainActor` onto a serial utility queue.
    func addAsync(_ segment: CapturedSegment, recordingId: String, sessionId: String, serverURL: URL) async throws {
        let item = Finish(recordingId: recordingId, serverURL: serverURL)
        // A late segment from a discarded push-to-talk: keep nothing.
        if discarded.contains(item) {
            let journal = captureJournal
            await runOnIOQueue { journal.discardEmpty(segment.url) }
            return
        }
        let directory = self.directory
        let persistence = self.persistence
        let captureJournal = self.captureJournal
        let items: [(String, Entry)] = try await runOnIOQueueThrowing {
            try Self.commitSegmentToDisk(
                segment, recordingId: recordingId, sessionId: sessionId, serverURL: serverURL,
                directory: directory, persistence: persistence, captureJournal: captureJournal)
            return Self.entriesOnDisk(in: directory)
        }
        // If discard() arrived while the background write was in flight, purge immediately.
        if discarded.contains(item) {
            purge(item)
            updateCounts()
            return
        }
        applyCounts(from: items)
        kick()
    }

    private nonisolated func runOnIOQueue<T>(_ work: @escaping () -> T) async -> T {
        await withCheckedContinuation { continuation in
            ioQueue.async {
                continuation.resume(returning: work())
            }
        }
    }

    private nonisolated func runOnIOQueueThrowing<T>(_ work: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            ioQueue.async {
                do {
                    continuation.resume(returning: try work())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private nonisolated static func commitSegmentToDisk(
        _ segment: CapturedSegment,
        recordingId: String,
        sessionId: String,
        serverURL: URL,
        directory: URL,
        persistence: Persistence,
        captureJournal: TalkCaptureJournal
    ) throws {
        if entriesOnDisk(in: directory).contains(where: { $0.1.recordingId == recordingId && $0.1.sessionId == sessionId && $0.1.index == segment.index && $0.1.serverURL == serverURL }) {
            try captureJournal.acknowledged(segment.url)
            return
        }
        let name = String(format: "%.0f-%@-%06d", Date().timeIntervalSince1970 * 1000, sessionId, segment.index) + "-\(UUID())"
        let extensionName = segment.url.pathExtension == "pcm" ? "wav" : "m4a"
        let audio = directory.appendingPathComponent("\(name).\(extensionName)")
        let metadata = directory.appendingPathComponent("\(name).json")
        let stagedAudio = directory.appendingPathComponent("\(name).audio.pending")
        let stagedMetadata = directory.appendingPathComponent("\(name).metadata.pending")
        let entry = Entry(
            recordingId: recordingId, sessionId: sessionId, index: segment.index, startedAt: segment.startedAt,
            durationMs: segment.durationMs, serverURL: serverURL, mimeType: segment.url.pathExtension == "pcm" ? "audio/wav" : "audio/mp4")
        do {
            // Keep the capture's source until both files are committed. Only
            // the final .json makes a segment visible to the uploader.
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try persistence.writeMetadata(JSONEncoder().encode(entry), stagedMetadata)
            if segment.url.pathExtension == "pcm" {
                try TalkCaptureJournal.wave(Data(contentsOf: segment.url)).write(to: stagedAudio, options: .atomic)
            } else {
                try FileManager.default.copyItem(at: segment.url, to: stagedAudio)
            }
            try persistence.move(stagedAudio, audio)
            try persistence.move(stagedMetadata, metadata)
        } catch {
            for file in [stagedAudio, stagedMetadata, audio, metadata] {
                try? FileManager.default.removeItem(at: file)
            }
            throw error
        }
        try captureJournal.acknowledged(segment.url)
        try? FileManager.default.removeItem(at: segment.url)
    }

    func beginCapture(recordingId: String, sessionId: String, serverURL: URL) throws -> TalkCaptureJournal.Session {
        let session = TalkCaptureJournal.Session(recordingId: recordingId, sessionId: sessionId, serverURL: serverURL)
        activeSessionsLock.withLock { _ = $0.insert(sessionId) }
        do {
            try captureJournal.begin(session)
        } catch {
            activeSessionsLock.withLock { _ = $0.remove(sessionId) }
            throw error
        }
        return session
    }

    private func isActiveSession(_ sessionId: String) -> Bool {
        activeSessionsLock.withLock { $0.contains(sessionId) }
    }

    private func recoverCapturesAsync() async {
        let directory = self.directory
        let persistence = self.persistence
        let captureJournal = self.captureJournal
        let discardedSnapshot = self.discarded
        let activeLock = self.activeSessionsLock
        let snapshot = await runOnIOQueue {
            Self.performRecoveryOnDisk(
                directory: directory,
                persistence: persistence,
                captureJournal: captureJournal,
                discarded: discardedSnapshot,
                isActiveSession: { sessionId in activeLock.withLock { $0.contains(sessionId) } }
            )
        }
        var recoveryMessage = snapshot.recoveryError
        for finish in snapshot.sessionsToFinish {
            guard !discarded.contains(finish), let serverURL = finish.serverURL else { continue }
            finishing.insert(finish)
            for session in captureJournal.sessions() where session.recordingId == finish.recordingId && session.serverURL == serverURL {
                guard !isActiveSession(session.sessionId) else { continue }
                do {
                    try captureJournal.end(session)
                    activeSessionsLock.withLock { _ = $0.remove(session.sessionId) }
                } catch {
                    if recoveryMessage == nil { recoveryMessage = error.localizedDescription }
                }
            }
        }
        recoveryFiles = snapshot.recoveryFiles
        if !recoveryFiles.isEmpty, recoveryMessage == nil {
            recoveryMessage = "Older or rejected audio is preserved below. Unidentified files hold queued recordings open; export them for review."
        }
        recoveryError = recoveryMessage
        applyCounts(from: snapshot.items)
        recoveryReady = true
        kick()
    }

    private nonisolated static func performRecoveryOnDisk(
        directory: URL,
        persistence: Persistence,
        captureJournal: TalkCaptureJournal,
        discarded: Set<Finish>,
        isActiveSession: (String) -> Bool
    ) -> RecoverySnapshot {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var recoveryError: String?
        var sessionsToFinish: [Finish] = []
        let isDiscardedEntry: (Entry) -> Bool = { entry in
            guard let serverURL = entry.serverURL else { return false }
            return discarded.contains(Finish(recordingId: entry.recordingId, serverURL: serverURL))
        }
        let audioURLFor: (String, Entry) -> URL = { name, entry in
            directory.appendingPathComponent("\(name).\(entry.mimeType == "audio/wav" ? "wav" : "m4a")")
        }
        for item in discarded {
            for session in captureJournal.sessions() where session.recordingId == item.recordingId && session.serverURL == item.serverURL {
                captureJournal.discard(session)
            }
            let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
            for metadata in files where metadata.lastPathComponent.hasSuffix(".metadata.pending") {
                guard let data = try? Data(contentsOf: metadata), let entry = try? JSONDecoder().decode(Entry.self, from: data),
                      entry.recordingId == item.recordingId, entry.serverURL == item.serverURL else { continue }
                let name = String(metadata.lastPathComponent.dropLast(".metadata.pending".count))
                for file in [directory.appendingPathComponent("\(name).audio.pending"), audioURLFor(name, entry), metadata] {
                    try? FileManager.default.removeItem(at: file)
                }
            }
            for (name, entry) in entriesOnDisk(in: directory) where entry.recordingId == item.recordingId && entry.serverURL == item.serverURL {
                try? FileManager.default.removeItem(at: audioURLFor(name, entry))
                try? FileManager.default.removeItem(at: directory.appendingPathComponent("\(name).json"))
            }
        }
        func reconcileStagingOnDisk() {
            let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
            for metadata in files where metadata.lastPathComponent.hasSuffix(".metadata.pending") {
                guard let data = try? Data(contentsOf: metadata), let stagedEntry = try? JSONDecoder().decode(Entry.self, from: data) else { continue }
                let name = String(metadata.lastPathComponent.dropLast(".metadata.pending".count))
                let audio = audioURLFor(name, stagedEntry)
                let staged = directory.appendingPathComponent("\(name).audio.pending")
                if isDiscardedEntry(stagedEntry) {
                    for file in [staged, audio, metadata] { try? FileManager.default.removeItem(at: file) }
                    continue
                }
                do {
                    if let existing = entriesOnDisk(in: directory).first(where: { $0.1.sessionId == stagedEntry.sessionId && $0.1.index == stagedEntry.index && $0.1.recordingId == stagedEntry.recordingId && $0.1.serverURL == stagedEntry.serverURL }) {
                        try? FileManager.default.removeItem(at: staged)
                        if existing.0 != name { try? FileManager.default.removeItem(at: audio) }
                        try? FileManager.default.removeItem(at: metadata)
                        continue
                    }
                    if !FileManager.default.fileExists(atPath: audio.path) { try persistence.move(staged, audio) }
                    try persistence.move(metadata, directory.appendingPathComponent("\(name).json"))
                } catch { recoveryError = "An interrupted audio upload still needs recovery: \(error.localizedDescription)" }
            }
        }
        reconcileStagingOnDisk()
        for session in captureJournal.sessions() where !isActiveSession(session.sessionId) {
            do {
                for (metadata, audio) in try captureJournal.segments(session) {
                    if metadata.queued { captureJournal.discardEmpty(audio); continue }
                    if entriesOnDisk(in: directory).contains(where: { $0.1.sessionId == session.sessionId && $0.1.index == metadata.index && $0.1.serverURL == session.serverURL }) {
                        try captureJournal.acknowledged(audio)
                        continue
                    }
                    let duration = try TalkCaptureJournal.duration(of: audio)
                    if duration == 0 { captureJournal.discardEmpty(audio); continue }
                    try commitSegmentToDisk(
                        CapturedSegment(url: audio, index: metadata.index, startedAt: metadata.startedAt, durationMs: duration),
                        recordingId: session.recordingId, sessionId: session.sessionId, serverURL: session.serverURL,
                        directory: directory, persistence: persistence, captureJournal: captureJournal)
                }
                sessionsToFinish.append(Finish(recordingId: session.recordingId, serverURL: session.serverURL))
            } catch { recoveryError = "Some audio could not be recovered: \(error.localizedDescription)" }
        }
        reconcileStagingOnDisk()
        let items = entriesOnDisk(in: directory)
        let journalFiles = captureJournal.sessions().filter { !isActiveSession($0.sessionId) }
            .flatMap { (try? captureJournal.segments($0).map(\.1)) ?? [] }
        var recoveryFiles = captureJournal.recoveryCandidates().filter { !isActiveSession($0.deletingLastPathComponent().lastPathComponent) }
            + journalFiles + unmatchedAudioOnDisk(in: directory, entries: items)
            + items.filter { $0.1.failure != nil || !FileManager.default.fileExists(atPath: audioURLFor($0.0, $0.1).path) }.map { audioURLFor($0.0, $0.1) }
        recoveryFiles += ((try? FileManager.default.contentsOfDirectory(at: FileManager.default.temporaryDirectory, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.lastPathComponent.hasPrefix("talk-") && !$0.lastPathComponent.hasPrefix("talk-play-") && $0.pathExtension == "m4a" }
        recoveryFiles = Array(Set(recoveryFiles)).sorted { $0.path < $1.path }
        return RecoverySnapshot(items: items, sessionsToFinish: sessionsToFinish, recoveryFiles: recoveryFiles, recoveryError: recoveryError)
    }

    /// Called at process startup, before any new capture starts. Live sessions
    /// are excluded when the user retries recovery later.
    func recoverCaptures() {
        recoveryError = nil
        // Discarded recordings go before anything else can queue them again.
        for discard in discarded { purge(discard) }
        reconcileStaging()
        for session in captureJournal.sessions() where !isActiveSession(session.sessionId) {
            do {
                for (metadata, audio) in try captureJournal.segments(session) {
                    if metadata.queued { captureJournal.discardEmpty(audio); continue }
                    // A crash after outbox commit but before journal acknowledgement.
                    if entries().contains(where: { $0.1.sessionId == session.sessionId && $0.1.index == metadata.index && $0.1.serverURL == session.serverURL }) {
                        try captureJournal.acknowledged(audio)
                        continue
                    }
                    let duration = try TalkCaptureJournal.duration(of: audio)
                    if duration == 0 { captureJournal.discardEmpty(audio); continue }
                    try add(CapturedSegment(url: audio, index: metadata.index, startedAt: metadata.startedAt, durationMs: duration),
                            recordingId: session.recordingId, sessionId: session.sessionId, serverURL: session.serverURL)
                }
                // Persist the finish request first: a crash before removing the
                // journal simply repeats the idempotent recovery next launch.
                finishWhenSent(session.recordingId, serverURL: session.serverURL)
            } catch { recoveryError = "Some audio could not be recovered: \(error.localizedDescription)" }
        }
        reconcileStaging()
        updateCounts()
        let journalFiles = captureJournal.sessions().filter { !isActiveSession($0.sessionId) }
            .flatMap { (try? captureJournal.segments($0).map(\.1)) ?? [] }
        recoveryFiles = captureJournal.recoveryCandidates().filter { !isActiveSession($0.deletingLastPathComponent().lastPathComponent) }
            + journalFiles + unmatchedAudio() + entries().filter { $0.1.failure != nil || !FileManager.default.fileExists(atPath: audioURL($0.0, entry: $0.1).path) }.map { audioURL($0.0, entry: $0.1) }
        // Pre-journal temporary captures have no trustworthy server or recording ID.
        recoveryFiles += ((try? FileManager.default.contentsOfDirectory(at: FileManager.default.temporaryDirectory, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.lastPathComponent.hasPrefix("talk-") && !$0.lastPathComponent.hasPrefix("talk-play-") && $0.pathExtension == "m4a" }
        recoveryFiles = Array(Set(recoveryFiles)).sorted { $0.path < $1.path }
        if !recoveryFiles.isEmpty, recoveryError == nil { recoveryError = "Older or rejected audio is preserved below. Unidentified files hold queued recordings open; export them for review." }
        recoveryReady = true
        kick()
    }

    /// Only Settings' per-file destructive confirmation calls this. Recovery
    /// never calls it automatically, and an export does not imply permission.
    func discardLocalCopy(_ requested: URL) throws {
        func canonical(_ url: URL) -> URL { url.standardizedFileURL.resolvingSymlinksInPath() }
        for path in [requested, requested.deletingLastPathComponent()] {
            guard (try? path.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) != true else {
                throw BBError(status: 0, message: "Recovery disposal cannot follow symbolic links.")
            }
        }
        let file = canonical(requested)
        guard recoveryFiles.contains(where: { canonical($0).path == file.path }) else {
            throw BBError(status: 0, message: "This file is not available for recovery disposal.")
        }
        let parent = file.deletingLastPathComponent()
        var metadata: URL?
        if parent.path == canonical(directory).path {
            guard ["m4a", "wav"].contains(file.pathExtension) || file.lastPathComponent.hasSuffix(".audio.pending") else {
                throw BBError(status: 0, message: "Only recovered audio can be discarded.")
            }
            if let entry = entries().first(where: { canonical(audioURL($0.0, entry: $0.1)).path == file.path }) {
                guard !isActiveSession(entry.1.sessionId) else { throw activeCaptureError }
                metadata = directory.appendingPathComponent("\(entry.0).json")
            } else if file.lastPathComponent.hasSuffix(".audio.pending") {
                let name = String(file.lastPathComponent.dropLast(".audio.pending".count))
                let metaURL = directory.appendingPathComponent("\(name).metadata.pending")
                metadata = metaURL
                if let data = try? Data(contentsOf: metaURL), let entry = try? JSONDecoder().decode(Entry.self, from: data), isActiveSession(entry.sessionId) { throw activeCaptureError }
            } else {
                metadata = file.deletingPathExtension().appendingPathExtension("json")
            }
        } else if parent.deletingLastPathComponent().path == canonical(captureJournal.directory).path {
            guard !isActiveSession(parent.lastPathComponent) else { throw activeCaptureError }
            guard ["pcm", "wav", "m4a"].contains(file.pathExtension) else { throw activeCaptureError }
            metadata = file.deletingPathExtension().appendingPathExtension("json")
        } else if parent.path == canonical(FileManager.default.temporaryDirectory).path,
                  file.lastPathComponent.hasPrefix("talk-"), !file.lastPathComponent.hasPrefix("talk-play-"), file.pathExtension == "m4a" {
            // Older pre-journal capture; no origin is assigned or uploaded.
        } else {
            throw BBError(status: 0, message: "The file is outside this app's audio recovery directories.")
        }
        if let metadata, canonical(metadata).deletingLastPathComponent().path != parent.path {
            throw BBError(status: 0, message: "Recovery metadata points outside its audio directory.")
        }
        try removeIfPresent(file)
        if let metadata { try removeIfPresent(metadata) }
        recoverCaptures()
    }

    private var activeCaptureError: BBError { BBError(status: 0, message: "An active capture cannot be discarded.") }

    private func removeIfPresent(_ file: URL) throws {
        do { try FileManager.default.removeItem(at: file) }
        catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {}
    }

    private func reconcileStaging() {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        for metadata in files where metadata.lastPathComponent.hasSuffix(".metadata.pending") {
            guard let data = try? Data(contentsOf: metadata), let stagedEntry = try? JSONDecoder().decode(Entry.self, from: data) else { continue }
            let name = String(metadata.lastPathComponent.dropLast(".metadata.pending".count))
            let audio = audioURL(name, entry: stagedEntry)
            let staged = directory.appendingPathComponent("\(name).audio.pending")
            if isDiscarded(stagedEntry) {
                for file in [staged, audio, metadata] { try? FileManager.default.removeItem(at: file) }
                continue
            }
            do {
                if let existing = entries().first(where: { $0.1.sessionId == stagedEntry.sessionId && $0.1.index == stagedEntry.index && $0.1.recordingId == stagedEntry.recordingId && $0.1.serverURL == stagedEntry.serverURL }) {
                    // Identity is known and the durable queue has another copy.
                    try? FileManager.default.removeItem(at: staged)
                    if existing.0 != name { try? FileManager.default.removeItem(at: audio) }
                    try? FileManager.default.removeItem(at: metadata)
                    continue
                }
                if !FileManager.default.fileExists(atPath: audio.path) { try persistence.move(staged, audio) }
                try persistence.move(metadata, directory.appendingPathComponent("\(name).json"))
            } catch { recoveryError = "An interrupted audio upload still needs recovery: \(error.localizedDescription)" }
        }
    }

    private func unmatchedAudio() -> [URL] {
        Self.unmatchedAudioOnDisk(in: directory, entries: entries())
    }

    private nonisolated static func unmatchedAudioOnDisk(in directory: URL, entries: [(String, Entry)]) -> [URL] {
        let known = Set(entries.map { directory.appendingPathComponent("\($0.0).\($0.1.mimeType == "audio/wav" ? "wav" : "m4a")").lastPathComponent })
        let knownMetadata = Set(entries.map { "\($0.0).json" })
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return Array(Set(files.compactMap { file -> URL? in
            let name = file.lastPathComponent
            if (["m4a", "wav"].contains(file.pathExtension) || name.hasSuffix(".audio.pending")), !known.contains(name) { return file }
            if name.hasSuffix(".metadata.pending") {
                return directory.appendingPathComponent(String(name.dropLast(".metadata.pending".count)) + ".audio.pending")
            }
            if file.pathExtension == "json", !knownMetadata.contains(name) {
                return file.deletingPathExtension().appendingPathExtension("m4a")
            }
            return nil
        }))
    }

    private func block(_ name: String, entry: Entry, reason: String) {
        if isDiscarded(entry) { return remove(name) }
        var blocked = entry
        blocked.failure = reason
        try? JSONEncoder().encode(blocked).write(to: directory.appendingPathComponent("\(name).json"), options: .atomic)
        recoveryError = "Audio was not accepted by BB and is preserved for export: \(reason)"
        recoveryFiles = Array(Set(recoveryFiles + [audioURL(name, entry: entry)]))
    }

    /// Called only after the user confirms which server owns the older audio.
    func resumeLegacy(on serverURL: URL) throws {
        for (name, var entry) in entries() where entry.serverURL == nil {
            entry.serverURL = serverURL
            try JSONEncoder().encode(entry).write(to: directory.appendingPathComponent("\(name).json"), options: .atomic)
        }
        finishing = Set(finishing.map { finish in
            Finish(recordingId: finish.recordingId, serverURL: finish.serverURL ?? serverURL)
        })
        updateCounts()
        kick()
    }

    /// Recordings to mark finishing once all their audio has uploaded. Talk
    /// deletes a recording that finishes before any audio arrives.
    private var finishing: Set<Finish> {
        get {
            defaults.data(forKey: "talkFinishAfterUploadByServer")
                .flatMap { try? JSONDecoder().decode(Set<Finish>.self, from: $0) } ?? []
        }
        set {
            if let data = try? JSONEncoder().encode(newValue) {
                defaults.set(data, forKey: "talkFinishAfterUploadByServer")
            }
        }
    }

    func finishWhenSent(_ recordingId: String, serverURL: URL) {
        finishing.insert(Finish(recordingId: recordingId, serverURL: serverURL))
        for session in captureJournal.sessions() where session.recordingId == recordingId && session.serverURL == serverURL {
            do {
                try captureJournal.end(session)
                activeSessionsLock.withLock { _ = $0.remove(session.sessionId) }
            } catch { recoveryError = error.localizedDescription }
        }
        kick()
    }

    /// Waits until the recording is marked finishing, or the deadline passes.
    /// Returns whether it was.
    func waitForFinish(_ recordingId: String, serverURL: URL, until deadline: Date) async -> Bool {
        let finish = Finish(recordingId: recordingId, serverURL: serverURL)
        kick()
        while finishing.contains(finish), Date() < deadline, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(300))
        }
        return !finishing.contains(finish)
    }

    // MARK: Discarded recordings

    /// Recordings the user threw away (push-to-talk's cancel), per server, until
    /// that server confirms `recording_delete`. Their audio never uploads again.
    private var discarded: Set<Finish> {
        get {
            defaults.data(forKey: "talkDiscardByServer")
                .flatMap { try? JSONDecoder().decode(Set<Finish>.self, from: $0) } ?? []
        }
        set {
            if let data = try? JSONEncoder().encode(newValue) {
                defaults.set(data, forKey: "talkDiscardByServer")
            }
        }
    }

    /// Recordings still waiting for their server to delete them.
    func pendingDeletions(serverURL: URL) -> [String] {
        discarded.filter { $0.serverURL == serverURL }.map(\.recordingId).sorted()
    }

    private func isDiscarded(_ entry: Entry) -> Bool {
        guard let serverURL = entry.serverURL else { return false }
        return discarded.contains(Finish(recordingId: entry.recordingId, serverURL: serverURL))
    }

    /// Removes every local trace of a recording and remembers to delete it on
    /// the server it was recorded to. The deletion is persisted first, so a
    /// crash part-way through never lets recovery upload it again.
    func discard(_ recordingId: String, serverURL: URL) {
        let item = Finish(recordingId: recordingId, serverURL: serverURL)
        discarded.insert(item)
        finishing.remove(item)
        let removed = purge(item)
        recoveryFiles = recoveryFiles.filter { file in
            ![file, file.deletingLastPathComponent()].contains { removed.contains($0.standardizedFileURL.path) }
        }
        updateCounts()
        kick()
    }

    /// Returns the files and capture folders it removed.
    @discardableResult
    private func purge(_ item: Finish) -> Set<String> {
        var removed: Set<String> = []
        for session in captureJournal.sessions() where session.recordingId == item.recordingId && session.serverURL == item.serverURL {
            removed.insert(captureJournal.directory.appendingPathComponent(session.sessionId).standardizedFileURL.path)
            captureJournal.discard(session)
            activeSessionsLock.withLock { _ = $0.remove(session.sessionId) }
        }
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        for metadata in files where metadata.lastPathComponent.hasSuffix(".metadata.pending") {
            guard let data = try? Data(contentsOf: metadata), let entry = try? JSONDecoder().decode(Entry.self, from: data),
                  entry.recordingId == item.recordingId, entry.serverURL == item.serverURL else { continue }
            let name = String(metadata.lastPathComponent.dropLast(".metadata.pending".count))
            for file in [directory.appendingPathComponent("\(name).audio.pending"), audioURL(name, entry: entry), metadata] {
                try? FileManager.default.removeItem(at: file)
                removed.insert(file.standardizedFileURL.path)
            }
        }
        for (name, entry) in entries() where entry.recordingId == item.recordingId && entry.serverURL == item.serverURL {
            removed.insert(audioURL(name, entry: entry).standardizedFileURL.path)
            remove(name)
        }
        return removed
    }

    /// Deletes this server's discarded recordings. Offline or failing, they
    /// stay pending for the next launch or reconnect.
    func deleteDiscarded(using client: BBClient) async {
        for item in discarded where item.serverURL == client.baseURL {
            purge(item)
            do {
                // Talk refuses to delete a recording that is still capturing.
                try await client.setRecordingState(item.recordingId, "paused")
                try await client.deleteRecording(item.recordingId)
                discarded.remove(item)
            } catch let error as BBError where error.status == 404 || error.message.hasPrefix("No recording") {
                discarded.remove(item)
            } catch {
                return
            }
        }
    }

    func kick() {
        guard recoveryReady, automaticUploads, running == nil, pending > 0 || !finishing.isEmpty || !discarded.isEmpty else { return }
        running = Task {
            await run()
            running = nil
        }
    }

    private func run() async {
        var backoff: Double = 2
        while !Task.isCancelled {
            let client = currentClient()
            await deleteDiscarded(using: client)
            await upload(&backoff, using: client)
            await markFinished(using: client)
            let selected = currentClient().baseURL
            if !entries().contains(where: { $0.1.serverURL == selected && $0.1.failure == nil }) && !finishing.contains(where: { $0.serverURL == selected && canFinish($0.recordingId, serverURL: selected) })
                && !discarded.contains(where: { $0.serverURL == selected }) { return }
            try? await Task.sleep(for: .seconds(backoff))
            backoff = min(backoff * 2, 30)
        }
    }

    func canFinish(_ recordingId: String, serverURL: URL) -> Bool {
        let blockingUnmatched = blockingUnmatchedAudio(for: recordingId, serverURL: serverURL)
        if !blockingUnmatched.isEmpty {
            Self.log.info("canFinish(\(recordingId, privacy: .public)) blocked: unmatched outbox files \(blockingUnmatched.map(\.lastPathComponent).joined(separator: ", "), privacy: .public)")
            return false
        }
        let blockingJournal = blockingUnidentifiedJournalAudio(for: recordingId, serverURL: serverURL)
        if !blockingJournal.isEmpty {
            Self.log.info("canFinish(\(recordingId, privacy: .public)) blocked: unidentified journal files \(blockingJournal.map(\.lastPathComponent).joined(separator: ", "), privacy: .public)")
            return false
        }
        let remainingEntries = entries().filter { $0.1.recordingId == recordingId && $0.1.serverURL == serverURL }
        if !remainingEntries.isEmpty {
            Self.log.info("canFinish(\(recordingId, privacy: .public)) blocked: \(remainingEntries.count, privacy: .public) queued segment(s) remaining")
            return false
        }
        if captureJournal.hasUnqueuedAudio(recordingId: recordingId, serverURL: serverURL) {
            Self.log.info("canFinish(\(recordingId, privacy: .public)) blocked: unqueued capture journal audio")
            return false
        }
        return true
    }

    /// Filters `unmatchedAudio()` to files that either belong to `(recordingId, serverURL)`
    /// or have no readable metadata identifying their owner. Legacy (`serverURL == nil`)
    /// files and files clearly belonging to another recording do not block this recording.
    private func blockingUnmatchedAudio(for recordingId: String, serverURL: URL) -> [URL] {
        unmatchedAudio().filter { file in
            guard let entry = ownerMetadata(for: file) else { return true }
            guard let entryServer = entry.serverURL else { return false }
            return entry.recordingId == recordingId && entryServer == serverURL
        }
    }

    private func ownerMetadata(for file: URL) -> Entry? {
        let fileName = file.lastPathComponent
        let stem: String
        if fileName.hasSuffix(".audio.pending") {
            stem = String(fileName.dropLast(".audio.pending".count))
        } else if ["m4a", "wav"].contains(file.pathExtension) {
            stem = file.deletingPathExtension().lastPathComponent
        } else {
            return nil
        }
        for suffix in [".metadata.pending", ".json"] {
            let url = directory.appendingPathComponent("\(stem)\(suffix)")
            if let data = try? Data(contentsOf: url), let entry = try? JSONDecoder().decode(Entry.self, from: data) {
                return entry
            }
        }
        return nil
    }

    /// Filters `captureJournal.unidentifiedAudio()` so unmatched files inside a
    /// session folder that clearly belongs to a different recording do not block this one.
    private func blockingUnidentifiedJournalAudio(for recordingId: String, serverURL: URL) -> [URL] {
        captureJournal.unidentifiedAudio().filter { file in
            let sessionURL = file.deletingLastPathComponent().appendingPathComponent("session.json")
            guard let data = try? Data(contentsOf: sessionURL),
                  let session = try? JSONDecoder().decode(TalkCaptureJournal.Session.self, from: data)
            else { return true }
            return session.recordingId == recordingId && session.serverURL == serverURL
        }
    }

    private func markFinished(using client: BBClient) async {
        for finish in finishing where finish.serverURL == client.baseURL && canFinish(finish.recordingId, serverURL: client.baseURL) {
            guard currentClient().baseURL == client.baseURL else { return }
            guard !captureJournal.hasUnqueuedAudio(recordingId: finish.recordingId, serverURL: client.baseURL) else { continue }
            do {
                try await client.setRecordingState(finish.recordingId, "finishing")
                finishing.remove(finish)
            } catch let error as BBError where error.status == 400 || error.message.hasPrefix("No recording") {
                finishing.remove(finish)
            } catch {
                return
            }
        }
    }

    private func upload(_ backoff: inout Double, using client: BBClient) async {
        while currentClient().baseURL == client.baseURL,
              let (name, entry) = entries().first(where: { $0.1.serverURL == client.baseURL && $0.1.failure == nil && !isDiscarded($0.1) }) {
            guard let audio = try? Data(contentsOf: audioURL(name, entry: entry)) else {
                block(name, entry: entry, reason: "An audio file is missing. This recording has not been finalized.")
                return
            }
            do {
                try await client.putSegment(
                    recordingId: entry.recordingId, sessionId: entry.sessionId, index: entry.index,
                    startedAt: entry.startedAt, durationMs: entry.durationMs, mimeType: entry.mimeType ?? "audio/mp4", audio: audio)
                remove(name)
                backoff = 2
            } catch let error as BBError where error.status == 400 || error.message.contains("No recording") {
                Logger(subsystem: "nyc.plee.bbgo", category: "talk").error("segment rejected: \(error.message, privacy: .public)")
                block(name, entry: entry, reason: error.message)
                return
            } catch {
                return
            }
        }
    }

    private func audioURL(_ name: String, entry: Entry) -> URL {
        directory.appendingPathComponent("\(name).\(entry.mimeType == "audio/wav" ? "wav" : "m4a")")
    }

    private func remove(_ name: String) {
        if let entry = entries().first(where: { $0.0 == name })?.1 {
            try? FileManager.default.removeItem(at: audioURL(name, entry: entry))
        }
        try? FileManager.default.removeItem(at: directory.appendingPathComponent("\(name).json"))
        updateCounts()
    }

    private func applyCounts(from items: [(String, Entry)]) {
        pending = items.count
        legacyPending = Set(items.filter { $0.1.serverURL == nil }.map(\.1.recordingId))
            .union(finishing.filter { $0.serverURL == nil }.map(\.recordingId)).count
    }

    private func updateCounts() {
        applyCounts(from: entries())
    }

    private func entries() -> [(String, Entry)] {
        Self.entriesOnDisk(in: directory)
    }

    private nonisolated static func entriesOnDisk(in directory: URL) -> [(String, Entry)] {
        let files = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        return files.filter { $0.hasSuffix(".json") }.sorted().compactMap { file in
            let name = String(file.dropLast(5))
            guard let data = try? Data(contentsOf: directory.appendingPathComponent(file)),
                let entry = try? JSONDecoder().decode(Entry.self, from: data)
            else { return nil }
            return (name, entry)
        }
    }
}
