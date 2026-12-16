import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ApnsConfigLoader } from "./apns-config.js";
import { studioCliName, studioCliRegistration } from "./cli-name.js";
import { LAST_DELIVERY_KEY, type LastDelivery } from "./contract.js";
import type { DeliveryDeskStatus } from "./delivery.js";
import { JOURNAL_KEY, journalSummary, type JournalEntry } from "./journal.js";
import type { LiveActivityTokens } from "./live-activities.js";
import { redactSecrets } from "./redact.js";

export function registerMobileCli(deps: {
  bb: BbPluginApi;
  apnsConfig: ApnsConfigLoader;
  activityTokens: LiveActivityTokens;
  deskStatus: () => DeliveryDeskStatus;
}): void {
  const { bb, apnsConfig, activityTokens, deskStatus } = deps;

  bb.cli.register(studioCliRegistration({
    name: "mobile",
    summary: "BB Studio push relay status",
    commands: [
      { name: "status", summary: "Show APNs setup and the last delivery", usage: "bb mobile status [--json]" },
      { name: "live-activities", summary: "List the Live Activity tokens phones registered, per device and Bot", usage: "bb mobile live-activities [--json]" },
      { name: "deliveries", summary: "What the relay did with each push: per hour, sent by kind, and the last ones", usage: "bb mobile deliveries [--hours N] [--json]" },
    ],
    async run(argv) {
      const [command] = argv.filter((arg) => arg !== "--json");
      if (command === "deliveries") {
        const hoursArg = argv.indexOf("--hours");
        const hours = hoursArg >= 0 ? Number(argv[hoursArg + 1]) : 24;
        if (!Number.isFinite(hours) || hours <= 0) return { exitCode: 1, stderr: "Usage: bb mobile deliveries [--hours N] [--json]" };
        const since = Date.now() - hours * 3_600_000;
        const entries = ((await bb.storage.kv.get<JournalEntry[]>(JOURNAL_KEY)) ?? []).filter((entry) => entry.at >= since);
        const hourOf = (at: number) => { const date = new Date(at); return `${date.toISOString().slice(0, 10)} ${String(date.getHours()).padStart(2, "0")}:00`; };
        const summary = journalSummary(entries, since, hourOf);
        if (argv.includes("--json")) return { exitCode: 0, stdout: JSON.stringify({ since, summary, entries }) };
        if (entries.length === 0) return { exitCode: 0, stdout: `No pushes in the last ${hours} h.` };
        const counts = (record: Record<string, number | undefined>) => Object.entries(record).map(([key, value]) => `${key} ${value}`).join(", ");
        return {
          exitCode: 0,
          stdout: [
            ...summary.map((row) => `${row.hour}  ${counts(row.outcomes)}${Object.keys(row.sent).length ? `  · sent: ${counts(row.sent)}` : ""}`),
            "",
            "Last 20:",
            ...entries.slice(-20).map((entry) => `${new Date(entry.at).toISOString()}  ${entry.outcome}${entry.later ? ` (${entry.later})` : ""}  ${entry.kind}  ${entry.threadId ?? "-"}${entry.conversationId ? ` in ${entry.conversationId}` : ""}${entry.category ? `  ${entry.category}` : ""}${entry.keyed ? "  keyed" : ""}`),
          ].join("\n"),
        };
      }
      if (command === "live-activities") {
        const rows = activityTokens.all().map(({ deviceId, botId, kind, updatedAt }) => ({ deviceId, botId, kind, updatedAt }));
        if (argv.includes("--json")) return { exitCode: 0, stdout: JSON.stringify({ tokens: rows }) };
        return { exitCode: 0, stdout: rows.length ? rows.map((row) => `${row.deviceId}  ${row.botId}  ${row.kind}  ${new Date(row.updatedAt).toISOString()}`).join("\n") : "No Live Activity tokens." };
      }
      if (command !== undefined && command !== "status") {
        return { exitCode: 1, stderr: "Usage: bb mobile status [--json] | bb mobile live-activities [--json] | bb mobile deliveries [--hours N] [--json]" };
      }
      const apns = await apnsConfig();
      const last = await bb.storage.kv.get<LastDelivery>(LAST_DELIVERY_KEY);
      const status = {
        apnsReady: !("missing" in apns),
        apnsProblem: "missing" in apns ? apns.missing : null,
        environment: "missing" in apns ? null : apns.config.environment,
        relayPath: `/api/v1/plugins/mobile/http/push?token=<${studioCliName()} plugin token mobile>`,
        lastDelivery: last ?? null,
        deskHold: deskStatus(),
      };
      // Errors stored before redaction are redacted here.
      if (argv.includes("--json")) return { exitCode: 0, stdout: redactSecrets(JSON.stringify(status)) };
      return {
        exitCode: 0,
        stdout: redactSecrets([
          `APNs: ${status.apnsReady ? `ready (${status.environment})` : `not ready: ${status.apnsProblem}`}`,
          `Relay: ${status.relayPath}`,
          last
            ? `Last delivery ${last.at}: ${last.apns} APNs, ${last.expo} Expo${last.categories?.length ? ` (categories: ${last.categories.join(", ")})` : ""}${last.errors.length ? `; errors: ${last.errors.join("; ")}` : ""}`
            : "No deliveries yet.",
          `Hold while at the desk: ${status.deskHold.enabled ? "on" : "off"}; at the desk: ${status.deskHold.atDesk === null ? "unknown" : status.deskHold.atDesk ? "yes" : "no"}; held: ${status.deskHold.held}`,
        ].join("\n")),
      };
    },
  }));
}
