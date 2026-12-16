// What the agents are told: the instructions every thread gets (end an
// answer with what you noticed, or with the Next row).
import { NEXT_DIRECTIVE, NEXT_LIMITS } from "./next";
import { DIRECTIVE, MAX_ITEMS } from "./shared";

/** `bb.agents.configure` truncates instructions past this. */
export const INSTRUCTIONS_LIMIT = 4096;

export function exploreInstructions(): string {
  return [
    "Explore is on. When your answer involved reading code and you noticed things along the way that are genuinely worth a closer look, end your message with one line listing them:",
    `::${DIRECTIVE}{items="🐛 Retry backoff disagrees in billing|🏗️ How the job queue works"}`,
    `Rules: 1 to ${MAX_ITEMS} items separated by |. Each item is one emoji, a space, and a specific label of at most 8 words that says what the user would find, such as "Cache keys ignore the tenant id", never "Learn more about caching". Pick things you saw but didn't cover in your answer: files you read but didn't cite, suspicious code, the subsystem everything here rests on, or recent changes.`,
    "Emoji: 🐛 suspicious or likely buggy, 🏗️ foundational subsystem, 🔗 connected code the answer depends on, 🕐 recently changed.",
    'Leave the line out when nothing is worth it; never pad it. Don\'t use double quotes or | inside a label. Put it on its own line, never inside a code block. Make it the last line.',
    "Clicking an item asks you about it in the thread.",
  ].join("\n");
}

/** The default preferred quick replies (`explore_replyItems`), in the kit so the Pages bridge reads the same default. */
export { DEFAULT_REPLIES } from "../kit/pages-contract";

/** The Next row's instructions. They replace Explore's own line. `replies` null: quick replies are off. */
export function nextInstructions({ explore, replies }: { explore: boolean; replies: readonly string[] | null }): string {
  const example = [
    `summary="You asked to add retry backoff to the billing endpoint"`,
    `tldr="Added exponential backoff (200ms–5s) to billing retries|Added 14 unit tests — all passing"`,
    ...(replies ? [`reply="👍 Ship it|🚀 Deploy to staging"`] : []),
    `do="🧪 Add integration test for 429s|✂️ Skip metrics and keep the diff small"`,
    ...(explore ? [`btw="🐛 The webhook worker also retries without waiting between tries -> Fix webhook retries ; Spin off thread"`] : []),
  ].join(" ");
  return [
    "The Next card is on. End a substantive reply with one line giving a quick briefing and next steps:",
    `::${NEXT_DIRECTIVE}{${example}}`,
    "Every attribute is optional; leave out empty ones, and leave out the whole line on trivial replies. Items inside an attribute are separated by |. Never put a straight double quote (\") or | inside an item (use ‘single’ or “curly” quotes instead) — one stray \" breaks the whole line.",
    "- summary: a brief 1-line reminder of the user's last message to jog their memory (e.g. ‘You asked to …’), under 120 chars.",
    `- tldr: 2 to ${NEXT_LIMITS.tldr} short, concrete bullet points separated by | summarizing your reply (outcomes, key findings, or decisions — no filler, no leading bullets/emoji).`,
    ...(replies
      ? [`- reply (Continue): 2 to ${NEXT_LIMITS.reply} quick replies or obvious next steps that continue the current flow. Each is an emoji, a space, and a concise label (at most 6 words) that makes sense as the user's whole reply.${replies.length ? ` Prefer these when they fit: ${replies.join(" | ")}. Write specific ones when your reply offers distinct options.` : ""}`]
      : ["- No reply attribute: the user has quick replies turned off."]),
    `- do (Expand / Cut scope): 1 to ${NEXT_LIMITS.do} concrete ways to expand scope (add tests, write up a page, spin off a follow-up) OR cut/narrow scope (skip optional parts, ship just the core fix). Each is an emoji, a space, and the instruction the user would give you. Never repeat what is already in reply.`,
    ...(explore
      ? [
          `- btw (By the way / side channel): 1 to ${NEXT_LIMITS.btw} side-channel items, bugs noticed along the way, or things the user should be aware of. Plain English, 1–2 short sentences (under 40 words) with an emoji (🐛 bug/risk, 🏗️ foundation, 🔗 connected code, 🕐 recent change, ⚠️ caveat) and optional trailing ‘-> Action 1 ; Action 2’ quick buttons.`,
        ]
      : []),
    "Put the line last, on its own line, never inside a code block. Don't also write ::reactions or ::explore lines.",
  ].join("\n");
}
