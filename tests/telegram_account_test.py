import json
import sys
import unittest
from typing import Any
from unittest import mock

from approval_fixtures import ApprovalTestCase
from host_fakes import wait_until
import loylex_telegram_account as account
from loylex_approval_host import ApprovalError


BRIDGE_CLIENT = r'''
import json, sys
def ask(what):
    print(json.dumps({"ask": what}), flush=True)
    return json.loads(sys.stdin.readline())
order = json.loads(sys.stdin.readline())
with open(sys.argv[1], "a") as log:
    log.write(json.dumps(order) + "\n")
if order["action"] == "login":
    print(json.dumps({"result": f"{order['userId']} {ask('code')} {ask('password')}"}))
elif order["method"] == "messages.unknown":
    print(json.dumps({"error": "Unknown Telegram type"}))
elif order["method"] == "messages.crash" and order["action"] == "call":
    sys.exit(1)
else:
    print(json.dumps({"result": None if order["action"] == "check" else {"id": 7}}))
'''
LOGIN = {"kind": "telegram-login", "apiId": 12345, "apiHash": "ab" * 16, "phone": "+15550001142"}


class TelegramAccountTest(ApprovalTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.log = self.host.home / "orders.jsonl"
        patch = mock.patch.object(account, "CLIENT", [sys.executable, "-c", BRIDGE_CLIENT, str(self.log)])
        patch.start()
        self.addCleanup(patch.stop)

    def orders(self, action: str) -> list[dict[str, Any]]:
        orders = [json.loads(line) for line in self.log.read_text().splitlines()]
        return [order for order in orders if order["action"] == action]

    def call(self, method: str, params: str = '{"peer": "@BotFather", "message": "/newbot"}') -> dict[str, Any]:
        return {"kind": "telegram", "method": method, "params": params}

    def answer(self, text: str) -> dict[str, Any]:
        return self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None,
                                      "operation": {"kind": "telegram-login-answer", "answer": text}})

    def test_the_account_is_used_only_after_approval_and_exactly_as_shown(self) -> None:
        exact = '{"peer": {"_": "inputPeerUser", "user_id": 1, "access_hash": 9007199254740993}, "message": "```"}'
        approved, rejected = self.submit(self.call("messages.sendMessage", exact)), self.submit(self.call("messages.sendMessage"))
        markdown = self.telegram.sent("sendRichMessage")[0]["rich_message"]["markdown"]
        self.assertIn("messages.sendMessage", markdown)
        self.assertIn('"access_hash": 9007199254740993', markdown)
        self.callback(rejected, action="cancel")
        self.assertFalse(self.callback(approved, user=849670500)["accepted"])
        self.assertEqual(self.orders("call"), [])

        self.callback(approved)
        self.assertEqual(self.wait_execution(approved)["result"]["output"], '{"id": 7}')
        self.assertEqual(self.orders("call"), [{"action": "call", "method": "messages.sendMessage", "params": json.loads(exact)}])

    def test_a_broken_call_is_refused_before_the_operator_is_asked(self) -> None:
        for request, reason in ((self.call("messages.unknown"), "Unknown Telegram type"),
                                (self.call("messages.sendMessage", "[]"), "JSON object"),
                                (self.call("messages.sendMessage", "{"), "not JSON")):
            with self.assertRaisesRegex(ApprovalError, reason):
                self.submit(request)
        self.assertEqual(self.telegram.sent("sendRichMessage"), [])

    def test_a_client_that_dies_fails_the_call(self) -> None:
        identifier = self.submit(self.call("messages.crash"))
        self.callback(identifier)
        self.assertEqual(self.wait_execution(identifier)["state"], "failed")

    def test_login_takes_the_code_and_password_only_while_it_waits(self) -> None:
        identifier = self.submit(LOGIN)
        notice = json.dumps(self.telegram.sent("sendRichMessage"))
        self.assertNotIn(LOGIN["phone"], notice)
        self.assertNotIn(LOGIN["apiHash"], notice)
        with self.assertRaisesRegex(ApprovalError, "No Telegram login is waiting"):
            self.answer("early")
        self.callback(identifier)
        for what, text in (("code", "12345"), ("password", "temporary")):
            wait_until(lambda: any(f"asks for the {what}" in edit["rich_message"]["markdown"] for edit in self.telegram.sent("editMessageText")))
            self.assertEqual(self.answer(text), {"accepted": True})
        self.assertEqual(self.wait_execution(identifier)["result"]["output"], "426043802 12345 temporary")
        self.assertNotIn("temporary", json.dumps(self.telegram.calls))

    def test_a_login_without_an_answer_ends(self) -> None:
        with mock.patch.object(account, "ANSWER_SECONDS", 0):
            identifier = self.submit(LOGIN)
            self.callback(identifier)
            self.assertEqual(self.wait_execution(identifier)["state"], "failed")


if __name__ == "__main__":
    unittest.main()
