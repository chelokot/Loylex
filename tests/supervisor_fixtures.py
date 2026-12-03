import importlib.util
import json
import threading
import unittest
from importlib.machinery import SourceFileLoader
from typing import Any
from unittest import mock

from host_fakes import DECLARED_COMPOSE as DECLARED, SCRIPTS, HostFixture, tarball, tree
import loylex_compose as compose
import loylex_deploy as deploy
from loylex_http import request
from loylex_supervisor_http import DeployHandler, SupervisorServer

LOADER = SourceFileLoader("loylex_supervisor", str(SCRIPTS / "loylex-supervisor"))
SUPERVISOR = importlib.util.module_from_spec(importlib.util.spec_from_loader(LOADER.name, LOADER))
LOADER.exec_module(SUPERVISOR)

OLD = "1" * 40
NEW = "2" * 40
BRIDGE = "ghcr.io/chelokot/loylex-bridge"
AGENT = "ghcr.io/chelokot/loylex-agent"
DREAMDB = "ghcr.io/chelokot/dreamdb"
TUNED = DECLARED.replace("\nservices:\n", "\nservices:\n  # tuned\n", 1)
BASE = {
    "README.md": "readme",
    "src/agent/main.ts": "agent",
    "src/bridge/server.ts": "bridge",
    "deploy/compose/compose.yaml": DECLARED,
    "deploy/scripts/loylex-supervisor": "supervisor",
    "deploy/scripts/loylex_deploy.py": "deploy",
    "deploy/systemd/loylex-backup.timer": "timer",
}
SUPERVISOR_RESTART = ["--user", "--on-active=10s", "systemctl", "--user", "restart", "loylex-supervisor.service"]
PM3_AGENT_ROLL = [
    ["start", "loylex-worker-green", "--", "--force-recreate"],
    ["enable", "loylex-worker-green"],
    ["disable", "loylex-worker-blue"],
    ["stop", "loylex-worker-blue"],
]


def digest(character: str) -> str:
    return "sha256:" + character * 64


class SupervisorTestCase(HostFixture, unittest.TestCase):
    def setUp(self) -> None:
        super().setUp()
        self.home = self.host.home
        self.state_path = self.home / ".local/state/loylex-supervisor/state.json"
        self.compose_path = self.home / deploy.COMPOSE
        for name, value in {
            "HOME": self.home, "STATE_PATH": self.state_path, "STACK_DIRECTORY": self.home / "stack",
            "COMPOSE_FILE": self.compose_path, "HEALTH_TIMEOUT_SECONDS": 1, "IMAGE_WAIT_SECONDS": 0,
        }.items():
            patch = mock.patch.object(SUPERVISOR, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.commit(OLD, BASE)
        for name, content in deploy.host_files(OLD).items():
            deploy.write(self.home / name, *content)
        deployed = DECLARED
        for service, image in (("bridge", f"{BRIDGE}@{digest('0')}"), ("agent-blue", f"{AGENT}@{digest('a')}"),
                               ("agent-green", f"{AGENT}@{digest('9')}")):
            deployed = compose.replace_compose_image_line(deployed, service, image)
        self.compose_path.write_text(deployed)
        self.state_path.parent.mkdir(parents=True)
        self.state_path.write_text(json.dumps({"activeAgentSlot": "blue", "deployedSha": OLD}))
        self.github.head = NEW
        self.github.requests.clear()
        self.supervisor = SUPERVISOR.Supervisor()
        self.deployer = self.serve(SupervisorServer(("127.0.0.1", 0), DeployHandler, self.supervisor, "deploy-secret"))

    def serve(self, server: SupervisorServer) -> str:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}"

    def commit(self, sha: str, files: dict[str, str]) -> None:
        self.github.trees[sha] = tree(files)
        self.github.tarballs[sha] = tarball(sha, files)

    def publish_images(self) -> None:
        self.host.state["images"] = {f"{BRIDGE}:sha-{NEW}": digest("b"), f"{AGENT}:sha-{NEW}": digest("c")}
        self.host.save()

    def deploy(self, sha: str, authorization: str = "Bearer deploy-secret") -> tuple[int, dict[str, Any]]:
        status, body = request(self.deployer, "/v1/deploy", "POST", json.dumps({"sha": sha}).encode(),
                               {"content-type": "application/json", "authorization": authorization}, 1024 * 1024)
        return status, json.loads(body)

    def saved_state(self) -> dict[str, str]:
        return json.loads(self.state_path.read_text())

    def image(self, service: str) -> str:
        return compose.compose_image(self.compose_path.read_text(), service)

    def generation(self, service: str) -> int:
        return compose.agent_generation(self.compose_path.read_text(), service)
