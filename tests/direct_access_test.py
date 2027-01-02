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

    def test_github_actions_share_one_session_without_buttons_or_bodies(self):
        head = "a" * 40
        self.github.pull(7, head)
        create = {"kind": "github", "method": "POST", "path": "/user/repos?token=hidden", "body": {"name": "confidential"}}
        for operation in (create, {"kind": "merge", "pr": 7, "expectedHead": head}):
            identifier = self.send(operation, OPERATOR_ID)["id"]
            self.assertEqual(self.wait_execution(identifier)["state"], "done")
        self.assertEqual([item["chat_id"] for item in self.telegram.sent("sendRichMessage")], [-100, OPERATOR_ID])
        for edit in self.telegram.sent("editMessageText")[-2:]:
            text = edit["rich_message"]["markdown"]
            self.assertTrue(text.startswith("**GitHub** · ID"))
            self.assertEqual(text.count("✅"), 2)
            self.assertIn("POST /user/repos — Проверка", text)
            self.assertIn("/pull/7", text)
        self.assertNotIn("reply_markup", str(self.telegram.calls))
        self.assertNotIn("confidential", str(self.telegram.calls))
        self.assertNotIn("hidden", str(self.telegram.calls))

    def test_github_calls_keep_the_button_for_loylex_and_for_other_senders(self):
        call = {"kind": "github", "method": "PUT", "path": "/repos/chelokot/hush/topics", "body": None}
        self.assertEqual(self.send(call)["state"], "pending")
        for number, path in enumerate(("/repos/chelokot/Loylex/pulls/9/merge", "/repos/Chelokot/%6Coylex/merges", "/graphql",
                                       "/repos/chelokot/loylex.git/merges", "/repositories/1/merges",
                                       "/repos/chelokot/hush/../Loylex/merges")):
            with self.subTest(path=path):
                payload = {"chatId": -200 - number, "replyId": 10, "threadId": None, "actor": OPERATOR_ID,
                           "purpose": "Проверка", "operation": {**call, "path": path}}
                self.assertEqual(self.approvals.submit_live(payload)["state"], "pending")
        self.assertEqual(self.github.requests, [])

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

    @mock.patch("loylex_machines.run", return_value=(0, ""))
    def test_hourly_approval_volume_is_not_capped(self, run):
        self.approvals.database.executemany(
            """INSERT INTO approvals (id,chat_id,reply_id,created,kind,snapshot,text,state)
               VALUES (?,-100,10,unixepoch(),'command','{}','','done')""", [(str(i),) for i in range(35)]
        )
        safe = {**self.operation("uptime"), "cwd": None}
        self.assertEqual(self.wait_execution(self.send(safe)["id"])["state"], "done")
        self.assertEqual(self.wait_execution(self.send(self.operation(), OPERATOR_ID)["id"])["state"], "done")
        self.assertEqual(run.call_count, 2)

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

    @mock.patch("loylex_machines.run", return_value=(0, "private"))
    def test_hourly_audit_groups_concurrent_commands_and_expires(self, run):
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(2) as pool:
            jobs = list(pool.map(lambda cmd: self.send(self.operation(cmd), OPERATOR_ID), ["uptime", "nproc"]))
        for job in jobs:
            self.wait_execution(job["id"])
        self.assertEqual(len(self.telegram.sent("sendRichMessage")), 2)
        for edit in self.telegram.sent("editMessageText")[-2:]:
            text = edit["rich_message"]["markdown"]
            self.assertEqual(text.count("✅"), 2)
            self.assertIn("uptime", text)
            self.assertIn("nproc", text)
            self.assertNotIn("private", text)
        with self.approvals.database:
            self.approvals.database.execute("UPDATE approvals SET created=created-3600")
        self.wait_execution(self.send(self.operation(), OPERATOR_ID)["id"])
        self.assertEqual(len(self.telegram.sent("sendRichMessage")), 4)

    @mock.patch("loylex_machines.run", return_value=(0, ""))
    def test_existing_log_requires_both_edits_and_isolates_senders(self, run):
        safe = {**self.operation("uptime"), "cwd": None}
        for actor in (OPERATOR_ID, ARTEM_ID):
            self.wait_execution(self.send(safe, actor)["id"])
        self.assertEqual(len(self.telegram.sent("sendRichMessage")), 4)
        send = self.approvals._telegram

        def fail_dm(method, payload):
            if payload["chat_id"] == OPERATOR_ID:
                raise HttpError("unavailable")
            return send(method, payload)

        with mock.patch.object(self.approvals, "_telegram", side_effect=fail_dm), self.assertRaises(HttpError):
            self.send(safe)
        self.assertEqual(run.call_count, 2)
        self.assertIn("❌", str(self.telegram.sent("editMessageText")[-1]))

    @mock.patch.object(account, "exchange", return_value={"results": [True], "stopped": None})
    def test_private_telegram_log_is_single_and_has_no_buttons(self, exchange):
        for method in ("messages.getHistory", "messages.getDialogs"):
            calls = [{"method": method, "params": {"peer": "me"}, "delay": 0, "expect": None}]
            result = self.approvals.submit_live({
                "chatId": OPERATOR_ID, "replyId": 10, "threadId": None, "actor": OPERATOR_ID,
                "purpose": "Проверка", "operation": {"kind": "telegram", "purpose": "Проверка", "calls": json.dumps(calls)},
            })
            self.wait_execution(result["id"])
        self.assertEqual(len(self.telegram.sent("sendRichMessage")), 1)
        self.assertNotIn("reply_markup", str(self.telegram.calls))
        text = self.telegram.sent("editMessageText")[-1]["rich_message"]["markdown"]
        self.assertIn("messages.getHistory", text)
        self.assertIn("messages.getDialogs", text)
        self.assertNotIn("peer", text)


if __name__ == "__main__":
    unittest.main()
