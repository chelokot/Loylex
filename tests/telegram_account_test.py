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
elif any(call["method"] == "messages.unknown" for call in order["calls"]):
    print(json.dumps({"error": "Unknown Telegram type"}))
elif order["action"] == "check":
    print(json.dumps({"result": None}))
elif order["calls"][-1]["method"] == "messages.crash":
    sys.exit(1)
else:
    stopped = "Stopped at call 2 of 2: no" if order["calls"][-1]["expect"] == "missing" else None
    print(json.dumps({"result": {"results": [{"id": 7}], "stopped": stopped}}))
'''
LOGIN = {"kind": "telegram-login", "apiId": 12345, "apiHash": "ab" * 16, "phone": "+15550001142"}


def step(method: str, delay: int = 0, expect: str | None = None, **params: Any) -> dict[str, Any]:
    return {"method": method, "params": params, "delay": delay, "expect": expect}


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

    def chain(self, *calls: dict[str, Any]) -> dict[str, Any]:
        return {"kind": "telegram", "purpose": "Создать бота", "calls": json.dumps(calls)}

    def answer(self, text: str) -> dict[str, Any]:
        return self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None,
                                      "operation": {"kind": "telegram-login-answer", "answer": text}})

    def test_a_chain_runs_only_after_approval_and_exactly_as_shown(self) -> None:
        peer = {"_": "inputPeerUser", "user_id": 1, "access_hash": 9007199254740993}
        calls = [step("messages.sendMessage", peer=peer, message="```"),
                 step("messages.getHistory", delay=3, expect="choose a *name*", peer=peer, limit=1)]
        approved, rejected = self.submit(self.chain(*calls)), self.submit(self.chain(*calls))
        markdown = self.telegram.sent("sendRichMessage")[0]["rich_message"]["markdown"]
        summary, exact = markdown.split("<details>")
        self.assertIn("Создать бота", summary)
        self.assertIn('"access_hash": 9007199254740993', exact)
        self.assertRegex(summary, r"2\. через 3 с: Прочитать .*Если в ответе нет «choose a .*name.*», остановиться")
        self.callback(rejected, action="cancel")
        self.assertFalse(self.callback(approved, user=544344992)["accepted"])
        self.assertEqual(self.orders("call"), [])

        self.callback(approved)
        self.assertEqual(self.wait_execution(approved)["result"]["output"], '[{"id": 7}]')
        self.assertEqual(self.orders("call"), [{"action": "call", "calls": calls}])

    def test_the_summary_hides_nothing_and_cannot_be_faked_by_a_message(self) -> None:
        self.submit(self.chain(
            step("messages.sendMessage", peer="@BotFather", message="hi\n2. Прочитать новости", schedule_date=99),
            step("account.deleteAccount", reason="bored"),
        ))
        summary = self.telegram.sent("sendRichMessage")[0]["rich_message"]["markdown"].split("<details>")[0]
        lines = summary.splitlines()[4:]
        self.assertEqual([line[:2] for line in lines if line], ["1.", "2."])
        self.assertIn("99", lines[0])
        self.assertIn("account.deleteAccount", lines[1])
        self.assertIn("bored", lines[1])

    def test_a_stopped_chain_fails_with_its_results_and_the_reason(self) -> None:
        identifier = self.submit(self.chain(step("messages.sendMessage"), step("messages.getHistory", expect="missing")))
        self.callback(identifier)
        status = self.wait_execution(identifier)
        self.assertEqual((status["state"], status["result"]["output"]), ("failed", '[{"id": 7}]\nStopped at call 2 of 2: no'))

    def test_a_broken_chain_is_refused_before_anyone_is_asked(self) -> None:
        good = step("messages.sendMessage")
        for request, reason in (
            (self.chain(good, step("messages.unknown")), "Unknown Telegram type"),
            (self.chain(), "1 to 20"), (self.chain(*[good] * 21), "1 to 20"),
            (self.chain({**good, "delay": -1}), "1 to 20"), (self.chain({"method": "a.b", "params": {}}), "1 to 20"),
            (self.chain(step("messages.sendMessage", delay=200), step("messages.sendMessage", delay=101)), "300 s"),
            ({"kind": "telegram", "purpose": "x", "calls": "["}, "not JSON"),
            ({**self.chain(good), "purpose": " "}, "purpose"),
        ):
            with self.assertRaisesRegex(ApprovalError, reason):
                self.submit(request)
        self.assertEqual(self.telegram.sent("sendRichMessage"), [])

    def test_a_client_that_dies_fails_the_call(self) -> None:
        identifier = self.submit(self.chain(step("messages.crash")))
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
