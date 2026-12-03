// A long made-up news brief: tests, the staged demo and screenshots. Every name, story and link is invented.
import type { FeedPublishSpec } from "../contract";

const story = (title: string, summary: string, source: string, ...links: [string, string][]) =>
  ({ title, summary, source, links: links.map(([label, url]) => ({ label, url })) });

export const LONG_BRIEF: Omit<FeedPublishSpec, "key"> = {
  kind: "brief",
  title: "Morning brief · Thu Dec 3",
  summary: "Open-weight models, a chip export update and two security fixes worth a look.",
  reason: "Your daily brief",
  payload: {
    lead: "An open 70B model tops the coding leaderboard, and the new export rules land next week.",
    sections: [
      { label: "AI labs", accent: "violet", items: [
        story("Northwind releases an open 70B coding model", "It beats last month's leader on **three of four** coding suites and ships under a permissive license. Weights and a [technical report](https://example.com/northwind/report) are out today.", "Northwind blog", ["Announcement", "https://example.com/northwind"], ["Weights", "https://example.com/northwind/weights"]),
        story("Lumen Labs cuts API prices by 40%", "The cut applies to the small and medium tiers. Batch calls drop *another* 50% overnight.", "Lumen pricing page", ["Pricing", "https://example.com/lumen/pricing"]),
        story("A new eval for long agent runs", "Researchers propose `long-horizon-bench`, 120 tasks that each take an agent over an hour. Current models finish about a third.", "arXiv", ["Paper", "https://example.com/papers/long-horizon"], ["Code", "https://example.com/code/long-horizon"]),
        story("Kestrel open-sources its tokenizer", "A byte-level tokenizer tuned for code and CJK text, with a 15% shorter average sequence on mixed repositories.", "Kestrel on X", ["Thread", "https://example.com/kestrel/thread"]),
      ] },
      { label: "Abroad", accent: "blue", items: [
        story("Harbor AI ships a 1M-token context model", "Priced at a fifth of comparable models. Local developers report strong retrieval but slower first tokens.", "Tech press", ["Story", "https://example.com/harbor"]),
        story("A national compute fund opens applications", "Startups can apply for subsidized GPU hours from January; the first round covers **2,000** teams.", "Ministry notice", ["Notice", "https://example.com/compute-fund"]),
        story("Developers debate a new agent framework", "Forum threads compare it with the older orchestration libraries: easier tools, weaker tracing.", "Developer forum", ["Thread", "https://example.com/forum/agents"]),
      ] },
      { label: "Policy", accent: "amber", items: [
        story("Chip export rules take effect Dec 10", "The update tightens limits on high-bandwidth memory and adds licensing for cloud access. Vendors expect *some* delays.", "Federal register", ["Rule text", "https://example.com/rules/export"], ["Analysis", "https://example.com/analysis/export"]),
        story("A draft AI disclosure bill clears committee", "It would require labels on synthetic media in political ads from next summer.", "Statehouse news", ["Bill", "https://example.com/bill/ai-disclosure"]),
      ] },
      { label: "Security", accent: "red", items: [
        story("Patch your SSH agent forwarding", "A flaw lets a malicious server reuse forwarded keys. Fixed in **9.9p2**; turn forwarding off until you update.", "Security advisory", ["Advisory", "https://example.com/advisory/ssh"]),
        story("A popular npm package shipped a token stealer", "Version 4.2.1 of a logging helper was compromised for six hours. Check lockfiles for it.", "Package registry", ["Report", "https://example.com/report/npm"], ["Check script", "https://example.com/check/npm"]),
      ] },
      { label: "Markets", accent: "green", items: [
        story("GPU rental prices fall again", "Spot H-class hours are down 18% this quarter as new capacity comes online.", "Compute index", ["Index", "https://example.com/compute-index"]),
        story("Two AI infrastructure IPOs filed", "Both list in Q1; one sells inference hardware, the other a vector database.", "Markets desk"),
      ] },
      { label: "Outside my lane", accent: "gray", items: [
        story("A new e-ink tablet with a color screen", "Thinner than last year's and with a pen that needs no charging.", "Gadget review", ["Review", "https://example.com/review/eink"]),
      ] },
    ],
  },
};
