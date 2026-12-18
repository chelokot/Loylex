import os
import subprocess
import tempfile
import unittest
from pathlib import Path


CONTAINERS = Path(__file__).parents[1] / "containers"
SCRIPT = CONTAINERS / "workspace-sync.sh"


class AgentImageTest(unittest.TestCase):
    def test_the_entrypoint_syncs_the_workspace_before_the_worker_checks_instructions(self) -> None:
        containerfile = (CONTAINERS / "agent.Containerfile").read_text()
        entrypoint = (CONTAINERS / "agent-entrypoint.sh").read_text()
        self.assertIn("COPY --chmod=0755 containers/workspace-sync.sh /usr/local/bin/loylex-workspace-sync", containerfile)
        self.assertLess(entrypoint.index('loylex-workspace-sync "$repository_path"'), entrypoint.index("src/agent/main.ts"))

    def test_cron_runs_the_persistent_user_crontab_on_the_read_only_root(self) -> None:
        containerfile = (CONTAINERS / "agent.Containerfile").read_text()
        entrypoint = (CONTAINERS / "agent-entrypoint.sh").read_text()
        self.assertIn("ln -s /run/cron /var/spool/cron", containerfile)
        self.assertLess(entrypoint.index("install -d -m 0700 /run/cron"), entrypoint.index('crontab "$HOME/crontab"'))
        self.assertLess(entrypoint.index('crontab "$HOME/crontab"'), entrypoint.index("crond -n"))


class WorkspaceSyncTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.environment = {
            "PATH": os.environ["PATH"], "HOME": str(root), "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(root / "gitconfig"), "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com", "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        self.remote = root / "origin.git"
        self.upstream = root / "upstream"
        self.workspace = root / "workspace"
        self.git(root, "init", "--quiet", "--bare", "-b", "main", str(self.remote))
        self.git(root, "clone", "--quiet", str(self.remote), str(self.upstream))
        self.commit(self.upstream, "AGENTS.md", "first")
        self.git(root, "clone", "--quiet", str(self.remote), str(self.workspace))
        self.merged = self.commit(self.upstream, "AGENTS.md", "merged")

    def git(self, cwd: Path, *arguments: str) -> str:
        return subprocess.run(["git", *arguments], cwd=cwd, env=self.environment, capture_output=True,
                              text=True, check=True).stdout.strip()

    def commit(self, repository: Path, name: str, content: str) -> str:
        (repository / name).write_text(content)
        self.git(repository, "add", name)
        self.git(repository, "commit", "--quiet", "-m", content)
        if repository == self.upstream:
            self.git(repository, "push", "--quiet", "origin", "HEAD")
        return self.git(repository, "rev-parse", "HEAD")

    def sync(self) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(["bash", str(SCRIPT), str(self.workspace)], env=self.environment,
                                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def head(self) -> str:
        return self.git(self.workspace, "rev-parse", "HEAD")

    def test_clean_main_fast_forwards_to_origin_and_keeps_untracked_files(self) -> None:
        (self.workspace / "notes.txt").write_text("scratch")
        self.sync()
        self.assertEqual(self.head(), self.merged)
        self.assertEqual((self.workspace / "AGENTS.md").read_text(), "merged")
        self.assertEqual((self.workspace / "notes.txt").read_text(), "scratch")

    def test_uncommitted_changes_are_left_alone(self) -> None:
        before = self.head()
        (self.workspace / "AGENTS.md").write_text("editing")
        self.assertIn("uncommitted changes", self.sync().stderr)
        self.git(self.workspace, "add", "AGENTS.md")
        self.assertIn("uncommitted changes", self.sync().stderr)
        self.assertEqual(self.head(), before)
        self.assertEqual((self.workspace / "AGENTS.md").read_text(), "editing")

    def test_another_branch_is_left_alone(self) -> None:
        self.git(self.workspace, "switch", "--quiet", "-c", "feature")
        before = self.head()
        self.assertIn("on feature, not main", self.sync().stderr)
        self.assertEqual(self.head(), before)

    def test_diverged_main_keeps_its_local_commit(self) -> None:
        local = self.commit(self.workspace, "local.txt", "local")
        self.assertIn("cannot fast-forward", self.sync().stderr)
        self.assertEqual(self.head(), local)

    def test_unreachable_origin_leaves_the_workspace(self) -> None:
        before = self.head()
        self.git(self.workspace, "remote", "set-url", "origin", str(self.remote.with_name("missing.git")))
        self.assertIn("Fetching main failed", self.sync().stderr)
        self.assertEqual(self.head(), before)


if __name__ == "__main__":
    unittest.main()
