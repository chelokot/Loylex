import unittest
from typing import Any

from machines_test import MachineTestCase
from loylex_approval_host import ApprovalError


class MachineSessionTest(MachineTestCase):
    def open_session(self, minutes: int = 1) -> str:
        identifier = self.submit({"kind": "machine-session", "machine": "fedora-pc-odesa", "minutes": minutes})
        self.assertEqual(self.callback(identifier), {"accepted": True, "state": "executing"})
        return identifier

    def run_in(self, session: str, command: str, chat: int = -100) -> dict[str, Any]:
        return self.approvals.submit({"chatId": chat, "replyId": 11, "threadId": None, "operation": {
            "kind": "machine-session-run", "session": session, "command": command, "cwd": None, "timeoutSeconds": 30}})

    def test_an_open_session_runs_commands_without_new_approvals_and_logs_them_in_its_notice(self) -> None:
        session = self.open_session()
        notice = self.telegram.messages[self.message_id(session)]
        self.assertIn("**Access to fedora-pc-odesa for 1 min**", notice["rich_message"]["blocks"][0]["text"])
        self.assertIn("🔓 Open until", notice["rich_message"]["blocks"][0]["text"])
        self.assertEqual(notice["reply_markup"], {"inline_keyboard": [[{"text": "Close access", "callback_data": f"cancel:{session}"}]]})

        first = self.wait_execution(self.run_in(session, "uptime")["id"])
        self.answers["/run"] = (200, {"exitCode": 0, "output": "fine\n"})
        second = self.wait_execution(self.run_in(session, "df -h")["id"])

        self.assertEqual((first["state"], second["state"]), ("failed", "done"))
        self.assertEqual(len(self.telegram.sent("sendRichMessage")), 1)
        self.assertEqual([order["command"] for _, order in self.signed_requests()], ["uptime", "df -h"])
        shown = self.telegram.messages[self.message_id(session)]["rich_message"]["blocks"][0]["text"]
        self.assertIn("<details><summary>Commands · 2</summary>", shown)
        self.assertIn("**1.** \\~ · exit 3\n\n```bash\nuptime\n```\n\n```text\nout\nerr\n```", shown)
        self.assertIn("**2.** \\~ · exit 0\n\n```bash\ndf -h\n```\n\n```text\nfine\n```", shown)

    def test_commands_reach_a_computer_only_while_its_session_is_open(self) -> None:
        pending = self.submit({"kind": "machine-session", "machine": "fedora-pc-odesa", "minutes": 1})
        with self.assertRaisesRegex(ApprovalError, "not open"):
            self.run_in(pending, "uptime")

        session = self.open_session()
        with self.assertRaisesRegex(ApprovalError, "not open"):
            self.run_in(session, "uptime", chat=-200)
        self.assertEqual(self.callback(session, user=1), {"accepted": False})
        self.assertEqual(self.callback(session, action="cancel"), {"accepted": True, "state": "done"})
        self.assertIn("🔒 Closed · Closed by the operator", self.telegram.sent("editMessageText")[-1]["rich_message"]["markdown"])
        self.assertEqual(self.telegram.sent("editMessageText")[-1]["reply_markup"], {"inline_keyboard": []})
        with self.assertRaisesRegex(ApprovalError, "not open"):
            self.run_in(session, "uptime")

        expiring = self.open_session()
        self.approvals.database.execute("UPDATE sessions SET ends=0 WHERE approval_id=?", (expiring,))
        with self.assertRaisesRegex(ApprovalError, "not open"):
            self.run_in(expiring, "uptime")
        self.approvals.poll()
        self.assertEqual(self.approvals.status(expiring), {"id": expiring, "state": "done", "result": {"exitCode": None, "output": "Expired"}})
        self.assertEqual(self.machine.requests, [])


if __name__ == "__main__":
    unittest.main()
