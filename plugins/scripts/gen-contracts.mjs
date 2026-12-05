import { existsSync } from "node:fs";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { studioSchemas } from "../packages/bb-studio/src/kit/contract.ts";
import { nativeRpcInventory } from "./native-rpc-inventory.mjs";
import { FEED_HTML_CSS } from "../packages/bb-studio/src/feed/html-style.ts";

const root = resolve(import.meta.dirname, "..");
const check = process.argv.includes("--check");
const iosApp = "../ios";
const swiftDir = `${iosApp}/Shared/Generated`;
if (!existsSync(resolve(root, iosApp))) throw new Error(`${resolve(root, iosApp)} is missing: the iOS app must sit next to plugins/.`);
if (process.argv.some((arg) => arg.startsWith("--") && arg !== "--check")) {
  throw new Error("Usage: pnpm gen:contracts [--check]");
}

const plugins = [
  ["studio", "Studio", "../packages/bb-studio/src/public-contract.ts", "rpcContract", "realtimeEvents", "swiftPinned"],
  ["mobile", "Mobile", "../packages/bb-studio-mobile/server.ts", "mobileContract"],
];

const swiftKeywords = new Set("associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private protocol public rethrows static struct subscript typealias var break case catch continue default defer do else fallthrough for guard if in repeat return switch throw try while as Any false is nil self Self super throws true where await async actor some".split(" "));
const pascal = (value) => String(value).replace(/(^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_, _sep, char) => char.toUpperCase()).replace(/[^A-Za-z0-9]/g, "") || "Value";
const identifier = (value) => {
  let name = String(value).replace(/[^A-Za-z0-9_]/g, "_");
  if (/^[0-9]/.test(name)) name = `_${name}`;
  return swiftKeywords.has(name) ? `\`${name}\`` : name;
};
const quoted = (value) => JSON.stringify(value);

async function output(path, body) {
  const file = resolve(root, path);
  if (check) {
    let old;
    try { old = await readFile(file, "utf8"); } catch { old = null; }
    if (old !== body) throw new Error(`${path} is stale. Run pnpm gen:contracts.`);
  } else {
    await mkdir(resolve(file, ".."), { recursive: true });
    await writeFile(file, body);
  }
}

function schemaOf(value, io) {
  return z.toJSONSchema(value, { io, unrepresentable: "any" });
}

async function collectSwiftReferences(iosRoot, namespace) {
  const methods = new Set();
  const channels = new Set();
  const types = new Set();
  const methodRe = new RegExp(`\\b${namespace}\\.Method\\.\`?([A-Za-z0-9_]+)\`?`, "g");
  const channelRe = new RegExp(`\\b${namespace}\\.Channel\\.\`?([A-Za-z0-9_]+)\`?`, "g");
  const typeRe = new RegExp(`\\b${namespace}\\.([A-Z][A-Za-z0-9_]*)\\b`, "g");
  const skipDirs = new Set(["Generated", "build", ".build", "BBStudio.xcodeproj"]);

  async function walk(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const fullPath = join(folder, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.name.endsWith(".swift")) {
        const text = await readFile(fullPath, "utf8");
        for (const match of text.matchAll(methodRe)) methods.add(match[1]);
        for (const match of text.matchAll(channelRe)) channels.add(match[1]);
        for (const match of text.matchAll(typeRe)) {
          if (match[1] !== "Method" && match[1] !== "Channel") types.add(match[1]);
        }
      }
    }
  }
  await walk(iosRoot);
  return { methods, channels, types };
}

function swiftSource(namespace, methods, itemSchema, events, usedRefs = null, types = {}) {
  const declarations = [];
  const usedNames = new Set();
  const defTypes = new Map();
  function unique(name) {
    let result = pascal(name);
    for (let n = 2; usedNames.has(result); n++) result = `${pascal(name)}${n}`;
    usedNames.add(result);
    return result;
  }
  function resolveRef(schema, rootSchema) {
    while (schema?.$ref) {
      if (!schema.$ref.startsWith("#/$defs/")) throw new Error(`Unsupported schema ref: ${schema.$ref}`);
      schema = rootSchema.$defs?.[schema.$ref.slice(8)];
      if (!schema) throw new Error("Missing schema definition");
    }
    return schema ?? {};
  }
  function typeFor(raw, name, rootSchema) {
    if (raw?.$ref) {
      const resolved = resolveRef(raw, rootSchema);
      const key = JSON.stringify(resolved);
      if (defTypes.has(key)) return defTypes.get(key);
      const generated = typeFor(resolved, name, rootSchema);
      defTypes.set(key, generated);
      return generated;
    }
    const schema = resolveRef(raw, rootSchema);
    const variants = schema.anyOf ?? schema.oneOf;
    if (variants) {
      const nonNull = variants.filter((part) => resolveRef(part, rootSchema).type !== "null");
      if (nonNull.length === 1) return typeFor(nonNull[0], name, rootSchema);
      return "StudioJSONValue";
    }
    if (Array.isArray(schema.type)) {
      const nonNull = schema.type.filter((type) => type !== "null");
      if (nonNull.length === 1) return typeFor({ ...schema, type: nonNull[0] }, name, rootSchema);
      return "StudioJSONValue";
    }
    if (schema.enum?.every((value) => typeof value === "string") && schema.enum.length > 0) {
      const type = unique(name);
      const cases = schema.enum.map((value, index) => ({ value, name: identifier(value) === "_" || identifier(value) === "" ? `value${index}` : identifier(value) === "unknown" ? "unknownValue" : identifier(value) }));
      if (new Set(cases.map((entry) => entry.name)).size !== cases.length) return "String";
      declarations.push(`  public enum ${type}: Sendable, Hashable, Codable {\n${cases.map(({ name }) => `    case ${name}`).join("\n")}\n    case unknown(String)\n\n    public init(from decoder: Decoder) throws {\n      let value = try decoder.singleValueContainer().decode(String.self)\n      switch value {\n${cases.map(({ value, name }) => `      case ${quoted(value)}: self = .${name}`).join("\n")}\n      default: self = .unknown(value)\n      }\n    }\n\n    public func encode(to encoder: Encoder) throws {\n      var container = encoder.singleValueContainer()\n      switch self {\n${cases.map(({ value, name }) => `      case .${name}: try container.encode(${quoted(value)})`).join("\n")}\n      case .unknown(let value): try container.encode(value)\n      }\n    }\n  }`);
      return type;
    }
    if (typeof schema.const === "string") return "String";
    if (typeof schema.const === "boolean") return "Bool";
    if (typeof schema.const === "number") return "Double";
    if (schema.type === "string") return "String";
    if (schema.type === "integer") return "Int";
    if (schema.type === "number") return "Double";
    if (schema.type === "boolean") return "Bool";
    if (schema.type === "array") return `[${typeFor(schema.items ?? {}, `${name}Item`, rootSchema)}]`;
    if (schema.type === "object" || schema.properties) {
      if (!schema.properties) {
        const value = schema.additionalProperties && typeof schema.additionalProperties === "object"
          ? typeFor(schema.additionalProperties, `${name}Value`, rootSchema) : "StudioJSONValue";
        return `[String: ${value}]`;
      }
      const type = unique(name);
      const fields = Object.entries(schema.properties).map(([key, value]) => ({
        key, property: identifier(key), type: typeFor(value, `${type}${pascal(key)}`, rootSchema),
      }));
      if (new Set(fields.map((field) => field.property)).size !== fields.length) throw new Error(`Swift property collision in ${type}`);
      const access = fields.map(({ property, type: fieldType }) => `    public var ${property}: ${fieldType}?`).join("\n");
      const init = fields.length ? `\n\n    public init(${fields.map(({ property, type: fieldType }) => `${property}: ${fieldType}? = nil`).join(", ")}) {\n${fields.map(({ property }) => `      self.${property} = ${property}`).join("\n")}\n    }` : "\n\n    public init() {}";
      const coding = fields.some(({ key, property }) => key !== property.replaceAll("`", ""))
        ? `\n\n    enum CodingKeys: String, CodingKey {\n${fields.map(({ key, property }) => `      case ${property}${key === property.replaceAll("`", "") ? "" : ` = ${quoted(key)}`}`).join("\n")}\n    }` : "";
      declarations.push(`  public struct ${type}: Sendable, Hashable, Codable {\n${access}${init}${coding}\n  }`);
      return type;
    }
    return "StudioJSONValue";
  }
  const aliases = [];
  const referencedType = (prefix) => {
    if (!usedRefs) return true;
    for (const ref of usedRefs.types) {
      if (ref === prefix || ref.startsWith(prefix)) return true;
    }
    return false;
  };
  // Pinned types first, so methods that share one (by its schema id) use its name.
  for (const [name, schema] of Object.entries(types)) {
    const { $schema: _s, id: _id, $defs: _d, ...shape } = schema;
    const type = typeFor(shape, name, schema);
    defTypes.set(JSON.stringify(shape), type);
    if (type !== name) aliases.push(`  public typealias ${name} = ${type}`);
  }
  const activeMethods = [];
  for (const [method, pair] of Object.entries(methods)) {
    const methodIdent = identifier(method).replaceAll("`", "");
    const base = unique(method);
    const wantsInput = !usedRefs || referencedType(`${base}Input`);
    const wantsOutput = !usedRefs || referencedType(`${base}Output`) || usedRefs.types.has(base);
    const wantsMethod = !usedRefs || usedRefs.methods.has(methodIdent) || wantsInput || wantsOutput;
    if (wantsMethod) activeMethods.push(method);
    if (wantsInput) {
      const name = `${base}Input`;
      const schema = pair.input;
      if (schema.type === "null") { aliases.push(`  public typealias ${name} = StudioJSONValue`); }
      else {
        const type = typeFor(schema, name, schema);
        if (type !== name) aliases.push(`  public typealias ${name} = ${type}`);
      }
    }
    if (wantsOutput) {
      const name = `${base}Output`;
      const schema = pair.output;
      if (schema.type === "null") { aliases.push(`  public typealias ${name} = StudioJSONValue`); }
      else {
        const type = typeFor(schema, name, schema);
        if (type !== name) aliases.push(`  public typealias ${name} = ${type}`);
      }
      aliases.push(`  public typealias ${base} = ${base}Output`);
    }
  }
  if (itemSchema && (!usedRefs || usedRefs.types.has("StudioItem"))) {
    const type = typeFor(itemSchema, "StudioItem", itemSchema);
    if (type !== "StudioItem") aliases.push(`  public typealias StudioItem = ${type}`);
  }
  const activeChannels = [];
  for (const [channel, schema] of Object.entries(events ?? {})) {
    const channelIdent = identifier(channel).replaceAll("`", "");
    const name = `${pascal(channel)}Event`;
    const wantsEvent = !usedRefs || referencedType(name);
    const wantsChannel = !usedRefs || usedRefs.channels.has(channelIdent) || wantsEvent;
    if (wantsChannel) activeChannels.push(channel);
    if (wantsEvent) {
      const type = typeFor(schema, name, schema);
      if (type !== name) aliases.push(`  public typealias ${name} = ${type}`);
    }
  }
  const names = activeMethods.map((method) => `    public static let ${identifier(method)} = ${quoted(method)}`).join("\n");
  const channels = activeChannels.map((channel) => `    public static let ${identifier(channel)} = ${quoted(channel)}`).join("\n");
  const channelEnum = channels ? `\n\n  public enum Channel {\n${channels}\n  }` : "";
  return `// Generated by scripts/gen-contracts.mjs. Do not edit.\nimport Foundation\n\npublic enum ${namespace} {\n  public enum Method {\n${names}\n  }${channelEnum}\n\n${[...aliases, ...declarations].join("\n\n")}\n}\n${namespace === "Studio" ? jsonValueSource : ""}`;
}

const jsonValueSource = `\n/// A JSON value used when a contract accepts arbitrary data or a union of shapes.\npublic indirect enum StudioJSONValue: Sendable, Hashable, Codable {\n  case null\n  case bool(Bool)\n  case number(Double)\n  case string(String)\n  case array([StudioJSONValue])\n  case object([String: StudioJSONValue])\n\n  public init(from decoder: Decoder) throws {\n    let value = try decoder.singleValueContainer()\n    if value.decodeNil() { self = .null }\n    else if let bool = try? value.decode(Bool.self) { self = .bool(bool) }\n    else if let number = try? value.decode(Double.self) { self = .number(number) }\n    else if let string = try? value.decode(String.self) { self = .string(string) }\n    else if let array = try? value.decode([StudioJSONValue].self) { self = .array(array) }\n    else { self = .object(try value.decode([String: StudioJSONValue].self)) }\n  }\n\n  public func encode(to encoder: Encoder) throws {\n    var value = encoder.singleValueContainer()\n    switch self {\n    case .null: try value.encodeNil()\n    case .bool(let item): try value.encode(item)\n    case .number(let item): try value.encode(item)\n    case .string(let item): try value.encode(item)\n    case .array(let item): try value.encode(item)\n    case .object(let item): try value.encode(item)\n    }\n  }\n}\n`;

const item = schemaOf(studioSchemas(z).item, "output");
const documents = new Map();
for (const [pluginId, namespace, path, exportName, eventsName, pinnedName] of plugins) {
  const mod = await import(new URL(path, import.meta.url));
  const contract = mod[exportName];
  if (!contract) throw new Error(`Missing ${exportName} in ${path}`);
  const methods = Object.fromEntries(Object.entries(contract).map(([name, value]) => [name, {
    input: schemaOf(value.input, "input"), output: schemaOf(value.output, "output"),
  }]));
  if (eventsName && !mod[eventsName]) throw new Error(`Missing ${eventsName} in ${path}`);
  const events = eventsName ? Object.fromEntries(Object.entries(mod[eventsName]).map(([channel, value]) => [channel, schemaOf(value, "output")])) : null;
  // Pinned: generated before native code uses them (methods, channels, extra types).
  const pinned = pinnedName ? mod[pinnedName] : null;
  if (pinnedName && !pinned) throw new Error(`Missing ${pinnedName} in ${path}`);
  const types = pinned ? Object.fromEntries(Object.entries(pinned.types ?? {}).map(([name, value]) => [name, schemaOf(value, "output")])) : {};
  const document = { pluginId, methods, ...(events ? { events } : {}), ...(pluginId === "studio" ? { StudioItem: item } : {}), ...(Object.keys(types).length ? { types } : {}) };
  documents.set(pluginId, { namespace, ...document });
  await output(`contracts/${pluginId}.schema.json`, `${JSON.stringify(document, null, 2)}\n`);
  const usedRefs = namespace === "Studio" ? await collectSwiftReferences(resolve(root, iosApp), namespace) : null;
  if (usedRefs && pinned) {
    for (const method of pinned.methods ?? []) {
      usedRefs.methods.add(identifier(method).replaceAll("`", ""));
      usedRefs.types.add(`${pascal(method)}Input`).add(`${pascal(method)}Output`);
    }
    for (const channel of pinned.channels ?? []) {
      usedRefs.channels.add(identifier(channel).replaceAll("`", ""));
      usedRefs.types.add(`${pascal(channel)}Event`);
    }
  }
  await output(`${swiftDir}/${namespace}Contract.swift`, swiftSource(namespace, document.methods, document.StudioItem, document.events, usedRefs, types));
  console.log(`${check ? "Checked" : "Generated"} ${pluginId}: ${Object.keys(document.methods).length} methods${events ? `, ${Object.keys(events).length} realtime events` : ""}`);
}
const native = await nativeRpcInventory(resolve(root, ".."), resolve(root, iosApp), resolve(root, "../marketplace.json"), documents);
await output("contracts/native-rpc-inventory.json", `${JSON.stringify(native, null, 2)}\n`);
console.log(`${check ? "Checked" : "Generated"} native RPC inventory: ${native.calls.length} call sites`);

// The feed's one stylesheet for HTML bodies, for the phone's WKWebView: the desktop's own, byte for byte.
if (FEED_HTML_CSS.includes('"""#')) throw new Error("FEED_HTML_CSS can't hold a Swift raw-string end.");
await output(`${swiftDir}/FeedHTMLStyle.swift`, [
  "// Generated by plugins/scripts/gen-contracts.mjs from plugins/packages/bb-studio/src/feed/html-style.ts. Do not edit.",
  "",
  "/// The feed's one stylesheet for a text card's HTML body, shared with the desktop.",
  "public enum FeedHTMLStyleSheet {",
  `    public static let css = #"""\n${FEED_HTML_CSS}"""#`,
  "}",
  "",
].join("\n"));
console.log(`${check ? "Checked" : "Generated"} the feed's HTML stylesheet`);

// A contract left over from a removed or renamed plugin is no longer checked.
const expected = new Set(["contracts/native-rpc-inventory.json", ...[...documents].flatMap(([pluginId, { namespace }]) => [`contracts/${pluginId}.schema.json`, `${swiftDir}/${namespace}Contract.swift`])]);
for (const [folder, pattern] of [["contracts", /\.json$/], [swiftDir, /Contract\.swift$/]]) {
  for (const name of await readdir(resolve(root, folder))) {
    if (pattern.test(name) && !expected.has(`${folder}/${name}`)) throw new Error(`${folder}/${name} isn't generated by scripts/gen-contracts.mjs. Delete it or add its plugin.`);
  }
}
