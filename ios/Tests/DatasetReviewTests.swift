import XCTest
@testable import BBShared
@testable import BBStudio

final class DatasetReviewTests: XCTestCase {
    private let validId = "rev_0123456789abcdef"

    // MARK: Decoding & Encoding

    func testDecodesDatasetReviewAndSummary() throws {
        let reviewJSON = Data(#"""
            {
              "id": "rev_0123456789abcdef",
              "title": "Prompt A/B Eval",
              "stage": "pair",
              "gradingMode": "pairwise",
              "blind": true,
              "sourcePath": "/data/eval.jsonl",
              "threadId": "thr_abc123",
              "tags": ["hallucination", "formatting"],
              "rendererHtml": null,
              "rows": [
                {
                  "id": "row-1",
                  "label": "Row 1",
                  "prompt": "Summarize the article",
                  "a": { "label": "gpt-5", "kind": "image", "assetUrl": "/api/v1/plugins/studio/http/dataset-review/asset?reviewId=rev_0123456789abcdef&token=tok1" },
                  "b": { "label": "claude-5", "kind": "html", "html": "<p>Hello</p>" },
                  "judge": { "verdict": "a", "score": 0.9, "rationale": "Cleaner layout", "label": "AutoJudge" },
                  "raw": { "id": "row-1", "prompt": "Summarize the article", "judge_verdict": "a", "modelA": "gpt-5", "modelB": "claude-5" }
                }
              ],
              "verdicts": {
                "row-1": {
                  "rowId": "row-1",
                  "verdict": "a",
                  "tags": ["formatting"],
                  "comment": "Looks sharp",
                  "stepComments": [{ "stepIndex": 0, "text": "Good start", "createdAt": 1700000000000 }],
                  "updatedAt": 1700000001000
                }
              },
              "createdAt": 1700000000000,
              "updatedAt": 1700000001000
            }
            """#.utf8)

        let review = try JSONDecoder().decode(DatasetReview.self, from: reviewJSON)
        XCTAssertEqual(review.id, validId)
        XCTAssertEqual(review.displayTitle, "Prompt A/B Eval")
        XCTAssertEqual(review.stage, .pair)
        XCTAssertEqual(review.gradingMode, .pairwise)
        XCTAssertTrue(review.blind)
        XCTAssertEqual(review.rows.count, 1)
        XCTAssertEqual(review.rows[0].a?.kind, .image)
        XCTAssertEqual(review.rows[0].b?.kind, .html)
        XCTAssertEqual(review.rows[0].judge?.verdict, "a")
        XCTAssertEqual(review.verdicts["row-1"]?.stepComments.count, 1)

        // Round-trip encode/decode
        let encoded = try JSONEncoder().encode(review)
        let decoded = try JSONDecoder().decode(DatasetReview.self, from: encoded)
        XCTAssertEqual(decoded, review)

        let summaryJSON = Data(#"""
            {
              "id": "rev_0123456789abcdef",
              "title": "Prompt A/B Eval",
              "stage": "transcript",
              "gradingMode": "binary",
              "blind": false,
              "rowCount": 10,
              "reviewedCount": 4,
              "agreedCount": 3,
              "judgeComparedCount": 4,
              "threadId": "thr_abc123",
              "createdAt": 1700000000000,
              "updatedAt": 1700000001000
            }
            """#.utf8)
        let summary = try JSONDecoder().decode(DatasetReviewSummary.self, from: summaryJSON)
        XCTAssertEqual(summary.rowCount, 10)
        XCTAssertEqual(summary.reviewedCount, 4)
        XCTAssertEqual(summary.stage, .transcript)
        XCTAssertEqual(summary.gradingMode, .binary)
    }

    func testDecodesSaveVerdictAndSendFeedbackResults() throws {
        let saveJSON = Data(#"""
            {
              "verdict": {
                "rowId": "row-1",
                "verdict": "pass",
                "tags": ["good"],
                "comment": "Nice",
                "stepComments": [],
                "updatedAt": 1700000005000
              },
              "tags": ["good", "bad"],
              "sidecarPath": "/tmp/eval.verdicts.jsonl"
            }
            """#.utf8)
        let saved = try JSONDecoder().decode(SaveVerdictResult.self, from: saveJSON)
        XCTAssertEqual(saved.verdict.verdict, "pass")
        XCTAssertEqual(saved.tags, ["good", "bad"])
        XCTAssertEqual(saved.sidecarPath, "/tmp/eval.verdicts.jsonl")

        let feedbackJSON = Data(#"""
            {
              "sent": true,
              "threadId": "thr_abc123",
              "summary": "Reviewed 5/5 rows",
              "sidecarPath": null
            }
            """#.utf8)
        let fb = try JSONDecoder().decode(SendFeedbackResult.self, from: feedbackJSON)
        XCTAssertTrue(fb.sent)
        XCTAssertEqual(fb.threadId, "thr_abc123")
        XCTAssertEqual(fb.summary, "Reviewed 5/5 rows")
        XCTAssertNil(fb.sidecarPath)
    }

    // MARK: Directive Parsing & Routing

    func testReviewDirectiveParsingAndRouting() {
        XCTAssertTrue(DatasetReview.isId(validId))
        XCTAssertFalse(DatasetReview.isId("rev_0123456789ABCDEF"))
        XCTAssertFalse(DatasetReview.isId("rev_short"))
        XCTAssertFalse(DatasetReview.isId("dsn_0123456789abcdef"))

        let directive = Directive(line: #"::review{id="rev_0123456789abcdef"}"#)
        XCTAssertNotNil(directive)
        XCTAssertEqual(directive.flatMap(ReplyItem.init), .review(validId))
        XCTAssertNil(ReplyItem(Directive(line: #"::review{id="rev_INVALID"}"#)!))

        let blocks = MarkdownBlock.parse("Here is the review:\n\n::review{id=\"\(validId)\"}\n\nLet me know!")
        let reviewItems = blocks.compactMap { block -> String? in
            if case .item(.review(let id)) = block { return id }
            return nil
        }
        XCTAssertEqual(reviewItems, [validId])

        // Route href parsing
        XCTAssertEqual(Route(href: "/plugins/studio/studio/reviews/\(validId)"), .datasetReview(id: validId))

        // Shared Links parser
        let target = Links.parse("/plugins/studio/studio/reviews/\(validId)")
        XCTAssertEqual(target, .entity(LinkRef(kind: .review, id: validId)))
        XCTAssertEqual(Links.destination(LinkRef(kind: .review, id: validId)), .route(.datasetReview(id: validId)))

        let directiveTarget = Links.parse(#"::review{id="rev_0123456789abcdef"}"#)
        XCTAssertEqual(directiveTarget, .entity(LinkRef(kind: .review, id: validId)))
    }

    // MARK: Blind-Until-Voted & Stats

    func testBlindUntilVotedLogic() {
        let empty = VerdictRecord(rowId: "r1", verdict: nil, tags: [], comment: "Draft note")
        let whitespace = VerdictRecord(rowId: "r1", verdict: "   ", tags: [], comment: "")
        let voted = VerdictRecord(rowId: "r1", verdict: "a", tags: [], comment: "")

        XCTAssertFalse(hasHumanVerdict(nil))
        XCTAssertFalse(hasHumanVerdict(empty))
        XCTAssertFalse(hasHumanVerdict(whitespace))
        XCTAssertTrue(hasHumanVerdict(voted))

        // Blind mode ON: unreviewed rows stay blind, voted rows reveal immediately
        XCTAssertTrue(isRowBlind(reviewBlind: true, verdict: nil))
        XCTAssertTrue(isRowBlind(reviewBlind: true, verdict: empty))
        XCTAssertFalse(isRowBlind(reviewBlind: true, verdict: voted))

        // Blind mode OFF: never blind
        XCTAssertFalse(isRowBlind(reviewBlind: false, verdict: nil))
        XCTAssertFalse(isRowBlind(reviewBlind: false, verdict: voted))
    }

    func testAgreementAndStats() {
        let rows = [
            DatasetRow(id: "r1", label: "Row 1", judge: JudgeInfo(verdict: "a_wins")),
            DatasetRow(id: "r2", label: "Row 2", judge: JudgeInfo(verdict: "b")),
            DatasetRow(id: "r3", label: "Row 3", judge: JudgeInfo(verdict: "a")),
            DatasetRow(id: "r4", label: "Row 4", judge: nil),
        ]
        let verdicts: [String: VerdictRecord] = [
            "r1": VerdictRecord(rowId: "r1", verdict: "a"),
            "r2": VerdictRecord(rowId: "r2", verdict: "a"),
            "r3": VerdictRecord(rowId: "r3", verdict: "skip"),
        ]

        XCTAssertEqual(rowAgreement(row: rows[0], verdict: verdicts["r1"], mode: .pairwise), .agreed)
        XCTAssertEqual(rowAgreement(row: rows[1], verdict: verdicts["r2"], mode: .pairwise), .disagreed)
        XCTAssertNil(rowAgreement(row: rows[2], verdict: verdicts["r3"], mode: .pairwise))
        XCTAssertNil(rowAgreement(row: rows[3], verdict: nil, mode: .pairwise))

        let stats = computeReviewStats(rows: rows, verdicts: verdicts, mode: .pairwise)
        XCTAssertEqual(stats, ReviewStats(total: 4, reviewed: 3, agreed: 1, compared: 2, agreementPct: 50))
    }

    // MARK: Asset URL Guard

    func testDatasetReviewAssetURLGuard() {
        let client = BBClient(baseURL: URL(string: "https://bb.example.ts.net")!)

        // Valid relative path
        let rel = client.datasetReviewAssetURL(for: "/api/v1/plugins/studio/http/dataset-review/asset?reviewId=\(validId)&token=abc")
        XCTAssertEqual(rel?.absoluteString, "https://bb.example.ts.net/api/v1/plugins/studio/http/dataset-review/asset?reviewId=\(validId)&token=abc")

        // Valid http / https absolute URLs
        XCTAssertEqual(client.datasetReviewAssetURL(for: "https://cdn.example.com/img.png")?.absoluteString, "https://cdn.example.com/img.png")
        XCTAssertEqual(client.datasetReviewAssetURL(for: "http://cdn.example.com/img.png")?.absoluteString, "http://cdn.example.com/img.png")

        // Rejected schemes and malformed inputs
        XCTAssertNil(client.datasetReviewAssetURL(for: "//evil.example/img.png"))
        XCTAssertNil(client.datasetReviewAssetURL(for: "file:///etc/passwd"))
        XCTAssertNil(client.datasetReviewAssetURL(for: "data:image/png;base64,iVBORw0KGgo="))
        XCTAssertNil(client.datasetReviewAssetURL(for: "javascript:alert(1)"))
        XCTAssertNil(client.datasetReviewAssetURL(for: "ftp://example.com/file.png"))
        XCTAssertNil(client.datasetReviewAssetURL(for: "   "))
        XCTAssertNil(client.datasetReviewAssetURL(for: nil))
    }

    // MARK: Raw JSON Blind Redaction

    func testFormatRowForRawJsonBlindRedaction() {
        let rowWithRaw = DatasetRow(
            id: "r1",
            label: "Row 1",
            prompt: "Test prompt",
            raw: [
                "id": .string("r1"),
                "prompt": .string("Test prompt"),
                "judge": .string("a"),
                "judge_verdict": .string("a"),
                "judgeVerdict": .string("a"),
                "judge_rationale": .string("Secret rationale"),
                "judgeRationale": .string("Secret rationale"),
                "judge_score": .number(5),
                "judgeScore": .number(5),
                "winner": .string("model-alpha"),
                "chosen": .string("A"),
                "rejected": .string("B"),
                "model": .string("model-alpha"),
                "modelA": .string("model-alpha"),
                "modelB": .string("model-beta"),
                "model_a": .string("model-alpha"),
                "model_b": .string("model-beta"),
            ]
        )

        let blindJSON = formatRowForRawJson(row: rowWithRaw, blind: true)
        XCTAssertTrue(blindJSON.contains("Test prompt"))
        XCTAssertFalse(blindJSON.contains("Secret rationale"))
        XCTAssertFalse(blindJSON.contains("model-alpha"))
        XCTAssertFalse(blindJSON.contains("model-beta"))
        XCTAssertFalse(blindJSON.contains("judge_verdict"))
        XCTAssertFalse(blindJSON.contains("winner"))

        let openJSON = formatRowForRawJson(row: rowWithRaw, blind: false)
        XCTAssertTrue(openJSON.contains("Secret rationale"))
        XCTAssertTrue(openJSON.contains("model-alpha"))
        XCTAssertTrue(openJSON.contains("judge_verdict"))

        // Without raw dict: candidate labels and judge are redacted when blind
        let rowNoRaw = DatasetRow(
            id: "r2",
            label: "Row 2",
            prompt: "Compare",
            a: CandidateView(label: "SecretModelA", kind: .text, text: "Alpha"),
            b: CandidateView(label: "SecretModelB", kind: .text, text: "Beta"),
            judge: JudgeInfo(verdict: "a", rationale: "Hidden reason")
        )
        let blindNoRaw = formatRowForRawJson(row: rowNoRaw, blind: true)
        XCTAssertTrue(blindNoRaw.contains("Candidate A"))
        XCTAssertTrue(blindNoRaw.contains("Candidate B"))
        XCTAssertFalse(blindNoRaw.contains("SecretModelA"))
        XCTAssertFalse(blindNoRaw.contains("SecretModelB"))
        XCTAssertFalse(blindNoRaw.contains("Hidden reason"))

        let openNoRaw = formatRowForRawJson(row: rowNoRaw, blind: false)
        XCTAssertTrue(openNoRaw.contains("SecretModelA"))
        XCTAssertTrue(openNoRaw.contains("Hidden reason"))
    }
}
