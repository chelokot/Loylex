import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parents[1] / "deploy/scripts"))
import loylex_approval_validation as bridge
from loylex_approval_host import ApprovalError, t3_write
from loylex_approval_execution import t3_store_grant
from loylex_direct_access import ARTEM_ID, OPERATOR_ID
from approval_fixtures import ApprovalTestCase

ENTRY = {"endpoint": "https://home.example/mcp", "tokenSecret": "loylex-t3-home", "projects": {"project-1": "/home/user/project"}}


def operation(action="launch", arguments=None):
    return {"kind": "t3", "machine": "home", "action": action, "arguments": arguments if arguments is not None else {
        "projectId": "project-1", "title": "Build", "message": "Run tests"}}


class T3PolicyTests(unittest.TestCase):
    def test_no_generic_tool_url_mode_or_shell_escape_hatches(self):
        bad = [operation("tools/call", {}), operation("status", {}),
               {**operation(), "endpoint": "https://other.example/mcp"},
               operation(arguments={"projectId": "p", "title": "t", "message": "m", "runtimeMode": "inherit"}),
               operation("read", {"threadId": "t", "limit": True}),
               operation("read", {"threadId": "t", "maxCharsPerItem": 50001}),
               operation("send", {"threadId": "t", "message": ""}),
               operation("read", {"threadId": "t", "environmentId": "other"})]
        for item in bad:
            with self.subTest(item=item), self.assertRaises(ApprovalError):
                bridge.validate_t3(item)

    def test_host_registry_permissions_and_endpoint_validation(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.object(Path, "home", return_value=Path(temporary)):
            path = Path(temporary) / ".config/loylex/t3-machines.json"
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({"home": ENTRY}))
            path.chmod(0o644)
            with self.assertRaises(ApprovalError):
                bridge.connection("home")
            path.chmod(0o600)
            self.assertEqual(bridge.connection("home"), ENTRY)
            for endpoint in ["http://home/mcp", "https://home/mcp?token=x", "https://user:pw@home/mcp", "https://home:444/mcp"]:
                path.write_text(json.dumps({"home": {**ENTRY, "endpoint": endpoint}}))
                with self.assertRaises(ApprovalError):
                    bridge.connection("home")

    @mock.patch.object(bridge, "connection", return_value=ENTRY)
    @mock.patch.object(bridge, "call_t3")
    def test_status_never_reads_or_returns_content(self, call, _connection):
        call.return_value = {"threadId": "t", "runId": "r", "status": "running", "title": "private", "items": ["secret"], "summary": "secret", "next": "injected"}
        self.assertEqual(bridge.t3_status({"machine": "home", "threadId": "t"}),
                         {"machine": "home", "threadId": "t", "runId": "r", "status": "running"})
        call.assert_called_once_with(ENTRY, "t3_thread_wait", {"threadId": "t", "timeoutMs": 1})
        call.return_value["status"] = "private text"
        with self.assertRaises(ApprovalError):
            bridge.t3_status({"machine": "home", "threadId": "t"})
        with self.assertRaises(ApprovalError):
            bridge.t3_status({"machine": "home", "threadId": "t", "action": "read"})

    @mock.patch.object(bridge, "connection", return_value=ENTRY)
    @mock.patch.object(bridge, "call_t3")
    def test_full_access_launch_and_changed_target_fail_closed(self, call, connection):
        saved = bridge.snapshot_t3(operation())
        run_id = "run:thread:mcp%3Alaunch%3Aa0185b555033e77df71c9a42986b240ddd18aefaee0ac14e1bc592de8987d027:ordinal:1"
        call.side_effect = [{"workspaceRoot": "/home/user/project"}, {"threadId": "mcp:thread", "runId": run_id, "status": "running", "text": "private"}]
        self.assertEqual(bridge.execute_t3(saved), {"threadId": "mcp:thread", "runId": run_id, "status": "running"})
        args = call.call_args.args[2]
        self.assertEqual(args["runtimeMode"], "full-access")
        self.assertEqual(args["interactionMode"], "default")
        connection.return_value = {**ENTRY, "endpoint": "https://other.example/mcp"}
        with self.assertRaises(ApprovalError):
            bridge.execute_t3(saved)
        self.assertEqual(call.call_count, 2)

    @mock.patch.object(bridge, "connection", return_value=ENTRY)
    @mock.patch.object(bridge, "call_t3")
    def test_approved_read_is_bounded_and_paginated(self, call, _connection):
        call.return_value = {"items": [{"text": "approved result"}], "hasMore": True, "nextPosition": 20}
        result = bridge.execute_t3(bridge.snapshot_t3(operation("read", {"threadId": "t", "afterPosition": 5})))
        self.assertTrue(result["hasMore"])
        self.assertEqual(call.call_args.args, (ENTRY, "t3_thread_read", {
            "threadId": "t", "afterPosition": 5, "view": "messages", "runLimit": 1, "limit": 20, "maxCharsPerItem": 10000}))


class T3BrokerTests(ApprovalTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(mock.patch.object(Path, "home", return_value=self.host.home))

    @mock.patch.object(bridge.T3Transport, "call", return_value={"projects": []})
    def test_artem_alone_decides_his_t3_requests(self, call):
        t3_store_grant("artem", "https://artem.example", "test-token", 600)
        request = {**operation("projects", {}), "machine": "artem"}
        identifier = self.submit(request)
        self.assertIn("только Артём", self.telegram.sent("sendRichMessage")[-1]["rich_message"]["markdown"])
        self.assertFalse(self.callback(identifier)["accepted"])
        self.assertFalse(self.callback(identifier, action="cancel")["accepted"])
        self.assertFalse(self.callback(identifier, user=ARTEM_ID, message=9999)["accepted"])
        call.assert_not_called()
        self.assertTrue(self.callback(identifier, user=ARTEM_ID)["accepted"])
        self.assertEqual(self.wait_execution(identifier)["state"], "done")
        self.assertFalse(self.callback(identifier, user=ARTEM_ID)["accepted"])
        call.assert_called_once()
        other = self.submit({**request, "action": "disconnect"})
        self.assertTrue(self.callback(other, user=ARTEM_ID, action="cancel")["accepted"])
        self.assertEqual(self.approvals.status(other)["state"], "rejected")

    @mock.patch.object(bridge.T3Transport, "call", return_value={"items": ["private output"]})
    def test_live_t3_access_is_scoped_to_machine_and_requester(self, call):
        for machine in ("home", "artem"):
            t3_store_grant(machine, f"https://{machine}.example", "test-token", 600)
        def read(machine, actor):
            return self.approvals.submit_live({"chatId": -100, "replyId": 10, "threadId": None, "actor": actor,
                "operation": {**operation("read", {"threadId": "private-thread"}), "machine": machine}})
        with mock.patch.object(self.approvals, "_announce", side_effect=ApprovalError("DM unavailable")):
            with self.assertRaisesRegex(ApprovalError, "DM unavailable"):
                read("home", OPERATOR_ID)
        call.assert_not_called()
        identifier = read("home", OPERATOR_ID)["id"]
        self.assertEqual(self.wait_execution(identifier)["state"], "done")
        self.assertIn("private output", self.approvals.result_for(identifier, OPERATOR_ID)["result"]["output"])
        with self.assertRaises(ApprovalError):
            self.approvals.result_for(identifier, ARTEM_ID)
        sent = self.telegram.sent("sendRichMessage")
        self.assertEqual([item["chat_id"] for item in sent], [-100, OPERATOR_ID])
        self.assertNotIn("private", str(self.telegram.calls))
        self.assertNotIn("reply_markup", str(sent))
        for actor, other in [(OPERATOR_ID, ARTEM_ID), (ARTEM_ID, OPERATOR_ID)]:
            identifier = read("artem", actor)["id"]
            self.assertEqual(self.wait_execution(identifier)["state"], "done")
            self.assertIn("private output", self.approvals.result_for(identifier, actor)["result"]["output"])
            with self.assertRaises(ApprovalError):
                self.approvals.result_for(identifier, other)
        sent = self.telegram.sent("sendRichMessage")
        self.assertEqual([item["chat_id"] for item in sent], [-100, OPERATOR_ID] * 3)
        self.assertNotIn("reply_markup", str(sent))
        self.assertEqual(read("home", ARTEM_ID)["state"], "pending")
        self.assertEqual(call.call_count, 3)

    @mock.patch.object(bridge.T3Transport, "call", side_effect=[
        {"projects": []},
        {"workspaceRoot": "/var/home/kitkat/Projects/eyri"},
        {"threadId": "t1", "runId": "r1", "status": "running"},
        {"items": ["secret output"]},
    ])
    def test_live_t3_actions_group_into_hourly_session_with_details(self, call):
        t3_store_grant("artem", "https://artem.example", "test-token", 600)
        registry = bridge.t3_read("t3-machines.json", {})
        registry["artem"]["projects"] = {"p1": "/var/home/kitkat/Projects/eyri"}
        t3_write("t3-machines.json", registry)
        def send(op, purpose=""):
            res = self.approvals.submit_live({"chatId": -100, "replyId": 10, "threadId": 4, "actor": OPERATOR_ID,
                                              "purpose": purpose, "operation": {**op, "machine": "artem"}})
            self.assertEqual(self.wait_execution(res["id"])["state"], "done")
            return res
        send(operation("projects", {"cursor": 20, "limit": 20}))
        send(operation("launch", {"projectId": "p1", "title": "Eyri links", "message": "secret prompt",
                                  "modelSelection": {"instanceId": "ag", "model": "gemini-4-neon"}}),
             purpose="Проверить дизайн PillShade")
        send(operation("read", {"threadId": "secret-thread"}), purpose="Прочитать ответ")
        sent = self.telegram.sent("sendRichMessage")
        self.assertEqual([item["chat_id"] for item in sent], [-100, OPERATOR_ID])
        for edit in self.telegram.sent("editMessageText")[-2:]:
            text = edit["rich_message"]["markdown"]
            self.assertIn("T3 · artem", text)
            self.assertEqual(text.count("✅"), 3)
            self.assertIn(r"projects \(offset 20\) — Список проектов", text)
            self.assertIn(r"launch \(Eyri links, gemini-4-neon\) — Проверить дизайн PillShade", text)
            self.assertIn("read — Прочитать ответ", text)
            self.assertNotIn("secret", text)
        self.assertEqual(call.call_count, 4)

    def test_artem_requires_live_allowed_sender_even_for_status(self):
        for kind in ("t3", "t3-status", "t3-connection"):
            for sender in ({}, {"actor": 123}, {"actor": str(ARTEM_ID)}):
                with self.assertRaisesRegex(ApprovalError, "Expected Artem or operator"):
                    self.approvals.submit_live({**sender, "operation": {"kind": kind, "machine": "artem"}})

    @mock.patch.object(bridge, "KITKAT_PAIR_UNTIL", float("inf"))
    def test_only_artem_can_decide_direct_pairing(self):
        with mock.patch.object(bridge, "check_kitkat_origin"):
            identifier = self.submit({**operation("pair", {"peer": "https://kitkat.example/mcp"}), "machine": "artem"})
        self.assertFalse(self.callback(identifier, user=OPERATOR_ID, action="cancel")["accepted"])
        self.assertTrue(self.callback(identifier, user=ARTEM_ID, action="cancel")["accepted"])

    @mock.patch.object(bridge, "KITKAT_PAIR_UNTIL", float("inf"))
    def test_t3_delegation_cannot_claim_old_grants_or_tailnet_peers(self):
        t3_write("t3-machines.json", {"artem": ENTRY})
        for request in [operation(), operation("connect", {"environmentName": "pc"}),
                        operation("pair", {"peer": "home"}), operation("confirm-pair", {"redirect": "url"})]:
            with self.subTest(request=request), self.assertRaises(ApprovalError):
                self.submit({**request, "machine": "artem"})
        self.assertEqual(self.telegram.calls, [])

    def test_only_exact_artem_alias_delegates_connect(self):
        for machine in ("artem", "artem-pc"):
            identifier = self.submit({**operation("connect", {"environmentName": "artem"}), "machine": machine})
            self.assertEqual(self.callback(identifier, user=ARTEM_ID, action="cancel")["accepted"], machine == "artem")
        command = self.submit({"kind": "command", "command": "true", "cwd": None, "timeoutSeconds": 30})
        self.assertFalse(self.callback(command, user=ARTEM_ID)["accepted"])

    @mock.patch.object(bridge, "connection", return_value=ENTRY)
    @mock.patch.object(bridge, "call_t3")
    def test_live_button_executes_saved_t3_operation_once(self, call, connection):
        call.side_effect = [{"workspaceRoot": "/home/user/project"}, {"threadId": "t", "status": "running"}]
        identifier = self.submit(operation())
        call.assert_not_called()
        snapshot = json.loads(self.approvals._row(identifier)["snapshot"])
        self.assertEqual(snapshot["executionMode"], "full-access")
        self.assertEqual(snapshot["connection"]["endpoint"], "https://home.example/mcp")
        shown = self.telegram.sent("sendRichMessage")[-1]["rich_message"]["markdown"]
        self.assertIn('"executionMode": "full-access"', shown)
        self.assertIn('"endpoint": "https://home.example/mcp"', shown)
        self.assertFalse(self.callback(identifier, user=1)["accepted"])
        call.assert_not_called()
        self.assertTrue(self.callback(identifier)["accepted"])
        self.assertEqual(self.wait_execution(identifier)["state"], "done")
        self.assertFalse(self.callback(identifier)["accepted"])
        self.assertEqual(call.call_count, 2)

    @mock.patch.object(bridge, "connection", return_value=ENTRY)
    @mock.patch.object(bridge, "call_t3", side_effect=ApprovalError("network failed; outcome unknown"))
    def test_unknown_outcome_is_not_replayed(self, call, connection):
        identifier = self.submit(operation())
        self.callback(identifier)
        self.assertEqual(self.wait_execution(identifier)["state"], "failed")
        self.assertFalse(self.callback(identifier)["accepted"])
        self.assertEqual(call.call_count, 1)

    @mock.patch.object(bridge, "connection", return_value=ENTRY)
    @mock.patch.object(bridge, "call_t3", return_value={"threadId": "mcp:t", "runId": "r", "status": "completed", "summary": "private"})
    def test_status_submission_returns_immediately_without_a_button(self, call, connection):
        result = self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None,
                                       "operation": {"kind": "t3-status", "machine": "home", "threadId": "mcp:t"}})
        self.assertEqual(result, {"machine": "home", "threadId": "mcp:t", "runId": "r", "status": "completed"})
        self.assertEqual(self.telegram.calls, [])
        self.assertEqual(self.approvals.database.execute("SELECT COUNT(*) FROM approvals").fetchone()[0], 0)
        call.assert_called_once()


class T3SendTests(unittest.TestCase):
    @mock.patch.object(bridge, "connection", return_value=ENTRY)
    @mock.patch.object(bridge, "call_t3")
    def test_send_checks_folder_and_mode_and_returns_only_receipt(self, call, connection):
        saved = bridge.snapshot_t3(operation("send", {"projectId": "project-1", "threadId": "mcp:t", "message": "Run tests"}))
        call.side_effect = [{"workspaceRoot": "/home/user/project"},
                            {"threads": [{"threadId": "mcp:t", "runtimeMode": "full-access", "interactionMode": "default"}], "nextCursor": None},
                            {"threadId": "mcp:t", "runId": "mcp:r", "status": "queued", "summary": "secret"}]
        result = bridge.execute_t3(saved)
        self.assertEqual(result, {"threadId": "mcp:t", "runId": "mcp:r", "status": "queued"})
        self.assertEqual(call.call_args.args, (ENTRY, "t3_thread_send", {
            "threadId": "mcp:t", "message": "Run tests", "mode": "queue", "clientRequestId": saved["requestKey"]}))

    @mock.patch.object(bridge, "connection", return_value=ENTRY)
    @mock.patch.object(bridge, "call_t3")
    def test_supervised_session_and_changed_folder_refuse_before_sending(self, call, connection):
        saved = bridge.snapshot_t3(operation("send", {"projectId": "project-1", "threadId": "t", "message": "Run tests"}))
        for mode in ("approval-required", "auto-accept-edits", "auto"):
            call.reset_mock()
            call.side_effect = [{"workspaceRoot": "/home/user/project"},
                                {"threads": [{"threadId": "t", "runtimeMode": mode, "interactionMode": "default"}], "nextCursor": None}]
            with self.assertRaises(ApprovalError):
                bridge.execute_t3(saved)
            self.assertEqual(call.call_count, 2)
        call.reset_mock()
        call.side_effect = [{"workspaceRoot": "/somewhere/else"}]
        with self.assertRaises(ApprovalError):
            bridge.execute_t3(saved)
        self.assertEqual(call.call_count, 1)

    @mock.patch.object(bridge, "call_t3")
    def test_status_rate_limit(self, call):
        with mock.patch.object(bridge, "STATUS_TIMES", bridge.deque([bridge.time.monotonic()] * 120)):
            with self.assertRaises(ApprovalError):
                bridge.t3_status({"machine": "home", "threadId": "t"})
            call.assert_not_called()

    def test_busy_limit_fails_before_secret_or_network_access(self):
        with mock.patch.object(bridge, "SLOTS", bridge.threading.BoundedSemaphore(1)), mock.patch.object(bridge, "secret") as secret:
            bridge.SLOTS.acquire()
            with self.assertRaises(ApprovalError):
                bridge.call_t3(ENTRY, "t3_thread_wait", {"threadId": "t"})
            secret.assert_not_called()
