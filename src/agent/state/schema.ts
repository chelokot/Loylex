import { addMissingTextColumns } from "../../shared/sqlite.ts";
import { StateConnection } from "./connection.ts";

export const defaultTriggerNames = [
  "loylex",
  "лойлекс",
  "лойликс",
  "чмох",
  "чипа",
  "сипа",
  "лилс",
  "лейлоекс",
  "лейлодекс",
  "лойдекс",
  "лейдекс",
];

export abstract class StateSchema extends StateConnection {
  protected migrate(): void {
    const fresh =
      this.connection.query("SELECT 1 FROM sqlite_master WHERE name = 'router_state'").get() ===
      null;
    const leylobucksOptOutDefault =
      this.connection
        .query("SELECT 1 FROM pragma_table_info('leylobucks_accounts') WHERE name = 'enabled'")
        .get() !== null;
    if (leylobucksOptOutDefault) {
      this.connection.exec(`
        DROP TRIGGER leylobucks_manual_mode_activity;
        ALTER TABLE leylobucks_accounts DROP COLUMN enabled;
        ALTER TABLE leylobucks_accounts
          ADD COLUMN opted_in INTEGER NOT NULL DEFAULT 0 CHECK (opted_in IN (0, 1));
      `);
    }
    this.connection.exec(`
      CREATE TABLE IF NOT EXISTS router_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        handled_seq INTEGER NOT NULL,
        legacy_imported_at INTEGER
      );
      INSERT OR IGNORE INTO router_state (id, handled_seq) VALUES (1, 0);

      CREATE TABLE IF NOT EXISTS update_effects (
        update_id INTEGER PRIMARY KEY,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS update_effects_created_idx ON update_effects(created_at);

      CREATE TABLE IF NOT EXISTS trigger_names (name TEXT PRIMARY KEY);

      CREATE TABLE IF NOT EXISTS messages (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        date INTEGER NOT NULL,
        edit_date INTEGER,
        from_user_id INTEGER,
        from_is_bot INTEGER NOT NULL,
        from_display_name TEXT,
        from_username TEXT,
        message_thread_id INTEGER,
        reply_to_message_id INTEGER,
        text TEXT NOT NULL,
        media_json TEXT NOT NULL,
        raw_json TEXT NOT NULL,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS messages_chat_seq_idx ON messages(chat_id, seq);
      CREATE INDEX IF NOT EXISTS messages_date_idx ON messages(date);

      CREATE TABLE IF NOT EXISTS user_progress (
        user_id INTEGER PRIMARY KEY,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        update_id INTEGER NOT NULL UNIQUE,
        event_seq INTEGER NOT NULL DEFAULT 0,
        context_first_seq INTEGER,
        chat_id INTEGER NOT NULL,
        chat_type TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        message_thread_id INTEGER,
        user_id INTEGER,
        prompt TEXT NOT NULL,
        resume_thread_id TEXT,
        context_mode TEXT NOT NULL DEFAULT 'full',
        attachments_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        claimed_at INTEGER,
        owner_generation INTEGER,
        lease_expires_at INTEGER,
        completed_at INTEGER,
        codex_thread_id TEXT,
        status_id TEXT,
        status_log TEXT NOT NULL DEFAULT '',
        replied INTEGER NOT NULL DEFAULT 0,
        bot_exchanges INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        input_tokens INTEGER,
        cached_input_tokens INTEGER,
        cache_write_input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_output_tokens INTEGER,
        total_tokens INTEGER,
        answer TEXT,
        feedback_for_job_id INTEGER,
        economy_quality INTEGER,
        economy_delta INTEGER NOT NULL DEFAULT 0,
        economy_balance_after INTEGER,
        catgirl_mode INTEGER NOT NULL DEFAULT 0,
        catgirl_messages_left INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        guest_query_id TEXT
      );
      CREATE INDEX IF NOT EXISTS jobs_state_created_idx ON jobs(state, created_at);
      CREATE INDEX IF NOT EXISTS jobs_resume_thread_idx
        ON jobs(state, resume_thread_id, created_at, id);
      CREATE INDEX IF NOT EXISTS jobs_codex_thread_idx
        ON jobs(chat_id, codex_thread_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS jobs_message_idx ON jobs(chat_id, message_id);
      CREATE INDEX IF NOT EXISTS jobs_usage_user_idx ON jobs(user_id, created_at);
      CREATE INDEX IF NOT EXISTS jobs_usage_forum_idx
        ON jobs(chat_id, message_thread_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS jobs_feedback_source_idx
        ON jobs(feedback_for_job_id) WHERE feedback_for_job_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS thread_context (
        thread_id TEXT PRIMARY KEY,
        first_seq INTEGER NOT NULL,
        last_seq INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbound_messages (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        job_id INTEGER,
        codex_thread_id TEXT,
        sent_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id),
        FOREIGN KEY (job_id) REFERENCES jobs(id)
      );
      CREATE INDEX IF NOT EXISTS outbound_thread_idx ON outbound_messages(codex_thread_id);

      CREATE TABLE IF NOT EXISTS job_steers (
        id INTEGER PRIMARY KEY,
        job_id INTEGER NOT NULL REFERENCES jobs(id),
        message_id INTEGER NOT NULL,
        reply_message_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        prompt TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        UNIQUE(job_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS job_steers_pending_idx ON job_steers(job_id, state, id);

      CREATE TABLE IF NOT EXISTS leylobucks_accounts (
        user_id INTEGER PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 0,
        catgirl_messages INTEGER NOT NULL DEFAULT 0,
        next_quiz_size INTEGER NOT NULL DEFAULT 5 CHECK (next_quiz_size >= 5),
        quiz_attempt INTEGER NOT NULL DEFAULT 0 CHECK (quiz_attempt >= 0),
        opted_in INTEGER NOT NULL DEFAULT 0 CHECK (opted_in IN (0, 1)),
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS leylobucks_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        delta INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        reason TEXT NOT NULL,
        update_id INTEGER,
        job_id INTEGER,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        UNIQUE(user_id, update_id)
      );
      CREATE INDEX IF NOT EXISTS leylobucks_transactions_user_idx
        ON leylobucks_transactions(user_id, created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS leylobucks_quiz_sessions (
        user_id INTEGER PRIMARY KEY,
        question_count INTEGER NOT NULL CHECK (question_count >= 5),
        questions_json TEXT NOT NULL,
        answers_json TEXT NOT NULL DEFAULT '[]',
        question_index INTEGER NOT NULL DEFAULT 0,
        correct_count INTEGER NOT NULL DEFAULT 0,
        attempt INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS leylobucks_activity (
        user_id INTEGER PRIMARY KEY,
        last_interaction_at INTEGER NOT NULL,
        auto_hidden INTEGER NOT NULL DEFAULT 0 CHECK (auto_hidden IN (0, 1))
      );

      -- Separate from the explicit opt-in preference: waking an idle account must never
      -- undo a manual /bucks off. Ordinary earnings and response footers are not activity.
      CREATE TRIGGER IF NOT EXISTS leylobucks_manual_mode_activity
      AFTER UPDATE OF opted_in ON leylobucks_accounts
      BEGIN
        INSERT INTO leylobucks_activity (user_id, last_interaction_at, auto_hidden)
        VALUES (NEW.user_id, NEW.updated_at, 0)
        ON CONFLICT(user_id) DO UPDATE SET
          last_interaction_at = excluded.last_interaction_at, auto_hidden = 0;
      END;

      CREATE TABLE IF NOT EXISTS mines_players (
        chat INTEGER NOT NULL,
        seed TEXT NOT NULL,
        user INTEGER NOT NULL,
        name TEXT NOT NULL,
        opened TEXT NOT NULL DEFAULT '[]',
        started INTEGER,
        ended INTEGER,
        lost INTEGER NOT NULL DEFAULT 0,
        message INTEGER,
        PRIMARY KEY (chat, seed, user)
      );

      CREATE TABLE IF NOT EXISTS session_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        job_id INTEGER NOT NULL REFERENCES jobs(id),
        thread_id TEXT,
        provider TEXT,
        chat_id INTEGER NOT NULL,
        chat_type TEXT NOT NULL,
        user_id INTEGER,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        raw TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_log_job_idx ON session_log(job_id);
      CREATE TRIGGER IF NOT EXISTS session_log_no_update BEFORE UPDATE ON session_log
      BEGIN SELECT RAISE(ABORT, 'session_log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS session_log_no_delete BEFORE DELETE ON session_log
      BEGIN SELECT RAISE(ABORT, 'session_log is append-only'); END;

      CREATE VIEW IF NOT EXISTS session_log_folded AS
        SELECT seq, replace(replace(text, 'ё', 'е'), 'Ё', 'Е') AS text FROM session_log;
      CREATE VIRTUAL TABLE IF NOT EXISTS session_log_fts USING fts5(
        text,
        content = 'session_log_folded',
        content_rowid = 'seq',
        tokenize = 'unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER IF NOT EXISTS session_log_index AFTER INSERT ON session_log
      BEGIN
        INSERT INTO session_log_fts (rowid, text)
        VALUES (NEW.seq, replace(replace(NEW.text, 'ё', 'е'), 'Ё', 'Е'));
      END;
    `);
    addMissingTextColumns(this.connection, "jobs", ["guest_query_id"]);
    if (fresh) {
      const seed = this.connection.query("INSERT INTO trigger_names (name) VALUES (?)");
      for (const name of defaultTriggerNames) seed.run(name);
    }
  }
}
