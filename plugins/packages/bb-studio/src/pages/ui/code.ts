// Code blocks: the languages the picker offers and the Shiki highlighter.
// Grammars are bundled one by one, so only these languages add weight. C++
// (half a megabyte) and Ruby and PHP (a dozen embedded grammars each) are
// left out; their code shows as plain text.
import { createCodeBlockSpec } from "@blocknote/core";
import { createHighlighterCore, type HighlighterGeneric, type LanguageInput } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

export const CODE_LANGUAGES: Record<string, { name: string; aliases?: string[] }> = {
  text: { name: "Plain text", aliases: ["txt", "plaintext", "none"] },
  typescript: { name: "TypeScript", aliases: ["ts", "mts", "cts"] },
  tsx: { name: "TSX" },
  javascript: { name: "JavaScript", aliases: ["js", "mjs", "cjs"] },
  jsx: { name: "JSX" },
  json: { name: "JSON", aliases: ["jsonc", "json5"] },
  python: { name: "Python", aliases: ["py"] },
  shellscript: { name: "Shell", aliases: ["bash", "sh", "shell", "zsh", "console"] },
  go: { name: "Go", aliases: ["golang"] },
  rust: { name: "Rust", aliases: ["rs"] },
  sql: { name: "SQL" },
  html: { name: "HTML" },
  css: { name: "CSS" },
  yaml: { name: "YAML", aliases: ["yml"] },
  markdown: { name: "Markdown", aliases: ["md"] },
  diff: { name: "Diff", aliases: ["patch"] },
  java: { name: "Java" },
  kotlin: { name: "Kotlin", aliases: ["kt"] },
  swift: { name: "Swift" },
  c: { name: "C", aliases: ["h"] },
  csharp: { name: "C#", aliases: ["cs", "c#"] },
  toml: { name: "TOML" },
  dockerfile: { name: "Dockerfile", aliases: ["docker"] },
  graphql: { name: "GraphQL", aliases: ["gql"] },
  xml: { name: "XML", aliases: ["svg"] },
};

/** The picker id for a fence language: "ts" is "typescript"; unknown is "text". */
export function codeLanguageId(language: string): string {
  const lower = language.trim().toLowerCase();
  if (lower in CODE_LANGUAGES) return lower;
  for (const [id, { aliases }] of Object.entries(CODE_LANGUAGES)) if (aliases?.includes(lower)) return id;
  return "text";
}

const LANGUAGE_LOADERS: Record<string, () => Promise<LanguageInput>> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  dockerfile: () => import("shiki/langs/docker.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
};

let highlighterPromise: Promise<HighlighterGeneric<any, any>> | null = null;

/**
 * Shared singleton highlighter for `SyntaxHighlightingExtension`.
 * Only the two themes are loaded upfront; individual TextMate grammars are
 * compiled lazily via `loadLanguage` when a code block actually uses them.
 */
export function createHighlighter(): Promise<HighlighterGeneric<any, any>> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      // A light and a dark theme, so BlockNote colours tokens for either.
      themes: [import("shiki/themes/github-light.mjs"), import("shiki/themes/github-dark.mjs")],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    })
      .then((highlighter) => {
        const rawLoadLanguage = highlighter.loadLanguage.bind(highlighter);
        const pending = new Map<string, Promise<void>>();
        const wrappedLoadLanguage = async (...langs: unknown[]) => {
          for (const lang of langs) {
            if (typeof lang === "string") {
              const id = codeLanguageId(lang);
              const loader = LANGUAGE_LOADERS[id];
              if (!loader) throw new Error(`Unsupported code language: ${lang}`);
              if (!highlighter.getLoadedLanguages().includes(id)) {
                let task = pending.get(id);
                if (!task) {
                  task = loader()
                    .then((grammar) => rawLoadLanguage(grammar))
                    .finally(() => {
                      pending.delete(id);
                    });
                  pending.set(id, task);
                }
                await task;
              }
              // BlockNote checks `getLoadedLanguages().includes(lang)`; fail if Shiki
              // didn't register the exact alias so BlockNote caches the miss once.
              if (!highlighter.getLoadedLanguages().includes(lang)) {
                throw new Error(`Code language alias not registered by grammar: ${lang}`);
              }
            } else {
              await rawLoadLanguage(lang as LanguageInput);
            }
          }
        };
        (highlighter as unknown as { loadLanguage: typeof wrappedLoadLanguage }).loadLanguage = wrappedLoadLanguage;
        return highlighter as HighlighterGeneric<any, any>;
      })
      .catch((error) => {
        highlighterPromise = null;
        throw error;
      });
  }
  return highlighterPromise;
}

const base = createCodeBlockSpec({ supportedLanguages: CODE_LANGUAGES });

/**
 * BlockNote's code block throws when a block's language isn't in the picker.
 * Agents and pasted markdown write any fence language, so the picker shows
 * the language's id, or Plain text, while the block keeps what was written.
 */
export const codeBlockSpec: typeof base = {
  ...base,
  implementation: {
    ...base.implementation,
    render(block, editor) {
      const language = codeLanguageId(block.props.language);
      const shown = language === block.props.language ? block : { ...block, props: { ...block.props, language } };
      return base.implementation.render.call(this, shown, editor);
    },
  },
};
