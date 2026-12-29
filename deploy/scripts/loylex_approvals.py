import json
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import loylex_approval_kinds as kinds
import loylex_machines as machines
import loylex_telegram_account as telegram_account
from loylex_approval_execution import T3Notices
from loylex_approval_host import ApprovalError, encoded, secret
from loylex_approval_kinds import Outcome
from loylex_approval_notices import RICH_MESSAGE_LIMIT, footer, notice_content
from loylex_approval_validation import execute_t3, snapshot_t3, t3_approver, t3_connection_status, t3_status, validate_t3
from loylex_direct_access import DIRECT, DIRECT_T3, OPERATOR_ID, DirectAccess, audit_text
from loylex_machine_sessions import SESSION, SESSION_RUN, MachineSessions
from loylex_http import HttpError, request


TELEGRAM_API = "https://api.telegram.org"
POLL_SECONDS = 30
LIFETIME_SECONDS = {"merge": 7 * 86400, "command": 3600, "machine": 3600, "github": 3600, "pull-request": 86400,
                    "t3": 3600, SESSION: 3600, telegram_account.CALL: 3600, telegram_account.LOGIN: 3600}
QUERIES = {"t3-status": t3_status, "t3-connection": t3_connection_status,
           "machine-status": machines.status, "machine-key": machines.gateway_key,
           "telegram-login-answer": telegram_account.submit_answer}
SUBMITTED_KINDS = {*LIFETIME_SECONDS, *QUERIES, SESSION_RUN}
ACTIVE_STATES = ("pending", "approved", "executing")


class Approvals(T3Notices, MachineSessions, DirectAccess):
    def __init__(self, root: Path) -> None:
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.lock = threading.RLock()
        self.audit_lock = threading.Lock()
        self.execution_lock = threading.Lock()
        self.database = sqlite3.connect(root / "approvals.sqlite", check_same_thread=False)
        self.database.row_factory = sqlite3.Row
        self.database.execute("PRAGMA journal_mode=WAL")
        self.database.execute("PRAGMA synchronous=FULL")
        self.database.execute("""CREATE TABLE IF NOT EXISTS approvals (
            id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, reply_id INTEGER NOT NULL,
            thread_id INTEGER, created INTEGER NOT NULL, kind TEXT NOT NULL, snapshot TEXT NOT NULL,
            text TEXT NOT NULL, state TEXT NOT NULL, message_id INTEGER, exit_code INTEGER, output TEXT
        )""")
        self.database.execute("CREATE TABLE IF NOT EXISTS direct_access (id TEXT PRIMARY KEY, actor INTEGER NOT NULL, dm INTEGER)")
        self.database.execute("""CREATE TABLE IF NOT EXISTS audit_entries (
            id TEXT PRIMARY KEY, session TEXT NOT NULL, target TEXT NOT NULL
        )""")
        self.database.execute("CREATE INDEX IF NOT EXISTS audit_session ON audit_entries(session)")
        self.database.execute("CREATE TABLE IF NOT EXISTS notices (approval_id TEXT PRIMARY KEY, content TEXT NOT NULL)")
        self.database.execute("CREATE TABLE IF NOT EXISTS sessions (approval_id TEXT PRIMARY KEY, ends INTEGER NOT NULL)")
        self.database.execute(
            "UPDATE approvals SET state='failed', output='Interrupted by a supervisor restart; "
            "inspect the result before resubmitting' WHERE state='executing'"
        )
        self.database.commit()

    def _row(self, identifier: str) -> sqlite3.Row:
        with self.lock:
            row = self.database.execute("SELECT * FROM approvals WHERE id=?", (identifier,)).fetchone()
        if row is None:
            raise ApprovalError("Unknown approval")
        return row

    def status(self, identifier: str) -> dict[str, Any]:
        row = self._row(identifier)
        result = None if row["output"] is None else {"exitCode": row["exit_code"], "output": row["output"]}
        return {"id": row["id"], "state": row["state"], "result": result}

    def _transition(self, identifier: str, before: str, after: str, outcome: Outcome | None = None) -> bool:
        result = (None, None) if outcome is None else (outcome.exit_code, outcome.output)
        with self.lock:
            changed = self.database.execute(
                "UPDATE approvals SET state=?, exit_code=?, output=? WHERE id=? AND state=?",
                (after, *result, identifier, before),
            ).rowcount == 1
            self.database.commit()
        if changed:
            self._render(self._row(identifier))
        return changed

    def submit_live(self, payload: dict[str, Any]) -> dict[str, Any]:
        kind = payload["operation"]["kind"]
        if kind in DIRECT | {SESSION, SESSION_RUN, telegram_account.LOGIN, "telegram-login-answer"}:
            if type(payload.get("actor")) is not int:
                raise ApprovalError("Start a new request from a live allowed account")
            if kind in {telegram_account.LOGIN, "telegram-login-answer"} and payload["actor"] != OPERATOR_ID:
                raise ApprovalError("Only the operator can sign in")
        return self.submit(payload)

    def submit(self, payload: dict[str, Any]) -> dict[str, Any]:
        actor = payload.get("actor")
        purpose = payload.get("purpose", "")
        if "actor" in payload:
            if type(actor) is not int or actor <= 0:
                raise ApprovalError("Invalid live sender")
            payload = {key: value for key, value in payload.items() if key not in {"actor", "purpose"}}
        if set(payload) != {"chatId", "replyId", "threadId", "operation"}:
            raise ApprovalError("Expected chatId, replyId, threadId and operation")
        if type(payload["chatId"]) is not int or type(payload["replyId"]) is not int or payload["replyId"] <= 0:
            raise ApprovalError("Invalid Telegram address")
        if payload["threadId"] is not None and (type(payload["threadId"]) is not int or payload["threadId"] <= 0):
            raise ApprovalError("Invalid Telegram thread")
        operation = payload["operation"]
        if not isinstance(operation, dict) or operation.get("kind") not in SUBMITTED_KINDS:
            raise ApprovalError(f"operation.kind must be one of {', '.join(sorted(SUBMITTED_KINDS))}")
        kind = operation["kind"]
        direct = actor is not None and kind in DIRECT
        if kind == "merge" and "expectedHead" in operation:
            if actor != OPERATOR_ID:
                raise ApprovalError("A direct merge requires a live operator request")
            direct = True
        if actor is not None and kind in {SESSION, SESSION_RUN}:
            raise ApprovalError("Use a separate audited machine request for each command")
        if direct and kind == "machine-status":
            purpose = purpose or "Проверка состояния компьютера"
            snapshot = operation
        elif kind in QUERIES:
            return QUERIES[kind]({key: value for key, value in operation.items() if key != "kind"})
        elif kind == SESSION_RUN:
            return self._session_run(payload["chatId"], operation)
        elif kind == "t3":
            snapshot = snapshot_t3(operation)
            snapshot["approver"] = t3_approver(snapshot["machine"])
            direct = (actor == OPERATOR_ID and snapshot["approver"] == OPERATOR_ID
                      and snapshot["action"] in DIRECT_T3)
            if direct:
                purpose = purpose or DIRECT_T3[snapshot["action"]]
            else:
                text = self._t3_text(snapshot)
        else:
            kinds.validate(operation)
            snapshot, text = kinds.prepare(operation)
            if kind == "pull-request" and actor == OPERATOR_ID:
                direct = True
        if direct:
            text = audit_text(actor, purpose, snapshot)
        if len(text) > RICH_MESSAGE_LIMIT:
            raise ApprovalError("The request is too large to show in Telegram")
        with self.lock:
            now = int(time.time())
            active = self.database.execute(
                f"SELECT chat_id FROM approvals WHERE state IN {ACTIVE_STATES} AND kind!=?", (SESSION_RUN,)
            ).fetchall()
            recent = self.database.execute(
                "SELECT COUNT(*) FROM approvals WHERE created>? AND kind!=?", (now - 3600, SESSION_RUN)
            ).fetchone()[0]
            if len(active) >= 10 or sum(row[0] == payload["chatId"] for row in active) >= 3 or recent >= 30:
                raise ApprovalError("Approval queue limit reached; wait or cancel existing requests")
            identifier = uuid.uuid4().hex
            self.database.execute(
                "INSERT INTO approvals (id,chat_id,reply_id,thread_id,created,kind,snapshot,text,state) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (identifier, payload["chatId"], payload["replyId"], payload["threadId"], now, kind,
                 json.dumps(snapshot, ensure_ascii=False), text, "executing" if direct else "pending"),
            )
            if direct:
                self.database.execute("INSERT INTO direct_access (id,actor) VALUES (?,?)", (identifier, actor))
            self.database.commit()
        if direct:
            try:
                if kind in DIRECT:
                    self._append_audit(identifier, payload, actor, snapshot)
                else:
                    self._announce(identifier, payload, text)
            except Exception:
                self._transition(identifier, "executing", "failed", Outcome(False, None, "Notice delivery failed"))
                raise
            if kind == "machine-status":
                try:
                    result = machines.status({"machine": operation["machine"]})
                except Exception:
                    self._transition(identifier, "executing", "failed", Outcome(False, None, "Machine status failed"))
                    raise
                self._transition(identifier, "executing", "done", Outcome(True, None, ""))
                return result
            threading.Thread(target=self._execute, args=(identifier,), daemon=True).start()
            return self.status(identifier)
        try:
            message = self._telegram("sendRichMessage", {
                "chat_id": payload["chatId"],
                "rich_message": {"markdown": text},
                "reply_parameters": {"message_id": payload["replyId"], "allow_sending_without_reply": True},
                "reply_markup": {"inline_keyboard": [[
                    {"text": "Approve", "callback_data": f"approve:{identifier}"},
                    {"text": "Reject", "callback_data": f"cancel:{identifier}"},
                ]]},
                **({"message_thread_id": payload["threadId"]} if payload["threadId"] is not None else {}),
            })
        except HttpError as error:
            self._transition(identifier, "pending", "failed", Outcome(False, None, f"Telegram notice failed: {error}"))
            raise ApprovalError(str(error)) from error
        with self.lock:
            self.database.execute("UPDATE approvals SET message_id=? WHERE id=?", (message["message_id"], identifier))
            self.database.execute("INSERT INTO notices (approval_id,content) VALUES (?,?)", (identifier, notice_content(message)))
            self.database.commit()
        return self.status(identifier)

    @staticmethod
    def _t3_text(snapshot: dict[str, Any]) -> str:
        header = f"**T3 · {kinds.escaped(snapshot['action'])} · {kinds.escaped(snapshot['machine'])}**"
        if snapshot["approver"] != OPERATOR_ID:
            header += "\n\nПодтвердить или отклонить может только Артём."
        if snapshot["action"] == "confirm-connect":
            target = snapshot["confirmation"]
            header += "".join("\n\n" + kinds.escaped(line) for line in (
                "Подключить T3: " + str(target.get("computerLabel", ""))[:80],
                "Аккаунт: " + str(target["accountEmail"])[:160],
                "Адрес: " + str(target["endpoint"])[:512],
                "Проверь, что это твой аккаунт и нужный компьютер.",
            ))
        return header + "\n\n" + kinds.details("Operation", kinds.code_block("json", encoded(snapshot).decode()))

    def _telegram(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
        status, data = request(
            TELEGRAM_API, f"/bot{secret('loylex-telegram-token')}/{method}", "POST",
            encoded(payload), {"Content-Type": "application/json"}, 1024 * 1024,
        )
        response = json.loads(data)
        if status != 200 or response["ok"] is not True:
            raise HttpError(f"Telegram {method} failed (HTTP {status})")
        return response["result"]

    def _render(self, row: sqlite3.Row) -> None:
        if self._finish_direct(row):
            return
        if row["kind"] == SESSION_RUN:
            self._show_session(self._row(json.loads(row["snapshot"])["session"]))
        elif row["kind"] == SESSION:
            self._show_session(row)
        else:
            self._show(row, footer(row["state"], row["exit_code"], row["output"] or ""))

    def _show(self, row: sqlite3.Row, line: str) -> None:
        if row["message_id"] is None:
            return
        try:
            self._telegram("editMessageText", {
                "chat_id": row["chat_id"],
                "message_id": row["message_id"],
                "rich_message": {"markdown": f"{row['text']}\n\n{line}"},
                "reply_markup": {"inline_keyboard": []},
            })
        except HttpError:
            pass  # A Telegram edit must not undo a durable decision or prevent execution.

    def callback(self, callback: dict[str, Any]) -> dict[str, Any]:
        data = callback.get("data", "")
        match = re.fullmatch(r"(approve|cancel):([a-f0-9]{32})", data) if isinstance(data, str) else None
        sender = callback.get("from", {})
        message = callback.get("message", {})
        if (
            match is None
            or type(sender.get("id")) is not int
            or sender.get("is_bot") is not False
        ):
            return {"accepted": False}
        identifier = match[2]
        with self.lock:
            try:
                row = self._row(identifier)
            except ApprovalError:
                return {"accepted": False}
            if row["kind"] == "t3":
                snapshot = json.loads(row["snapshot"])
                if sender["id"] != t3_approver(snapshot["machine"]) or sender["id"] != snapshot.get("approver", OPERATOR_ID):
                    return {"accepted": False}
            elif sender["id"] != OPERATOR_ID:
                return {"accepted": False}
            if message.get("chat", {}).get("id") != row["chat_id"] or message.get("message_id") != row["message_id"]:
                return {"accepted": False}
            # The agent can edit any message of the bot, and a reaction sets edit_date too, so only the content tells.
            notice = self.database.execute("SELECT content FROM notices WHERE approval_id=?", (identifier,)).fetchone()
            if notice is None or notice["content"] != notice_content(message):
                return {"accepted": False}
            if match[1] == "cancel" and row["kind"] == SESSION and row["state"] == "executing":
                self._transition(identifier, "executing", "done", Outcome(True, None, "Closed in Telegram"))
                return {"accepted": True, "state": "done"}
            if row["state"] != "pending":
                return {"accepted": False, "state": row["state"]}
            if row["created"] + LIFETIME_SECONDS[row["kind"]] <= time.time():
                self._transition(identifier, "pending", "rejected", Outcome(False, None, "Expired"))
                return {"accepted": False, "state": "rejected"}
            if match[1] == "cancel":
                self._transition(identifier, "pending", "rejected", Outcome(False, None, "Rejected in Telegram"))
                if row["kind"] == "merge":
                    threading.Thread(target=self._reject, args=(identifier,), daemon=True).start()
            elif row["kind"] == SESSION:
                minutes = json.loads(row["snapshot"])["minutes"]
                self.database.execute("INSERT INTO sessions (approval_id, ends) VALUES (?,?)",
                                      (identifier, int(time.time()) + 60 * minutes))
                self._transition(identifier, "pending", "executing")
            else:
                self._transition(identifier, "pending", "executing")
                threading.Thread(target=self._execute, args=(identifier,), daemon=True).start()
            return {"accepted": True, "state": self._row(identifier)["state"]}

    def _reject(self, identifier: str) -> None:
        try:
            kinds.reject(json.loads(self._row(identifier)["snapshot"]))
        except HttpError as error:
            with self.lock:
                self.database.execute(
                    "UPDATE approvals SET output=output || ? WHERE id=?", (f"; closing on GitHub failed: {error}", identifier)
                )
                self.database.commit()

    def _execute(self, identifier: str) -> None:
        with self.execution_lock:
            row = self._row(identifier)
            snapshot = json.loads(row["snapshot"])
            try:
                if row["kind"] == "t3":
                    result = execute_t3(snapshot, lambda machine, state, attempt: self._t3_connection_notice(identifier, machine, state, attempt))
                    self._t3_result_notice(row, snapshot, result)
                    outcome = Outcome(True, None, json.dumps(result, ensure_ascii=False))
                elif row["kind"] == telegram_account.LOGIN:
                    outcome = Outcome(True, None, telegram_account.login(
                        snapshot, OPERATOR_ID, lambda what: self._show(row, f"🔑 Telegram asks for the {what}; send it to Loylex")))
                else:
                    outcome = kinds.execute(snapshot)
            except (ApprovalError, HttpError) as error:
                outcome = Outcome(False, None, str(error))
            except Exception as error:
                outcome = Outcome(False, None, type(error).__name__)
            self._transition(identifier, "executing", "done" if outcome.succeeded else "failed", outcome)

    def poll(self) -> None:
        now = int(time.time())
        with self.lock:
            rows = self.database.execute(
                "SELECT id, kind, created, snapshot, state FROM approvals WHERE state IN ('pending','approved')"
            ).fetchall()
            ended = self.database.execute(
                "SELECT approvals.id FROM approvals JOIN sessions ON sessions.approval_id=approvals.id "
                "WHERE approvals.state='executing' AND sessions.ends<=?", (now,)
            ).fetchall()
        for session in ended:
            self._transition(session["id"], "executing", "done", Outcome(True, None, "Expired"))
        for row in rows:
            if row["created"] + LIFETIME_SECONDS[row["kind"]] <= now:
                self._transition(row["id"], row["state"], "rejected", Outcome(False, None, "Expired"))
            elif row["kind"] == "merge":
                try:
                    state = kinds.merge_state(json.loads(row["snapshot"]))
                except (ApprovalError, HttpError):
                    continue
                if state == "merged":
                    self._transition(row["id"], row["state"], "done", Outcome(True, None, "Merged on GitHub"))
                elif state == "closed":
                    self._transition(row["id"], row["state"], "rejected", Outcome(False, None, "Closed on GitHub"))
                elif state == "approved" and row["state"] == "pending":
                    self._transition(row["id"], "pending", "approved")

    def poll_forever(self) -> None:
        while True:
            time.sleep(POLL_SECONDS)
            self.poll()
