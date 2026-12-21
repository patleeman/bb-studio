/**
 * Append-only: statement index is the migration id, and BB checks each
 * statement against the hash it recorded, so never edit one (not even its
 * whitespace). Append every new statement at the END of this array.
 * Keep SQL literal here: never import live store constants or spread domain
 * arrays into this indexed history. migrations.test.ts pins the released prefix.
 *
 * Typed string[] although index 114 is a hole (see the end of the list).
 * BB's migrate skips holes. Code that runs the statements itself must skip
 * it too (`for (const sql of MIGRATIONS.filter(Boolean))`), and a copy for
 * migrate must keep it (`MIGRATIONS.concat(…)`, never `[...MIGRATIONS]`,
 * which turns the hole into undefined). `find` and `findIndex` visit the
 * hole as undefined too: guard the callback (`(sql) => sql?.includes(…)`)
 * when what it looks for may sit past 114 or be missing.
 */
// @ts-expect-error The hole at 114 is deliberate (reserved slot); every entry that exists is a string.
export const MIGRATIONS: string[] = [
  `CREATE TABLE tags (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       color TEXT NOT NULL,
       created_at INTEGER NOT NULL
     );
   CREATE UNIQUE INDEX tags_name ON tags (name COLLATE NOCASE);
   CREATE TABLE item_tags (
       plugin_id TEXT NOT NULL,
       item_id TEXT NOT NULL,
       tag_id TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (plugin_id, item_id, tag_id)
     );
   CREATE INDEX item_tags_tag ON item_tags (tag_id);
   CREATE TABLE tabs (
       plugin_id TEXT NOT NULL,
       item_id TEXT NOT NULL,
       position INTEGER NOT NULL,
       opened_at INTEGER NOT NULL,
       PRIMARY KEY (plugin_id, item_id)
     );
   CREATE TABLE views (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       query TEXT NOT NULL,
       position INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     );
   CREATE UNIQUE INDEX views_name ON views (name COLLATE NOCASE);
   CREATE VIRTUAL TABLE studio_search_fts USING fts5(
       plugin_id UNINDEXED, item_id UNINDEXED, kind UNINDEXED,
       project_id UNINDEXED, href UNINDEXED, updated_at UNINDEXED,
       title, body, tokenize='unicode61 remove_diacritics 2'
     );
   CREATE TABLE item_links (
       from_plugin TEXT NOT NULL, from_id TEXT NOT NULL,
       to_plugin TEXT NOT NULL, to_id TEXT NOT NULL,
       kind TEXT NOT NULL, source TEXT NOT NULL,
       PRIMARY KEY (from_plugin, from_id, to_plugin, to_id, kind, source)
     );
   CREATE INDEX item_links_to ON item_links (to_plugin, to_id);
   CREATE TABLE item_threads (
       thread_id TEXT NOT NULL, plugin_id TEXT NOT NULL, item_id TEXT NOT NULL,
       role TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL, metadata TEXT NOT NULL,
       PRIMARY KEY (thread_id, plugin_id, item_id)
     );
   CREATE INDEX item_threads_item ON item_threads (plugin_id, item_id, created_at);
   CREATE INDEX item_threads_thread ON item_threads (thread_id);
   CREATE TABLE item_activity (
       id INTEGER PRIMARY KEY AUTOINCREMENT, plugin_id TEXT NOT NULL, item_id TEXT NOT NULL,
       actor TEXT NOT NULL, verb TEXT NOT NULL, at INTEGER NOT NULL, summary TEXT NOT NULL
     );
   CREATE INDEX item_activity_item ON item_activity (plugin_id, item_id, id);
   CREATE TABLE item_comments (
       id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, item_id TEXT NOT NULL,
       parent_id TEXT, anchor TEXT, actor TEXT NOT NULL, body TEXT NOT NULL,
       created_at INTEGER NOT NULL, resolved_at INTEGER
     );
   CREATE INDEX item_comments_item ON item_comments (plugin_id, item_id, created_at);
   CREATE TABLE item_blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL);
   CREATE TABLE item_versions (
       id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, item_id TEXT NOT NULL,
       sha256 TEXT NOT NULL, label TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL
     );
   CREATE INDEX item_versions_item ON item_versions (plugin_id, item_id, created_at);
   CREATE TABLE spaces (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL COLLATE NOCASE UNIQUE,
       color TEXT NOT NULL,
       icon TEXT,
       description TEXT NOT NULL DEFAULT '',
       default_project_id TEXT,
       page_id TEXT,
       page_template INTEGER,
       is_default INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );
   CREATE UNIQUE INDEX spaces_one_default ON spaces (is_default) WHERE is_default = 1;
   CREATE TABLE space_projects (
       project_id TEXT PRIMARY KEY,
       space_id TEXT NOT NULL REFERENCES spaces (id),
       created_at INTEGER NOT NULL
     );
   CREATE INDEX space_projects_space ON space_projects (space_id);
   CREATE TABLE space_folders (
       space_id TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE, path TEXT NOT NULL UNIQUE,
       project_id TEXT, PRIMARY KEY (space_id, name)
     );
   CREATE TABLE space_threads (
       thread_id TEXT PRIMARY KEY, space_id TEXT NOT NULL, added_at INTEGER NOT NULL
     );
   CREATE INDEX space_threads_space ON space_threads (space_id, added_at);
   CREATE TABLE space_leads (
       space_id TEXT PRIMARY KEY, lead_thread_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );
   CREATE TABLE space_runs (
       space_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, cadence TEXT NOT NULL, time TEXT NOT NULL,
       automation_id TEXT, automation_project_id TEXT
     );
   CREATE TABLE space_thread_handoffs (
       old_thread_id TEXT PRIMARY KEY, new_thread_id TEXT NOT NULL, space_id TEXT,
       lead INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0
     );`,
  `ALTER TABLE space_runs ADD COLUMN cron TEXT;`,
  `ALTER TABLE tabs ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE thread_titles (
       thread_id TEXT PRIMARY KEY, title TEXT, prompts INTEGER NOT NULL, locked INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );`,
  `CREATE TABLE chief_of_staff (
       id INTEGER PRIMARY KEY CHECK (id = 1), thread_id TEXT NOT NULL, origin_space_id TEXT, updated_at INTEGER NOT NULL
     );`,
  // The Chief of Staff becomes the default space's lead (docs/spaces.md): it wins over
  // that space's old lead, which stays an ordinary thread. Its heartbeat settings move to
  // the default space; the old automations are retired and an enabled heartbeat is
  // provisioned again at startup (SpaceRuns.repair).
  `CREATE TABLE space_retired_automations (automation_id TEXT PRIMARY KEY, automation_project_id TEXT);
   INSERT OR IGNORE INTO space_retired_automations (automation_id, automation_project_id)
     SELECT automation_id, automation_project_id FROM space_runs WHERE automation_id IS NOT NULL
       AND (space_id = 'chief-of-staff' OR (space_id IN (SELECT id FROM spaces WHERE is_default = 1) AND EXISTS (SELECT 1 FROM chief_of_staff)));
   DELETE FROM space_runs WHERE space_id IN (SELECT id FROM spaces WHERE is_default = 1) AND EXISTS (SELECT 1 FROM chief_of_staff);
   INSERT INTO space_runs (space_id, enabled, cadence, time, cron, automation_id, automation_project_id)
     SELECT s.id, r.enabled, r.cadence, r.time, r.cron, NULL, NULL FROM space_runs r, spaces s
     WHERE r.space_id = 'chief-of-staff' AND s.is_default = 1 AND EXISTS (SELECT 1 FROM chief_of_staff);
   DELETE FROM space_runs WHERE space_id = 'chief-of-staff';
   DELETE FROM space_leads WHERE lead_thread_id IN (SELECT thread_id FROM chief_of_staff);
   INSERT INTO space_leads (space_id, lead_thread_id, created_at, updated_at)
     SELECT s.id, c.thread_id, c.updated_at, c.updated_at FROM chief_of_staff c, spaces s WHERE s.is_default = 1
     ON CONFLICT (space_id) DO UPDATE SET lead_thread_id = excluded.lead_thread_id, updated_at = excluded.updated_at;
   INSERT INTO space_threads (thread_id, space_id, added_at)
     SELECT c.thread_id, s.id, c.updated_at FROM chief_of_staff c, spaces s WHERE s.is_default = 1
     ON CONFLICT (thread_id) DO UPDATE SET space_id = excluded.space_id;
   DROP TABLE chief_of_staff;`,
  // Artifacts are built in (src/artifacts): the old plugin's tables.
  `CREATE TABLE IF NOT EXISTS artifacts (
       id TEXT PRIMARY KEY,
       title TEXT NOT NULL,
       description TEXT NOT NULL DEFAULT '',
       project_id TEXT,
       source_thread_id TEXT,
       source_path TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       updated_by TEXT,
       archived_at INTEGER
     );
   CREATE UNIQUE INDEX IF NOT EXISTS artifacts_source ON artifacts (source_thread_id, source_path)
     WHERE source_thread_id IS NOT NULL AND source_path IS NOT NULL;
   CREATE TABLE IF NOT EXISTS artifact_versions (
       id TEXT PRIMARY KEY,
       artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
       number INTEGER NOT NULL,
       name TEXT NOT NULL,
       mime TEXT NOT NULL,
       size INTEGER NOT NULL,
       sha256 TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       UNIQUE (artifact_id, number)
     );
   CREATE TABLE IF NOT EXISTS artifact_blobs (
       sha256 TEXT PRIMARY KEY,
       bytes BLOB NOT NULL
     );`,
  // Spaces are gone; leads and heartbeats belong to BB projects (src/project-lead.ts).
  // Each Space's lead and heartbeat is queued here and put on its main project at
  // startup (ProjectLeads.finishMoves), which needs BB to say where the lead thread
  // is. The fallback is the Space's default project unless that's its ~/Spaces
  // catch-all, then its first other project, then the catch-all; the default Space
  // always moves to the personal project. Old heartbeat automations are retired
  // (ProjectRuns.repair) and enabled ones provisioned again. Space tables stay.
  `CREATE TABLE project_leads (
       project_id TEXT PRIMARY KEY, lead_thread_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );
   CREATE TABLE project_runs (
       project_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, cadence TEXT NOT NULL, time TEXT NOT NULL, cron TEXT,
       automation_id TEXT, automation_project_id TEXT
     );
   CREATE TABLE project_thread_handoffs (
       old_thread_id TEXT PRIMARY KEY, new_thread_id TEXT NOT NULL, project_id TEXT,
       lead INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0
     );
   INSERT INTO project_thread_handoffs (old_thread_id, new_thread_id, project_id, lead, archived)
     SELECT old_thread_id, new_thread_id, NULL, 0, archived FROM space_thread_handoffs;
   CREATE TABLE space_lead_moves (
       space_id TEXT PRIMARY KEY, is_default INTEGER NOT NULL, lead_thread_id TEXT, lead_updated_at INTEGER NOT NULL,
       fallback_project_id TEXT, enabled INTEGER, cadence TEXT, time TEXT, cron TEXT
     );
   INSERT INTO space_lead_moves (space_id, is_default, lead_thread_id, lead_updated_at, fallback_project_id, enabled, cadence, time, cron)
     SELECT s.id, s.is_default, l.lead_thread_id, COALESCE(l.updated_at, 0),
       CASE WHEN s.default_project_id IS NOT NULL AND s.default_project_id NOT IN (SELECT project_id FROM space_folders WHERE project_id IS NOT NULL)
         THEN s.default_project_id
         ELSE COALESCE(
           (SELECT p.project_id FROM space_projects p WHERE p.space_id = s.id
              AND p.project_id NOT IN (SELECT project_id FROM space_folders WHERE project_id IS NOT NULL)
              ORDER BY p.created_at, p.project_id LIMIT 1),
           s.default_project_id) END,
       r.enabled, r.cadence, r.time, r.cron
     FROM spaces s LEFT JOIN space_leads l ON l.space_id = s.id LEFT JOIN space_runs r ON r.space_id = s.id
     WHERE l.lead_thread_id IS NOT NULL OR r.space_id IS NOT NULL;
   INSERT OR IGNORE INTO space_retired_automations (automation_id, automation_project_id)
     SELECT automation_id, automation_project_id FROM space_runs WHERE automation_id IS NOT NULL;
   UPDATE space_runs SET enabled = 0, automation_id = NULL, automation_project_id = NULL;`,
  // Drawings are built in (src/draw): the Draw plugin's tables.
  `CREATE TABLE IF NOT EXISTS drawings (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       data TEXT NOT NULL DEFAULT '{}',
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       project_id TEXT,
       updated_by TEXT,
       archived_at INTEGER,
       template INTEGER NOT NULL DEFAULT 0
     );
   CREATE TABLE IF NOT EXISTS drawing_recovery_copies (
       recovery_key TEXT PRIMARY KEY,
       drawing_id TEXT NOT NULL
     );`,
  // Designs are built in (src/design): the Design plugin's statements in order.
  `CREATE TABLE IF NOT EXISTS designs (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       project_id TEXT,
       updated_by TEXT,
       archived_at INTEGER,
       template INTEGER NOT NULL DEFAULT 0
     );
   CREATE TABLE IF NOT EXISTS design_rounds (
       design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
       round INTEGER NOT NULL,
       title TEXT NOT NULL DEFAULT '',
       intro TEXT NOT NULL DEFAULT '',
       PRIMARY KEY (design_id, round)
     );
   CREATE TABLE IF NOT EXISTS design_screens (
       design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
       id TEXT NOT NULL,
       round INTEGER NOT NULL,
       title TEXT NOT NULL DEFAULT '',
       caption TEXT NOT NULL DEFAULT '',
       viewport TEXT NOT NULL DEFAULT 'desktop',
       html TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (design_id, id)
     );`,
  `ALTER TABLE designs ADD COLUMN thread_id TEXT;`,
  `CREATE TABLE IF NOT EXISTS design_comments (
       id TEXT PRIMARY KEY,
       design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
       screen_id TEXT NOT NULL,
       selector TEXT NOT NULL,
       element_html TEXT NOT NULL DEFAULT '',
       element_text TEXT NOT NULL DEFAULT '',
       body TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       sent_at INTEGER,
       resolved_at INTEGER
     );
   CREATE INDEX IF NOT EXISTS design_comments_design ON design_comments(design_id, created_at);`,
  `ALTER TABLE design_comments ADD COLUMN step TEXT NOT NULL DEFAULT '';`,
  `CREATE TABLE IF NOT EXISTS design_styles (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       notes TEXT NOT NULL DEFAULT '',
       css TEXT NOT NULL,
       source_design_id TEXT,
       source_screen_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );`,
  // Recordings are built in (src/talk): the Talk plugin's statements in order.
  `CREATE TABLE IF NOT EXISTS recordings (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     title_source TEXT NOT NULL,
     title_chars INTEGER NOT NULL DEFAULT 0,
     kind TEXT NOT NULL,
     status TEXT NOT NULL,
     project_id TEXT,
     thread_id TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     ended_at INTEGER,
     heartbeat_at INTEGER NOT NULL
   , archived_at INTEGER, meeting_notes TEXT, audio_removed_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS segments (
     recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
     id TEXT NOT NULL,
     session_id TEXT NOT NULL,
     idx INTEGER NOT NULL,
     started_at INTEGER NOT NULL,
     duration_ms INTEGER NOT NULL,
     mime_type TEXT NOT NULL,
     bytes INTEGER NOT NULL,
     file TEXT NOT NULL,
     status TEXT NOT NULL,
     text TEXT,
     error TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL, cleaned_text TEXT,
     PRIMARY KEY (recording_id, id)
   )`,
  `CREATE INDEX IF NOT EXISTS segments_order ON segments(recording_id, started_at, idx)`,
  `CREATE INDEX IF NOT EXISTS segments_pending ON segments(status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS recordings_updated ON recordings(updated_at)`,
  `ALTER TABLE recordings ADD COLUMN notes_page_id TEXT`,
  `ALTER TABLE recordings ADD COLUMN notes_items TEXT`,
  // Pages are built in (src/pages): the Pages plugin's statements in order.
  `CREATE TABLE IF NOT EXISTS pages (
     id TEXT PRIMARY KEY,
     project_id TEXT,
     parent_id TEXT,
     title TEXT NOT NULL DEFAULT '',
     icon TEXT NOT NULL DEFAULT '',
     position REAL NOT NULL DEFAULT 0,
     state BLOB,
     markdown TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     updated_by TEXT NOT NULL DEFAULT '',
     archived_at INTEGER,
     refresh_bot_id TEXT,
     refresh_cron TEXT,
     refresh_instructions TEXT NOT NULL DEFAULT '',
     refresh_last_at INTEGER
   , template INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS snapshots (
     id TEXT PRIMARY KEY,
     page_id TEXT NOT NULL,
     state BLOB NOT NULL,
     label TEXT NOT NULL,
     actor TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS files (
     id TEXT PRIMARY KEY,
     page_id TEXT NOT NULL,
     name TEXT NOT NULL,
     mime TEXT NOT NULL,
     size INTEGER NOT NULL,
     data BLOB NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS requests (
     id TEXT PRIMARY KEY,
     page_id TEXT NOT NULL,
     bot_id TEXT NOT NULL,
     bot_name TEXT NOT NULL,
     thread_id TEXT,
     kind TEXT NOT NULL,
     block_id TEXT,
     comment_thread_id TEXT,
     summary TEXT NOT NULL,
     status TEXT NOT NULL,
     error TEXT,
     result TEXT,
     dedupe_key TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS chats (
     thread_id TEXT PRIMARY KEY,
     page_id TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS checklist_handoffs (
     thread_id TEXT PRIMARY KEY,
     page_id TEXT NOT NULL,
     block_id TEXT NOT NULL,
     title TEXT NOT NULL,
     state TEXT NOT NULL,
     note TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS pages_parent ON pages (project_id, parent_id, position)`,
  `CREATE INDEX IF NOT EXISTS snapshots_page ON snapshots (page_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS requests_page ON requests (page_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS requests_thread ON requests (thread_id, status)`,
  `CREATE INDEX IF NOT EXISTS chats_page ON chats (page_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS checklist_handoffs_page ON checklist_handoffs (page_id, created_at)`,
  `UPDATE requests SET status = 'failed',
     error = COALESCE(NULLIF(error, ''), 'Bot profile automation was retired. Start a page chat to continue.'),
     updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
   WHERE status IN ('queued', 'working')`,
  // Explore's Next row click log, which Pages kept in explore.db.
  `CREATE TABLE IF NOT EXISTS next_suggestions (
     key TEXT PRIMARY KEY,
     thread_id TEXT NOT NULL,
     message_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     emoji TEXT NOT NULL,
     label TEXT NOT NULL,
     shown_at INTEGER NOT NULL,
     clicked_at INTEGER,
     clicks INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS next_suggestions_shown ON next_suggestions (shown_at)`,
  // The user's Bot (src/bot.ts): an always-on agent with a name and avatar.
  // Its thread is the personal project's lead; an existing lead (the Chief of
  // Staff) becomes the Bot, keeping its thread and heartbeat.
  `CREATE TABLE bots (
       id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL, state TEXT NOT NULL,
       thread_id TEXT, heartbeat_was_on INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );
   INSERT INTO bots (id, name, avatar, state, thread_id, heartbeat_was_on, created_at, updated_at)
     SELECT 'bot_main', 'Chief of Staff', '🧭', 'active', lead_thread_id, 0, created_at, updated_at
     FROM project_leads WHERE project_id = 'proj_personal' AND lead_thread_id IS NOT NULL;`,
  // Step 2 (src/bot.ts): the Bot's Memory page, and skills only its thread loads.
  `ALTER TABLE bots ADD COLUMN memory_page_id TEXT;
   CREATE TABLE bot_skills (
       bot_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (bot_id, name)
     );`,
  // Step 3 (src/bot.ts): a drawn avatar (shape and color; the emoji stays as
  // a fallback for clients that predate it) and a short role it's given.
  `ALTER TABLE bots ADD COLUMN shape TEXT;
   ALTER TABLE bots ADD COLUMN color TEXT;
   ALTER TABLE bots ADD COLUMN role TEXT;`,
  // Runners (src/runners.ts): long-lived threads a Bot keeps on a schedule,
  // quiet unless they report. Studio's table is the source of truth: runner
  // threads have no BB parent, so BB posts no child notices to the Bot.
  `CREATE TABLE bot_runners (
       id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT NOT NULL, job TEXT NOT NULL,
       thread_id TEXT UNIQUE, project_id TEXT NOT NULL,
       state TEXT NOT NULL, cadence TEXT NOT NULL, time TEXT NOT NULL, cron TEXT,
       automation_id TEXT, automation_project_id TEXT, adopted INTEGER NOT NULL DEFAULT 0,
       last_run_at INTEGER, last_level TEXT, last_report TEXT, last_report_at INTEGER, urgent INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );`,
  // External bots (src/bot.ts): a Bot whose thread runs on an external agent
  // provider (Studio Agents: Hermes, OpenClaw, Grok, Dot), with its model.
  `ALTER TABLE bots ADD COLUMN kind TEXT NOT NULL DEFAULT 'studio';
   ALTER TABLE bots ADD COLUMN provider_id TEXT;
   ALTER TABLE bots ADD COLUMN model TEXT;`,
  // A bot's provider and model are its own and swappable (bot_set_model); its
  // kind is derived from the provider. Imported bots so far ran with full
  // permission; Studio bots' provider and model fill in from their thread.
  `ALTER TABLE bots ADD COLUMN permission_mode TEXT;
   ALTER TABLE bots ADD COLUMN reasoning_level TEXT;
   UPDATE bots SET permission_mode = 'full' WHERE kind = 'external';`,  // The model is the thread's, not the bot's: a bot follows its current
  // thread, and its kind comes from that thread's provider (provider_id only
  // caches it). The stored kind, model and execution settings go.
  `ALTER TABLE bots DROP COLUMN kind;
   ALTER TABLE bots DROP COLUMN model;
   ALTER TABLE bots DROP COLUMN permission_mode;
   ALTER TABLE bots DROP COLUMN reasoning_level;`,
  // What a Bot's Stop paused (src/bot.ts): its automations and runners, so
  // Resume turns back on exactly those and leaves ones already off alone.
  `CREATE TABLE bot_stop_paused (
       bot_id TEXT NOT NULL, kind TEXT NOT NULL, item_id TEXT NOT NULL, project_id TEXT,
       PRIMARY KEY (bot_id, kind, item_id)
     );`,
  // Bot automations (src/automations.ts): check-ins, reminders and watchers,
  // each one or more BB automations (bb_ids) Studio keeps as one.
  `CREATE TABLE bot_automations (
       id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, instruction TEXT NOT NULL DEFAULT '',
       script TEXT, interpreter TEXT, timeout_ms INTEGER, env_json TEXT, working_dir TEXT,
       target TEXT NOT NULL DEFAULT 'main', schedule_json TEXT NOT NULL,
       provider_id TEXT, model TEXT, reasoning TEXT,
       state TEXT NOT NULL, project_id TEXT NOT NULL, bb_ids TEXT NOT NULL DEFAULT '[]', target_thread_id TEXT,
       seen_until INTEGER NOT NULL DEFAULT 0, last_fired_at INTEGER, last_fire TEXT,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );
   CREATE INDEX bot_automations_bot ON bot_automations (bot_id);`,
  // Skills that learn (src/skill-learning.ts): a skill's state (active, stale,
  // archived; the curator moves unused ones, never deletes), pin and last use;
  // each Bot's learning settings and counters, its review forks, and review
  // changes waiting for approval.
  `ALTER TABLE bot_skills ADD COLUMN state TEXT NOT NULL DEFAULT 'active';
   ALTER TABLE bot_skills ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE bot_skills ADD COLUMN used_at INTEGER;
   CREATE TABLE bot_learning (
       bot_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, every_turns INTEGER NOT NULL DEFAULT 10, review_model TEXT,
       approval INTEGER NOT NULL DEFAULT 0, consolidate INTEGER NOT NULL DEFAULT 0, curator_paused INTEGER NOT NULL DEFAULT 0,
       thread_id TEXT, seen_seq INTEGER NOT NULL DEFAULT 0, tool_turns INTEGER NOT NULL DEFAULT 0, user_turns INTEGER NOT NULL DEFAULT 0,
       last_review_at INTEGER, last_review_result TEXT, curator_since INTEGER, curator_last_at INTEGER, curator_last_result TEXT
     );
   CREATE TABLE bot_skill_reviews (
       thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
       saved INTEGER NOT NULL DEFAULT 0, staged INTEGER NOT NULL DEFAULT 0, memory INTEGER NOT NULL DEFAULT 0,
       started_at INTEGER NOT NULL, finished_at INTEGER, result TEXT
     );
   CREATE INDEX bot_skill_reviews_bot ON bot_skill_reviews (bot_id, status);
   CREATE TABLE bot_skill_pending (
       id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT NOT NULL, action TEXT NOT NULL,
       description TEXT, body TEXT, review_thread_id TEXT, created_at INTEGER NOT NULL
     );`,
  // Skills saved before use was tracked count as used at upgrade, so the
  // curator gives them the full 30 and 90 days instead of archiving at once.
  `UPDATE bot_skills SET used_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE used_at IS NULL;`,
  // Runner threads live under their Bot, out of BB's thread list: `hidden` is
  // set once Studio made the thread hidden. Rows from before start at 0, so
  // the startup step (Runners.hideThreads) hides them once.
  `ALTER TABLE bot_runners ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;`,
  // Threads Studio hid because a Bot owns them (src/bot-owned.ts; runners
  // too): each is hidden once, so one the user shows again stays visible.
  `CREATE TABLE bot_hidden_threads (
       thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, reason TEXT NOT NULL, hidden_at INTEGER NOT NULL
     );
   CREATE INDEX bot_hidden_threads_bot ON bot_hidden_threads (bot_id);`,
  // Studio's auto-resumes of runner and Bot automations BB turned off after a
  // transient failure (src/auto-resume.ts). Append-only: a resume, the cap
  // reached (once per failed run) and cleared once it's on again; the cap
  // counts resumes in the last 24 hours.
  `CREATE TABLE automation_auto_resumes (
       id INTEGER PRIMARY KEY AUTOINCREMENT, automation_id TEXT NOT NULL, bot_id TEXT NOT NULL, owner TEXT NOT NULL, owner_id TEXT NOT NULL,
       event TEXT NOT NULL, reason TEXT, run_id TEXT, message TEXT, at INTEGER NOT NULL
     );
   CREATE INDEX automation_auto_resumes_automation ON automation_auto_resumes (automation_id, at);`,
  // A Bot's image avatar (src/bot-avatar.ts): generated by the Bot
  // (bot_avatar_generate) or uploaded in Bot info → Profile. avatar_image_id is
  // the one shown (NULL: the drawn avatar); avatar_image_prev is what it
  // replaced, for Revert ('' for the drawn avatar, NULL for nothing). A Bot
  // keeps its last few images.
  `ALTER TABLE bots ADD COLUMN avatar_image_id TEXT;
   ALTER TABLE bots ADD COLUMN avatar_image_prev TEXT;
   CREATE TABLE bot_avatar_images (
       id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL,
       source TEXT NOT NULL, prompt TEXT, provider TEXT, created_at INTEGER NOT NULL
     );
   CREATE INDEX bot_avatar_images_bot ON bot_avatar_images (bot_id, created_at);`,
  // Edits a Bot made to its own profile (bot_profile_update, bot_set and
  // bot_avatar_generate from its thread), and the user's reverts of them
  // (`reverts` names the change undone). Append-only: triggers refuse
  // updates and deletes, so the record can't be rewritten.
  `CREATE TABLE bot_profile_changes (
       id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, actor_bot_id TEXT, thread_id TEXT,
       field TEXT NOT NULL, old_value TEXT, new_value TEXT, reverts INTEGER, at INTEGER NOT NULL
     );
   CREATE INDEX bot_profile_changes_bot ON bot_profile_changes (bot_id, id);
   CREATE TRIGGER bot_profile_changes_no_update BEFORE UPDATE ON bot_profile_changes
     BEGIN SELECT RAISE(ABORT, 'bot_profile_changes is append-only'); END;
   CREATE TRIGGER bot_profile_changes_no_delete BEFORE DELETE ON bot_profile_changes
     BEGIN SELECT RAISE(ABORT, 'bot_profile_changes is append-only'); END;`,
  // Prompt-cache warming for Bot chats (src/bot-cache.ts): each Bot's
  // settings (no row: the defaults), the pings Studio sent (quiet_since is
  // the chat's updatedAt before them, for the skill curator's idle wait), and
  // chats where the user turned the cold-send banner off.
  `CREATE TABLE bot_cache_settings (
       bot_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, threshold_tokens INTEGER NOT NULL, idle_hours REAL NOT NULL,
       wake_start INTEGER NOT NULL, wake_end INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );
   CREATE TABLE bot_cache_pings (
       id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, sent_at INTEGER NOT NULL, quiet_since INTEGER
     );
   CREATE INDEX bot_cache_pings_thread ON bot_cache_pings (thread_id, sent_at);
   CREATE TABLE bot_cache_banner_off (thread_id TEXT PRIMARY KEY, at INTEGER NOT NULL);`,
  // Dashboards (src/dashboards): dashboards, their widgets and layouts, the
  // custom widget library, widget data, script approvals and versions.
  `CREATE TABLE dashboards (
       id TEXT PRIMARY KEY, name TEXT NOT NULL, project_id TEXT,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT,
       archived_at INTEGER, template INTEGER NOT NULL DEFAULT 0
     );
   CREATE TABLE dashboard_widgets (
       dashboard_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
       type TEXT NOT NULL, title TEXT, options TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT '{"kind":"none"}',
       custom_type TEXT, html TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
       PRIMARY KEY (dashboard_id, id)
     );
   CREATE TABLE dashboard_layouts (
       dashboard_id TEXT NOT NULL, breakpoint TEXT NOT NULL, layout TEXT NOT NULL DEFAULT '[]',
       PRIMARY KEY (dashboard_id, breakpoint)
     );
   CREATE TABLE dashboard_widget_types (
       id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', html TEXT NOT NULL,
       default_options TEXT NOT NULL DEFAULT '{}', sample_data TEXT,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT
     );
   CREATE TABLE dashboard_data (
       dashboard_id TEXT NOT NULL, widget_id TEXT NOT NULL, value TEXT, fetched_at INTEGER,
       error TEXT, error_at INTEGER, attempted_at INTEGER,
       PRIMARY KEY (dashboard_id, widget_id)
     );
   CREATE TABLE dashboard_script_approvals (
       dashboard_id TEXT NOT NULL, widget_id TEXT NOT NULL, sha256 TEXT NOT NULL, command TEXT NOT NULL, cwd TEXT,
       approved_at INTEGER NOT NULL,
       PRIMARY KEY (dashboard_id, widget_id)
     );
   CREATE TABLE dashboard_versions (
       id INTEGER PRIMARY KEY AUTOINCREMENT, dashboard_id TEXT NOT NULL, created_at INTEGER NOT NULL,
       actor TEXT NOT NULL, label TEXT NOT NULL, doc TEXT NOT NULL
     );
   CREATE INDEX dashboard_versions_dashboard ON dashboard_versions (dashboard_id, id);`,
  // Who proposed each script widget's command, for the approval prompt.
  `CREATE TABLE dashboard_script_proposals (
       dashboard_id TEXT NOT NULL, widget_id TEXT NOT NULL, sha256 TEXT NOT NULL,
       actor TEXT NOT NULL, thread_id TEXT, proposed_at INTEGER NOT NULL,
       PRIMARY KEY (dashboard_id, widget_id)
     );`,
  // Notes (src/pages/notes.ts): pages made from a thread's draft, and their thread.
  `CREATE TABLE page_notes (
     page_id TEXT PRIMARY KEY,
     thread_id TEXT NOT NULL,
     state TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     resolved_at INTEGER
   );
   CREATE INDEX page_notes_thread ON page_notes (thread_id, state, created_at);`,
  // Side threads on a Bot's replies (src/bot-side-threads.ts): each fork and the reply it answers.
  `CREATE TABLE bot_side_threads (
       thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, source_thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
       replies INTEGER NOT NULL DEFAULT 0, last_reply_at INTEGER, created_at INTEGER NOT NULL
     );
   CREATE UNIQUE INDEX bot_side_threads_message ON bot_side_threads (source_thread_id, message_id);`,
  // Side threads are BB side chats now, a new one each time: a reply can have several.
  `DROP INDEX bot_side_threads_message;
   CREATE INDEX bot_side_threads_message ON bot_side_threads (source_thread_id, message_id);`,
  // Live HTML artifacts (src/artifacts/live): shared state, event log and takes.
  `CREATE TABLE artifact_live_state (
       artifact_id TEXT PRIMARY KEY REFERENCES artifacts (id) ON DELETE CASCADE,
       state TEXT NOT NULL, version INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL
     );
   CREATE TABLE artifact_live_events (
       seq INTEGER PRIMARY KEY AUTOINCREMENT,
       artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
       type TEXT NOT NULL, name TEXT, data TEXT, by TEXT NOT NULL, at INTEGER NOT NULL
     );
   CREATE INDEX artifact_live_events_artifact ON artifact_live_events (artifact_id, seq);
   CREATE TABLE artifact_takes (
       id TEXT PRIMARY KEY,
       artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
       label TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
     );`,
  // Spaces are gone and nothing reads their folders any more.
  `DROP TABLE IF EXISTS space_folders`,
  // Prompt cache (src/bot-cache.ts): compaction before expiry, per Bot (on by
  // default), and the compactions Studio ran (once per idle stretch). Waking
  // hours are gone; wake_start/wake_end stay, unread.
  `ALTER TABLE bot_cache_settings ADD COLUMN compact_before_expiry INTEGER NOT NULL DEFAULT 1;
   CREATE TABLE bot_cache_compactions (
       id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, at INTEGER NOT NULL, tokens INTEGER
     );
   CREATE INDEX bot_cache_compactions_thread ON bot_cache_compactions (thread_id, at);`,
  // Threads Studio resumed after a host restart cut them off
  // (src/thread-resume.ts). Append-only: a resume, the cap reached, a failed
  // send and cleared (the thread went idle after the cap), each tied to the
  // interrupt event it answers (one resume per interrupt); the cap counts
  // resumes per thread in the last hour.
  `CREATE TABLE thread_auto_resumes (
       id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, event_id TEXT NOT NULL, event TEXT NOT NULL,
       bot_id TEXT, title TEXT, reason TEXT, message TEXT, at INTEGER NOT NULL
     );
   CREATE INDEX thread_auto_resumes_thread ON thread_auto_resumes (thread_id, at);
   CREATE INDEX thread_auto_resumes_event ON thread_auto_resumes (thread_id, event_id);`,
  // Retired voice calls: keep this unused migration in place because migration
  // statements are append-only and BB checks their stored hashes.
  `CREATE TABLE voice_calls (
       id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, thread_id TEXT, model TEXT NOT NULL,
       voice TEXT NOT NULL, transcribe_model TEXT, started_at INTEGER NOT NULL
     );
   CREATE INDEX voice_calls_started ON voice_calls (started_at);
   CREATE TABLE voice_call_events (
       id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
       role TEXT, text TEXT, data TEXT
     );
   CREATE INDEX voice_call_events_call ON voice_call_events (call_id, id);`,
  // Skill content history is append-only, including deletes and reverts.
  // Triggers also cover imports and the pending saves applied during upgrade.
  `ALTER TABLE bot_skills ADD COLUMN lint_warnings TEXT NOT NULL DEFAULT '[]';
   CREATE TABLE bot_skill_versions (
     id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, name TEXT NOT NULL,
     description TEXT, body TEXT, old_body TEXT NOT NULL, warnings TEXT NOT NULL, at INTEGER NOT NULL
   );
   CREATE INDEX bot_skill_versions_skill ON bot_skill_versions(bot_id, name, id);
   INSERT INTO bot_skill_versions(bot_id, name, description, body, old_body, warnings, at)
     SELECT bot_id, name, description, body, '', lint_warnings, updated_at FROM bot_skills;
   CREATE TRIGGER bot_skill_versions_insert AFTER INSERT ON bot_skills BEGIN
     INSERT INTO bot_skill_versions(bot_id, name, description, body, old_body, warnings, at)
       VALUES (NEW.bot_id, NEW.name, NEW.description, NEW.body, '', NEW.lint_warnings, NEW.updated_at);
   END;
   CREATE TRIGGER bot_skill_versions_write AFTER UPDATE OF body, description ON bot_skills BEGIN
     INSERT INTO bot_skill_versions(bot_id, name, description, body, old_body, warnings, at)
       VALUES (NEW.bot_id, NEW.name, NEW.description, NEW.body, OLD.body, NEW.lint_warnings, NEW.updated_at);
   END;
   CREATE TRIGGER bot_skill_versions_delete AFTER DELETE ON bot_skills BEGIN
     INSERT INTO bot_skill_versions(bot_id, name, description, body, old_body, warnings, at)
       VALUES (OLD.bot_id, OLD.name, NULL, NULL, OLD.body, '[]', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
   END;
   CREATE TRIGGER bot_skill_versions_no_update BEFORE UPDATE ON bot_skill_versions
     BEGIN SELECT RAISE(ABORT, 'bot_skill_versions is append-only'); END;
   CREATE TRIGGER bot_skill_versions_no_delete BEFORE DELETE ON bot_skill_versions
     BEGIN SELECT RAISE(ABORT, 'bot_skill_versions is append-only'); END;
   CREATE TABLE bot_skill_lints (
     id INTEGER PRIMARY KEY AUTOINCREMENT, version_id INTEGER NOT NULL REFERENCES bot_skill_versions(id),
     warning TEXT NOT NULL
   );
   CREATE TRIGGER bot_skill_lints_no_update BEFORE UPDATE ON bot_skill_lints
     BEGIN SELECT RAISE(ABORT, 'bot_skill_lints is append-only'); END;
   CREATE TRIGGER bot_skill_lints_no_delete BEFORE DELETE ON bot_skill_lints
     BEGIN SELECT RAISE(ABORT, 'bot_skill_lints is append-only'); END;
   INSERT INTO bot_skills(bot_id, name, description, body, created_at, updated_at, state, used_at)
     SELECT bot_id, name, COALESCE(description, name), COALESCE(body, ''), created_at, created_at, 'active', created_at
     FROM bot_skill_pending WHERE action = 'write' ORDER BY created_at, id
     ON CONFLICT(bot_id, name) DO UPDATE SET description = excluded.description, body = excluded.body,
       updated_at = excluded.updated_at, state = 'active', used_at = excluded.used_at, lint_warnings = '[]';
   DELETE FROM bot_skills WHERE EXISTS (
     SELECT 1 FROM bot_skill_pending p WHERE p.bot_id = bot_skills.bot_id AND p.name = bot_skills.name AND p.action = 'delete'
   );
   DELETE FROM bot_skill_pending;
   UPDATE bot_learning SET approval = 0;`,
  `CREATE TABLE bot_maintenance_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, at INTEGER NOT NULL, settings TEXT NOT NULL);
   CREATE INDEX bot_maintenance_settings_bot ON bot_maintenance_settings (bot_id, id);
   CREATE TABLE bot_maintenance_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL);
   CREATE INDEX bot_maintenance_runs_bot ON bot_maintenance_runs (bot_id, id);
   CREATE TRIGGER bot_maintenance_settings_no_update BEFORE UPDATE ON bot_maintenance_settings BEGIN SELECT RAISE(ABORT, 'append-only'); END;
   CREATE TRIGGER bot_maintenance_settings_no_delete BEFORE DELETE ON bot_maintenance_settings BEGIN SELECT RAISE(ABORT, 'append-only'); END;
   CREATE TRIGGER bot_maintenance_runs_no_update BEFORE UPDATE ON bot_maintenance_runs BEGIN SELECT RAISE(ABORT, 'append-only'); END;
   CREATE TRIGGER bot_maintenance_runs_no_delete BEFORE DELETE ON bot_maintenance_runs BEGIN SELECT RAISE(ABORT, 'append-only'); END;`,
  `CREATE TABLE IF NOT EXISTS code_workspaces (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT, folders TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
); CREATE INDEX IF NOT EXISTS code_workspaces_updated ON code_workspaces(updated_at);`,
  `ALTER TABLE code_workspaces ADD COLUMN thread_id TEXT; CREATE INDEX IF NOT EXISTS code_workspaces_thread ON code_workspaces(thread_id);`,
  `ALTER TABLE code_workspaces ADD COLUMN trusted INTEGER NOT NULL DEFAULT 1;`,
  `ALTER TABLE code_workspaces ADD COLUMN share INTEGER NOT NULL DEFAULT 1;`,
  `ALTER TABLE code_workspaces ADD COLUMN opened_at INTEGER;`,
  `CREATE TABLE IF NOT EXISTS code_comments (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, parent_id TEXT, path TEXT NOT NULL,
  start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, line_text TEXT NOT NULL,
  author TEXT NOT NULL, body TEXT NOT NULL, sent_to TEXT, sent_at INTEGER, resolved_at INTEGER,
  created_at INTEGER NOT NULL
); CREATE INDEX IF NOT EXISTS code_comments_workspace ON code_comments(workspace_id, created_at);`,
  `ALTER TABLE code_workspaces ADD COLUMN review_thread_id TEXT;`,
  `ALTER TABLE bot_learning ADD COLUMN in_tool_turn INTEGER NOT NULL DEFAULT 0;`,
  // There can be only one open note per thread. Keep the newest one when older databases contain duplicates.
  `UPDATE page_notes
     SET state = 'kept', resolved_at = COALESCE(resolved_at, created_at)
   WHERE state = 'open' AND EXISTS (
     SELECT 1 FROM page_notes AS newer
     WHERE newer.thread_id = page_notes.thread_id AND newer.state = 'open'
       AND (newer.created_at > page_notes.created_at
         OR (newer.created_at = page_notes.created_at AND newer.page_id > page_notes.page_id))
   );
   CREATE UNIQUE INDEX page_notes_one_open_thread ON page_notes (thread_id) WHERE state = 'open';`,
  `ALTER TABLE bot_automations ADD COLUMN seen_ids TEXT NOT NULL DEFAULT '[]';`,
  `ALTER TABLE bot_runners ADD COLUMN timezone TEXT;`,
  `ALTER TABLE bot_automations ADD COLUMN resources TEXT;
   ALTER TABLE bot_automations ADD COLUMN provision_pending INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE bot_automations ADD COLUMN cleanup_pending INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE bot_runners ADD COLUMN cleanup_pending INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE automation_auto_resumes ADD COLUMN delivered INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE thread_auto_resumes ADD COLUMN delivered INTEGER NOT NULL DEFAULT 1;`,
  `ALTER TABLE bot_runners ADD COLUMN machine TEXT;
   ALTER TABLE bot_runners ADD COLUMN machine_name TEXT;
   ALTER TABLE bot_runners ADD COLUMN machine_offline INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE bot_runners ADD COLUMN machine_suspended INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE runner_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, runner_id TEXT NOT NULL, summary TEXT NOT NULL);
   CREATE INDEX runner_reports_runner ON runner_reports(runner_id, id);`,
  // Mini apps (src/minis): apps and their versions, shared state, records,
  // approved capabilities, secrets, the event log, takes and the network log.
  `CREATE TABLE minis (
       id TEXT PRIMARY KEY, name TEXT NOT NULL, project_id TEXT, icon TEXT, version_id TEXT, thread_id TEXT,
       archived_at INTEGER, template INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
     );
   CREATE INDEX minis_updated ON minis (updated_at);
   CREATE TABLE mini_versions (
       id TEXT PRIMARY KEY, mini_id TEXT NOT NULL, files TEXT NOT NULL, manifest TEXT NOT NULL, modules TEXT NOT NULL,
       html TEXT, note TEXT, by TEXT NOT NULL, created_at INTEGER NOT NULL
     );
   CREATE INDEX mini_versions_mini ON mini_versions (mini_id, created_at);
   CREATE TABLE mini_state (
       mini_id TEXT PRIMARY KEY, state TEXT NOT NULL, version INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL
     );
   CREATE TABLE mini_records (
       mini_id TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, rev INTEGER NOT NULL,
       created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
       PRIMARY KEY (mini_id, collection, id)
     );
   CREATE INDEX mini_records_updated ON mini_records (mini_id, collection, updated_at);
   CREATE TABLE mini_grants (mini_id TEXT NOT NULL, capability TEXT NOT NULL, granted_at INTEGER NOT NULL, PRIMARY KEY (mini_id, capability));
   CREATE TABLE mini_secrets (
       mini_id TEXT NOT NULL, name TEXT NOT NULL, header TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
       PRIMARY KEY (mini_id, name)
     );
   CREATE TABLE mini_events (
       seq INTEGER PRIMARY KEY AUTOINCREMENT, mini_id TEXT NOT NULL, type TEXT NOT NULL, name TEXT, data TEXT, by TEXT NOT NULL, at INTEGER NOT NULL
     );
   CREATE INDEX mini_events_mini ON mini_events (mini_id, seq);
   CREATE TABLE mini_takes (id TEXT PRIMARY KEY, mini_id TEXT NOT NULL, label TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE TABLE mini_fetch_log (
       id INTEGER PRIMARY KEY AUTOINCREMENT, mini_id TEXT NOT NULL, at INTEGER NOT NULL, method TEXT NOT NULL, url TEXT NOT NULL,
       status INTEGER, error TEXT, ms INTEGER NOT NULL, bytes INTEGER NOT NULL
     );
   CREATE INDEX mini_fetch_log_mini ON mini_fetch_log (mini_id, id);`,
  // The Bot triages runner reports (docs/needs-you/REDO.md): a runner no
  // longer waits on the user, so no urgent flag is left standing.
  `UPDATE bot_runners SET urgent = 0;`,
  // Threads Studio nudged their Bot about while they wait on an answer (src/bot-nudge.ts).
  `CREATE TABLE bot_nudges (thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, at INTEGER NOT NULL);`,
  // Talk's call recordings (src/talk/server/call-capture.ts): the app and STT,
  // each piece's side ("me" or "them"), and "me" pieces that echoed the call.
  `ALTER TABLE recordings ADD COLUMN call TEXT;
   ALTER TABLE segments ADD COLUMN speaker TEXT;
   ALTER TABLE segments ADD COLUMN echo INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE bot_loops (id TEXT PRIMARY KEY, record TEXT NOT NULL);
   CREATE TABLE loop_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, loop_id TEXT NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
   CREATE INDEX loop_events_loop ON loop_events(loop_id, at);
   CREATE TABLE loop_scheduler (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // The Bot page (src/bot-page-state.ts): calendar group names by group key,
  // and the failed runs the user dismissed from Needs you.
  `CREATE TABLE bot_group_names (bot_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (bot_id, key));
   CREATE TABLE bot_run_dismissals (bot_id TEXT NOT NULL, automation_id TEXT NOT NULL, run_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (bot_id, automation_id, run_id));`,
  // A mini app's secret goes only to the hosts it was stored for
  // (src/minis/server/store.ts MINI_SECRET_HOSTS). Existing secrets get none
  // and are stored again.
  "ALTER TABLE mini_secrets ADD COLUMN hosts TEXT;",
  // Starred items across add-ons (src/stars.ts), newest-starred first.
  `CREATE TABLE stars (plugin_id TEXT NOT NULL, item_id TEXT NOT NULL, starred_at INTEGER NOT NULL, PRIMARY KEY (plugin_id, item_id));
   CREATE INDEX stars_at ON stars (starred_at);`,
  // The one trigger engine (src/triggers/engine.ts): every schedule and
  // event Studio acts on is a row here.
  `CREATE TABLE triggers (id TEXT PRIMARY KEY, owner TEXT NOT NULL, owner_id TEXT NOT NULL, spec TEXT NOT NULL, next_at INTEGER, last_at INTEGER, state TEXT NOT NULL DEFAULT 'on', lease_until INTEGER, UNIQUE (owner, owner_id));
   CREATE INDEX triggers_due ON triggers (state, next_at);`,
  // Studio's own scheduler (src/triggers/scheduler.ts): the runs of check-ins,
  // runners and reminders it wakes itself, and the thread a project heartbeat
  // wakes (the BB automation used to keep that).
  `CREATE TABLE trigger_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, trigger_id TEXT NOT NULL, thread_id TEXT, status TEXT NOT NULL, reason TEXT NOT NULL, scheduled_for INTEGER, started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT, output TEXT);
   CREATE INDEX trigger_runs_trigger ON trigger_runs (trigger_id, id);
   CREATE INDEX trigger_runs_thread ON trigger_runs (thread_id, status);
   ALTER TABLE project_runs ADD COLUMN lead_thread_id TEXT;`,
  // Pages and Apps (src/item-model.ts, src/item-index.ts): one row per item
  // with its family and type, under the id and namespace it always had. The
  // rows are copies: each type's own table stays where its content lives, and
  // the triggers keep its row in step with every insert, update and delete.
  `CREATE TABLE items (
       plugin_id TEXT NOT NULL, id TEXT NOT NULL, family TEXT NOT NULL, type TEXT NOT NULL,
       title TEXT NOT NULL DEFAULT '', project_id TEXT, parent_id TEXT,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER, template INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (plugin_id, id)
     );
   CREATE INDEX items_id ON items (id);
   CREATE INDEX items_family ON items (family, type, updated_at);
   INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
     SELECT 'pages', id, 'page', 'doc', COALESCE(title, ''), project_id, parent_id, COALESCE(created_at, 0), COALESCE(updated_at, created_at, 0), archived_at, COALESCE(template, 0) FROM pages WHERE id IS NOT NULL;
   INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
     SELECT 'excalidraw', id, 'page', 'whiteboard', COALESCE(name, ''), project_id, NULL, COALESCE(created_at, 0), COALESCE(updated_at, created_at, 0), archived_at, COALESCE(template, 0) FROM drawings WHERE id IS NOT NULL;
   INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
     SELECT 'design', id, 'page', 'design', COALESCE(name, ''), project_id, NULL, COALESCE(created_at, 0), COALESCE(updated_at, created_at, 0), archived_at, COALESCE(template, 0) FROM designs WHERE id IS NOT NULL;
   INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
     SELECT 'minis', id, 'app', 'mini', COALESCE(name, ''), project_id, NULL, COALESCE(created_at, 0), COALESCE(updated_at, created_at, 0), archived_at, COALESCE(template, 0) FROM minis WHERE id IS NOT NULL;
   INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
     SELECT 'dashboards', id, 'app', 'dashboard', COALESCE(name, ''), project_id, NULL, COALESCE(created_at, 0), COALESCE(updated_at, created_at, 0), archived_at, COALESCE(template, 0) FROM dashboards WHERE id IS NOT NULL;
   INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
     SELECT 'artifacts', id, 'app', 'artifact', COALESCE(title, ''), project_id, NULL, COALESCE(created_at, 0), COALESCE(updated_at, created_at, 0), archived_at, 0 FROM artifacts WHERE id IS NOT NULL;
   CREATE TRIGGER items_pages_insert AFTER INSERT ON pages WHEN NEW.id IS NOT NULL BEGIN
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('pages', NEW.id, 'page', 'doc', COALESCE(NEW.title, ''), NEW.project_id, NEW.parent_id, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_pages_update AFTER UPDATE ON pages WHEN NEW.id IS NOT NULL BEGIN
     DELETE FROM items WHERE plugin_id = 'pages' AND id = OLD.id AND OLD.id <> NEW.id;
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('pages', NEW.id, 'page', 'doc', COALESCE(NEW.title, ''), NEW.project_id, NEW.parent_id, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_pages_delete AFTER DELETE ON pages BEGIN
     DELETE FROM items WHERE plugin_id = 'pages' AND id = OLD.id;
   END;
   CREATE TRIGGER items_drawings_insert AFTER INSERT ON drawings WHEN NEW.id IS NOT NULL BEGIN
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('excalidraw', NEW.id, 'page', 'whiteboard', COALESCE(NEW.name, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_drawings_update AFTER UPDATE ON drawings WHEN NEW.id IS NOT NULL BEGIN
     DELETE FROM items WHERE plugin_id = 'excalidraw' AND id = OLD.id AND OLD.id <> NEW.id;
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('excalidraw', NEW.id, 'page', 'whiteboard', COALESCE(NEW.name, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_drawings_delete AFTER DELETE ON drawings BEGIN
     DELETE FROM items WHERE plugin_id = 'excalidraw' AND id = OLD.id;
   END;
   CREATE TRIGGER items_designs_insert AFTER INSERT ON designs WHEN NEW.id IS NOT NULL BEGIN
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('design', NEW.id, 'page', 'design', COALESCE(NEW.name, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_designs_update AFTER UPDATE ON designs WHEN NEW.id IS NOT NULL BEGIN
     DELETE FROM items WHERE plugin_id = 'design' AND id = OLD.id AND OLD.id <> NEW.id;
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('design', NEW.id, 'page', 'design', COALESCE(NEW.name, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_designs_delete AFTER DELETE ON designs BEGIN
     DELETE FROM items WHERE plugin_id = 'design' AND id = OLD.id;
   END;
   CREATE TRIGGER items_minis_insert AFTER INSERT ON minis WHEN NEW.id IS NOT NULL BEGIN
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('minis', NEW.id, 'app', 'mini', COALESCE(NEW.name, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_minis_update AFTER UPDATE ON minis WHEN NEW.id IS NOT NULL BEGIN
     DELETE FROM items WHERE plugin_id = 'minis' AND id = OLD.id AND OLD.id <> NEW.id;
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('minis', NEW.id, 'app', 'mini', COALESCE(NEW.name, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_minis_delete AFTER DELETE ON minis BEGIN
     DELETE FROM items WHERE plugin_id = 'minis' AND id = OLD.id;
   END;
   CREATE TRIGGER items_dashboards_insert AFTER INSERT ON dashboards WHEN NEW.id IS NOT NULL BEGIN
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('dashboards', NEW.id, 'app', 'dashboard', COALESCE(NEW.name, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_dashboards_update AFTER UPDATE ON dashboards WHEN NEW.id IS NOT NULL BEGIN
     DELETE FROM items WHERE plugin_id = 'dashboards' AND id = OLD.id AND OLD.id <> NEW.id;
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('dashboards', NEW.id, 'app', 'dashboard', COALESCE(NEW.name, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, COALESCE(NEW.template, 0));
   END;
   CREATE TRIGGER items_dashboards_delete AFTER DELETE ON dashboards BEGIN
     DELETE FROM items WHERE plugin_id = 'dashboards' AND id = OLD.id;
   END;
   CREATE TRIGGER items_artifacts_insert AFTER INSERT ON artifacts WHEN NEW.id IS NOT NULL BEGIN
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('artifacts', NEW.id, 'app', 'artifact', COALESCE(NEW.title, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, 0);
   END;
   CREATE TRIGGER items_artifacts_update AFTER UPDATE ON artifacts WHEN NEW.id IS NOT NULL BEGIN
     DELETE FROM items WHERE plugin_id = 'artifacts' AND id = OLD.id AND OLD.id <> NEW.id;
     INSERT OR REPLACE INTO items (plugin_id, id, family, type, title, project_id, parent_id, created_at, updated_at, archived_at, template)
       VALUES ('artifacts', NEW.id, 'app', 'artifact', COALESCE(NEW.title, ''), NEW.project_id, NULL, COALESCE(NEW.created_at, 0), COALESCE(NEW.updated_at, NEW.created_at, 0), NEW.archived_at, 0);
   END;
   CREATE TRIGGER items_artifacts_delete AFTER DELETE ON artifacts BEGIN
     DELETE FROM items WHERE plugin_id = 'artifacts' AND id = OLD.id;
   END;`,
  // VS Code workspaces are shared by folder (env:<id> or project:<id>), not made per thread.
  `ALTER TABLE code_workspaces ADD COLUMN folder_key TEXT; CREATE INDEX IF NOT EXISTS code_workspaces_folder ON code_workspaces(folder_key);`,
  // The Explorer's filing (src/explorer/store.ts): folders inside a project
  // (project_id NULL = No project), and the folder each thread or item sits in
  // (folder_id NULL = its project's root, placed there on purpose).
  `CREATE TABLE folders (
       id TEXT PRIMARY KEY,
       project_id TEXT,
       parent_id TEXT,
       name TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       sort INTEGER NOT NULL DEFAULT 0
     );
   CREATE INDEX folders_parent ON folders (project_id, parent_id);
   CREATE TABLE filing (
       target_kind TEXT NOT NULL,
       target_id TEXT NOT NULL,
       folder_id TEXT,
       filed_by TEXT NOT NULL,
       filed_at INTEGER NOT NULL,
       PRIMARY KEY (target_kind, target_id)
     );
   CREATE INDEX filing_folder ON filing (folder_id);`,
  // One Bot, many conversations (src/bot-threads.ts): every thread's Bot and
  // kind (conversation or worker), its fork link or owning conversation, and
  // what its sidebar row shows; plus the backfill mark and the current Bot.
  `CREATE TABLE bot_threads (
       thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, is_main INTEGER NOT NULL DEFAULT 0,
       forked_from_thread_id TEXT, forked_from_message_id TEXT, forked_from_turn_id TEXT, owner_conversation_id TEXT,
       title TEXT, archived_at INTEGER, finished_summary TEXT,
       needs_you_reason TEXT, needs_you_at INTEGER, needs_you_source TEXT,
       latest TEXT, latest_at INTEGER,
       source TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );
   CREATE INDEX bot_threads_bot ON bot_threads (bot_id, kind, archived_at);
   CREATE INDEX bot_threads_owner ON bot_threads (owner_conversation_id);
   CREATE INDEX bot_threads_needs_you ON bot_threads (needs_you_source);
   CREATE TABLE bot_threads_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // Memory (src/memory): each Bot's memory records, searched with FTS5, and
  // its core profile page with the marker of the one-time split of its old
  // Memory page (legacy_page_id is never written to, only read).
  `CREATE TABLE memory_records (
       id TEXT PRIMARY KEY,
       bot_id TEXT NOT NULL,
       topic TEXT NOT NULL,
       text TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       source_kind TEXT NOT NULL,
       source_id TEXT,
       source_title TEXT NOT NULL,
       source_section TEXT,
       replaces_id TEXT,
       replaced_by_id TEXT,
       archived INTEGER NOT NULL DEFAULT 0
     );
   CREATE INDEX memory_records_bot ON memory_records (bot_id, created_at);
   CREATE INDEX memory_records_replaces ON memory_records (replaces_id);
   CREATE VIRTUAL TABLE memory_records_fts USING fts5(
       topic, text, content='memory_records', content_rowid='rowid',
       tokenize='unicode61 remove_diacritics 2'
     );
   CREATE TRIGGER memory_records_fts_insert AFTER INSERT ON memory_records BEGIN
     INSERT INTO memory_records_fts (rowid, topic, text) VALUES (NEW.rowid, NEW.topic, NEW.text);
   END;
   CREATE TRIGGER memory_records_fts_delete AFTER DELETE ON memory_records BEGIN
     INSERT INTO memory_records_fts (memory_records_fts, rowid, topic, text) VALUES ('delete', OLD.rowid, OLD.topic, OLD.text);
   END;
   CREATE TRIGGER memory_records_fts_update AFTER UPDATE OF topic, text ON memory_records BEGIN
     INSERT INTO memory_records_fts (memory_records_fts, rowid, topic, text) VALUES ('delete', OLD.rowid, OLD.topic, OLD.text);
     INSERT INTO memory_records_fts (rowid, topic, text) VALUES (NEW.rowid, NEW.topic, NEW.text);
   END;
   CREATE TABLE memory_profiles (
       bot_id TEXT PRIMARY KEY,
       profile_page_id TEXT NOT NULL,
       legacy_page_id TEXT,
       split_at INTEGER,
       created_at INTEGER NOT NULL
     );`,
  // Awareness (src/live-activity.ts): one row per conversation and worker,
  // what it is doing now, kept from BB's thread events so the per-turn
  // digest is a cheap read. Finish (src/bot-finish.ts): a conversation being
  // finished, until its summary is saved, Main has the card and BB archived it.
  `CREATE TABLE live_activity (
       thread_id TEXT PRIMARY KEY,
       state TEXT NOT NULL,
       title TEXT,
       line TEXT,
       tag TEXT,
       branch TEXT,
       started_at INTEGER,
       ended_at INTEGER,
       updated_at INTEGER NOT NULL
     );
   CREATE INDEX live_activity_updated ON live_activity (updated_at);
   CREATE TABLE bot_finishes (
       thread_id TEXT PRIMARY KEY,
       bot_id TEXT NOT NULL,
       title TEXT NOT NULL,
       state TEXT NOT NULL,
       requested_at INTEGER NOT NULL,
       deadline_at INTEGER NOT NULL,
       finished_at INTEGER,
       via TEXT,
       bb_archive_pending INTEGER NOT NULL DEFAULT 0
     );`,
  // A thread's latest real activity (its last turn or item event), for the
  // sidebar's ages, order and recency cuts: BB's updated_at moves when the
  // fork's importer copies a thread, so it can't say when it was last used.
  `ALTER TABLE bot_threads ADD COLUMN activity_at INTEGER;`,
  // The old per-Bot sidebar tint. Nothing reads or writes it now; the column stays so older rows and builds keep working.
  `ALTER TABLE bots ADD COLUMN theme_json TEXT;`,
  // A Bot's default model (src/bot.ts): what its new conversations start on.
  // Null until set or filled once from its Main thread's model; the threads
  // keep their own model either way.
  `ALTER TABLE bots ADD COLUMN default_provider_id TEXT;
   ALTER TABLE bots ADD COLUMN default_model TEXT;
   ALTER TABLE bots ADD COLUMN default_reasoning TEXT;`,
  `ALTER TABLE bots ADD COLUMN appearance_json TEXT;
   CREATE TABLE studio_themes (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       json TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );`,
  `ALTER TABLE studio_themes ADD COLUMN creator TEXT;
   ALTER TABLE studio_themes ADD COLUMN creator_bot_id TEXT;`,
  `ALTER TABLE bots ADD COLUMN presence_json TEXT;
   CREATE TABLE studio_presences (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       json TEXT NOT NULL,
       creator TEXT,
       creator_bot_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );`,
  `ALTER TABLE bot_side_threads ADD COLUMN last_reply_role TEXT;`,
  `CREATE TABLE account_warnings (
       id TEXT PRIMARY KEY,
       dismissed_at INTEGER NOT NULL
     );`,
  `ALTER TABLE bot_side_threads ADD COLUMN kind TEXT NOT NULL DEFAULT 'reply';`,
  `ALTER TABLE bot_side_threads ADD COLUMN kind_checked INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE thread_seeds (
       thread_id TEXT PRIMARY KEY,
       text TEXT NOT NULL,
       created_at INTEGER NOT NULL
     );`,
  `CREATE TABLE work_cards (
       id TEXT PRIMARY KEY,
       thread_id TEXT NOT NULL,
       record TEXT NOT NULL,
       finished_at INTEGER
     );
   CREATE INDEX work_cards_thread ON work_cards (thread_id, finished_at);`,
  `DROP TABLE IF EXISTS bot_avatar_images;
   DROP TABLE IF EXISTS bot_skill_pending;
   DROP TABLE IF EXISTS space_runs;
   DROP TABLE IF EXISTS space_thread_handoffs;
   DROP TABLE IF EXISTS item_versions;
   DROP TABLE IF EXISTS item_blobs;
   DROP TABLE IF EXISTS filing;
   DROP TABLE IF EXISTS folders;
   DROP TABLE IF EXISTS views;`,
  `INSERT OR IGNORE INTO bot_loops (id, record)
   SELECT 'loop_reminder_' || a.id, json_object(
       'id', 'loop_reminder_' || a.id,
       'title', substr(trim(a.name), 1, 500),
       'why', a.instruction,
       'source', json_object('kind', 'automation', 'ref', a.id),
       'kind', 'do',
       'options', json('[]'),
       'owner', CASE
         WHEN a.target_thread_id IS NOT NULL AND a.target_thread_id IS NOT (SELECT thread_id FROM bots ORDER BY (id = 'bot_main') DESC, created_at, id LIMIT 1) THEN 'thread:' || a.target_thread_id
         WHEN a.target_thread_id IS NULL AND b.thread_id IS NOT NULL AND b.id <> (SELECT id FROM bots ORDER BY (id = 'bot_main') DESC, created_at, id LIMIT 1) THEN 'thread:' || b.thread_id
         ELSE 'cos' END,
       'trigger', json_object('type', 'time', 'at', COALESCE(json_extract(a.schedule_json, '$.at'), a.created_at)),
       'priority', 'normal',
       'push', json('false'),
       'status', CASE a.state WHEN 'active' THEN 'queued' WHEN 'paused' THEN 'dropped' ELSE 'done' END,
       'due', NULL,
       'area', NULL,
       'createdAt', a.created_at,
       'updatedAt', a.updated_at,
       'closedAt', CASE a.state WHEN 'active' THEN NULL ELSE COALESCE(a.last_fired_at, a.updated_at) END,
       'closedBy', CASE a.state WHEN 'active' THEN NULL ELSE 'cos' END)
   FROM bot_automations a LEFT JOIN bots b ON b.id = a.bot_id
   WHERE a.kind = 'reminder' AND trim(a.name) <> '';`,
  `UPDATE memory_records SET topic = 'Conversations'
   WHERE source_kind = 'conversation' AND topic <> 'Conversations'
     AND source_id IN (SELECT thread_id FROM bot_finishes)
     AND length(topic) > 0 AND substr(trim(source_title), 1, length(topic)) = topic;`,
  `CREATE TABLE tasks (
       id TEXT PRIMARY KEY,
       record TEXT NOT NULL,
       owner TEXT NOT NULL,
       state TEXT NOT NULL,
       origin TEXT NOT NULL,
       conversation TEXT,
       parent_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       closed_at INTEGER
     );
   CREATE INDEX tasks_conversation ON tasks (conversation, closed_at);
   CREATE INDEX tasks_owner ON tasks (owner, state);
   CREATE INDEX tasks_parent ON tasks (parent_id);
   CREATE TABLE task_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
   CREATE INDEX task_events_task ON task_events (task_id, seq);
   CREATE INDEX task_events_type ON task_events (type, at);
   CREATE TABLE task_legacy (id TEXT PRIMARY KEY, source TEXT NOT NULL, adopted_at INTEGER NOT NULL);`,
  `CREATE TABLE areas (id TEXT PRIMARY KEY, record TEXT NOT NULL, updated_at INTEGER NOT NULL);`,
  `CREATE VIRTUAL TABLE conversation_text_fts USING fts5(
       thread_id UNINDEXED, seq UNINDEXED, kind UNINDEXED, text,
       tokenize='unicode61 remove_diacritics 2'
     );
   CREATE TABLE conversation_text_state (thread_id TEXT PRIMARY KEY, seen_seq INTEGER NOT NULL, done INTEGER NOT NULL, read_at INTEGER NOT NULL);`,
  `CREATE TABLE tool_gateway_servers (id TEXT PRIMARY KEY, record TEXT NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE tool_gateway_requests (id TEXT PRIMARY KEY, record TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE INDEX tool_gateway_requests_state ON tool_gateway_requests (state, created_at);
   CREATE TABLE tool_gateway_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, server_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
   CREATE INDEX tool_gateway_log_server ON tool_gateway_log (server_id, seq);`,
  // Columns added after this are in src/schema-columns.ts (ensureColumns), not here: they are added
  // when missing, so an index another branch already used on a database can't skip or refuse them.
  //
  // SLOT 114 IS RESERVED FOREVER. Staged installs ran the old Bot main_* migration there, and
  // unmerged branches (quiet-compact, r3-owner) put their own statements there too. BB refuses to
  // load a database whose recorded statement at an index differs from ours, so nothing may ever
  // sit at 114. The next migration starts at 115: leave 114 as a hole, written `, ,` after the
  // entry above (BB's migrate skips holes, so 114 is neither run nor checked). migrations.test.ts
  // fails if anything is put at 114.
  ,
  // 115: strands (src/strands): a conversation's lines of work, each turn sorted into one.
  `CREATE TABLE strands (
       id TEXT PRIMARY KEY,
       thread_id TEXT NOT NULL,
       title TEXT NOT NULL,
       summary TEXT,
       named INTEGER NOT NULL DEFAULT 0,
       name_tries INTEGER NOT NULL DEFAULT 0,
       summary_at INTEGER,
       first_seq INTEGER NOT NULL,
       last_seq INTEGER NOT NULL,
       last_at INTEGER NOT NULL,
       pinned INTEGER NOT NULL DEFAULT 0,
       merged_into TEXT,
       origin TEXT NOT NULL,
       task_id TEXT,
       waiting_on TEXT,
       waiting_at INTEGER,
       opened_at INTEGER,
       created_at INTEGER NOT NULL
     );
   CREATE INDEX strands_thread ON strands (thread_id, merged_into, last_at);
   CREATE INDEX strands_task ON strands (task_id);
   CREATE TABLE strand_items (
       thread_id TEXT NOT NULL,
       seq INTEGER NOT NULL,
       kind TEXT NOT NULL,
       ref TEXT NOT NULL DEFAULT '',
       turn_id TEXT,
       at INTEGER NOT NULL,
       line TEXT,
       strand_id TEXT,
       confidence REAL,
       by TEXT NOT NULL,
       unsure INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (thread_id, kind, seq, ref)
     );
   CREATE INDEX strand_items_strand ON strand_items (thread_id, strand_id, seq);
   CREATE INDEX strand_items_at ON strand_items (thread_id, at);
   CREATE INDEX strand_items_turn ON strand_items (thread_id, turn_id);
   CREATE TABLE strand_reads (
       thread_id TEXT PRIMARY KEY,
       seen_seq INTEGER NOT NULL,
       day TEXT,
       jev_calls INTEGER NOT NULL DEFAULT 0,
       model_calls INTEGER NOT NULL DEFAULT 0,
       named_at INTEGER,
       batched_at INTEGER,
       backfill TEXT,
       read_at INTEGER NOT NULL
     );`,
  // Always-on skills (src/core-skill.ts): the core profile becomes a skill injected into every prompt.
  // bot_core_skills marks each Bot whose core profile page was moved into its always-on skill (once).
  // memory_records, its index and memory_profiles are left as they are: Studio stops reading and writing them.
  `ALTER TABLE bot_skills ADD COLUMN always_on INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE bot_core_skills (
       bot_id TEXT PRIMARY KEY,
       skill_name TEXT NOT NULL,
       source_page_id TEXT,
       chars INTEGER NOT NULL,
       migrated_at INTEGER NOT NULL
     );`,
  // Skill reviews run once a day and when a conversation is archived (src/skill-learning.ts), not every N turns.
  // The turn counters in bot_learning stay, unread.
  `ALTER TABLE bot_learning ADD COLUMN daily_at INTEGER;
   ALTER TABLE bot_skill_reviews ADD COLUMN source_thread_id TEXT;
   CREATE TABLE bot_skill_review_queue (
       thread_id TEXT PRIMARY KEY,
       bot_id TEXT NOT NULL,
       reason TEXT NOT NULL,
       queued_at INTEGER NOT NULL
     );
   CREATE TABLE bot_skill_review_marks (
       thread_id TEXT PRIMARY KEY,
       bot_id TEXT NOT NULL,
       seq INTEGER NOT NULL,
       at INTEGER NOT NULL
     );`,
  // Review fixes: the core skill's first user edit and last tidy ask, and a review's source tip (its mark moves only on success).
  `ALTER TABLE bot_core_skills ADD COLUMN user_edited_at INTEGER;
   ALTER TABLE bot_core_skills ADD COLUMN tidy_asked_at INTEGER;
   ALTER TABLE bot_skill_reviews ADD COLUMN source_seq INTEGER;`,
  // Why a review ran (archive, daily, manual): the daily cap counts daily and archive passes only.
  `ALTER TABLE bot_skill_reviews ADD COLUMN reason TEXT;`,
  // A queued review's failed starts before its fork existed (retried a few times, then dropped).
  `ALTER TABLE bot_skill_review_queue ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;`,
  // Recently deleted (src/bot-trash.ts): a conversation deleted through Studio, kept until purge_at.
  // archived_ids: the threads its delete archived in BB (restore unarchives only those).
  // bb_archived_at: BB's archivedAt from that archive; the purge deletes only while BB still has it.
  `CREATE TABLE bot_deleted (
       thread_id TEXT PRIMARY KEY,
       bot_id TEXT NOT NULL,
       title TEXT NOT NULL,
       deleted_at INTEGER NOT NULL,
       purge_at INTEGER NOT NULL,
       was_archived INTEGER NOT NULL,
       archived_ids TEXT NOT NULL,
       workers INTEGER NOT NULL,
       bb_archived_at INTEGER
     );`,
  // Recently deleted on the desktop too: any thread BB deletes through Studio's keeper, so a row may have no Bot.
  `CREATE TABLE bot_deleted_next (
       thread_id TEXT PRIMARY KEY,
       bot_id TEXT,
       title TEXT NOT NULL,
       deleted_at INTEGER NOT NULL,
       purge_at INTEGER NOT NULL,
       was_archived INTEGER NOT NULL,
       archived_ids TEXT NOT NULL,
       workers INTEGER NOT NULL,
       bb_archived_at INTEGER
     );
   INSERT INTO bot_deleted_next (thread_id, bot_id, title, deleted_at, purge_at, was_archived, archived_ids, workers, bb_archived_at)
     SELECT thread_id, bot_id, title, deleted_at, purge_at, was_archived, archived_ids, workers, bb_archived_at FROM bot_deleted;
   DROP TABLE bot_deleted;
   ALTER TABLE bot_deleted_next RENAME TO bot_deleted;`,
  // A one-time trigger that throws is retried with backoff, a few times (triggers/engine.ts):
  // attempts counts the failures in a row, error keeps the last one.
  `ALTER TABLE triggers ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE triggers ADD COLUMN error TEXT;`,
  // The feed (src/feed/store.ts): one list per Bot of prepared items publishers (a thread or a plugin) send.
  // (bot_id, publisher_type, publisher_id, key) is the upsert key. JSON columns: payload, primary_action,
  // secondary, link, edits, outcome. working_*: an action was sent and the publisher hasn't resolved it.
  `CREATE TABLE feed_items (
       id TEXT PRIMARY KEY,
       bot_id TEXT NOT NULL,
       publisher_type TEXT NOT NULL,
       publisher_id TEXT NOT NULL,
       publisher_title TEXT NOT NULL,
       key TEXT NOT NULL,
       kind TEXT NOT NULL,
       title TEXT NOT NULL,
       summary TEXT NOT NULL,
       reason TEXT,
       payload TEXT NOT NULL,
       primary_action TEXT NOT NULL,
       secondary TEXT NOT NULL,
       done_label TEXT,
       link TEXT,
       priority TEXT NOT NULL,
       state TEXT NOT NULL,
       snooze_until INTEGER,
       expires_at INTEGER,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       closed_at INTEGER,
       feedback TEXT,
       feedback_reason TEXT,
       feedback_note TEXT,
       edits TEXT NOT NULL,
       working_action TEXT,
       working_at INTEGER,
       outcome TEXT,
       callback TEXT
     );
   CREATE UNIQUE INDEX feed_items_key ON feed_items (bot_id, publisher_type, publisher_id, key);
   CREATE INDEX feed_items_open ON feed_items (bot_id, state);
   CREATE TABLE feed_publishers (
       bot_id TEXT NOT NULL,
       publisher_type TEXT NOT NULL,
       publisher_id TEXT NOT NULL,
       downs_in_row INTEGER NOT NULL DEFAULT 0,
       acted_in_row INTEGER NOT NULL DEFAULT 0,
       probation_since INTEGER,
       PRIMARY KEY (bot_id, publisher_type, publisher_id)
     );`,
  // Feed probation (src/feed/store.ts): asked_at, when Studio asked once whether to turn the publisher off;
  // off_at, when the user turned it off (its publishes are refused).
  `ALTER TABLE feed_publishers ADD COLUMN asked_at INTEGER;
   ALTER TABLE feed_publishers ADD COLUMN off_at INTEGER;`,
  // Feed reads: done today per Bot, the minute sweep (wake, expiry, stuck actions).
  `CREATE INDEX feed_items_closed ON feed_items (bot_id, state, closed_at);
   CREATE INDEX feed_items_snooze ON feed_items (state, snooze_until);
   CREATE INDEX feed_items_expiry ON feed_items (state, expires_at);
   CREATE INDEX feed_items_working ON feed_items (working_at) WHERE working_action IS NOT NULL;`,
  // Feed routing and close callbacks (src/feed/store.ts), after the shipped feed (src/feed/migration.test.ts
  // upgrades a database built by the shipped migrations; existing items get thread_id NULL, notify_close 0): thread_id, the thread that last published the item
  // (a runner's or automation's run thread; a thread publisher's own id); notify_close, the publisher asked to
  // hear when the user closes it without acting. feed_route_threads: threads known to run for a scheduled
  // publisher (a verified automation run, or a thread Studio started for it), with their Bot; spawned = 1 for
  // Studio's own. feed_automations: an automation's project, from a verified run. feed_pending: signals for a
  // scheduled publisher with no live thread (a close, a 👎), delivered with its next action or run.
  `ALTER TABLE feed_items ADD COLUMN thread_id TEXT;
   ALTER TABLE feed_items ADD COLUMN notify_close INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE IF NOT EXISTS feed_route_threads (
       thread_id TEXT PRIMARY KEY,
       publisher_type TEXT NOT NULL,
       publisher_id TEXT NOT NULL,
       bot_id TEXT,
       spawned INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL
     );
   CREATE INDEX IF NOT EXISTS feed_route_threads_publisher ON feed_route_threads (publisher_type, publisher_id, created_at);
   CREATE TABLE IF NOT EXISTS feed_automations (
       automation_id TEXT PRIMARY KEY,
       project_id TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     );
   CREATE TABLE IF NOT EXISTS feed_pending (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       publisher_type TEXT NOT NULL,
       publisher_id TEXT NOT NULL,
       text TEXT NOT NULL,
       created_at INTEGER NOT NULL
     );
   CREATE INDEX IF NOT EXISTS feed_pending_publisher ON feed_pending (publisher_type, publisher_id, id);`,
  // Feed reopen notices (src/feed/service.ts): told_closed, the publisher was told this item closed
  // (notifyOnClose); Undo tells it the reopen only then, and clears it.
  `ALTER TABLE feed_items ADD COLUMN told_closed INTEGER NOT NULL DEFAULT 0;`,
  // Signals (src/signals/store.ts, docs/signals.md): signals_events, the event log, one row per (source,
  // event id) so a repeat is a duplicate; status pending (ruled next), queued (a wake in its batch window),
  // held (quiet hours, until release_at), done, failed; kept 14 days. signals_digests: each Bot's
  // "Handled for you" card for a day (n: the key's generation once the user closed one). signals_alerts:
  // one row per open alert episode (key signals:alert:<source>:<kind>; feed_key, that episode's feed item,
  // signals:alert:<source>:<kind>:<raised at>), written once its card is published, deleted on recovery.
  `CREATE TABLE IF NOT EXISTS signals_events (
       source TEXT NOT NULL,
       event_id TEXT NOT NULL,
       kind TEXT NOT NULL,
       at INTEGER NOT NULL,
       received_at INTEGER NOT NULL,
       summary TEXT NOT NULL,
       body TEXT NOT NULL,
       result TEXT,
       priority TEXT,
       owner TEXT,
       bot_id TEXT,
       status TEXT NOT NULL,
       release_at INTEGER,
       card TEXT,
       note TEXT,
       handled_at INTEGER,
       PRIMARY KEY (source, event_id)
     );
   CREATE INDEX IF NOT EXISTS signals_events_received ON signals_events (received_at);
   CREATE INDEX IF NOT EXISTS signals_events_source ON signals_events (source, received_at);
   CREATE INDEX IF NOT EXISTS signals_events_status ON signals_events (status, release_at);
   CREATE TABLE IF NOT EXISTS signals_digests (
       bot_id TEXT NOT NULL,
       day TEXT NOT NULL,
       n INTEGER NOT NULL DEFAULT 0,
       entries TEXT NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (bot_id, day)
     );
   CREATE TABLE IF NOT EXISTS signals_alerts (
       key TEXT PRIMARY KEY,
       source TEXT NOT NULL,
       kind TEXT NOT NULL,
       bot_id TEXT,
       feed_key TEXT NOT NULL,
       raised_at INTEGER NOT NULL
     );`,
  // Ranking an email card's primary (src/signals/rank.ts, FeedStore.emailSenderHistory): done email items
  // by Bot and sender domain, and by Bot and sender (a sender at a shared domain such as gmail.com is a
  // seek, not a walk of the domain), each newest last. The expressions match EMAIL_SENDER / EMAIL_DOMAIN
  // in src/feed/store.ts exactly (SQLite uses an expression index only for the same expression); a
  // payload that isn't JSON indexes as NULL instead of failing. Partial: only done email items are in them.
  `CREATE INDEX IF NOT EXISTS feed_items_email_domain ON feed_items (
       bot_id,
       substr(lower(json_extract(CASE WHEN json_valid(payload) THEN payload END, '$.from.address')), instr(lower(json_extract(CASE WHEN json_valid(payload) THEN payload END, '$.from.address')), '@') + 1),
       closed_at
     ) WHERE kind = 'email' AND state = 'done';
   CREATE INDEX IF NOT EXISTS feed_items_email_sender ON feed_items (
       bot_id,
       lower(json_extract(CASE WHEN json_valid(payload) THEN payload END, '$.from.address')),
       closed_at
     ) WHERE kind = 'email' AND state = 'done';`,
  // A finished conversation still owed its skill review (src/bot/finish.ts): the review forks it just
  // before BB archives it, since BB can't fork an archived thread.
  `ALTER TABLE bot_finishes ADD COLUMN review_pending INTEGER NOT NULL DEFAULT 0;`,
  // Ask v1 (src/ask/store.ts): one row per ask, keyed by its hidden thread; kept forever, searched by the sidebar field.
  `CREATE TABLE IF NOT EXISTS asks (
       thread_id TEXT PRIMARY KEY,
       title TEXT NOT NULL,
       question TEXT NOT NULL,
       summary TEXT NOT NULL DEFAULT '',
       answer TEXT NOT NULL DEFAULT '',
       used TEXT,
       tier TEXT NOT NULL,
       provider_id TEXT NOT NULL,
       model TEXT NOT NULL,
       tools TEXT NOT NULL DEFAULT '[]',
       context_thread_id TEXT,
       context_title TEXT,
       origin TEXT NOT NULL DEFAULT 'field',
       turns INTEGER NOT NULL DEFAULT 1,
       kept_at INTEGER,
       added_to TEXT NOT NULL DEFAULT '[]',
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );
   CREATE INDEX IF NOT EXISTS asks_updated ON asks (updated_at);`,
  // Keep as thread forks the ask (src/ask/service.ts): the row points at the fork, a conversation of the Bot.
  `ALTER TABLE asks ADD COLUMN kept_thread_id TEXT;
   CREATE INDEX IF NOT EXISTS asks_kept_thread ON asks (kept_thread_id) WHERE kept_thread_id IS NOT NULL;`,
  // Ask v2 (src/ask/profiles.ts): each chat's profile (every earlier ask is an Instant chat), the profile it was
  // handed off to, and the hand-off turn's message (its "Handed off to" divider).
  `ALTER TABLE asks ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'instant';
   ALTER TABLE asks ADD COLUMN handed_off_to TEXT;
   ALTER TABLE asks ADD COLUMN handoff_seq INTEGER;`,
  // Design comments (src/design/server/store.ts): right-click pins (a stable per-design pin number, the click
  // point on the page as percent of the frame, the point inside the element (0-1), the element's role and
  // accessible name, each design's next pin number, never reused; older comments get pins in creation order
  // and keep no point); replies to a comment (the user's and the agent's); the marks drawn with a comment
  // (JSON, src/design/sketch.ts); and every state each screen has had, numbered from 1 per screen (screens
  // that exist now become version 1).
  `ALTER TABLE design_comments ADD COLUMN pin INTEGER;
   ALTER TABLE design_comments ADD COLUMN x REAL;
   ALTER TABLE design_comments ADD COLUMN y REAL;
   ALTER TABLE design_comments ADD COLUMN element_x REAL;
   ALTER TABLE design_comments ADD COLUMN element_y REAL;
   ALTER TABLE design_comments ADD COLUMN element_role TEXT NOT NULL DEFAULT '';
   ALTER TABLE design_comments ADD COLUMN element_name TEXT NOT NULL DEFAULT '';
   UPDATE design_comments SET pin = (
       SELECT COUNT(*) FROM design_comments AS earlier
       WHERE earlier.design_id = design_comments.design_id
         AND (earlier.created_at < design_comments.created_at OR (earlier.created_at = design_comments.created_at AND earlier.id <= design_comments.id))
     );
   CREATE TABLE IF NOT EXISTS design_pin_counters (
       design_id TEXT PRIMARY KEY REFERENCES designs(id) ON DELETE CASCADE,
       next_pin INTEGER NOT NULL
     );
   INSERT INTO design_pin_counters (design_id, next_pin)
     SELECT design_id, MAX(pin) + 1 FROM design_comments GROUP BY design_id;
   CREATE TABLE IF NOT EXISTS design_comment_replies (
       id TEXT PRIMARY KEY,
       comment_id TEXT NOT NULL REFERENCES design_comments(id) ON DELETE CASCADE,
       author TEXT NOT NULL,
       body TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       sent_at INTEGER
     );
   CREATE INDEX IF NOT EXISTS design_comment_replies_comment ON design_comment_replies(comment_id, created_at);
   ALTER TABLE design_comments ADD COLUMN marks TEXT NOT NULL DEFAULT '';
   CREATE TABLE IF NOT EXISTS design_screen_versions (
       design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
       screen_id TEXT NOT NULL,
       version INTEGER NOT NULL,
       title TEXT NOT NULL DEFAULT '',
       caption TEXT NOT NULL DEFAULT '',
       viewport TEXT NOT NULL DEFAULT 'desktop',
       html TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       created_by TEXT NOT NULL DEFAULT '',
       note TEXT NOT NULL DEFAULT '',
       PRIMARY KEY (design_id, screen_id, version)
     );
   INSERT INTO design_screen_versions (design_id, screen_id, version, title, caption, viewport, html, created_at, created_by, note)
     SELECT design_id, id, 1, title, caption, viewport, html, updated_at, '', '' FROM design_screens;`,
  // Capability & Usage Model Router (src/router/): custom role ordering, provider/model toggles,
  // bounded routing log, and optional router_role on bots, runners, and automations.
  `CREATE TABLE IF NOT EXISTS router_role_order (
       role TEXT PRIMARY KEY,
       candidates_json TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     );
   CREATE TABLE IF NOT EXISTS router_toggles (
       target TEXT PRIMARY KEY,
       enabled INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );
   CREATE TABLE IF NOT EXISTS router_log (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       created_at INTEGER NOT NULL,
       caller TEXT NOT NULL,
       role TEXT NOT NULL,
       provider_id TEXT,
       model TEXT,
       family TEXT,
       reason TEXT NOT NULL,
       detail_json TEXT
     );
   CREATE INDEX IF NOT EXISTS router_log_created ON router_log (created_at DESC);
   ALTER TABLE bots ADD COLUMN router_role TEXT;
   ALTER TABLE bot_runners ADD COLUMN router_role TEXT;
   ALTER TABLE bot_automations ADD COLUMN router_role TEXT;`,
  // Capability & Usage Model Router Phase 2 (src/router/): per-thread routing state,
  // manual pinning, proactive quota anti-flapping cooldown, refusal rotation cap, and queued moves.
  `CREATE TABLE IF NOT EXISTS router_thread_state (
       thread_id TEXT PRIMARY KEY,
       role TEXT NOT NULL DEFAULT 'primary',
       pinned INTEGER NOT NULL DEFAULT 0,
       last_quota_migration_at INTEGER,
       refusal_turn_key TEXT,
       refusal_rotations INTEGER NOT NULL DEFAULT 0,
       refusal_tried_families_json TEXT,
       pending_move_json TEXT,
       updated_at INTEGER NOT NULL
     );
   CREATE INDEX IF NOT EXISTS router_thread_state_pending ON router_thread_state (updated_at DESC) WHERE pending_move_json IS NOT NULL;`,
  // Capability & Usage Model Router Phase 3 (src/router/): per-thread self-swap turn cap and anti-flapping cooldown.
  `ALTER TABLE router_thread_state ADD COLUMN last_self_swap_at INTEGER;
   ALTER TABLE router_thread_state ADD COLUMN self_swap_turn_key TEXT;`,
  // Persistent emoji reactions on messages (src/reactions/badges-store.ts):
  // both the user and bots/agents can attach emoji badges to any thread message.
  `CREATE TABLE IF NOT EXISTS message_reactions (
       thread_id TEXT NOT NULL,
       message_id TEXT NOT NULL,
       actor TEXT NOT NULL,
       emoji TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (thread_id, message_id, actor, emoji)
     );`,
  // Custom Bot ordering in the sidebar (src/bot/bot.ts): NULL falls back to primary-first, created_at, id.
  `ALTER TABLE bots ADD COLUMN sort_order INTEGER;`,
  // Archiving a secondary Bot (src/bot/bot.ts): NULL is active, epoch ms is archived.
  `ALTER TABLE bots ADD COLUMN archived_at INTEGER;`,
  // Pinned areas on the Home Areas dashboard (src/areas/store.ts): explicit user pin/unpin overrides.
  `CREATE TABLE IF NOT EXISTS area_pins (
       area_id TEXT PRIMARY KEY,
       pinned INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );`,
  // Dataset review workbench sessions and per-row human verdicts (src/dataset-review/).
  `CREATE TABLE IF NOT EXISTS dataset_reviews (
       id TEXT PRIMARY KEY,
       title TEXT NOT NULL,
       stage TEXT NOT NULL,
       grading_mode TEXT NOT NULL,
       blind INTEGER NOT NULL DEFAULT 1,
       source_path TEXT,
       root_dir TEXT,
       thread_id TEXT,
       tags_json TEXT NOT NULL DEFAULT '[]',
       renderer_html TEXT,
       rows_json TEXT NOT NULL,
       asset_map_json TEXT NOT NULL DEFAULT '{}',
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );
   CREATE TABLE IF NOT EXISTS dataset_review_verdicts (
       review_id TEXT NOT NULL,
       row_id TEXT NOT NULL,
       verdict TEXT,
       tags_json TEXT NOT NULL DEFAULT '[]',
       comment TEXT NOT NULL DEFAULT '',
       step_comments_json TEXT NOT NULL DEFAULT '[]',
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (review_id, row_id)
     );
   CREATE INDEX IF NOT EXISTS dataset_review_verdicts_review ON dataset_review_verdicts (review_id);`,
  // Studio Projects (Context Hubs, src/projects/): orthogonal to Bots and BB git repos.
  // Many-to-many links for threads, Studio items (replacing Tags), BB repos, and a worklog.
  `CREATE TABLE IF NOT EXISTS studio_projects (
       id TEXT PRIMARY KEY,
       slug TEXT NOT NULL,
       name TEXT NOT NULL,
       icon TEXT,
       color TEXT,
       status_summary TEXT NOT NULL DEFAULT '',
       brief TEXT NOT NULL DEFAULT '',
       brief_page_id TEXT,
       archived_at INTEGER,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );
   CREATE UNIQUE INDEX IF NOT EXISTS studio_projects_slug ON studio_projects (slug COLLATE NOCASE);
   CREATE TABLE IF NOT EXISTS studio_project_threads (
       project_id TEXT NOT NULL,
       thread_id TEXT NOT NULL,
       attached_at INTEGER NOT NULL,
       PRIMARY KEY (project_id, thread_id)
     );
   CREATE INDEX IF NOT EXISTS studio_project_threads_thread ON studio_project_threads (thread_id);
   CREATE TABLE IF NOT EXISTS studio_project_items (
       project_id TEXT NOT NULL,
       item_key TEXT NOT NULL,
       attached_at INTEGER NOT NULL,
       PRIMARY KEY (project_id, item_key)
     );
   CREATE INDEX IF NOT EXISTS studio_project_items_item ON studio_project_items (item_key);
   CREATE TABLE IF NOT EXISTS studio_project_repos (
       project_id TEXT NOT NULL,
       bb_project_id TEXT NOT NULL,
       repo_name TEXT NOT NULL,
       repo_path TEXT,
       attached_at INTEGER NOT NULL,
       PRIMARY KEY (project_id, bb_project_id)
     );
   CREATE TABLE IF NOT EXISTS studio_project_worklog (
       id TEXT PRIMARY KEY,
       project_id TEXT NOT NULL,
       thread_id TEXT,
       bot_id TEXT,
       summary TEXT NOT NULL,
       created_at INTEGER NOT NULL
     );
   CREATE INDEX IF NOT EXISTS studio_project_worklog_project ON studio_project_worklog (project_id, created_at DESC);`,
  // Drop legacy tags tables (replaced by Studio Projects).
  `DROP TABLE IF EXISTS item_tags;
   DROP TABLE IF EXISTS tags;`,
  // Unified user-authored Project Notes (tasks are notes with is_task = 1 and done = 0/1).
  `CREATE TABLE IF NOT EXISTS studio_project_notes (
       id TEXT PRIMARY KEY,
       project_id TEXT NOT NULL,
       title TEXT NOT NULL,
       body TEXT NOT NULL DEFAULT '',
       is_task INTEGER NOT NULL DEFAULT 0,
       done INTEGER NOT NULL DEFAULT 0,
       pinned INTEGER NOT NULL DEFAULT 0,
       linked_thread_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );
   CREATE INDEX IF NOT EXISTS studio_project_notes_project ON studio_project_notes (project_id, pinned DESC, updated_at DESC);`,
  // Assigned/default Bot for a Studio Project (Projects remain top-level, not nested under Bots).
  `ALTER TABLE studio_projects ADD COLUMN default_bot_id TEXT;`,
  // Assign automations to a Studio Project so reassigning a Project's Bot moves its automations & output automatically.
  `ALTER TABLE bot_automations ADD COLUMN studio_project_id TEXT;
   CREATE INDEX IF NOT EXISTS bot_automations_studio_project ON bot_automations (studio_project_id);`,
  // Retire legacy bot_runners table (replaced by check-ins, watchers, and Studio Projects).
  `DROP TABLE IF EXISTS bot_runners;`,
];
