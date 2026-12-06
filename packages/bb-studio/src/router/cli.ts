import { parseCliArgs } from "../cli-args";
import type { CandidateStatusView, RouterResolveInput, RouterResolveOutput, RouterStatusOutput } from "./contract";
import { isRouterRole, MODEL_FAMILIES, ROUTER_ROLES, type ModelFamily, type RouterRole } from "./shared";
import type { RoutingLogEntry } from "./store";

export const ROUTER_USAGE =
  "bb studio router <status [--json] | resolve [--role <role>] [--exclude-family <family>] [--require-auto] [--json] | log [--role <role>] [--limit <n>] [--json]>";

type CliResult = { exitCode: number; stdout?: string; stderr?: string };

export interface RouterCliService {
  status(refresh?: boolean): Promise<RouterStatusOutput>;
  resolve(input: RouterResolveInput): Promise<RouterResolveOutput>;
  log?(options?: { limit?: number; role?: RouterRole }): { entries: RoutingLogEntry[] };
}

const SPECS = {
  status: { flags: ["--json"] },
  resolve: { flags: ["--json", "--require-auto"], options: ["--role", "--exclude-family"] },
  log: { flags: ["--json"], options: ["--role", "--limit"] },
} as const;

const STATE_LABELS: Record<CandidateStatusView["state"], string> = {
  ready: "ready",
  high_usage: "high usage",
  disabled: "disabled",
  not_installed: "not installed",
  signed_out: "signed out",
  error: "error",
  limited: "exhausted",
  cooldown: "cooldown",
  unreachable: "unreachable",
};

export function formatRouterStatus(status: RouterStatusOutput): string {
  const lines: string[] = [];
  for (const role of status.roles) {
    lines.push(`${role.role}${role.customized ? " (custom)" : ""}`);
    for (const candidate of role.candidates) {
      const usage = candidate.usagePercent === null ? "-" : `${candidate.usagePercent}%`;
      const state = STATE_LABELS[candidate.state];
      const cooldown = candidate.cooldownUntil ? ` until ${new Date(candidate.cooldownUntil).toISOString()}` : "";
      lines.push(`  ${candidate.key}\t${candidate.label}\t${state}${cooldown}\tusage:${usage}`);
    }
  }
  if (status.log.length > 0) {
    lines.push("Recent log");
    for (const entry of status.log.slice(0, 10)) {
      const picked = entry.providerId && entry.model ? `${entry.providerId}/${entry.model}` : "none";
      lines.push(`  ${new Date(entry.createdAt).toISOString()}\t${entry.role}\t${entry.caller}\t${picked}\t${entry.reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatRouterResolve(result: RouterResolveOutput): string {
  if (!result.ok || !result.candidate) {
    const skipped = result.skipped.map((s) => `${s.key} (${s.reason})`).join(", ");
    return `No eligible candidate for ${result.role}: ${result.reason}${skipped ? ` [${skipped}]` : ""}\n`;
  }
  const usage = result.candidate.usagePercent === null ? "" : ` (${result.candidate.usagePercent}% used)`;
  return `${result.role}: ${result.candidate.providerId}/${result.candidate.model} (${result.candidate.label}, ${result.candidate.family})${usage} [${result.reason}]\n`;
}

export function formatRouterLog(entries: readonly RoutingLogEntry[]): string {
  if (entries.length === 0) return "No routing events.\n";
  const lines = entries.map((entry) => {
    const picked = entry.providerId && entry.model ? `${entry.providerId}/${entry.model}` : "none";
    const notice = typeof entry.detail?.notice === "string" ? `\t${entry.detail.notice}` : "";
    return `${new Date(entry.createdAt).toISOString()}\t${entry.role}\t${entry.caller}\t${picked}\t${entry.reason}${notice}`;
  });
  return `${lines.join("\n")}\n`;
}

export async function routerCli(argv: readonly string[], service: RouterCliService): Promise<CliResult> {
  const [first, ...more] = argv;
  const command = !first || first.startsWith("--") ? "status" : first;
  const rest = !first || first.startsWith("--") ? argv : more;
  const usage = (error?: string): CliResult => ({
    exitCode: 1,
    stderr: `${error ? `${error}\n` : ""}usage: ${ROUTER_USAGE}\n`,
  });
  if (!Object.hasOwn(SPECS, command)) return usage(`Unknown command ${command}.`);
  const parsed = parseCliArgs(rest, SPECS[command as keyof typeof SPECS]);
  if (!parsed.ok) return usage(parsed.error);
  const json = parsed.flags.has("--json");
  const out = (value: unknown, text: string): CliResult => ({
    exitCode: 0,
    stdout: json ? `${JSON.stringify(value, null, 2)}\n` : text,
  });

  try {
    if (command === "status") {
      if (parsed.positional.length) return usage();
      const status = await service.status(true);
      return out(status, formatRouterStatus(status));
    }

    if (command === "log") {
      if (parsed.positional.length) return usage();
      const roleRaw = parsed.options.get("--role");
      let roleFilter: RouterRole | undefined;
      if (roleRaw !== undefined) {
        if (!isRouterRole(roleRaw)) {
          return usage(`Unknown role "${roleRaw}". Valid roles: ${ROUTER_ROLES.join(", ")}.`);
        }
        roleFilter = roleRaw;
      }
      const limitRaw = parsed.options.get("--limit");
      let limit = 30;
      if (limitRaw !== undefined) {
        if (!/^\d+$/.test(limitRaw.trim())) {
          return usage(`Invalid --limit "${limitRaw}". Use an integer between 1 and 200.`);
        }
        const parsedLimit = Number.parseInt(limitRaw.trim(), 10);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          return usage(`Invalid --limit "${limitRaw}". Use an integer between 1 and 200.`);
        }
        limit = parsedLimit;
      }
      const result = service.log
        ? service.log({ limit, ...(roleFilter ? { role: roleFilter } : {}) })
        : { entries: (await service.status(false)).log.filter((e) => !roleFilter || e.role === roleFilter).slice(0, limit) };
      return out(result, formatRouterLog(result.entries));
    }

    if (parsed.positional.length) return usage();
    const roleRaw = parsed.options.get("--role") ?? "primary";
    if (!isRouterRole(roleRaw)) {
      return usage(`Unknown role "${roleRaw}". Valid roles: ${ROUTER_ROLES.join(", ")}.`);
    }
    const excludeRaw = parsed.options.get("--exclude-family");
    if (excludeRaw && !(MODEL_FAMILIES as readonly string[]).includes(excludeRaw)) {
      return usage(`Unknown family "${excludeRaw}". Valid families: ${MODEL_FAMILIES.join(", ")}.`);
    }
    const requireAuto = parsed.flags.has("--require-auto");
    const result = await service.resolve({
      role: roleRaw,
      caller: "cli",
      ...(excludeRaw ? { excludeFamily: excludeRaw as ModelFamily } : {}),
      ...(requireAuto ? { requires: { permissionMode: "auto" } } : {}),
      dryRun: true,
    });
    return {
      exitCode: result.ok ? 0 : 1,
      stdout: json ? `${JSON.stringify(result, null, 2)}\n` : formatRouterResolve(result),
    };
  } catch (error) {
    return { exitCode: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
  }
}
