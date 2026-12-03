import unittest
from typing import Any

from host_fakes import HostFixture, wait_until
import loylex_approvals as broker


class ApprovalTestCase(HostFixture, unittest.TestCase):
    def setUp(self) -> None:
        super().setUp()
        self.approvals = broker.Approvals(self.host.home / "approvals")
        self.addCleanup(self.approvals.database.close)

    def submit(self, operation: dict[str, Any], chat: int = -100) -> str:
        status = self.approvals.submit({"chatId": chat, "replyId": 10, "threadId": None, "operation": operation})
        self.assertEqual(status["state"], "pending", status)
        return status["id"]

    def message_id(self, identifier: str) -> int:
        return self.approvals._row(identifier)["message_id"]

    def callback(self, identifier: str, user: int = broker.OPERATOR_ID, message: int | None = None,
                 action: str = "approve", chat: int = -100, edited: bool = False, inaccessible: bool = False) -> dict[str, Any]:
        shown = {"message_id": self.message_id(identifier) if message is None else message, "chat": {"id": chat},
                 "date": 0 if inaccessible else 1_800_000_000}
        if edited:
            shown["edit_date"] = 1
        return self.approvals.callback({
            "id": "live-callback",
            "from": {"id": user, "is_bot": False},
            "message": shown,
            "data": f"{action}:{identifier}",
        })

    def wait_execution(self, identifier: str) -> dict[str, Any]:
        wait_until(lambda: self.approvals.status(identifier)["state"] != "executing")
        with self.approvals.execution_lock:
            return self.approvals.status(identifier)
