import json
import subprocess
from pathlib import Path
from unittest import mock

from approval_fixtures import ApprovalTestCase
import loylex_github


def git(directory: Path, *arguments: str) -> str:
    return subprocess.run(["git", "-C", str(directory), "-c", "user.name=Agent", "-c", "user.email=agent@example.com",
                           *arguments], check=True, capture_output=True, text=True).stdout.strip()


class PullRequestApprovalTest(ApprovalTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.remotes = self.host.home / "remotes"
        patch = mock.patch.object(loylex_github, "GIT", self.remotes.as_uri())
        patch.start()
        self.addCleanup(patch.stop)
        work = self.host.home / "work"
        work.mkdir()
        git(work, "init", "-q", "-b", "main")
        (work / "clip.ts").write_text("export const BEFORE = 1;\nexport const AFTER = 1;\n")
        git(work, "add", ".")
        git(work, "commit", "-q", "-m", "Clip around timecodes")
        self.base = git(work, "rev-parse", "HEAD")
        for repository in ("ExposedCat/tool", "chelokot/tool"):
            git(work, "clone", "-q", "--bare", str(work), str(self.remotes / f"{repository}.git"))
            self.github.branches[f"{repository}:main"] = self.base
        (work / "clip.ts").write_text("export const AFTER = 30;\n")
        git(work, "commit", "-q", "-am", "Clip forward only")
        self.patch = git(work, "format-patch", "--stdout", "HEAD~1") + "\n"
        self.changed = git(work, "rev-parse", "HEAD^{tree}")

    def request(self, repository: str) -> dict:
        return {"kind": "pull-request", "repository": repository, "base": "main", "title": "Clip forward only",
                "body": "Default **30 s**", "patch": self.patch}

    def opened(self, repository: str) -> tuple[str, dict]:
        identifier = self.submit(self.request(repository))
        self.callback(identifier)
        status = self.wait_execution(identifier)
        self.assertEqual(status["state"], "done", status)
        method, path, body, _ = self.github.requests[-1]
        self.assertEqual((method, path), ("POST", f"/repos/{repository}/pulls"))
        return status["result"]["output"], json.loads(body)

    def test_live_operator_opens_pr_with_a_private_patch_and_no_button(self) -> None:
        from loylex_direct_access import OPERATOR_ID
        result = self.approvals.submit_live({"actor": OPERATOR_ID, "purpose": "Update clip duration",
            "chatId": -100, "replyId": 10, "threadId": None, "operation": self.request("ExposedCat/tool")})
        self.assertEqual(self.wait_execution(result["id"])["state"], "done")
        sent = self.telegram.sent("sendRichMessage")
        self.assertEqual([item["chat_id"] for item in sent], [-100, OPERATOR_ID])
        self.assertNotIn("reply_markup", str(sent))
        self.assertNotIn("clip.ts", str(sent))

    def test_notice_shows_the_title_the_pinned_base_and_the_whole_diff(self) -> None:
        self.submit(self.request("ExposedCat/tool"))
        markdown = self.telegram.sent("sendRichMessage")[-1]["rich_message"]["markdown"]
        self.assertIn("**Open a pull request on ExposedCat/tool as the operator**\n\nClip forward only\n\n"
                      f"https://github.com/ExposedCat/tool · base main {self.base[:7]}", markdown)
        self.assertIn("<details><summary>Description</summary>\n\n```markdown\nDefault **30 s**\n```", markdown)
        self.assertIn(f"<details><summary>Patch</summary>\n\n```diff\n{self.patch}\n```", markdown)

    def test_approval_pushes_the_patched_commit_to_the_operator_fork_and_opens_the_pull_request(self) -> None:
        output, body = self.opened("ExposedCat/tool")
        branch = body["head"].removeprefix("chelokot:")
        self.assertEqual(body, {"title": "Clip forward only", "body": "Default **30 s**", "base": "main",
                                "head": f"chelokot:{branch}"})
        fork = self.remotes / "chelokot/tool.git"
        self.assertEqual(git(fork, "rev-parse", f"{branch}^{{tree}}"), self.changed)
        self.assertEqual(git(fork, "rev-parse", f"{branch}~1"), self.base)
        self.assertEqual(git(fork, "log", "-1", "--format=%an %s", branch), "Agent Clip forward only")
        self.assertEqual(git(self.remotes / "ExposedCat/tool.git", "branch", "--list", branch), "")
        self.assertEqual(output, f"Opened https://github.com/ExposedCat/tool/pull/7 from chelokot/tool:{branch} "
                                 f"at {git(fork, 'rev-parse', '--short=7', branch)}")
        self.assertIn(("POST", "/repos/ExposedCat/tool/forks"), [(m, p) for m, p, _, _ in self.github.requests])

    def test_the_operator_own_repository_gets_the_branch_without_a_fork(self) -> None:
        _, body = self.opened("chelokot/tool")
        branch = body["head"].removeprefix("chelokot:")
        self.assertEqual(git(self.remotes / "chelokot/tool.git", "rev-parse", f"{branch}^{{tree}}"), self.changed)
        self.assertNotIn("/repos/chelokot/tool/forks", [path for _, path, _, _ in self.github.requests])

    def test_a_patch_that_does_not_apply_fails_without_opening_a_pull_request(self) -> None:
        self.patch = self.patch.replace("-export const BEFORE = 1;", "-export const BEFORE = 2;")
        identifier = self.submit(self.request("ExposedCat/tool"))
        self.callback(identifier)
        self.assertEqual(self.wait_execution(identifier)["state"], "failed")
        self.assertNotIn("/repos/ExposedCat/tool/pulls", [path for _, path, _, _ in self.github.requests])
