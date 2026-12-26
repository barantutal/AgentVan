import { type EpisodeContent, fold } from '@agentvan/shared';
import Database from 'better-sqlite3';

export type DB = Database.Database;

const CHAT_DEFAULTS_V2 = `CREATE TABLE chat_defaults_v2 (
    project TEXT PRIMARY KEY,
    mode TEXT,
    tool_profile TEXT
  );
  INSERT INTO chat_defaults_v2 (project, mode)
    SELECT project, mode FROM chat_defaults;
  DROP TABLE chat_defaults;
  ALTER TABLE chat_defaults_v2 RENAME TO chat_defaults;`;

// Each entry is a schema version; never reorder, only append.
const MIGRATIONS: (string | ((db: DB) => void))[] = [
  `
  CREATE TABLE terminals (
    id          TEXT PRIMARY KEY,
    agent_kind  TEXT NOT NULL,
    cwd         TEXT NOT NULL,
    current_session_id TEXT,
    created_at  TEXT NOT NULL,
    closed_at   TEXT
  );

  CREATE TABLE sessions (
    id            TEXT PRIMARY KEY,          -- session id assigned by the agent
    agent_kind    TEXT NOT NULL,
    cwd           TEXT,
    terminal_id   TEXT,
    origin        TEXT NOT NULL,             -- panel | external
    status        TEXT NOT NULL,
    unread        INTEGER NOT NULL DEFAULT 0,
    attention     TEXT,                      -- JSON or NULL
    hook_seen     INTEGER NOT NULL DEFAULT 0,-- whether at least one live event came from this session
    last_event_at TEXT,
    ended_at      TEXT,
    -- derived from the transcript
    transcript_path   TEXT,
    transcript_offset INTEGER NOT NULL DEFAULT 0,
    summary           TEXT,                  -- TranscriptSummary JSON
    last_activity_at  TEXT,
    created_at        TEXT NOT NULL
  );
  CREATE INDEX sessions_activity ON sessions (last_activity_at DESC);
  CREATE INDEX sessions_terminal ON sessions (terminal_id);

  CREATE TABLE events (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL,
    terminal_id TEXT,
    kind        TEXT NOT NULL,
    payload     TEXT NOT NULL,               -- common event (JSON)
    raw         TEXT,                        -- raw payload sent by the agent, truncated
    received_at TEXT NOT NULL
  );
  CREATE INDEX events_session ON events (session_id, seq);
  `,
  `
  -- Full-text search. Only what the user wrote, the agent's text replies and a short
  -- summary of tool calls are indexed; thinking and tool output are not.
  CREATE TABLE messages (
    id         INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    item_id    TEXT NOT NULL,              -- entry id assigned by the agent
    kind       TEXT NOT NULL,              -- user | assistant | tool
    at         TEXT,
    text       TEXT NOT NULL,
    UNIQUE (session_id, item_id, kind)
  );
  CREATE INDEX messages_session ON messages (session_id);
  CREATE INDEX messages_at ON messages (at DESC);

  -- Trigram: searching "test" also finds "testlerde" (Turkish suffixes).
  -- Contentless table: the text lives in messages, only the index is here.
  -- The indexed text is folded (see shared/fold).
  CREATE VIRTUAL TABLE messages_fts USING fts5(
    folded, content='', contentless_delete=1, tokenize='trigram'
  );

  -- Previously processed transcripts aren't in the message index; re-read them from the start.
  UPDATE sessions SET transcript_offset = 0;
  `,
  `
  -- Session summaries. The source of truth is the Markdown file under ~/.agentvan/memory;
  -- this table is its index (docs/02-memory-format.md, section 8).
  CREATE TABLE episodes (
    session_id          TEXT PRIMARY KEY,
    project             TEXT,                 -- project name in the memory store
    name                TEXT,                 -- file name (without extension)
    path                TEXT,
    status              TEXT NOT NULL,        -- ready | failed
    error               TEXT,
    attempts            INTEGER NOT NULL DEFAULT 0,
    content             TEXT,                 -- EpisodeContent JSON
    summarized_through  TEXT,                 -- id of the last summarized item
    summarized_messages INTEGER NOT NULL DEFAULT 0,
    chunks              INTEGER NOT NULL DEFAULT 0,
    truncated           INTEGER NOT NULL DEFAULT 0,
    masked_secrets      INTEGER NOT NULL DEFAULT 0,
    model               TEXT,
    cost_usd            REAL,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
  );

  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  -- Log of how memory reaches sessions (docs/03-injection.md, section 6).
  -- For now only the agent's MCP searches, pulls and proposals are recorded.
  CREATE TABLE injections (
    id         INTEGER PRIMARY KEY,
    at         TEXT NOT NULL,
    session_id TEXT,
    channel    TEXT NOT NULL,              -- pull | search | propose | digest | hint
    memory_id  TEXT,                       -- entry id in the memory store
    form       TEXT,                       -- body | pointer | full
    chars      INTEGER NOT NULL DEFAULT 0,
    detail     TEXT                        -- extra info such as the search query
  );
  CREATE INDEX injections_memory ON injections (memory_id, at);
  CREATE INDEX injections_session ON injections (session_id, at);
  `,
  `
  -- Which load profile the terminal was launched with (docs/06-lean-profile.md)
  ALTER TABLE terminals ADD COLUMN profile TEXT NOT NULL DEFAULT 'full';
  `,
  `
  -- Per-session load selection for the custom profile, JSON (docs/10-session-load-selection.md)
  ALTER TABLE terminals ADD COLUMN load TEXT;
  `,
  `CREATE TABLE orchestration_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);`,
  `CREATE TABLE integration_accounts (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    label TEXT NOT NULL,
    identity TEXT NOT NULL,
    credentials TEXT NOT NULL,
    UNIQUE (provider, subject)
  );`,
  `CREATE TABLE removed_history (session_id TEXT PRIMARY KEY);`,
  `
  -- Launch options a terminal was started with (model, effort, permission mode), JSON.
  -- Used to start the terminal again with the same options after a reboot.
  ALTER TABLE terminals ADD COLUMN launch TEXT;
  `,
  `
  -- Summaries gained the effort, the startup context size and the post-compaction estimate,
  -- which need the whole transcript; re-read transcripts from the start.
  UPDATE sessions SET transcript_offset = 0;
  `,
  `
  -- Keep the starting workspace separate from the directory reported by live events.
  ALTER TABLE sessions ADD COLUMN project_cwd TEXT;
  UPDATE sessions SET project_cwd = COALESCE(
    NULLIF(json_extract(summary, '$.cwd'), ''),
    (SELECT NULLIF(terminals.cwd, '') FROM terminals WHERE terminals.id = sessions.terminal_id),
    NULLIF(cwd, '')
  );
  `,
  `
  -- Keep summaries separate from message counts and transcript reindexing.
  CREATE VIRTUAL TABLE episodes_fts USING fts5(
    folded, content='', contentless_delete=1, tokenize='trigram'
  );
  INSERT INTO episodes_fts(rowid, folded)
    SELECT rowid, fold_text(episode_text(content)) FROM episodes WHERE content IS NOT NULL;

  CREATE TRIGGER episodes_insert AFTER INSERT ON episodes WHEN new.content IS NOT NULL BEGIN
    INSERT INTO episodes_fts(rowid, folded) VALUES (new.rowid, fold_text(episode_text(new.content)));
  END;
  CREATE TRIGGER episodes_update AFTER UPDATE OF content ON episodes BEGIN
    DELETE FROM episodes_fts WHERE rowid = old.rowid;
    INSERT INTO episodes_fts(rowid, folded)
      SELECT new.rowid, fold_text(episode_text(new.content)) WHERE new.content IS NOT NULL;
  END;
  CREATE TRIGGER episodes_delete AFTER DELETE ON episodes BEGIN
    DELETE FROM episodes_fts WHERE rowid = old.rowid;
  END;
  `,
  `
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    summary TEXT NOT NULL
  );
  CREATE TABLE chat_turns (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id),
    data TEXT NOT NULL
  );
  CREATE INDEX chat_turns_by_chat ON chat_turns(chat_id);
  `,
  `CREATE TABLE chat_files (
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    preexisting INTEGER NOT NULL DEFAULT 0,
    edited INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(chat_id, path)
  );`,
  `CREATE TABLE chat_defaults (
    project TEXT PRIMARY KEY,
    mode TEXT NOT NULL
  );
  CREATE TABLE chat_rules (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    label TEXT NOT NULL,
    UNIQUE(project, fingerprint)
  );`,
  `
  CREATE TABLE IF NOT EXISTS activity_events (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    id           TEXT NOT NULL UNIQUE,
    dedupe_key   TEXT NOT NULL UNIQUE,
    source       TEXT NOT NULL,
    event_type   TEXT NOT NULL,
    agent        TEXT NOT NULL,
    project_cwd  TEXT NOT NULL,
    project_name TEXT NOT NULL,
    target_id    TEXT NOT NULL,
    terminal_id  TEXT,
    title        TEXT NOT NULL,
    request_id   TEXT,
    tool         TEXT,
    duration_ms  INTEGER,
    resolved_at  TEXT,
    updated_rev  INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    created_ms   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS activity_events_order ON activity_events (seq DESC);
  CREATE INDEX IF NOT EXISTS activity_events_target ON activity_events (source, target_id, seq DESC);
  CREATE INDEX IF NOT EXISTS activity_events_request ON activity_events (source, target_id, request_id);
  CREATE INDEX IF NOT EXISTS activity_events_retention ON activity_events (created_ms);
  CREATE INDEX IF NOT EXISTS activity_events_updated_rev ON activity_events (updated_rev);

  CREATE TABLE IF NOT EXISTS activity_read_state (
    device_id      TEXT PRIMARY KEY,
    initialized_at TEXT NOT NULL,
    last_seen_seq  INTEGER NOT NULL DEFAULT 0,
    last_seen_at   TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS activity_event_reads (
    device_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    read_at   TEXT NOT NULL,
    PRIMARY KEY (device_id, event_seq)
  );
  CREATE INDEX IF NOT EXISTS activity_event_reads_device ON activity_event_reads (device_id, event_seq);
  `,
  `
  -- Full-text index for structured chat turns (Cross-project Search).
  CREATE TABLE IF NOT EXISTS chat_messages (
    id      INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    kind    TEXT NOT NULL,
    at      TEXT,
    text    TEXT NOT NULL,
    UNIQUE (chat_id, turn_id, item_id, kind)
  );
  CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages (chat_id, id DESC);
  CREATE INDEX IF NOT EXISTS chat_messages_turn ON chat_messages (chat_id, turn_id);
  CREATE INDEX IF NOT EXISTS chat_messages_at ON chat_messages (at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS chat_messages_fts USING fts5(
    folded, content='', contentless_delete=1, tokenize='trigram'
  );
  `,
  `ALTER TABLE sessions ADD COLUMN turn_started_at TEXT;`,
  `ALTER TABLE sessions ADD COLUMN last_error TEXT;`,
  `CREATE TABLE chat_previous_sessions (
    session_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE
  );
  CREATE TRIGGER remember_chat_session AFTER UPDATE OF summary ON chats
  WHEN json_extract(OLD.summary, '$.sessionId') IS NOT NULL
    AND json_extract(OLD.summary, '$.sessionId') IS NOT json_extract(NEW.summary, '$.sessionId')
  BEGIN
    INSERT OR IGNORE INTO chat_previous_sessions VALUES (json_extract(OLD.summary, '$.sessionId'), NEW.id);
  END;`,
  CHAT_DEFAULTS_V2,
  (db) => {
    // Early worktree builds used the chat-defaults version for repo_root instead.
    // Upgrade either layout without rebuilding a table that already has tool profiles.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('chat_defaults') WHERE name = 'tool_profile'").get()) {
      db.exec(CHAT_DEFAULTS_V2);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'repo_root'").get()) {
      db.exec('ALTER TABLE sessions ADD COLUMN repo_root TEXT');
    }
  },
  `
  -- Independent second-opinion reviews for local Chat turns (docs/24-agent-review-agent.md).
  -- Raw patch text is never persisted; only metadata and validated findings are stored.
  CREATE TABLE IF NOT EXISTS chat_review_preferences (
    chat_id    TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    mode       TEXT NOT NULL,
    reviewer   TEXT NOT NULL,
    model      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS chat_reviews (
    id           TEXT PRIMARY KEY,
    chat_id      TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    turn_id      TEXT NOT NULL,
    reviewer     TEXT NOT NULL,
    model        TEXT NOT NULL,
    status       TEXT NOT NULL,
    reason_code  TEXT,
    reason       TEXT,
    input_digest TEXT,
    file_count   INTEGER NOT NULL DEFAULT 0,
    patch_count  INTEGER NOT NULL DEFAULT 0,
    duration_ms  INTEGER,
    cost_usd     REAL,
    findings     TEXT NOT NULL DEFAULT '[]',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    completed_at TEXT,
    UNIQUE (chat_id, turn_id, reviewer)
  );
  CREATE INDEX IF NOT EXISTS chat_reviews_chat ON chat_reviews (chat_id, created_at ASC);
  `,
  `
  -- Content-addressed managed image artifacts (kept separate from transcript text).
  CREATE TABLE IF NOT EXISTS reply_image_blobs (
    digest     TEXT PRIMARY KEY,
    mime       TEXT NOT NULL,
    width      INTEGER NOT NULL,
    height     INTEGER NOT NULL,
    bytes      INTEGER NOT NULL,
    ext        TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  -- Conversation-bound opaque references for images appearing in assistant replies.
  CREATE TABLE IF NOT EXISTS reply_images (
    id              TEXT PRIMARY KEY,
    scope           TEXT NOT NULL,              -- chat | session
    conversation_id TEXT NOT NULL,
    turn_id         TEXT NOT NULL,
    item_id         TEXT NOT NULL,
    href            TEXT NOT NULL,
    caption         TEXT NOT NULL,
    filename        TEXT NOT NULL,
    source_kind     TEXT NOT NULL,              -- project | turn-output | imported | external
    source_path     TEXT,
    blob_digest     TEXT REFERENCES reply_image_blobs(digest),
    mime            TEXT,
    width           INTEGER,
    height          INTEGER,
    bytes           INTEGER,
    status          TEXT NOT NULL,              -- ready | missing | unsupported | denied | oversized | invalid
    reason          TEXT,
    can_import      INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    UNIQUE (scope, conversation_id, item_id, href)
  );
  CREATE INDEX IF NOT EXISTS reply_images_conv ON reply_images (scope, conversation_id);
  CREATE INDEX IF NOT EXISTS reply_images_blob ON reply_images (blob_digest);
  `,
  `CREATE TABLE IF NOT EXISTS chat_upload_receipts (
    turn_id TEXT PRIMARY KEY REFERENCES chat_turns(id) ON DELETE CASCADE,
    digest TEXT NOT NULL
  );`,
  db => {
    for (const table of ['chat_review_preferences', 'chat_reviews']) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'effort'").get(table)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN effort TEXT`);
      }
    }
  },
  // ACP providers can keep their own transcripts. Exclude these IDs even after chat deletion.
  `CREATE TABLE IF NOT EXISTS chat_review_sessions (session_id TEXT PRIMARY KEY);`,
  db => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('chat_review_preferences') WHERE name = 'options'").get()) {
      db.exec("ALTER TABLE chat_review_preferences ADD COLUMN options TEXT NOT NULL DEFAULT '{}'");
    }
    // Keep automatic turn dispatch unique while allowing independent manual reviews.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('chat_reviews') WHERE name = 'manual'").get()) {
      db.exec(`
        ALTER TABLE chat_reviews RENAME TO chat_reviews_old;
        CREATE TABLE chat_reviews (
          id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL, reviewer TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL,
          reason_code TEXT, reason TEXT, input_digest TEXT, file_count INTEGER NOT NULL DEFAULT 0,
          patch_count INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, cost_usd REAL,
          findings TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          completed_at TEXT, effort TEXT, manual INTEGER NOT NULL DEFAULT 0, options TEXT NOT NULL DEFAULT '{}'
        );
        INSERT INTO chat_reviews
          SELECT id, chat_id, turn_id, reviewer, model, status, reason_code, reason, input_digest,
            file_count, patch_count, duration_ms, cost_usd, findings, created_at, updated_at, completed_at, effort, 0, '{}'
          FROM chat_reviews_old;
        DROP TABLE chat_reviews_old;
        CREATE INDEX chat_reviews_chat ON chat_reviews (chat_id, created_at);
        CREATE UNIQUE INDEX chat_reviews_automatic ON chat_reviews (chat_id, turn_id, reviewer) WHERE manual = 0;
      `);
    }
  },
  // Local management metadata only. Keep it separate from the phone activity feed.
  `CREATE TABLE IF NOT EXISTS agent_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe_key TEXT NOT NULL UNIQUE,
    target TEXT NOT NULL,
    origin TEXT,
    created_ms INTEGER NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_events_target ON agent_events(target, seq);
  CREATE INDEX IF NOT EXISTS agent_events_origin ON agent_events(origin) WHERE origin IS NOT NULL;
  CREATE INDEX IF NOT EXISTS agent_events_age ON agent_events(created_ms);
  INSERT OR IGNORE INTO meta(key, value) VALUES ('agent_epoch', lower(hex(randomblob(16))));
  CREATE TRIGGER IF NOT EXISTS agent_events_chat_delete AFTER DELETE ON chats BEGIN
    DELETE FROM agent_events WHERE target = 'chat:' || OLD.id OR origin = 'chat:' || OLD.id;
    UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'agent_epoch' AND changes() > 0;
  END;
  CREATE TRIGGER IF NOT EXISTS agent_events_history_remove AFTER INSERT ON removed_history BEGIN
    DELETE FROM agent_events WHERE target = 'session:' || NEW.session_id;
    UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'agent_epoch' AND changes() > 0;
  END;`,
];

// Only index fields visible on the summary card. A damaged cache entry must not prevent startup.
function episodeText(raw: string): string {
  try {
    const { title, goal, done, decisions, open, files } = JSON.parse(raw) as EpisodeContent;
    return [title, goal, done, decisions, open, files].flat().filter((v) => typeof v === 'string').join('\n');
  } catch {
    return '';
  }
}

export function openDb(file: string): DB {
  const db = new Database(file);
  db.function('episode_text', { deterministic: true }, episodeText);
  db.function('fold_text', { deterministic: true }, fold);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');

  const current = db.pragma('user_version', { simple: true }) as number;
  // Review previews also used v23. Replay the idempotent worktree migration
  // when upgrading that layout so session queries can rely on repo_root.
  const reviewPreview = current === 23 &&
    !db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'repo_root'").get();
  // Early upload builds used v21 for receipts instead of session history.
  const uploadPreview = current === 21 &&
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_previous_sessions'").get();
  const start = uploadPreview ? 20 : reviewPreview ? 22 : current;
  for (let v = start; v < MIGRATIONS.length; v += 1) {
    const sql = MIGRATIONS[v];
    if (!sql) continue;
    db.transaction(() => {
      if (typeof sql === 'string') db.exec(sql);
      else sql(db);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  db.exec(`CREATE TABLE IF NOT EXISTS task_permissions (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, remaining INTEGER NOT NULL,
    state TEXT NOT NULL, last_used INTEGER
  );
  CREATE TABLE IF NOT EXISTS permission_events (
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, grant_id TEXT NOT NULL, reason TEXT NOT NULL,
    FOREIGN KEY(grant_id) REFERENCES task_permissions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS permission_history ON permission_events(at);`);
  return db;
}
