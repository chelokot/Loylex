import re
import sqlite3
import time
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import unquote, urlsplit

from loylex_approval_host import ApprovalError
from loylex_github import REPOSITORY
from loylex_approval_text import escaped
from loylex_http import HttpError


OPERATOR_ID = 426043802
ARTEM_ID = 849670500
CHAT_WARS = 9205915318
DIRECT = {"machine", "telegram", "machine-status"}
GITHUB = {"github", "merge", "pull-request"}
DIRECT_T3 = {
    "projects": "Список проектов", "capabilities": "Возможности T3", "register": "Регистрация проекта",
    "model": "Настройки модели сессии", "launch": "Запуск задачи", "list": "Список сессий", "read": "Чтение сессии",
    "send": "Продолжение задачи", "export": "Экспорт файла", "interrupt": "Остановка задачи",
    "disconnect": "Отключение компьютера",
}
COMMANDS = {"uptime", "free -h", "df -h /", "uname -sr", "nproc", "host-spawn ptyxis --new-window"}


def check_t3_sender(operation: dict[str, Any], actor: int | None) -> None:
    if operation["kind"] in {"t3", "t3-status", "t3-connection"} and operation.get("machine") == "artem":
        if type(actor) is not int or actor not in (ARTEM_ID, OPERATOR_ID):
            raise ApprovalError("Expected Artem or operator")


def reaches_loylex(path: str) -> bool:
    segments = [part for part in unquote(urlsplit(path).path).casefold().split("/") if part]
    return (segments[:1] in (["graphql"], ["repositories"]) or not {".", ".."}.isdisjoint(segments)
            or "/".join(segments[:3]).removesuffix(".git") == f"repos/{REPOSITORY.casefold()}")


def direct_github(operation: dict[str, Any]) -> bool:
    if operation["kind"] == "merge":
        return "expectedHead" in operation
    return operation["kind"] == "pull-request" or not reaches_loylex(operation["path"])


def permitted_call(actor: int, method: str, params: dict[str, Any]) -> bool:
    if method == "contacts.resolveUsername":
        return (set(params) == {"username"} and isinstance(params["username"], str)
                and re.fullmatch(r"[a-zA-Z0-9_]{1,32}", params["username"]) is not None)
    if method not in {"bots.getBotInfo", "bots.setBotInfo"} or params.get("bot") != CHAT_WARS:
        return False
    if type(params["bot"]) is not int or params.get("lang_code") != "":
        return False
    fields = set(params) - {"bot", "lang_code"}
    if method == "bots.getBotInfo":
        return not fields
    return (actor == ARTEM_ID and bool(fields) and fields <= {"name", "about", "description"}
            and all(isinstance(params[key], str) and params[key].strip() for key in fields))


def _t3_audit_line(reason: str, snapshot: dict[str, Any]) -> str:
    action = snapshot["action"]
    args = snapshot["arguments"]
    details: list[str] = []
    if action == "launch" and isinstance(args.get("title"), str) and args["title"] != "Задача из Telegram":
        details.append(args["title"][:80])
    selection = args.get("modelSelection")
    if isinstance(selection, dict) and isinstance(selection.get("model"), str):
        details.append(selection["model"])
    if action == "export" and isinstance(args.get("path"), str):
        details.append(args["path"])
    if action == "register" and isinstance(args.get("workspaceRoot"), str):
        folder = PurePosixPath(args["workspaceRoot"].rstrip("/")).name
        if folder:
            details.append(folder)
    cursor = args.get("cursor")
    if action in {"projects", "list"} and isinstance(cursor, int) and cursor > 0:
        details.append(f"offset {cursor}")
    head = f"{action} ({', '.join(details)})" if details else action
    return f"{head} — {reason}"


def audit_text(actor: int, purpose: str, snapshot: dict[str, Any]) -> str:
    if type(actor) is not int or actor <= 0 or not isinstance(purpose, str) or not 1 <= len(purpose.strip()) <= 240:
        raise ApprovalError("A live sender and a short public purpose are required")
    reason = " ".join(purpose.split())
    if snapshot["kind"] == "merge":
        link = f"https://github.com/{REPOSITORY}/pull/{snapshot['pr']}"
        return f"[Слияние PR #{snapshot['pr']}]({link}) · {snapshot['head'][:12]} — {escaped(reason)}"
    elif snapshot["kind"] == "pull-request":
        return escaped(f"Новый PR в {snapshot['repository']} — {reason}")
    elif snapshot["kind"] == "github":
        return escaped(f"{snapshot['method']} {urlsplit(snapshot['path']).path} — {reason}")
    elif snapshot["kind"] == "t3":
        return escaped(_t3_audit_line(reason, snapshot))
    elif snapshot["kind"] == "telegram":
        calls = snapshot["calls"]
        if actor != OPERATOR_ID:
            if not all(permitted_call(actor, step["method"], step["params"]) for step in calls):
                raise ApprovalError("This Telegram action is outside the sender's delegation")
            snapshot["publicOnly"] = True
        methods = " → ".join(step["method"] for step in calls)
        return escaped(f"{methods} — {reason}")
    elif snapshot["kind"] == "machine-status":
        return escaped(f"Статус — {reason}")
    else:
        command = snapshot["command"]
        if actor != OPERATOR_ID and (command not in COMMANDS or snapshot["cwd"] is not None):
            raise ApprovalError("Only delegated computer actions are available to this sender")
        return escaped(f"{command} — {reason}" if command in COMMANDS else reason)


class DirectAccess:
    def result_for(self, identifier: str, actor: int | None = None) -> dict[str, Any]:
        with self.lock:
            audit = self.database.execute("SELECT actor FROM direct_access WHERE id=?", (identifier,)).fetchone()
            if audit and actor != audit["actor"]:
                raise ApprovalError("This result belongs to another request sender")
            if not audit and self._row(identifier)["kind"] in DIRECT | {"machine-session-run"} and actor != OPERATOR_ID:
                raise ApprovalError("Legacy private results require the operator")
            return self.status(identifier)

    def _audit_log(self, session: str) -> str:
        with self.lock:
            rows = self.database.execute("""
                SELECT e.target, d.actor, a.created, a.state, a.text FROM audit_entries e
                JOIN approvals a USING(id) JOIN direct_access d USING(id)
                WHERE e.session=? ORDER BY e.rowid
            """, (session,)).fetchall()
        first = rows[0]
        end = time.strftime("%H:%M", time.gmtime(first["created"] + 3600))
        lines = [f"**{escaped(first['target'])}** · ID {first['actor']} · до {end} UTC"]
        icons = {"executing": "⏳", "done": "✅", "failed": "❌"}
        for row in rows:
            stamp = time.strftime("%H:%M:%S", time.gmtime(row["created"]))
            lines.append(f"{icons[row['state']]} {stamp} {row['text']}")
        return "\n\n".join(lines)

    def _edit_audit(self, session: str, text: str, required: bool) -> None:
        row = self._row(session)
        with self.lock:
            dm = self.database.execute("SELECT dm FROM direct_access WHERE id=?", (session,)).fetchone()[0]
        for chat, message in ((row["chat_id"], row["message_id"]), (OPERATOR_ID, dm)):
            if message is None:
                continue
            try:
                self._telegram("editMessageText", {"chat_id": chat, "message_id": message,
                                                   "rich_message": {"markdown": text}})
            except HttpError:
                if required:
                    raise

    def _append_audit(self, identifier: str, payload: dict[str, Any], actor: int, snapshot: dict[str, Any]) -> None:
        if snapshot["kind"] == "telegram":
            target = "Telegram"
        elif snapshot["kind"] in GITHUB:
            target = "GitHub"
        elif snapshot["kind"] == "t3":
            target = f"T3 · {snapshot['machine']}"
        else:
            target = snapshot["machine"]
        with self.audit_lock:
            with self.lock, self.database:
                root = self.database.execute("""
                    SELECT a.id FROM audit_entries e JOIN approvals a USING(id) JOIN direct_access d USING(id)
                    WHERE e.id=e.session AND e.target=? AND d.actor=? AND a.chat_id=? AND a.thread_id IS ?
                      AND a.created>? AND a.message_id IS NOT NULL AND (a.chat_id=? OR d.dm IS NOT NULL)
                    ORDER BY e.rowid DESC LIMIT 1
                """, (target, actor, payload["chatId"], payload["threadId"], int(time.time()) - 3600, OPERATOR_ID)).fetchone()
                session = root[0] if root else identifier
                self.database.execute("INSERT INTO audit_entries VALUES (?,?,?)", (identifier, session, target))
            if root:
                self._edit_audit(session, self._audit_log(session), required=True)
            else:
                self._announce(identifier, payload, self._audit_log(session))

    def _announce(self, identifier: str, payload: dict[str, Any], text: str) -> None:
        group = self._telegram("sendRichMessage", {
            "chat_id": payload["chatId"], "rich_message": {"markdown": text},
            "reply_parameters": {"message_id": payload["replyId"]},
            **({"message_thread_id": payload["threadId"]} if payload["threadId"] is not None else {}),
        })
        with self.lock, self.database:
            self.database.execute("UPDATE approvals SET message_id=? WHERE id=?", (group["message_id"], identifier))
        if payload["chatId"] == OPERATOR_ID:
            return
        private = self._telegram("sendRichMessage", {"chat_id": OPERATOR_ID, "rich_message": {"markdown": text}})
        with self.lock, self.database:
            self.database.execute("UPDATE direct_access SET dm=? WHERE id=?", (private["message_id"], identifier))

    def _finish_direct(self, row: sqlite3.Row) -> bool:
        with self.lock:
            audit = self.database.execute("SELECT session FROM audit_entries WHERE id=?", (row["id"],)).fetchone()
        if not audit:
            return False
        with self.audit_lock:
            self._edit_audit(audit["session"], self._audit_log(audit["session"]), required=False)
        return True
