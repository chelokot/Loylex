import json
import time

from approval_fixtures import ApprovalTestCase
from host_fakes import wait_until
import loylex_approval_kinds as kinds
import loylex_approvals as broker
from loylex_approval_host import ApprovalError

HEAD = "a" * 40


def command(text: str, timeout: int = 30, cwd: str | None = None) -> dict:
    return {"kind": "command", "command": text, "cwd": cwd, "timeoutSeconds": timeout}


class MergeApprovalTest(ApprovalTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.github.pull(12, HEAD)

    def test_merge_notice_shows_title_link_and_collapsed_file_list(self) -> None:
        identifier = self.submit({"kind": "merge", "pr": 12})
        notice = self.telegram.sent("sendRichMessage")[-1]
        markdown = notice["rich_message"]["markdown"]
        self.assertIn(r"Teach the \*router\* \<new\> tricks", markdown)
        self.assertIn("https://github.com/chelokot/Loylex/pull/12", markdown)
        self.assertIn("head aaaaaaa · base main fffffff\n\n**0 protected paths changed**\n\n"
                      "<details><summary>2 paths, protected first</summary>\n\n- docs/notes\\_v2.md\n- src/agent/router.ts\n\n</details>",
                      markdown)
        self.assertEqual(notice["reply_markup"]["inline_keyboard"][0], [
            {"text": "Approve", "callback_data": f"approve:{identifier}"},
            {"text": "Reject", "callback_data": f"cancel:{identifier}"},
        ])
        self.assertEqual(notice["reply_parameters"]["message_id"], 10)
        self.assertEqual(self.approvals.status(identifier), {"id": identifier, "state": "pending", "result": None})

    def test_approve_reviews_and_merges_exactly_the_shown_head(self) -> None:
        identifier = self.submit({"kind": "merge", "pr": 12})
        self.assertTrue(self.callback(identifier)["accepted"])
        self.assertEqual(self.wait_execution(identifier)["state"], "done")
        self.assertEqual([name for name, _ in self.github.mutations], ["addPullRequestReview", "mergePullRequest"])
        self.assertTrue(all(variables["head"] == HEAD for _, variables in self.github.mutations))
        self.assertIn("✅ Done", self.telegram.sent("editMessageText")[-1]["rich_message"]["markdown"])

    def test_operator_authored_pull_request_merges_without_self_review(self) -> None:
        self.github.pull(13, HEAD, author="chelokot")
        identifier = self.submit({"kind": "merge", "pr": 13})
        self.callback(identifier)
        self.assertEqual(self.wait_execution(identifier)["state"], "done")
        self.assertEqual([name for name, _ in self.github.mutations], ["mergePullRequest"])

    def test_head_moved_after_the_notice_fails_without_merging(self) -> None:
        identifier = self.submit({"kind": "merge", "pr": 12})
        self.github.pulls[12]["headRefOid"] = "b" * 40
        self.callback(identifier)
        status = self.wait_execution(identifier)
        self.assertEqual(status["state"], "failed")
        self.assertIn("head or base changed", status["result"]["output"])
        self.assertEqual(self.github.mutations, [])

    def test_protected_paths_lead_the_notice_and_junk_files_cannot_hide_them(self) -> None:
        junk: dict[str, str | None] = {f"src/agent/junk{index:03}.ts": "junk" for index in range(150)}
        self.github.pull(15, "c" * 40, changes={**junk, "src/bridge/server.ts": None, "deploy/zz.sh": "x"})
        self.submit({"kind": "merge", "pr": 15})
        markdown = self.telegram.sent("sendRichMessage")[-1]["rich_message"]["markdown"]
        self.assertIn("**2 protected paths changed**", markdown)
        self.assertIn("<summary>152 paths, protected first</summary>\n\n- **deploy/zz.sh**\n- **src/bridge/server.ts**\n"
                      "- src/agent/junk000.ts\n", markdown)
        self.assertIn("- src/agent/junk097.ts\n- … 52 more\n", markdown)

    def test_a_pull_request_into_another_branch_is_refused_before_any_notice(self) -> None:
        self.github.pulls[12]["baseRefName"] = "harmless-base"
        with self.assertRaisesRegex(ApprovalError, "targets harmless-base; only merges into main"):
            self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None, "operation": {"kind": "merge", "pr": 12}})
        self.assertEqual(self.telegram.sent("sendRichMessage"), [])

    def test_retargeting_after_the_notice_fails_without_merging(self) -> None:
        for change in ({"baseRefName": "harmless-base"}, {"baseRefOid": "d" * 40}):
            with self.subTest(change=change):
                self.github.pull(12, HEAD)
                identifier = self.submit({"kind": "merge", "pr": 12})
                self.github.pulls[12].update(change)
                self.callback(identifier)
                status = self.wait_execution(identifier)
                self.assertEqual(status["state"], "failed")
                self.assertIn("head or base changed", status["result"]["output"])
                self.assertEqual(self.github.mutations, [])

    def test_reject_comments_and_closes_the_pull_request(self) -> None:
        identifier = self.submit({"kind": "merge", "pr": 12})
        self.assertTrue(self.callback(identifier, action="cancel")["accepted"])
        wait_until(lambda: self.github.pulls[12]["state"] == "CLOSED")
        self.assertEqual(self.github.mutations, [("addComment", {"id": "PR_12", "body": "Rejected in Telegram"})])
        self.assertEqual(self.approvals.status(identifier)["state"], "rejected")

    def test_closed_pull_request_is_refused_before_any_notice(self) -> None:
        self.github.pulls[12]["state"] = "MERGED"
        with self.assertRaisesRegex(ApprovalError, "merged"):
            self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None, "operation": {"kind": "merge", "pr": 12}})
        self.assertEqual(self.telegram.calls, [])

    def test_poller_shows_github_approval_then_merge_and_closure(self) -> None:
        merged = self.submit({"kind": "merge", "pr": 12})
        self.github.pull(14, HEAD)
        closed = self.submit({"kind": "merge", "pr": 14})
        self.approvals.poll()
        self.assertEqual(self.approvals.status(merged)["state"], "pending")
        self.github.pulls[12]["viewerLatestReview"] = {"state": "APPROVED"}
        self.approvals.poll()
        self.assertEqual(self.approvals.status(merged)["state"], "approved")
        edit = self.telegram.sent("editMessageText")[-1]
        self.assertIn("Approved on GitHub, waiting for merge", edit["rich_message"]["markdown"])
        self.assertEqual(edit["reply_markup"], {"inline_keyboard": []})
        self.assertFalse(self.callback(merged)["accepted"])
        self.github.pulls[12]["state"] = "MERGED"
        self.github.pulls[14]["state"] = "CLOSED"
        self.approvals.poll()
        self.assertEqual(self.approvals.status(merged), {"id": merged, "state": "done", "result": {"exitCode": None, "output": "Merged on GitHub"}})
        self.assertEqual(self.approvals.status(closed)["state"], "rejected")
        edits = len(self.telegram.sent("editMessageText"))
        self.approvals.poll()
        self.assertEqual(len(self.telegram.sent("editMessageText")), edits)


class CommandApprovalTest(ApprovalTestCase):
    def test_notice_shows_the_exact_command_in_a_collapsed_code_block(self) -> None:
        text = "printf '```\\n' && rm -rf /tmp/x"
        self.submit(command(text, cwd="/srv/data"))
        markdown = self.telegram.sent("sendRichMessage")[-1]["rich_message"]["markdown"]
        self.assertIn(f"<details><summary>bash -lc</summary>\n\n````bash\n{text}\n````\n\n</details>", markdown)
        self.assertIn(r"Working directory: /srv/data · timeout 30 s", markdown)

    def test_approved_command_runs_once_with_exit_code_and_combined_output(self) -> None:
        identifier = self.submit(command("echo out; echo err >&2; exit 3", cwd=str(self.host.home)))
        self.assertEqual(self.approvals.status(identifier)["result"], None)
        self.callback(identifier)
        status = self.wait_execution(identifier)
        self.assertEqual(status, {"id": identifier, "state": "failed", "result": {"exitCode": 3, "output": "out\nerr\n"}})
        self.assertFalse(self.callback(identifier)["accepted"])
        success = self.submit(command("pwd"))
        self.callback(success)
        self.assertEqual(self.wait_execution(success)["result"]["exitCode"], 0)

    def test_output_keeps_the_last_64_kib_and_timeout_kills_the_process_group(self) -> None:
        identifier = self.submit(command("head -c 70000 /dev/zero | tr '\\0' x; echo END"))
        self.callback(identifier)
        output = self.wait_execution(identifier)["result"]["output"]
        self.assertEqual(len(output), 64 * 1024)
        self.assertTrue(output.endswith("xEND\n"))
        marker = self.host.home / "survivor"
        slow = self.submit(command(f"(sleep 2; touch {marker}) & sleep 5", timeout=1))
        self.callback(slow)
        status = self.wait_execution(slow)
        self.assertEqual((status["state"], status["result"]["exitCode"]), ("failed", None))
        self.assertIn("killed after 1 s", status["result"]["output"])
        time.sleep(2.5)
        self.assertFalse(marker.exists())


class GitHubApprovalTest(ApprovalTestCase):
    def test_call_runs_with_the_operator_token_and_returns_status_and_body(self) -> None:
        operation = {"kind": "github", "method": "POST", "path": "/repos/chelokot/Loylex/issues", "body": {"title": "Bug"}}
        identifier = self.submit(operation)
        markdown = self.telegram.sent("sendRichMessage")[-1]["rich_message"]["markdown"]
        self.assertIn("POST /repos/chelokot/Loylex/issues", markdown)
        self.assertIn('<details><summary>Body</summary>\n\n```json\n{\n  "title": "Bug"\n}\n```', markdown)
        self.callback(identifier)
        status = self.wait_execution(identifier)
        self.assertEqual(status["state"], "done")
        self.assertTrue(status["result"]["output"].startswith("HTTP 201\n"))
        method, path, body, headers = self.github.requests[-1]
        self.assertEqual((method, path, json.loads(body)), ("POST", "/repos/chelokot/Loylex/issues", {"title": "Bug"}))
        self.assertEqual(headers["authorization"], "Bearer operator-token")


class ApprovalBoundaryTest(ApprovalTestCase):
    def test_requests_outside_the_protocol_are_refused(self) -> None:
        for operation in (
            {"kind": "push", "repository": "chelokot/Loylex"},
            {"kind": "merge", "pr": "12"},
            {"kind": "merge", "pr": 12, "extra": True},
            {"kind": "command", "command": "", "cwd": None, "timeoutSeconds": 10},
            {"kind": "command", "command": "ls", "cwd": "relative", "timeoutSeconds": 10},
            {"kind": "command", "command": "ls", "cwd": None, "timeoutSeconds": 0},
            {"kind": "github", "method": "GET", "path": "/user", "body": None},
            {"kind": "github", "method": "POST", "path": "//evil.example/x", "body": None},
            {"kind": "github", "method": "POST", "path": "https://evil.example/x", "body": None},
            {"kind": "github", "method": "POST", "path": "/a b", "body": None},
            {"kind": "pull-request", "repository": "../x", "base": "main", "title": "T", "body": "", "patch": "From x"},
            {"kind": "pull-request", "repository": "o/r", "base": "a..b", "title": "T", "body": "", "patch": "From x"},
            {"kind": "pull-request", "repository": "o/r", "base": "main", "title": "T\nU", "body": "", "patch": "From x"},
            {"kind": "pull-request", "repository": "o/r", "base": "main", "title": "T", "body": "", "patch": "diff"},
            command("x" * 33_000),
        ):
            with self.subTest(operation=operation), self.assertRaises(ApprovalError):
                self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None, "operation": operation})
        self.assertEqual(self.telegram.calls, [])

    def test_only_the_telegram_message_limit_bounds_what_a_notice_shows(self) -> None:
        self.submit(command("x" * 30_000))
        self.submit({"kind": "github", "method": "POST", "path": "/x", "body": {"text": "\t\"" * 7_000}})

    def test_a_reaction_on_the_notice_does_not_block_the_operator(self) -> None:
        for action, state in (("cancel", "rejected"), ("approve", "done")):
            with self.subTest(action=action):
                identifier = self.submit(command("true"))
                self.assertTrue(self.callback(identifier, action=action, changes={"edit_date": 1_800_000_011})["accepted"])
                self.assertEqual(self.wait_execution(identifier)["state"], state)

    def test_only_the_live_operator_on_the_original_notice_decides(self) -> None:
        identifier = self.submit(command("true"))
        harmless = {"blocks": [{"type": "paragraph", "text": "harmless"}]}
        swapped = {"inline_keyboard": [[{"text": "Reject", "callback_data": f"approve:{identifier}"}]]}
        for refused in (
            {"user": 544344992}, {"message": 999}, {"chat": -101}, {"inaccessible": True},
            {"changes": {"rich_message": harmless}}, {"changes": {"reply_markup": swapped}},
            {"changes": {"rich_message": harmless, "edit_date": 1_800_000_011}},
        ):
            with self.subTest(refused=refused):
                self.assertFalse(self.callback(identifier, **refused)["accepted"])
        self.assertFalse(self.approvals.callback({
            "from": {"id": broker.OPERATOR_ID, "is_bot": True},
            "message": self.telegram.messages[self.message_id(identifier)],
            "data": f"approve:{identifier}",
        })["accepted"])
        self.assertFalse(self.approvals.callback({
            "from": {"id": broker.OPERATOR_ID, "is_bot": False},
            "inline_message_id": "AAAAAQ",
            "data": f"approve:{identifier}",
        })["accepted"])
        self.assertFalse(self.callback(identifier, action="other")["accepted"])
        self.assertEqual(self.approvals.status(identifier)["state"], "pending")
        self.assertEqual(self.telegram.sent("editMessageText"), [])

    def test_the_operator_and_artem_each_decide_any_request(self) -> None:
        self.github.pull(12, "a" * 40)
        for user in (426043802, 849670500):
            for request in (command("true"), {"kind": "merge", "pr": 12}):
                with self.subTest(user=user, kind=request["kind"]):
                    identifier = self.submit(request)
                    self.assertTrue(self.callback(identifier, user=user)["accepted"])
                    self.assertEqual(self.wait_execution(identifier)["state"], "done")
                    self.github.pull(12, "a" * 40)

    def test_expired_and_rejected_requests_never_execute(self) -> None:
        rejected = self.submit(command("true"))
        self.assertTrue(self.callback(rejected, action="cancel")["accepted"])
        self.assertFalse(self.callback(rejected)["accepted"])
        self.assertEqual(self.approvals.status(rejected)["result"]["output"], "Rejected in Telegram")
        expired = self.submit(command("true"))
        self.approvals.database.execute("UPDATE approvals SET created=created-3601 WHERE id=?", (expired,))
        self.assertEqual(self.callback(expired), {"accepted": False, "state": "rejected"})
        self.assertEqual(self.approvals.status(expired)["result"]["output"], "Expired")
        polled = self.submit(command("true"))
        self.approvals.database.execute("UPDATE approvals SET created=created-3601 WHERE id=?", (polled,))
        self.approvals.poll()
        self.assertEqual(self.approvals.status(polled)["state"], "rejected")
        self.assertIn("❌ Expired", self.telegram.sent("editMessageText")[-1]["rich_message"]["markdown"])

    def test_interrupted_execution_is_failed_on_restart_and_never_replayed(self) -> None:
        identifier = self.submit(command("true"))
        self.approvals.database.execute("UPDATE approvals SET state='executing' WHERE id=?", (identifier,))
        self.approvals.database.commit()
        self.approvals.database.close()
        self.approvals = broker.Approvals(self.host.home / "approvals")
        self.assertEqual(self.approvals.status(identifier)["state"], "failed")
        self.assertIn("Interrupted", self.approvals.status(identifier)["result"]["output"])
        self.assertFalse(self.callback(identifier)["accepted"])

    def test_failed_telegram_notice_fails_the_request(self) -> None:
        self.telegram.failing.add("sendRichMessage")
        with self.assertRaisesRegex(ApprovalError, "sendRichMessage"):
            self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None, "operation": command("true")})
        state = self.approvals.database.execute("SELECT state FROM approvals").fetchone()[0]
        self.assertEqual(state, "failed")

    def test_failed_decision_edit_does_not_block_execution(self) -> None:
        identifier = self.submit(command("true"))
        self.telegram.failing.add("editMessageText")
        self.assertTrue(self.callback(identifier)["accepted"])
        self.assertEqual(self.wait_execution(identifier)["state"], "done")

    def test_queue_limits_per_chat(self) -> None:
        for _ in range(3):
            self.submit(command("true"))
        with self.assertRaisesRegex(ApprovalError, "queue limit"):
            self.submit(command("true"))
        self.submit(command("true"), chat=-200)

    def test_markdown_escaping_cannot_break_out_of_code_blocks(self) -> None:
        self.assertEqual(kinds.code_block("bash", "a ``` b ```` c"), "`````bash\na ``` b ```` c\n`````")
        self.assertEqual(kinds.escaped("*a* [b](c) <d>"), r"\*a\* \[b\]\(c\) \<d\>")
        self.assertEqual(kinds.escaped("/srv/data-1.2:x"), "/srv/data-1.2:x")
