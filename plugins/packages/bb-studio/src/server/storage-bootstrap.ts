import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ChangeLog } from "../changes";
import { registerChat } from "../chat/server";
import { errorText } from "../hub";
import { ItemIndex } from "../item-index";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import { registerQuietTurnClassifier } from "../kit/quiet-turns";
import { MIGRATIONS } from "../migrations";
import { ensureColumns, ensureTables } from "../schema-columns";
import { StudioServices } from "../services";
import { claimFirstLoad, finishStudioImport } from "../studio-data/start";
import { adoptAtStart } from "../tasks/migrate";
import { retireAgentTasks } from "../tasks/retire";
import { tasksUnavailable } from "../tasks/store";
import { TriggerEngine } from "../triggers/engine";
import { EngineScheduler } from "../triggers/scheduler";

/**
 * Applies any pending Studio data import, initializes the database and schema,
 * repairs the item index, and creates the trigger engine, scheduler, change
 * log, and StudioServices instance.
 */
export async function bootstrapStorage(bb: BbPluginApi) {
  // "Bring over BB Studio data" from bb is applied here, before Studio opens
  // its database (src/studio-data/start.ts). A failure leaves the journal for
  // the next start and this install's data as it was.
  await finishStudioImport({
    dataDir: bb.server.experimental_dataDir,
    kv: bb.storage.kv,
    migrate: (database, statements) => bb.storage.migrate(database, statements),
    migrations: MIGRATIONS,
    log: bb.log,
    firstLoad: claimFirstLoad(),
    threads: {
      archive: (threadId) => bb.sdk.threads.archive({ threadId }),
      unarchive: (threadId) => bb.sdk.threads.unarchive({ threadId }),
    },
  }).catch((error) => bb.log.warn(`BB Studio data from bb could not be applied; this install's data is unchanged: ${errorText(error)}`));

  registerQuietTurnClassifier(bb);
  await registerChat(bb);

  const changes = new ChangeLog();
  // Built-ins can publish while registration awaits settings. Flush once the hub is ready.
  let servicesReady!: () => void;
  const ready = new Promise<void>((resolve) => { servicesReady = resolve; });
  let studioChangedFn!: (input: { pluginId: string; ids?: string[]; removed?: string[] }) => Promise<{ ok: true }>;
  const notifyBuiltin = async (pluginId: string, ids?: string[]) => {
    await ready;
    try { await studioChangedFn({ pluginId, ids }); }
    catch (error) { bb.log.warn(`Studio changes for ${pluginId} could not be recorded; retrying: ${errorText(error)}`); throw error; }
  };
  const onStudioChangedReady = (fn: (input: { pluginId: string; ids?: string[]; removed?: string[] }) => Promise<{ ok: true }>) => {
    studioChangedFn = fn;
    servicesReady();
  };

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  // Tables and columns added by checking, not by index (src/schema-columns.ts).
  ensureTables(db);
  ensureColumns(db);
  adoptAtStart(db, bb.log);
  // Strands replaced tasks: open agent tasks close as "Moved to strands", after a backup (src/tasks/retire.ts).
  if (!tasksUnavailable(db)) {
    try {
      const retired = retireAgentTasks(db);
      if (retired.closed.length) bb.log.info(`Tasks: ${retired.closed.length} open agent task(s) moved to strands; backup at ${retired.backup ?? "none"}${retired.pruned.length ? `; ${retired.pruned.length} older backup(s) removed` : ""}.`);
      if (retired.backupError) bb.log.warn(`Tasks: the backup before moving agent tasks to strands failed (${retired.backupError}); nothing was closed. The next start tries again.`);
    } catch (error) { bb.log.warn(`Tasks: moving agent tasks to strands failed: ${errorText(error)}`); }
  }

  // Pages and Apps: the item index (src/item-index.ts). Triggers keep it in
  // step; this check puts right whatever one missed, before anything reads it.
  const itemIndex = new ItemIndex(db);
  try {
    const healed = itemIndex.heal();
    if (healed.written || healed.removed) bb.log.info(`Item index repaired: ${healed.written} row(s) written, ${healed.removed} removed.`);
  } catch (error) { bb.log.warn(`Item index check failed: ${error instanceof Error ? error.message : String(error)}`); }

  // The one trigger engine: everything Studio does on a schedule registers here.
  const triggers = new TriggerEngine(db, { warn: (message) => bb.log.warn(message) });
  let disposed = false;
  bb.onDispose(() => { disposed = true; triggers.stop(); });
  // Studio's own scheduler for agent runs (src/triggers/scheduler.ts): the
  // Bot's check-in, runners and check-in and reminder automations run on the
  // engine, not BB's automations plugin. A run ends when its thread settles.
  const scheduler = new EngineScheduler({ db, sdk: bb.sdk, engine: triggers, warn: (message) => bb.log.warn(message) });
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => scheduler.threadSettled(thread.id, "succeeded", lastAssistantText));
  bb.events.on("thread.failed", ({ thread, error }) => scheduler.threadSettled(thread.id, "failed", error));

  const services = new StudioServices(db);
  const recordActivity = (event: Parameters<StudioServices["recordActivity"]>[0]) => {
    const id = services.recordActivity(event);
    changes.append(null);
    bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" });
    return id;
  };

  return {
    db,
    changes,
    notifyBuiltin,
    onStudioChangedReady,
    itemIndex,
    triggers,
    scheduler,
    services,
    recordActivity,
    isDisposed: () => disposed,
    markDisposed: () => { disposed = true; triggers.stop(); },
  };
}
