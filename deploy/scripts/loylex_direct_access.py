import re
import sqlite3
from typing import Any

from loylex_approval_host import ApprovalError
from loylex_github import REPOSITORY
from loylex_approval_text import escaped
from loylex_http import HttpError


OPERATOR_ID = 426043802
ARTEM_ID = 849670500
CHAT_WARS = 9205915318
DIRECT = {"machine", "telegram", "machine-status"}
DIRECT_T3 = {
    "projects": "Список проектов", "capabilities": "Возможности T3", "register": "Регистрация проекта",
    "model": "Настройки модели сессии", "launch": "Запуск задачи", "list": "Список сессий", "read": "Чтение сессии",
    "send": "Продолжение задачи", "export": "Экспорт файла", "interrupt": "Остановка задачи",
    "disconnect": "Отключение компьютера",
}
COMMANDS = {"uptime", "free -h", "df -h /", "uname -sr", "nproc", "host-spawn ptyxis --new-window"}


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


def audit_text(actor: int, purpose: str, snapshot: dict[str, Any]) -> str:
    if type(actor) is not int or actor <= 0 or not isinstance(purpose, str) or not 1 <= len(purpose.strip()) <= 240:
        raise ApprovalError("A live sender and a short public purpose are required")
    if snapshot["kind"] == "merge":
        action = f"Слияние PR · {snapshot['head'][:12]} · https://github.com/{REPOSITORY}/pull/{snapshot['pr']}"
    elif snapshot["kind"] == "pull-request":
        action = "GitHub · создание PR"
    elif snapshot["kind"] == "t3":
        action = f"T3 · {snapshot['machine']} · {snapshot['action']}"
    elif snapshot["kind"] == "telegram":
        calls = snapshot["calls"]
        if actor != OPERATOR_ID:
            if not all(permitted_call(actor, step["method"], step["params"]) for step in calls):
                raise ApprovalError("This Telegram action is outside the sender's delegation")
            snapshot["publicOnly"] = True
        action = "Telegram · " + " → ".join(step["method"] for step in calls)
    else:
        action = snapshot["machine"]
        if snapshot["kind"] == "machine-status":
            action += " · состояние системы"
        else:
            command = snapshot["command"]
            if actor != OPERATOR_ID and (command not in COMMANDS or snapshot["cwd"] is not None):
                raise ApprovalError("Only delegated computer actions are available to this sender")
            action += " · " + (command if command in COMMANDS else "команда оператора")
    return f"**{escaped(action)}** · ID {actor}\n\n{escaped(' '.join(purpose.split()))}"


class DirectAccess:
    def result_for(self, identifier: str, actor: int | None = None) -> dict[str, Any]:
        with self.lock:
            audit = self.database.execute("SELECT actor FROM direct_access WHERE id=?", (identifier,)).fetchone()
            if audit and actor != audit["actor"]:
                raise ApprovalError("This result belongs to another request sender")
            if not audit and self._row(identifier)["kind"] in DIRECT | {"machine-session-run"} and actor != OPERATOR_ID:
                raise ApprovalError("Legacy private results require the operator")
            return self.status(identifier)

    def _announce(self, identifier: str, payload: dict[str, Any], text: str) -> None:
        group = self._telegram("sendRichMessage", {
            "chat_id": payload["chatId"], "rich_message": {"markdown": text},
            "reply_parameters": {"message_id": payload["replyId"]},
            **({"message_thread_id": payload["threadId"]} if payload["threadId"] is not None else {}),
        })
        with self.lock, self.database:
            self.database.execute("UPDATE approvals SET message_id=? WHERE id=?", (group["message_id"], identifier))
        private = self._telegram("sendRichMessage", {"chat_id": OPERATOR_ID, "rich_message": {"markdown": text}})
        with self.lock, self.database:
            self.database.execute("UPDATE direct_access SET dm=? WHERE id=?", (private["message_id"], identifier))

    def _finish_direct(self, row: sqlite3.Row) -> bool:
        with self.lock:
            audit = self.database.execute("SELECT dm FROM direct_access WHERE id=?", (row["id"],)).fetchone()
        if not audit:
            return False
        line = "✅ Выполнено" if row["state"] == "done" else "❌ Не выполнено"
        for chat, message in ((row["chat_id"], row["message_id"]), (OPERATOR_ID, audit["dm"])):
            if message is None:
                continue
            try:
                self._telegram("editMessageText", {"chat_id": chat, "message_id": message,
                                                   "rich_message": {"markdown": f"{row['text']}\n\n{line}"}})
            except HttpError:
                continue
        return True
