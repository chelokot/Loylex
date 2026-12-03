import os
import subprocess
import sys
import unittest
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from host_fakes import FakeServer

ROOT = Path(__file__).parents[1]
GUARD = ROOT / ".github/scripts/guard.py"
sys.path.insert(0, str(GUARD.parent))
import guard
import loylex_deploy as deploy

PATTERNS = guard.PROTECTED_PATHS.read_text().split()


class ProtectedPathTest(unittest.TestCase):
    def test_globs_cover_nested_paths_and_exact_files_only(self) -> None:
        self.assertEqual(guard.protected({
            ".github/workflows/images.yml", ".github/protected-paths", "src/bridge/server.ts",
            "src/bridge/database/messages.ts", "src/shared/protocol.ts", "containers/bridge.Containerfile",
            "deploy/scripts/loylex-supervisor", "src/agent/router.ts", "containers/agent.Containerfile",
            "src/bridge.ts", "docs/deploy/notes.md", "Deploy/x", "README.md", "AGENTS.md", "CLAUDE.md",
            "instructions/critical-architecture.md", "skills/telegram/AGENTS.md", "docs/instructions/x.md",
        }, PATTERNS), [
            ".github/protected-paths", ".github/workflows/images.yml", "AGENTS.md", "CLAUDE.md",
            "containers/bridge.Containerfile", "deploy/scripts/loylex-supervisor",
            "instructions/critical-architecture.md", "src/bridge/database/messages.ts", "src/bridge/server.ts",
            "src/shared/protocol.ts",
        ])


class GuardRunTest(unittest.TestCase):
    def setUp(self) -> None:
        self.files: list[dict[str, Any]] = []
        self.changed_files = 0
        self.heads = ["c" * 40]
        self.github = FakeServer(self.respond)
        self.addCleanup(self.github.close)

    def respond(self, _: str, path: str, __: bytes, headers: dict[str, str]) -> tuple[int, Any]:
        assert headers["authorization"] == "Bearer ci-token"
        url = urlsplit(path)
        if url.path == "/repos/chelokot/Loylex/pulls/7":
            return 200, {"changed_files": self.changed_files, "head": {"sha": self.heads.pop(0) if len(self.heads) > 1 else self.heads[0]}}
        query = parse_qs(url.query)
        size, page = int(query["per_page"][0]), int(query["page"][0])
        return 200, self.files[(page - 1) * size:page * size]

    def run_guard(self) -> subprocess.CompletedProcess[str]:
        environment = {**os.environ, "GITHUB_API_URL": self.github.origin, "GITHUB_TOKEN": "ci-token",
                       "GITHUB_REPOSITORY": "chelokot/Loylex", "PR_NUMBER": "7", "HEAD_SHA": "c" * 40}
        return subprocess.run([sys.executable, str(GUARD)], env=environment, capture_output=True, text=True, check=False)

    def change(self, files: list[dict[str, Any]]) -> None:
        self.files = files
        self.changed_files = len(files)

    def test_unprotected_changes_pass(self) -> None:
        self.change([{"filename": f"src/agent/file{index}.ts"} for index in range(100)])
        result = self.run_guard()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(len(self.github.requests), 4)

    def test_head_moved_while_listing_fails(self) -> None:
        self.change([{"filename": "src/agent/router.ts"}])
        self.heads = ["c" * 40, "d" * 40]
        result = self.run_guard()
        self.assertEqual(result.returncode, 1)
        self.assertIn("head moved away", result.stdout)

    def test_protected_path_on_a_later_page_and_renamed_away_fails(self) -> None:
        self.change([
            *({"filename": f"src/agent/file{index}.ts"} for index in range(230)),
            {"filename": "src/agent/moved.ts", "previous_filename": "src/bridge/moved.ts"},
            {"filename": "deploy/host/new.md"},
        ])
        result = self.run_guard()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "deploy/host/new.md\nsrc/bridge/moved.ts\n2 protected paths changed: needs operator approval\n")

    def test_more_files_than_github_lists_fails(self) -> None:
        self.changed_files = 3001
        result = self.run_guard()
        self.assertEqual(result.returncode, 1)
        self.assertIn("3001 files", result.stdout)
        self.assertEqual(len(self.github.requests), 1)


class DeployInputsTest(unittest.TestCase):
    def test_every_bridge_and_host_input_is_protected(self) -> None:
        containerfile = "containers/bridge.Containerfile"
        sources = [word for line in (ROOT / containerfile).read_text().splitlines() if line.split()[:1] in (["COPY"], ["ADD"])
                   for word in line.split()[1:-1] if not word.startswith("--")]
        copied = {str(path.relative_to(ROOT)) for source in sources for path in [ROOT / source, *(ROOT / source).rglob("*")] if path.is_file()}
        copied.update(f"{source}/probe.ts" for source in sources if (ROOT / source).is_dir())
        selectors = [*deploy.COMPONENT_PATHS["bridge"], *deploy.COMPONENT_PATHS["host"], *(item[0] for item in deploy.HOST_FILES)]
        inputs = {*copied, containerfile, f"{containerfile}.dockerignore", ".dockerignore", ".github/workflows/images.yml",
                  *(pattern.replace("**", "probe/probe").replace("*", "probe") for pattern in selectors)}
        inputs.update(f"{parent}/.gitattributes".removeprefix("./") for path in set(inputs) for parent in Path(path).parents)
        self.assertEqual(guard.protected(inputs, PATTERNS), sorted(inputs))
        self.assertTrue(all(deploy.touched({path}, deploy.COMPONENT_PATHS["bridge"]) for path in {*copied, containerfile}))
