import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pluginsRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(pluginsRoot, "..");
const desktopPackagesDir = path.join(repoRoot, "desktop", "packages");
const iosSharedDir = path.join(repoRoot, "ios", "Shared");
const fixturesPath = path.join(repoRoot, "ios", "Tests", "Fixtures", "core-api-payloads.json");

// Resolve desktop workspace packages and zod directly from plugins/node_modules so
// this check runs cleanly in worktrees without desktop/node_modules installed.
const zodUrl = pathToFileURL(path.join(pluginsRoot, "node_modules", "zod", "index.js")).href;
const honoStubUrl =
  "data:text/javascript,export const hc = () => {}; export class Hono {} export default {};";
const packageExportsCache = new Map();

function resolveDesktopWorkspacePackage(specifier) {
  const rest = specifier.slice("@bb/".length);
  const slash = rest.indexOf("/");
  const pkgName = slash === -1 ? rest : rest.slice(0, slash);
  const subpath = slash === -1 ? "." : `./${rest.slice(slash + 1)}`;

  let exportsMap = packageExportsCache.get(pkgName);
  if (!exportsMap) {
    const pkgJsonPath = path.join(desktopPackagesDir, pkgName, "package.json");
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    exportsMap = pkgJson.exports ?? {};
    packageExportsCache.set(pkgName, exportsMap);
  }

  const entry = exportsMap[subpath];
  const rel =
    typeof entry === "string"
      ? entry
      : (entry?.source ?? entry?.default ?? "./src/index.ts");
  return pathToFileURL(path.join(desktopPackagesDir, pkgName, rel)).href;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "zod") {
      return { url: zodUrl, shortCircuit: true };
    }
    if (specifier === "hono" || specifier === "hono/client") {
      return { url: honoStubUrl, shortCircuit: true };
    }
    if (specifier.startsWith("@bb/")) {
      return { url: resolveDesktopWorkspacePackage(specifier), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

/**
 * Extract all Codable/Decodable structs (including nested structs) and their
 * stored properties from a Swift source file.
 *
 * Returns Map<string, Array<{ name: string, optional: boolean }>>
 */
function parseSwiftStructs(source) {
  const lines = source.split(/\r?\n/);
  const structs = new Map();
  const stack = [];
  let depth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\/\/.*$/, "");
    const structWithConformances = line.match(
      /^\s*(?:public|internal|private|fileprivate)?\s*struct\s+([A-Za-z_][A-Za-z0-9_]*)(?:<[^>]+>)?\s*:\s*([^{]+)\{/,
    );
    const plainStruct =
      !structWithConformances &&
      line.match(
        /^\s*(?:public|internal|private|fileprivate)?\s*struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/,
      );

    const opens = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;

    if (structWithConformances || plainStruct) {
      const name = (structWithConformances || plainStruct)[1];
      const conformances = structWithConformances ? structWithConformances[2] : "";
      const isDecodable = /\b(?:Codable|Decodable)\b/.test(conformances);
      const parentPath = stack.filter((entry) => entry.kind === "struct").map((entry) => entry.name);
      const fullName = [...parentPath, name].join(".");
      if (isDecodable && !structs.has(fullName)) {
        structs.set(fullName, []);
      }
      stack.push({ kind: "struct", name, fullName, startDepth: depth, isDecodable });
      depth += opens - closes;

      // Handle single-line struct declarations: `public struct Outcome: Codable { public var id: String? }`
      if (opens === closes) {
        const inner = line.slice(line.indexOf("{") + 1, line.lastIndexOf("}"));
        for (const part of inner.split(";")) {
          const propMatch = part.match(/\b(?:var|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^={]+)/);
          if (propMatch && isDecodable) {
            const typeStr = propMatch[2].trim();
            structs.get(fullName).push({ name: propMatch[1], optional: typeStr.endsWith("?") });
          }
        }
        stack.pop();
      }
      continue;
    }

    const top = stack[stack.length - 1];
    if (top && top.kind === "struct" && top.isDecodable && depth === top.startDepth + 1) {
      if (!/\bstatic\b/.test(line) && !line.includes("{")) {
        const propMatch = line.match(
          /^\s*(?:public|internal|private|fileprivate)?\s*(?:var|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^\s=]+(?:\s*<[^>]+>)?\??)/,
        );
        if (propMatch) {
          const nextLine = (lines[i + 1] ?? "").trim();
          if (!nextLine.startsWith("{")) {
            const typeStr = propMatch[2].trim();
            structs.get(top.fullName).push({
              name: propMatch[1],
              optional: typeStr.endsWith("?"),
            });
          }
        }
      }
    }

    depth += opens - closes;
    while (stack.length > 0 && depth <= stack[stack.length - 1].startDepth) {
      stack.pop();
    }
  }

  return structs;
}

function getSchemaDef(schema) {
  return schema?._zod?.def ?? schema?._def ?? null;
}

function getSchemaKeys(schema) {
  const keys = new Set();
  const seen = new Set();

  function walk(node) {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const def = getSchemaDef(node);
    if (!def) return;
    const type = def.type ?? def.typeName;
    if (type === "object" || type === "ZodObject") {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape;
      if (shape) {
        for (const key of Object.keys(shape)) keys.add(key);
      }
    } else if (
      type === "union" ||
      type === "discriminatedUnion" ||
      type === "ZodUnion" ||
      type === "ZodDiscriminatedUnion"
    ) {
      for (const option of def.options ?? []) walk(option);
    } else if (type === "intersection" || type === "ZodIntersection") {
      walk(def.left);
      walk(def.right);
    } else if (
      ["optional", "nullable", "default", "readonly", "catch", "prefault"].includes(type)
    ) {
      walk(def.innerType);
    } else if (type === "pipe" || type === "transform") {
      walk(def.in);
      walk(def.out);
    } else if (type === "lazy") {
      walk(def.getter?.());
    }
  }

  walk(schema);
  return keys;
}

function getFieldSchemas(schema, fieldName) {
  const results = [];
  const seen = new Set();

  function walk(node) {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const def = getSchemaDef(node);
    if (!def) return;
    const type = def.type ?? def.typeName;
    if (type === "object" || type === "ZodObject") {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape;
      if (shape && fieldName in shape) results.push(shape[fieldName]);
    } else if (
      type === "union" ||
      type === "discriminatedUnion" ||
      type === "ZodUnion" ||
      type === "ZodDiscriminatedUnion"
    ) {
      for (const option of def.options ?? []) walk(option);
    } else if (type === "intersection" || type === "ZodIntersection") {
      walk(def.left);
      walk(def.right);
    } else if (
      ["optional", "nullable", "default", "readonly", "catch", "prefault"].includes(type)
    ) {
      walk(def.innerType);
    } else if (type === "pipe" || type === "transform") {
      walk(def.in);
      walk(def.out);
    } else if (type === "lazy") {
      walk(def.getter?.());
    }
  }

  walk(schema);
  return results;
}

function unwrapArrayElements(schemas) {
  const out = [];
  for (const schema of schemas) {
    let cur = schema;
    while (cur) {
      const def = getSchemaDef(cur);
      if (!def) break;
      if (["optional", "nullable", "default", "readonly", "catch", "prefault"].includes(def.type)) {
        cur = def.innerType;
      } else if (def.type === "array") {
        out.push(def.element);
        break;
      } else {
        break;
      }
    }
  }
  return out;
}

function importDesktopModule(relPath) {
  return import(pathToFileURL(path.join(desktopPackagesDir, relPath)).href);
}

const [threads, projects, hosts, system, plugins, shared, timeline, domain] = await Promise.all([
  importDesktopModule("server-contract/src/api/threads.ts"),
  importDesktopModule("server-contract/src/api/projects.ts"),
  importDesktopModule("server-contract/src/api/hosts.ts"),
  importDesktopModule("server-contract/src/api/system.ts"),
  importDesktopModule("server-contract/src/api/plugins.ts"),
  importDesktopModule("server-contract/src/api/shared.ts"),
  importDesktopModule("server-contract/src/thread-timeline.ts"),
  import("@bb/domain"),
]);

// Declarative mapping from every core /api/v1/* Swift Decodable/Codable struct
// to its authoritative desktop/packages/server-contract Zod schema(s).
const MODEL_CHECKS = [
  {
    file: "Models.swift",
    struct: "ThreadEntry",
    schemaName: "threadListEntrySchema | threadResponseSchema",
    schemas: [domain.threadListEntrySchema, threads.threadResponseSchema],
    checkRequiredAcrossAll: true,
  },
  {
    file: "Models.swift",
    struct: "ThreadEntry.Runtime",
    schemaName: "threadListEntrySchema.runtime",
    schemas: getFieldSchemas(domain.threadListEntrySchema, "runtime"),
  },
  {
    file: "Models.swift",
    struct: "TimelineRow",
    schemaName: "timelineRowSchema",
    schemas: [timeline.timelineRowSchema],
  },
  {
    file: "Models.swift",
    struct: "TimelineRow.SystemMessageSubject",
    schemaName: "systemMessageSubjectSchema",
    schemas: [domain.systemMessageSubjectSchema],
  },
  {
    file: "Models.swift",
    struct: "TimelineRow.SystemMessageSubject.Outcome",
    schemaName: "systemMessageSubjectSchema.outcomes[]",
    schemas: unwrapArrayElements(getFieldSchemas(domain.systemMessageSubjectSchema, "outcomes")),
  },
  {
    file: "Models.swift",
    struct: "TimelineRow.FileChange",
    schemaName: "timelineRowSchema.change",
    schemas: getFieldSchemas(timeline.timelineRowSchema, "change"),
  },
  {
    file: "Models.swift",
    struct: "TimelineRow.FileChange.Stats",
    schemaName: "timelineRowSchema.change.diffStats",
    schemas: getFieldSchemas(timeline.timelineRowSchema, "change").flatMap((s) =>
      getFieldSchemas(s, "diffStats"),
    ),
  },
  {
    file: "Models.swift",
    struct: "TimelineRow.Attachments",
    schemaName: "timelineConversationAttachmentsSchema",
    schemas: [timeline.timelineConversationAttachmentsSchema],
  },
  {
    file: "Models.swift",
    struct: "TimelineRow.Presentation",
    schemaName: "threadEventItemPresentationSchema",
    schemas: [domain.threadEventItemPresentationSchema],
  },
  {
    file: "Models.swift",
    struct: "TimelineRow.Presentation.Label",
    schemaName: "threadEventItemPresentationSchema.label",
    schemas: getFieldSchemas(domain.threadEventItemPresentationSchema, "label"),
  },
  {
    file: "Models.swift",
    struct: "TimelineCursor",
    schemaName: "timelinePaginationCursorSchema",
    schemas: [threads.timelinePaginationCursorSchema],
  },
  {
    file: "Models.swift",
    struct: "TimelinePage",
    schemaName: "threadTimelineReadResponseSchema",
    schemas: [threads.threadTimelineReadResponseSchema],
    allowlist: {
      goal:
        "Legacy top-level goal field removed upstream in favor of extensionStates[\"provider-codex/goal\"]; kept optional for older servers until iOS migrates to extensionStates.",
    },
  },
  {
    file: "Models.swift",
    struct: "TimelinePage.PageInfo",
    schemaName: "timelinePageMetadataSchema",
    schemas: [threads.timelinePageMetadataSchema],
    allowlist: {
      hasOlderRows:
        "Backwards-compat optional fallback for older bb servers; newer servers omit hasOlderRows and signal older history via non-nil olderCursor (see TimelinePage.PageInfo.hasOlder).",
    },
  },
  {
    file: "Models.swift",
    struct: "TimelinePage.Delta",
    schemaName: "timelineDeltaSchema",
    schemas: [threads.timelineDeltaSchema],
  },
  {
    file: "Models.swift",
    struct: "Thinking",
    schemaName: "activeThinkingSchema",
    schemas: [domain.activeThinkingSchema],
  },
  {
    file: "Models.swift",
    struct: "Todos",
    schemaName: "threadTimelinePendingTodosSchema",
    schemas: [domain.threadTimelinePendingTodosSchema],
  },
  {
    file: "Models.swift",
    struct: "Todos.Item",
    schemaName: "threadTimelinePendingTodosSchema.items[]",
    schemas: unwrapArrayElements(getFieldSchemas(domain.threadTimelinePendingTodosSchema, "items")),
  },
  {
    file: "Models.swift",
    struct: "PromptMode",
    schemaName: "threadTimelineActivePromptModeSchema",
    schemas: [domain.threadTimelineActivePromptModeSchema],
  },
  {
    file: "Models.swift",
    struct: "BackgroundWork",
    schemaName: "timelineWorkflowWorkRowSchema",
    schemas: [timeline.timelineWorkflowWorkRowSchema],
  },
  {
    file: "Models.swift",
    struct: "ModelFallback",
    schemaName: "threadTimelineModelFallbackSchema",
    schemas: [domain.threadTimelineModelFallbackSchema],
  },
  {
    file: "Models.swift",
    struct: "ContextUsage",
    schemaName: "threadContextWindowUsageSchema",
    schemas: [shared.threadContextWindowUsageSchema],
  },
  {
    file: "Models.swift",
    struct: "QueuedMessage",
    schemaName: "threadQueuedMessageSchema",
    schemas: [domain.threadQueuedMessageSchema],
  },
  {
    file: "Models.swift",
    struct: "QueuedMessage.Input",
    schemaName: "threadQueuedMessageSchema.content[]",
    schemas: unwrapArrayElements(getFieldSchemas(domain.threadQueuedMessageSchema, "content")),
  },
  {
    file: "Models.swift",
    struct: "QueuedMessage.WaitingOn",
    schemaName: "threadQueuedMessageSchema.waitingOn",
    schemas: getFieldSchemas(domain.threadQueuedMessageSchema, "waitingOn"),
  },
  {
    file: "Models.swift",
    struct: "QueuedMessage.Payload",
    schemaName: "threadQueuedMessageSchema.payload",
    schemas: getFieldSchemas(domain.threadQueuedMessageSchema, "payload"),
  },
  {
    file: "Models.swift",
    struct: "SendResult",
    schemaName: "sendMessageResponseSchema",
    schemas: [threads.sendMessageResponseSchema],
  },
  {
    file: "Models.swift",
    struct: "ThreadSearchResults",
    schemaName: "threadSearchResponseSchema",
    schemas: [threads.threadSearchResponseSchema],
  },
  {
    file: "Models.swift",
    struct: "ThreadSearchResults.Group",
    schemaName: "threadSearchResultGroupSchema",
    schemas: [threads.threadSearchResultGroupSchema],
  },
  {
    file: "Models.swift",
    struct: "ThreadSearchResults.Hit",
    schemaName: "threadSearchResultSchema",
    schemas: [threads.threadSearchResultSchema],
  },
  {
    file: "Models.swift",
    struct: "ThreadSearchResults.Match",
    schemaName: "threadSearchMatchSchema",
    schemas: [threads.threadSearchMatchSchema],
  },
  {
    file: "Models.swift",
    struct: "ExecutionChoice",
    schemaName: "projectExecutionDefaultsSchema",
    schemas: [domain.projectExecutionDefaultsSchema],
  },
  {
    file: "Models.swift",
    struct: "ExecutionOptions",
    schemaName: "systemExecutionOptionsResponseSchema",
    schemas: [system.systemExecutionOptionsResponseSchema],
  },
  {
    file: "Models.swift",
    struct: "ExecutionOptions.Provider",
    schemaName: "systemExecutionOptionsResponseSchema.providers[]",
    schemas: unwrapArrayElements(
      getFieldSchemas(system.systemExecutionOptionsResponseSchema, "providers"),
    ),
  },
  {
    file: "Models.swift",
    struct: "ExecutionOptions.Provider.Capabilities",
    schemaName: "systemExecutionOptionsResponseSchema.providers[].capabilities",
    schemas: unwrapArrayElements(
      getFieldSchemas(system.systemExecutionOptionsResponseSchema, "providers"),
    ).flatMap((s) => getFieldSchemas(s, "capabilities")),
  },
  {
    file: "Models.swift",
    struct: "ExecutionOptions.Model",
    schemaName: "systemExecutionOptionsResponseSchema.models[]",
    schemas: unwrapArrayElements(
      getFieldSchemas(system.systemExecutionOptionsResponseSchema, "models"),
    ),
  },
  {
    file: "Models.swift",
    struct: "ExecutionOptions.Model.Effort",
    schemaName: "systemExecutionOptionsResponseSchema.models[].supportedReasoningEfforts[]",
    schemas: unwrapArrayElements(
      getFieldSchemas(system.systemExecutionOptionsResponseSchema, "models"),
    ).flatMap((s) => unwrapArrayElements(getFieldSchemas(s, "supportedReasoningEfforts"))),
  },
  {
    file: "Models.swift",
    struct: "Project",
    schemaName: "projectSchema",
    schemas: [domain.projectSchema],
  },
  {
    file: "Models.swift",
    struct: "SidebarBootstrap",
    schemaName: "sidebarBootstrapResponseSchema",
    schemas: [projects.sidebarBootstrapResponseSchema],
  },
  {
    file: "Models.swift",
    struct: "SidebarBootstrap.Section",
    schemaName: "sidebarBootstrapResponseSchema.sections[]",
    schemas: unwrapArrayElements(
      getFieldSchemas(projects.sidebarBootstrapResponseSchema, "sections"),
    ),
  },
  {
    file: "Models.swift",
    struct: "SidebarBootstrap.ProjectThreads",
    schemaName: "sidebarBootstrapResponseSchema.projects[]",
    schemas: unwrapArrayElements(
      getFieldSchemas(projects.sidebarBootstrapResponseSchema, "projects"),
    ),
  },
  {
    file: "Projects.swift",
    struct: "BBHost",
    schemaName: "hostSchema",
    schemas: [domain.hostSchema],
  },
  {
    file: "Projects.swift",
    struct: "BBHost.Lifecycle",
    schemaName: "hostSchema.lifecycle",
    schemas: getFieldSchemas(domain.hostSchema, "lifecycle"),
  },
  {
    file: "Projects.swift",
    struct: "HostDirectoryListing",
    schemaName: "hostDirectoryListingSchema",
    schemas: [hosts.hostDirectoryListingSchema],
  },
  {
    file: "Projects.swift",
    struct: "HostDirectoryListing.Entry",
    schemaName: "hostDirectoryEntrySchema",
    schemas: [hosts.hostDirectoryEntrySchema],
  },
  {
    file: "ThreadEnvironments.swift",
    struct: "ThreadEnvironment",
    schemaName: "environmentSchema",
    schemas: [domain.environmentSchema],
  },
  {
    file: "Files.swift",
    struct: "WorkspacePath",
    schemaName: "workspacePathEntrySchema",
    schemas: [shared.workspacePathEntrySchema],
  },
  {
    file: "Interactions.swift",
    struct: "PendingInteraction",
    schemaName: "pendingInteractionSchema",
    schemas: [domain.pendingInteractionSchema],
  },
  {
    file: "Interactions.swift",
    struct: "PendingInteraction.Origin",
    schemaName: "pendingInteractionSchema.origin",
    schemas: getFieldSchemas(domain.pendingInteractionSchema, "origin"),
  },
  {
    file: "Interactions.swift",
    struct: "InteractionPayload",
    schemaName: "pendingInteractionSchema.payload",
    schemas: getFieldSchemas(domain.pendingInteractionSchema, "payload"),
  },
  {
    file: "Interactions.swift",
    struct: "ApprovalSubject",
    schemaName: "pendingInteractionSchema.payload.subject",
    schemas: getFieldSchemas(domain.pendingInteractionSchema, "payload").flatMap((s) =>
      getFieldSchemas(s, "subject"),
    ),
  },
  {
    file: "Interactions.swift",
    struct: "InteractionQuestion",
    schemaName: "pendingInteractionUserQuestionQuestionSchema",
    schemas: [domain.pendingInteractionUserQuestionQuestionSchema],
  },
  {
    file: "Interactions.swift",
    struct: "InteractionQuestion.Option",
    schemaName: "pendingInteractionUserQuestionQuestionSchema.options[]",
    schemas: unwrapArrayElements(
      getFieldSchemas(domain.pendingInteractionUserQuestionQuestionSchema, "options"),
    ),
  },
  {
    file: "ThreadExtras.swift",
    struct: "PromptHistoryEntry",
    schemaName: "promptHistoryEntrySchema",
    schemas: [domain.promptHistoryEntrySchema],
  },
  {
    file: "PluginStatus.swift",
    struct: "InstalledPlugin",
    schemaName: "installedPluginSchema",
    schemas: [plugins.installedPluginSchema],
  },
  {
    file: "ComposerCommands.swift",
    struct: "ComposerCommand",
    schemaName: "providerCommandSchema",
    schemas: [projects.providerCommandSchema],
  },
  {
    file: "ComposerCommands.swift",
    struct: "ThreadContextReport",
    schemaName: "threadContextResponseSchema",
    schemas: [shared.threadContextResponseSchema],
  },
  {
    file: "ComposerCommands.swift",
    struct: "ThreadContextReport.Usage",
    schemaName: "threadContextWindowUsageSchema",
    schemas: [shared.threadContextWindowUsageSchema],
  },
  {
    file: "ComposerCommands.swift",
    struct: "ThreadContextReport.Snapshot",
    schemaName: "threadContextWindowUsageSchema.snapshot",
    schemas: getFieldSchemas(shared.threadContextWindowUsageSchema, "snapshot"),
  },
  {
    file: "ComposerCommands.swift",
    struct: "ThreadContextReport.Category",
    schemaName: "threadContextWindowUsageSchema.snapshot.categories[]",
    schemas: getFieldSchemas(shared.threadContextWindowUsageSchema, "snapshot").flatMap((s) =>
      unwrapArrayElements(getFieldSchemas(s, "categories")),
    ),
  },
  {
    file: "ComposerCommands.swift",
    struct: "ThreadContextReport.Entry",
    schemaName: "threadContextWindowUsageSchema.snapshot.categories[].entries[]",
    schemas: getFieldSchemas(shared.threadContextWindowUsageSchema, "snapshot").flatMap((s) =>
      unwrapArrayElements(getFieldSchemas(s, "categories")).flatMap((c) =>
        unwrapArrayElements(getFieldSchemas(c, "entries")),
      ),
    ),
  },
  {
    file: "Mentions.swift",
    struct: "ThreadExecution",
    schemaName: "projectExecutionDefaultsSchema",
    schemas: [domain.projectExecutionDefaultsSchema],
  },
];

// Schemas available for validating ios/Tests/Fixtures/core-api-payloads.json
const FIXTURE_SCHEMAS = {
  threadTimelineResponseSchema: threads.threadTimelineResponseSchema,
  threadTimelineDeltaResponseSchema: threads.threadTimelineDeltaResponseSchema,
  threadTimelineReadResponseSchema: threads.threadTimelineReadResponseSchema,
  threadListResponseSchema: threads.threadListResponseSchema,
  threadResponseSchema: threads.threadResponseSchema,
  projectListResponseSchema: domain.projectSchema.array(),
  threadQueuedMessageListResponseSchema: threads.threadQueuedMessageListResponseSchema,
  threadSearchResponseSchema: threads.threadSearchResponseSchema,
  sidebarBootstrapResponseSchema: projects.sidebarBootstrapResponseSchema,
  systemExecutionOptionsResponseSchema: system.systemExecutionOptionsResponseSchema,
  sendMessageResponseSchema: threads.sendMessageResponseSchema,
};

const errors = [];
const parsedFiles = new Map();
let totalFieldsChecked = 0;

for (const check of MODEL_CHECKS) {
  let structs = parsedFiles.get(check.file);
  if (!structs) {
    const filePath = path.join(iosSharedDir, check.file);
    structs = parseSwiftStructs(readFileSync(filePath, "utf8"));
    parsedFiles.set(check.file, structs);
  }

  const props = structs.get(check.struct);
  if (!props) {
    errors.push(
      `Missing Swift struct ios/Shared/${check.file} :: ${check.struct} (expected for ${check.schemaName})`,
    );
    continue;
  }

  if (!check.schemas || check.schemas.length === 0 || check.schemas.some((s) => !s)) {
    errors.push(
      `Missing server-contract Zod schema ${check.schemaName} for ios/Shared/${check.file} :: ${check.struct}`,
    );
    continue;
  }

  const perSchemaKeys = check.schemas.map((s) => getSchemaKeys(s));
  const unionKeys = new Set();
  for (const keySet of perSchemaKeys) {
    for (const key of keySet) unionKeys.add(key);
  }

  if (unionKeys.size === 0) {
    errors.push(
      `Extracted 0 keys from server-contract schema ${check.schemaName} for ios/Shared/${check.file} :: ${check.struct}`,
    );
    continue;
  }

  const allowlist = check.allowlist ?? {};
  const propNames = new Set(props.map((p) => p.name));

  for (const prop of props) {
    totalFieldsChecked += 1;
    if (prop.name in allowlist) continue;

    if (!unionKeys.has(prop.name)) {
      errors.push(
        `Core API drift: ios/Shared/${check.file} :: ${check.struct}.${prop.name} (${prop.optional ? "optional" : "required"}) does not exist on server-contract schema ${check.schemaName}`,
      );
      continue;
    }

    if (check.checkRequiredAcrossAll && !prop.optional) {
      for (let idx = 0; idx < perSchemaKeys.length; idx += 1) {
        if (!perSchemaKeys[idx].has(prop.name)) {
          errors.push(
            `Core API drift: required field ios/Shared/${check.file} :: ${check.struct}.${prop.name} is missing on schema #${idx + 1} of ${check.schemaName}`,
          );
        }
      }
    }
  }

  for (const allowedField of Object.keys(allowlist)) {
    if (!propNames.has(allowedField)) {
      errors.push(
        `Stale allowlist entry: ${check.struct}.${allowedField} no longer exists in ios/Shared/${check.file}`,
      );
    } else if (unionKeys.has(allowedField)) {
      errors.push(
        `Stale allowlist entry: ${check.struct}.${allowedField} exists again on ${check.schemaName}; remove it from allowlist`,
      );
    }
  }
}

// Validate ios/Tests/Fixtures/core-api-payloads.json against real server-contract Zod schemas.
let fixtureCount = 0;
try {
  const fixtures = JSON.parse(readFileSync(fixturesPath, "utf8"));
  if (!Array.isArray(fixtures) || fixtures.length === 0) {
    errors.push(`Expected non-empty array in ${path.relative(repoRoot, fixturesPath)}`);
  } else {
    const seenIds = new Set();
    for (const fixture of fixtures) {
      fixtureCount += 1;
      if (!fixture.id || typeof fixture.id !== "string") {
        errors.push(`Fixture #${fixtureCount} is missing a string id`);
        continue;
      }
      if (seenIds.has(fixture.id)) {
        errors.push(`Duplicate fixture id "${fixture.id}" in core-api-payloads.json`);
      }
      seenIds.add(fixture.id);

      const schema = FIXTURE_SCHEMAS[fixture.schema];
      if (!schema) {
        errors.push(
          `Fixture "${fixture.id}" references unknown server-contract schema "${fixture.schema}"`,
        );
        continue;
      }

      const parsed = schema.safeParse(fixture.payload);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .slice(0, 6)
          .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
          .join("; ");
        errors.push(
          `Fixture "${fixture.id}" failed ${fixture.schema} validation: ${issues}`,
        );
      }
    }
  }
} catch (error) {
  errors.push(
    `Failed to read ${path.relative(repoRoot, fixturesPath)}: ${error instanceof Error ? error.message : String(error)}`,
  );
}

if (errors.length > 0) {
  console.error("Core /api/v1/* API contract check failed:\n");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Checked ${MODEL_CHECKS.length} iOS core API structs (${totalFieldsChecked} fields) and ${fixtureCount} core API fixtures against desktop/packages/server-contract.`,
);
