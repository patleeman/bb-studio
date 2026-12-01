#!/usr/bin/env python3
"""Two feed items FeedStagedUITests expects, on a staged BB (never your own):
an email with a reply drafted and a task, both published by the staged
thread to the staged Bot. Written into Studio's database because feed.publish
only takes plugin callers and feed_publish is an agent tool, and the staged
server has neither; everything after that (overview, act, edit, done,
feed-changed) runs through the server. Prints the item ids, comma-separated,
for TEST_RUNNER_BBGO_QA_FEED.

    . "$TMPDIR/bb-ios-staged.XXXX/capture.env"
    python3 -I ios/scripts/seed-staged-feed.py "$BB_DATA_DIR" "$TEST_RUNNER_BBGO_QA_BOT" "$TEST_RUNNER_BBGO_QA_THREAD"
"""
import json, os, sqlite3, sys, time

if len(sys.argv) != 4: raise SystemExit("usage: seed-staged-feed.py <staged data dir> <bot id> <publisher thread id>")
data_dir, bot_id, thread_id = sys.argv[1:]
if os.path.realpath(data_dir).startswith(os.path.realpath(os.path.expanduser("~/.bb-studio"))):
    raise SystemExit("Refusing to seed the live BB data dir.")
db_path = os.path.join(data_dir, "plugins", "studio", "data.db")
if not os.path.exists(db_path): raise SystemExit(f"No Studio database at {db_path}")

now = int(time.time() * 1000)
items = [
    dict(id="fd_staged_email", key="staged:email", kind="email", title="Staged feed reply", summary="Reply drafted",
         reason="A staged test item", priority="high", done_label="Archive",
         payload={"from": {"name": "Staged Sender", "address": "sender@example.test"}, "subject": "Staged question",
                  "received": now - 3_600_000, "body": "Could you confirm the staged plan?",
                  "draft": {"body": "Yes, the staged plan holds."}},
         primary={"id": "send", "label": "Send"}),
    dict(id="fd_staged_task", key="staged:task", kind="task", title="Staged follow-up task", summary="Due soon",
         reason=None, priority="normal", done_label="Complete",
         payload={"text": "Staged follow-up task", "due": now + 86_400_000},
         primary={"id": "open", "label": "Open"}),
]

db = sqlite3.connect(db_path, timeout=10)
with db:
    for item in items:
        db.execute("DELETE FROM feed_items WHERE id = ?", (item["id"],))
        db.execute(
            """INSERT INTO feed_items (id, bot_id, publisher_type, publisher_id, publisher_title, key, kind, title, summary,
               reason, payload, primary_action, secondary, done_label, link, priority, state, created_at, updated_at, edits)
               VALUES (?, ?, 'thread', ?, 'Staged QA Thread', ?, ?, ?, ?, ?, ?, ?, '[]', ?, NULL, ?, 'new', ?, ?, '{}')""",
            (item["id"], bot_id, thread_id, item["key"], item["kind"], item["title"], item["summary"], item["reason"],
             json.dumps(item["payload"]), json.dumps(item["primary"]), item["done_label"], item["priority"], now, now))
db.close()
print(",".join(item["id"] for item in items))
