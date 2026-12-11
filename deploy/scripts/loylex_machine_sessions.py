import json
import re
import sqlite3
import threading
import time
import uuid
from typing import Any

import loylex_approval_kinds as kinds
from loylex_approval_host import ApprovalError
from loylex_approval_notices import RICH_MESSAGE_LIMIT, footer, notice_content
from loylex_http import HttpError


SESSION = "machine-session"
SESSION_RUN = "machine-session-run"
SESSION_OUTPUT_SHOWN = 1500


def session_run_entry(number: int, run: sqlite3.Row) -> str:
    snapshot = json.loads(run["snapshot"])
    result = ("⏳ running" if run["state"] == "executing"
              else "failed" if run["exit_code"] is None else f"exit {run['exit_code']}")
    entry = f"**{number}.** {kinds.escaped(snapshot['cwd'] or '~')} · {result}\n\n" + kinds.code_block("bash", snapshot["command"])
    output = (run["output"] or "")[-SESSION_OUTPUT_SHOWN:].rstrip("\n")
    if output:
        entry += "\n\n" + kinds.code_block("text", output)
    return entry


def session_log(runs: list[sqlite3.Row], budget: int) -> str:
    entries: list[str] = []
    for number in range(len(runs), 0, -1):
        entry = session_run_entry(number, runs[number - 1])
        if sum(len(shown) + 2 for shown in entries) + len(entry) > budget:
            break
        entries.insert(0, entry)
    hidden = len(runs) - len(entries)
    return "\n\n".join([*([f"… {hidden} earlier commands"] if hidden else []), *entries])


class MachineSessions:
    """Time-limited access to one computer: approved once, every command logged in the notice."""

    def _session_run(self, chat_id: int, operation: dict[str, Any]) -> dict[str, Any]:
        fields = {"kind", "session", "command", "cwd", "timeoutSeconds"}
        if set(operation) != fields or not isinstance(operation["session"], str) or not re.fullmatch(r"[a-f0-9]{32}", operation["session"]):
            raise ApprovalError(f"A {SESSION_RUN} request has exactly these fields: {', '.join(sorted(fields))}")
        with self.lock:
            session = self._row(operation["session"])
            ends = self.database.execute("SELECT ends FROM sessions WHERE approval_id=?", (session["id"],)).fetchone()
            if (session["kind"] != SESSION or session["state"] != "executing" or session["chat_id"] != chat_id
                    or ends is None or ends["ends"] <= time.time()):
                raise ApprovalError("This machine access is not open; ask for a new one")
            if self._session_runs(session["id"], "executing"):
                raise ApprovalError("The previous command of this machine access is still running; wait for it")
            target = json.loads(session["snapshot"])
            request = {"kind": "machine", "machine": target["machine"],
                       **{key: operation[key] for key in ("command", "cwd", "timeoutSeconds")}}
            kinds.validate(request)
            identifier = uuid.uuid4().hex
            self.database.execute(
                "INSERT INTO approvals (id,chat_id,reply_id,thread_id,created,kind,snapshot,text,state) "
                "VALUES (?,?,?,?,?,?,?,'','executing')",
                (identifier, session["chat_id"], session["reply_id"], session["thread_id"], int(time.time()), SESSION_RUN,
                 json.dumps({**request, "address": target["address"], "session": session["id"]}, ensure_ascii=False)),
            )
            self.database.commit()
            self._show_session(session)
        threading.Thread(target=self._execute, args=(identifier,), daemon=True).start()
        return self.status(identifier)

    def _session_runs(self, session: str, state: str | None = None) -> list[sqlite3.Row]:
        with self.lock:
            return self.database.execute(
                "SELECT * FROM approvals WHERE kind=? AND json_extract(snapshot, '$.session')=? AND state=coalesce(?, state) "
                "ORDER BY rowid", (SESSION_RUN, session, state),
            ).fetchall()

    def _show_session(self, session: sqlite3.Row) -> None:
        # Edits run under the lock so a slower, older render never overwrites a newer one.
        with self.lock:
            if session["message_id"] is None:
                return
            ends = self.database.execute("SELECT ends FROM sessions WHERE approval_id=?", (session["id"],)).fetchone()
            if session["state"] == "executing":
                line = f"🔓 Open until {time.strftime('%H:%M:%S', time.gmtime(ends['ends']))} UTC"
            elif session["state"] == "done":
                line = f"🔒 Closed · {kinds.escaped(session['output'])}"
            else:
                line = footer(session["state"], session["exit_code"], session["output"] or "")
            markdown = f"{session['text']}\n\n{line}"
            runs = self._session_runs(session["id"])
            if runs:
                summary = f"Commands · {len(runs)}"
                log = session_log(runs, RICH_MESSAGE_LIMIT - len(markdown) - len(summary) - 100)
                markdown += "\n\n" + kinds.details(summary, log)
            keyboard = [[{"text": "Close access", "callback_data": f"cancel:{session['id']}"}]] if session["state"] == "executing" else []
            try:
                message = self._telegram("editMessageText", {
                    "chat_id": session["chat_id"],
                    "message_id": session["message_id"],
                    "rich_message": {"markdown": markdown},
                    "reply_markup": {"inline_keyboard": keyboard},
                })
            except HttpError:
                return  # A Telegram edit must not undo a durable decision or prevent execution.
            # The Close button is checked against the notice as last shown, like Approve against the first one.
            self.database.execute("UPDATE notices SET content=? WHERE approval_id=?", (notice_content(message), session["id"]))
            self.database.commit()
