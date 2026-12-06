// Phase 3: Fast Turn-1 role classifier for Auto threads.
// Classifies an opening prompt into a Model Router role (design, second-opinion,
// bulk-tokens, cheap-fast, or primary) under a snappy latency budget (1500 ms default).
// Uses a fast deterministic heuristic pass (high-confidence >= 0.85 fast-returns in < 1 ms)
// plus an optional pluggable fast-model classifier (Jev) that races the timeout and falls
// back cleanly to a medium-confidence heuristic or "primary".
import { isRouterRole, type RouterRole } from "./shared";

export const CLASSIFY_TIMEOUT_MS = 1_500;
export const CLASSIFY_MAX_TIMEOUT_MS = 5_000;
export const CLASSIFY_MIN_CONFIDENCE = 0.65;
export const HEURISTIC_FAST_RETURN_CONFIDENCE = 0.85;

export interface ModelClassificationResult {
  role: RouterRole | string;
  confidence?: number;
  reason?: string;
}

export type FastModelClassifier = (input: {
  prompt: string;
  signal: AbortSignal;
}) => Promise<ModelClassificationResult | null | undefined>;

export interface ClassifyTurn1Options {
  /** Optional pluggable fast-model classifier (e.g. cheap-fast / bulk-tokens). */
  modelClassifier?: FastModelClassifier | null;
  /** Latency budget in milliseconds (defaults to 1500 ms, capped at 5000 ms). */
  timeoutMs?: number;
  /** Minimum confidence required to override "primary" (defaults to 0.65). */
  minConfidence?: number;
  /** Clock hook for deterministic tests. */
  now?: () => number;
}

export interface Turn1Classification {
  role: RouterRole;
  confidence: number;
  source: "heuristic" | "model" | "fallback";
  reason: string;
  elapsedMs: number;
  timedOut: boolean;
}

// All regexes below are RE2-safe (no lookaround, backreferences, or possessive quantifiers).

// Non-UI "design" contexts that must NOT route to the visual/frontend `design` role.
const BACKEND_DESIGN_RE =
  /\b(system design|api design|schema design|database design|data model|architecture design|protocol design|distributed system|design pattern|design doc|rfc|storage design|table design)\b/i;

// Strong UI / frontend / visual design cues.
const DESIGN_STRONG_RE =
  /\b(ui\/ux|ux\/ui|wireframe|mockup|figma|landing page|frontend polish|visual design|design system|color palette|colour palette|color scheme|typography|tailwind|css layout|responsive layout|component styling|redesign the (?:ui|page|screen|sidebar|dashboard|settings|navbar|modal|card|app)|polish the (?:ui|frontend|layout|design)|style this (?:page|component|screen|ui)|dark mode styling)\b/i;

const DESIGN_MEDIUM_RE =
  /\b(ui|ux|layout|css|scss|styled|styling|palette|font|spacing|padding|animation|hover state|sidebar|navbar|modal|card layout|dashboard ui|frontend|visual hierarchy|accessibility|a11y|contrast|theme|redesign)\b/i;

// Explicit independent review / critique / second-opinion cues.
const SECOND_OPINION_STRONG_RE =
  /\b(second opinion|independent review|devil'?s advocate|red[- ]team|poke holes|critique this|critique my|sanity check|peer review|code review|review this (?:pr|diff|patch|plan|spec|design|code|implementation)|review my (?:pr|diff|patch|plan|spec|code|implementation)|audit this (?:code|plan|pr|change))\b/i;

// High-token, low-complexity batch / scan / log / summary cues.
const BULK_TOKENS_STRONG_RE =
  /\b(scan (?:all )?(?:these |the )?logs|parse (?:all )?(?:these |the )?logs|summarize (?:all|these|every|the following)|batch[- ]process|bulk[- ](?:extract|classify|summarize|tag|triage|process)|triage (?:all )?(?:these )?(?:\d+\s+)?(?:items|tickets|emails|logs|issues|rows)|extract (?:all |every )?(?:the )?(?:errors?|emails?|urls?|links?|ids?|rows?|fields?|entries|lines?|items?|records?|metrics?|dates?|names?|numbers?|values?|events?|logs?|warnings?|failures?|matches?) from (?:these|all|the)|go through all (?:these|the) (?:logs|files|entries|records)|digest of (?:all )?(?:these |the )?)\b/i;

const BULK_TOKENS_INTENT_RE =
  /\b(summarize|summary|extract|scan|parse|classify|triage|categorize|deduplicate|count|list all|digest|log|logs|csv|jsonl|ndjson|transcript)\b/i;

const LARGE_PASTE_CHARS = 10_000;

// Quick, simple, bounded asks suitable for cheap-fast.
const CHEAP_FAST_STRONG_RE =
  /^(?:quick question|quick check|tldr|tl;dr|one[- ]liner|convert (?:this |these )?(?:json|yaml|yml|csv|tsv|xml|toml|html|markdown|base64|hex|epoch|timestamp|unix time|utc|date|time|bytes|kb|mb|gb|celsius|fahrenheit|km|miles|pounds|kg|\d)|format this json|prettify|minify|what'?s the (?:flag|command|syntax|shortcut) (?:for|to)|how do i (?:rename|delete|list|find|check|convert))\b/i;

const COMPLEX_WORK_RE =
  /\b(implement|build|refactor|architect|migrate|debug|investigate|fix the bug|write tests|pull request|multi[- ]step|end[- ]to[- ]end|phase \d|full[- ]stack|production|security)\b/i;

export function heuristicClassifyTurn1(rawPrompt: string): {
  role: RouterRole;
  confidence: number;
  reason: string;
} {
  const prompt = rawPrompt.trim();
  if (!prompt) {
    return { role: "primary", confidence: 0, reason: "empty_prompt" };
  }

  // 1. Second opinion / independent review (check before design so "review this design" -> second-opinion).
  if (SECOND_OPINION_STRONG_RE.test(prompt)) {
    return { role: "second-opinion", confidence: 0.9, reason: "heuristic_second_opinion" };
  }

  // 2. Bulk tokens / log scans / large pastes with summary/extract intent.
  if (BULK_TOKENS_STRONG_RE.test(prompt)) {
    return { role: "bulk-tokens", confidence: 0.88, reason: "heuristic_bulk_tokens" };
  }
  if (prompt.length >= LARGE_PASTE_CHARS && BULK_TOKENS_INTENT_RE.test(prompt.slice(0, 600))) {
    return { role: "bulk-tokens", confidence: 0.86, reason: "heuristic_large_bulk_input" };
  }

  // 3. Visual / frontend UI design (guarded against backend/system/API design).
  if (!BACKEND_DESIGN_RE.test(prompt)) {
    if (DESIGN_STRONG_RE.test(prompt)) {
      return { role: "design", confidence: 0.9, reason: "heuristic_design" };
    }
    // Count distinct medium UI/design cues; require >= 2 to avoid false positives.
    const mediumMatches = new Set(
      (prompt.toLowerCase().match(new RegExp(DESIGN_MEDIUM_RE.source, "gi")) ?? []).map((m) => m.trim()),
    );
    if (mediumMatches.size >= 2) {
      return { role: "design", confidence: 0.78, reason: "heuristic_design_multi_cue" };
    }
  }

  // 4. Cheap & fast for short, clearly trivial asks (never override complex coding work).
  if (prompt.length <= 220 && CHEAP_FAST_STRONG_RE.test(prompt) && !COMPLEX_WORK_RE.test(prompt)) {
    return { role: "cheap-fast", confidence: 0.8, reason: "heuristic_cheap_fast" };
  }

  return { role: "primary", confidence: 0.5, reason: "default_primary" };
}

/**
 * Classifies an Auto thread's Turn-1 opening prompt into a Model Router role
 * within a snappy latency budget (default 1500 ms). High-confidence heuristics
 * fast-return immediately; timeout, error, or low confidence falls back cleanly
 * to a medium-confidence heuristic or `"primary"`.
 */
export async function classifyTurn1Role(
  rawPrompt: string,
  options: ClassifyTurn1Options = {},
): Promise<Turn1Classification> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const minConfidence = options.minConfidence ?? CLASSIFY_MIN_CONFIDENCE;
  const timeoutMs = Math.max(1, Math.min(CLASSIFY_MAX_TIMEOUT_MS, options.timeoutMs ?? CLASSIFY_TIMEOUT_MS));
  const prompt = (rawPrompt ?? "").trim();

  if (!prompt) {
    return {
      role: "primary",
      confidence: 0,
      source: "fallback",
      reason: "empty_prompt",
      elapsedMs: Math.max(0, now() - startedAt),
      timedOut: false,
    };
  }

  const heuristic = heuristicClassifyTurn1(prompt);
  if (heuristic.role !== "primary" && heuristic.confidence >= HEURISTIC_FAST_RETURN_CONFIDENCE) {
    return {
      role: heuristic.role,
      confidence: heuristic.confidence,
      source: "heuristic",
      reason: heuristic.reason,
      elapsedMs: Math.max(0, now() - startedAt),
      timedOut: false,
    };
  }

  if (options.modelClassifier) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;

    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });

    try {
      const modelPromise = Promise.resolve().then(() =>
        options.modelClassifier!({ prompt: prompt.slice(0, 4000), signal: controller.signal }),
      );
      // Swallow late rejections after timeout/abort so Node never emits unhandledRejection.
      modelPromise.catch(() => {});

      const modelResult = await Promise.race([modelPromise, timeoutPromise]);

      if (timedOut) {
        if (heuristic.role !== "primary" && heuristic.confidence >= minConfidence) {
          return {
            role: heuristic.role,
            confidence: heuristic.confidence,
            source: "heuristic",
            reason: heuristic.reason,
            elapsedMs: Math.max(0, now() - startedAt),
            timedOut: true,
          };
        }
        return {
          role: "primary",
          confidence: 0,
          source: "fallback",
          reason: "classifier_timeout",
          elapsedMs: Math.max(0, now() - startedAt),
          timedOut: true,
        };
      }

      if (modelResult && typeof modelResult.role === "string" && isRouterRole(modelResult.role)) {
        const confidence = typeof modelResult.confidence === "number" && Number.isFinite(modelResult.confidence)
          ? Math.max(0, Math.min(1, modelResult.confidence))
          : 0.75;
        if (confidence >= minConfidence) {
          return {
            role: modelResult.role,
            confidence,
            source: "model",
            reason: modelResult.reason?.trim() || `model_${modelResult.role}`,
            elapsedMs: Math.max(0, now() - startedAt),
            timedOut: false,
          };
        }
        if (heuristic.role !== "primary" && heuristic.confidence >= minConfidence) {
          return {
            role: heuristic.role,
            confidence: heuristic.confidence,
            source: "heuristic",
            reason: heuristic.reason,
            elapsedMs: Math.max(0, now() - startedAt),
            timedOut: false,
          };
        }
        return {
          role: "primary",
          confidence,
          source: "fallback",
          reason: "low_confidence",
          elapsedMs: Math.max(0, now() - startedAt),
          timedOut: false,
        };
      }
    } catch {
      if (heuristic.role !== "primary" && heuristic.confidence >= minConfidence) {
        return {
          role: heuristic.role,
          confidence: heuristic.confidence,
          source: "heuristic",
          reason: heuristic.reason,
          elapsedMs: Math.max(0, now() - startedAt),
          timedOut: false,
        };
      }
      return {
        role: "primary",
        confidence: 0,
        source: "fallback",
        reason: "classifier_error",
        elapsedMs: Math.max(0, now() - startedAt),
        timedOut: false,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  if (heuristic.role !== "primary" && heuristic.confidence >= minConfidence) {
    return {
      role: heuristic.role,
      confidence: heuristic.confidence,
      source: "heuristic",
      reason: heuristic.reason,
      elapsedMs: Math.max(0, now() - startedAt),
      timedOut: false,
    };
  }

  return {
    role: "primary",
    confidence: heuristic.confidence,
    source: "fallback",
    reason: heuristic.reason,
    elapsedMs: Math.max(0, now() - startedAt),
    timedOut: false,
  };
}
