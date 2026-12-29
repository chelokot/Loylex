import json
import unittest
from unittest import mock

from machines_test import MachineTestCase
import loylex_telegram_account as account
from loylex_approval_host import ApprovalError
from loylex_direct_access import ARTEM_ID, CHAT_WARS, OPERATOR_ID
from loylex_http import HttpError


class DirectAccessTest(MachineTestCase):
    def send(self, operation, actor=ARTEM_ID):
        return self.approvals.submit_live({"chatId": -100, "replyId": 10, "threadId": 4,
                                           "actor": actor, "purpose": "Проверка", "operation": operation})

    def test_direct_merge_pins_reviewed_commit_and_requires_both_notices(self):
        head = "a" * 40
        self.github.pull(7, head, changes={"deploy/host/approvals.md": "docs"})
        request = {"kind": "merge", "pr": 7, "expectedHead": head}
        for actor, sha in [(ARTEM_ID, head), (OPERATOR_ID, "b" * 40)]:
            with self.assertRaises(ApprovalError):
                self.send({**request, "expectedHead": sha}, actor)
        with self.assertRaises(ApprovalError):
            self.approvals.submit_live({"chatId": -100, "replyId": 10, "threadId": None, "operation": request})
        self.assertEqual(self.telegram.calls, [])
        self.github.check = "failure"
        failed = self.send(request, OPERATOR_ID)
        self.assertEqual(self.wait_execution(failed["id"])["state"], "failed")
        self.assertEqual(self.github.mutations, [])
        self.github.check = "success"
        result = self.send(request, OPERATOR_ID)
        self.assertEqual(self.wait_execution(result["id"])["state"], "done")
        self.assertEqual(self.github.mutations[-1], ("mergePullRequest", {"id": "PR_7", "head": head}))
        sent = self.telegram.sent("sendRichMessage")[-2:]
        self.assertEqual([item["chat_id"] for item in sent], [-100, OPERATOR_ID])
        self.assertNotIn("reply_markup", str(sent))
        self.assertIn(head[:12], str(sent))

    def test_access_policy_cannot_be_merged_directly(self):
        head = "a" * 40
        self.github.pull(9, head, changes={"deploy/scripts/loylex_approvals.py": "changed"})
        with self.assertRaisesRegex(ApprovalError, "operator button"):
            self.send({"kind": "merge", "pr": 9, "expectedHead": head}, OPERATOR_ID)
        self.assertEqual(self.send({"kind": "merge", "pr": 9}, OPERATOR_ID)["state"], "pending")
        self.assertEqual(self.github.mutations, [])

    def test_operator_command_has_two_notices_before_execution_and_private_output(self):
        def run(snapshot):
            self.assertEqual(len(self.telegram.sent("sendRichMessage")), 2)
            return 0, "private output"
        with mock.patch("loylex_machines.run", side_effect=run):
            identifier = self.send(self.operation("echo confidential"), OPERATOR_ID)["id"]
            self.assertEqual(self.wait_execution(identifier)["state"], "done")
        sent = self.telegram.sent("sendRichMessage")
        self.assertEqual([item["chat_id"] for item in sent], [-100, OPERATOR_ID])
        self.assertEqual(sent[0]["message_thread_id"], 4)
        self.assertNotIn("reply_parameters", sent[1])
        self.assertNotIn("reply_markup", str(sent))
        self.assertNotIn("confidential", str(self.telegram.calls))
        self.assertNotIn("private output", str(self.telegram.calls))
        self.assertEqual(len(self.telegram.sent("editMessageText")), 2)
        self.assertEqual(self.approvals.result_for(identifier, OPERATOR_ID)["result"]["output"], "private output")
        for actor in (None, ARTEM_ID):
            with self.assertRaises(ApprovalError):
                self.approvals.result_for(identifier, actor)

    def test_failed_dm_prevents_execution(self):
        send = self.approvals._telegram
        def fail_dm(method, payload):
            if payload["chat_id"] == OPERATOR_ID:
                raise HttpError("unavailable")
            return send(method, payload)
        with mock.patch.object(self.approvals, "_telegram", side_effect=fail_dm), self.assertRaises(HttpError):
            self.send(self.operation(), OPERATOR_ID)
        self.assertEqual(self.machine.requests, [])
        self.assertIn("❌", str(self.telegram.sent("editMessageText")))

    def test_members_cannot_extend_commands_or_reuse_sessions(self):
        safe = {**self.operation("uptime"), "cwd": None}
        identifier = self.send(safe, 123)["id"]
        self.wait_execution(identifier)
        self.assertEqual(self.signed_requests()[0][1]["command"], "uptime")
        for operation in (self.operation("uptime"), {**safe, "command": "uptime; cat ~/.private"},
                          {**safe, "command": "rm -rf work"}, {"kind": "machine-session-run"}):
            with self.assertRaises(ApprovalError):
                self.send(operation)
        with self.assertRaises(ApprovalError):
            self.approvals.submit_live({"operation": safe, "chatId": -100, "replyId": 10, "threadId": None})
        self.assertEqual(len(self.machine.requests), 1)

    def test_delegation_is_per_bot_per_user_and_checks_the_whole_chain(self):
        def chain(*steps):
            return {"kind": "telegram", "purpose": "Профиль", "calls": json.dumps(steps)}
        profile = {"method": "bots.setBotInfo", "params": {"bot": CHAT_WARS, "lang_code": "", "about": "Game"},
                   "delay": 0, "expect": None}
        history = {**profile, "method": "messages.getHistory", "params": {"peer": "me"}}
        with mock.patch.object(account, "exchange", return_value={"results": [True], "stopped": None}) as exchange:
            for actor, calls in ((123, [profile]), (ARTEM_ID, [profile, history]),
                                 (ARTEM_ID, [{**profile, "params": {**profile["params"], "bot": 1}}])):
                with self.assertRaises(ApprovalError):
                    self.send(chain(*calls), actor)
            self.assertFalse(any(args.args[0]["action"] == "call" for args in exchange.call_args_list))
            identifier = self.send(chain(profile))["id"]
            self.assertEqual(self.wait_execution(identifier)["state"], "done")
            self.assertTrue(exchange.call_args.args[0]["publicOnly"])
            identifier = self.send(chain(history), OPERATOR_ID)["id"]
            self.assertEqual(self.wait_execution(identifier)["state"], "done")
            self.assertNotIn("publicOnly", exchange.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
