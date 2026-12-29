import base64
import io
import json
import os
import sys
import tarfile
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from unittest import mock


SCRIPTS = Path(__file__).parents[1] / "deploy/scripts"
sys.path.insert(0, str(SCRIPTS))
import loylex_approvals
import loylex_compose
import loylex_github

DECLARED_COMPOSE = (
    (SCRIPTS.parent / "compose/compose.yaml").read_text()
    .replace(f"sha256:{loylex_compose.PLACEHOLDER}", "sha256:" + "e" * 64)
    .replace(loylex_compose.PLACEHOLDER, "1")
)

PROTECTED_PATHS = SCRIPTS.parents[1] / ".github/protected-paths"
MAIN = "f" * 40
MERGE_BASE = "e" * 40
MAIN_FILES = {"src/agent/router.ts": "router", "src/bridge/server.ts": "bridge"}
PULL_CHANGES: dict[str, str | None] = {"src/agent/router.ts": "router v2", "docs/notes_v2.md": "notes"}

Respond = Callable[[str, str, bytes, dict[str, str]], tuple[int, Any]]


class FakeServer:
    def __init__(self, respond: Respond) -> None:
        self.requests: list[tuple[str, str, bytes, dict[str, str]]] = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_: Any) -> None:
                return

            def handle_one(self) -> None:
                body = self.rfile.read(int(self.headers.get("content-length", "0")))
                headers = {key.lower(): value for key, value in self.headers.items()}
                outer.requests.append((self.command, self.path, body, headers))
                status, payload = respond(self.command, self.path, body, headers)
                data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = handle_one

        outer = self
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class FakeTelegram(FakeServer):
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.next_message = 100
        self.messages: dict[int, dict[str, Any]] = {}
        self.failing: set[str] = set()
        super().__init__(self.respond)

    def respond(self, _: str, path: str, body: bytes, __: dict[str, str]) -> tuple[int, Any]:
        method = path.rpartition("/")[2]
        payload = json.loads(body)
        self.calls.append((method, payload))
        if method in self.failing:
            return 400, {"ok": False, "error_code": 400, "description": "Bad Request"}
        if method.startswith("send") or method == "editMessageText":
            if method == "editMessageText":
                identifier = payload["message_id"]
            else:
                self.next_message += 1
                identifier = self.next_message
            message = {"message_id": identifier, "date": 1_800_000_000, "chat": {"id": payload["chat_id"]}}
            if "rich_message" in payload:
                message["rich_message"] = {"blocks": [{"type": "paragraph", "text": payload["rich_message"]["markdown"]}]}
            if "reply_markup" in payload:
                message["reply_markup"] = payload["reply_markup"]
            self.messages[identifier] = message
            return 200, {"ok": True, "result": message}
        return 200, {"ok": True, "result": True}

    def sent(self, method: str) -> list[dict[str, Any]]:
        return [payload for name, payload in self.calls if name == method]


class FakeGitHub(FakeServer):
    def __init__(self) -> None:
        self.head = ""
        self.trees: dict[str, dict[str, Any]] = {}
        self.tarballs: dict[str, bytes] = {}
        self.viewer = "chelokot"
        self.check = "success"
        self.pulls: dict[int, dict[str, Any]] = {}
        self.branches: dict[str, str] = {}
        self.mutations: list[tuple[str, dict[str, Any]]] = []
        super().__init__(self.respond)

    def pull(self, number: int, head: str, author: str = "loylex-app[bot]",
             changes: dict[str, str | None] = PULL_CHANGES) -> dict[str, Any]:
        self.trees[MERGE_BASE] = tree(MAIN_FILES)
        head_files = {**MAIN_FILES, **changes}
        self.trees[head] = tree({path: content for path, content in head_files.items() if content is not None})
        self.pulls[number] = {
            "id": f"PR_{number}", "state": "OPEN", "title": "Teach the *router* <new> tricks", "headRefOid": head,
            "baseRefName": "main", "baseRefOid": MAIN, "author": {"login": author}, "viewerLatestReview": None,
        }
        return self.pulls[number]

    def respond(self, method: str, path: str, body: bytes, headers: dict[str, str]) -> tuple[int, Any]:
        if path == "/graphql":
            assert headers["authorization"] == "Bearer operator-token"
            request = json.loads(body)
            return 200, self.graphql(request["query"], request["variables"])
        if path == "/repos/chelokot/Loylex/git/ref/heads/main":
            return 200, {"object": {"sha": self.head}}
        if path.startswith("/repos/chelokot/Loylex/git/trees/"):
            sha = path.rpartition("/")[2].partition("?")[0]
            return (200, self.trees[sha]) if sha in self.trees else (404, {"message": "Not Found"})
        if path.startswith("/chelokot/Loylex/tar.gz/"):
            return 200, self.tarballs[path.rpartition("/")[2]]
        assert headers["authorization"] == "Bearer operator-token"
        if path.startswith("/repos/chelokot/Loylex/commits/") and path.endswith("/check-runs?check_name=check"):
            return 200, {"check_runs": [{"name": "check", "app": {"slug": "github-actions"}, "conclusion": self.check}]}
        if path == "/user":
            return 200, {"login": self.viewer}
        if "/branches/" in path:
            repository, _, branch = path.removeprefix("/repos/").partition("/branches/")
            return 200, {"commit": {"sha": self.branches[f"{repository}:{branch}"]}}
        if path.endswith("/forks"):
            return 202, {"full_name": f"{self.viewer}/{path.split('/')[3]}"}
        if method == "POST" and path.endswith("/pulls"):
            return 201, {"html_url": f"https://github.com{path.removeprefix('/repos').removesuffix('s')}/7"}
        if path.startswith(f"/repos/chelokot/Loylex/compare/{MAIN}..."):
            return 200, {"merge_base_commit": {"sha": MERGE_BASE}}
        if path == "/repos/chelokot/Loylex/contents/.github/protected-paths?ref=main":
            return 200, {"content": base64.encodebytes(PROTECTED_PATHS.read_bytes()).decode()}
        return 201, {"method": method, "path": path, "body": json.loads(body) if body else None}

    def graphql(self, query: str, variables: dict[str, Any]) -> dict[str, Any]:
        if query.startswith("query"):
            pull = self.pulls.get(variables["number"])
            return {"data": {"viewer": {"login": self.viewer}, "repository": {"pullRequest": pull}}}
        pull = next(item for item in self.pulls.values() if item["id"] == variables["id"])
        self.mutations.append((query.split("(input")[0].split("{ ")[-1], variables))
        if "mergePullRequest" in query:
            if variables["head"] != pull["headRefOid"]:
                return {"errors": [{"message": "Head branch was modified. Review and try the merge again."}]}
            pull["state"] = "MERGED"
        if "closePullRequest" in query:
            pull["state"] = "CLOSED"
        return {"data": {}}


def tree(files: dict[str, str]) -> dict[str, Any]:
    return {"truncated": False, "tree": [
        {"path": path, "mode": "100755" if path.endswith("supervisor") else "100644", "type": "blob", "sha": content}
        for path, content in files.items()
    ]}


def tarball(sha: str, files: dict[str, str]) -> bytes:
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as archive:
        for path, content in files.items():
            data = content.encode()
            member = tarfile.TarInfo(f"chelokot-Loylex-{sha[:7]}/{path}")
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    return stream.getvalue()


FAKE_CLI = r'''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
path = Path(os.environ["LOYLEX_FAKE_HOST_STATE"])
state = json.loads(path.read_text())
name, args = Path(sys.argv[0]).name, sys.argv[1:]
projects = {"loylex-bridge": ["loylex-bridge"], "loylex-dreamdb": ["loylex-dreamdb-sync", "loylex-dreamdb-search"],
            "loylex-worker-blue": ["loylex-agent-blue"], "loylex-worker-green": ["loylex-agent-green"]}
code = 0
if name == "podman" and args[:2] == ["secret", "inspect"]:
    print(json.dumps([{"SecretData": state["secrets"][args[-1]]}]))
    sys.exit(0)
state["calls"].append([name, *args])
if [name, *args] in state["failing"]:
    code = 1
elif name == "pm3" and args[0] in ("start", "restart", "stop"):
    for container in projects[args[1]]:
        state["containers"][container] = "exited" if args[0] == "stop" else "running"
elif name == "podman" and args[0] == "inspect":
    code = 0 if args[-1] in state["containers"] else 1
    print(state["containers"].get(args[-1], ""))
elif name == "podman" and args[:2] == ["healthcheck", "run"]:
    code = 1 if args[2] in state["unhealthy"] else 0
    if code:
        state["unhealthy"].remove(args[2])
elif name == "podman" and args[0] == "pull":
    code = 0 if args[-1] in state["images"] else 1
elif name == "podman" and args[:2] == ["image", "inspect"]:
    print(state["images"][args[2]])
path.write_text(json.dumps(state))
sys.exit(code)
'''


class FakeHost:
    def __init__(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.home = Path(self.temporary.name)
        self.bin = self.home / "fake-bin"
        self.bin.mkdir()
        for name in ("podman", "pm3", "systemctl", "systemd-run"):
            (self.bin / name).write_text(FAKE_CLI)
            (self.bin / name).chmod(0o755)
        self.state_path = self.home / "fake-host.json"
        self.state = {
            "calls": [], "unhealthy": [], "images": {}, "failing": [],
            "containers": {
                "loylex-bridge": "running", "loylex-dreamdb-sync": "running", "loylex-dreamdb-search": "running",
                "loylex-agent-blue": "running", "loylex-agent-green": "exited",
            },
            "secrets": {"loylex-github-token": "operator-token", "loylex-telegram-token": "bot-token"},
        }
        self.save()
        self.environment = mock.patch.dict(os.environ, {
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}", "LOYLEX_FAKE_HOST_STATE": str(self.state_path),
        })
        self.environment.start()

    def save(self) -> None:
        self.state_path.write_text(json.dumps(self.state))

    def load(self) -> dict[str, Any]:
        self.state = json.loads(self.state_path.read_text())
        return self.state

    def calls(self, name: str) -> list[list[str]]:
        return [call[1:] for call in self.load()["calls"] if call[0] == name]

    def close(self) -> None:
        self.environment.stop()
        self.temporary.cleanup()


class HostFixture:
    def setUp(self) -> None:
        self.host = FakeHost()
        self.telegram = FakeTelegram()
        self.github = FakeGitHub()
        for patch in (
            mock.patch.object(loylex_approvals, "TELEGRAM_API", self.telegram.origin),
            mock.patch.object(loylex_github, "API", self.github.origin),
            mock.patch.object(loylex_github, "CODELOAD", self.github.origin),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(self.host.close)
        self.addCleanup(self.telegram.close)
        self.addCleanup(self.github.close)


def wait_until(condition: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 10
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("condition was not reached within 10 seconds")
        time.sleep(0.01)
