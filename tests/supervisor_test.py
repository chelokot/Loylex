import json
import stat
import unittest
from typing import Any
from unittest import mock

from supervisor_fixtures import (
    AGENT, BASE, BRIDGE, DECLARED, DREAMDB, NEW, OLD, PM3_AGENT_ROLL, SCRIPTS, SUPERVISOR, SUPERVISOR_RESTART, TUNED,
    SupervisorTestCase, digest,
)
import loylex_compose as compose
import loylex_deploy as deploy
import loylex_github as github
from loylex_approvals import Approvals
from loylex_commands import SupervisorError, run_command
from loylex_http import request
from loylex_supervisor_http import BridgeServer


class DeployTest(SupervisorTestCase):
    def test_a_deploy_without_the_deploy_token_is_refused_before_anything_runs(self) -> None:
        for authorization in ("", "Bearer wrong", "Bearer deploy-secret-and-more"):
            with self.subTest(authorization=authorization):
                self.assertEqual(self.deploy(NEW, authorization), (401, {"error": "unauthorized"}))
        self.assertEqual(self.github.requests, [])
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "blue", "deployedSha": OLD})

    def test_only_the_head_of_main_is_deployed(self) -> None:
        status, body = self.deploy("3" * 40)
        self.assertEqual(status, 409)
        self.assertIn(f"is not the head of main ({NEW})", body["error"])
        self.assertEqual(self.deploy("main")[0], 400)
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "blue", "deployedSha": OLD})
        self.assertEqual(self.host.calls("pm3"), [])

    def test_redeploying_the_deployed_sha_is_a_noop(self) -> None:
        self.assertEqual(self.deploy(OLD), (200, {"sha": OLD, "components": []}))
        self.assertEqual(self.github.requests, [])
        self.assertEqual(self.host.calls("pm3"), [])

    def test_changed_paths_select_the_components(self) -> None:
        for paths, expected in (
            ({"README.md", "docs/v2.md"}, []),
            ({"src/shared/protocol.ts"}, ["bridge", "agent"]),
            ({"bun.lock"}, ["agent"]),
            ({"containers/bridge.Containerfile"}, ["bridge"]),
            ({"containers/agent-entrypoint.sh", "skills/telegram/SKILL.md"}, ["agent"]),
            ({"deploy/systemd/loylex-backup.timer"}, ["host"]),
            (None, ["bridge", "agent", "host"]),
        ):
            with self.subTest(paths=paths):
                self.assertEqual(deploy.components(paths), expected)
        self.commit(NEW, {**{path: content for path, content in BASE.items() if path != "README.md"},
                          "src/agent/main.ts": "agent v2", "AGENTS.md": "agents"})
        self.assertEqual(deploy.changed_paths(OLD, NEW, github.public), {"README.md", "src/agent/main.ts", "AGENTS.md"})
        self.github.trees[NEW]["truncated"] = True
        self.assertIsNone(deploy.changed_paths(OLD, NEW, github.public))

    def test_image_deploy_pins_digests_and_switches_the_agent_slot(self) -> None:
        self.commit(NEW, {**BASE, "src/shared/protocol.ts": "protocol"})
        self.publish_images()
        (self.home / ".local/bin/loylex_retired.py").write_text("stale")
        self.assertEqual(self.deploy(NEW), (200, {"sha": NEW, "components": ["bridge", "agent"]}))
        self.assertEqual(self.image("bridge"), f"{BRIDGE}@{digest('b')}")
        self.assertEqual(self.image("agent-green"), f"{AGENT}@{digest('c')}")
        self.assertEqual(self.image("agent-blue"), f"{AGENT}@{digest('a')}")
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "green", "deployedSha": NEW})
        self.assertEqual(self.host.calls("pm3"), [["restart", "loylex-bridge", "--no-build"], *PM3_AGENT_ROLL])
        self.assertGreater(self.generation("agent-green"), 1_700_000_000_000)
        self.assertEqual(self.host.load()["containers"]["loylex-agent-blue"], "exited")
        self.assertEqual((self.home / ".local/bin/loylex_retired.py").read_text(), "stale")
        self.assertEqual(self.host.calls("systemctl") + self.host.calls("systemd-run"), [])
        self.assertEqual(self.host.calls("podman")[-1], ["image", "prune", "--all", "--force", "--filter", "until=72h"])
        restarted = SUPERVISOR.Supervisor()
        self.assertEqual(restarted.deploy(NEW), {"sha": NEW, "components": []})
        self.assertEqual(restarted.status()["activeSlot"], "green")

    def test_a_failed_image_cleanup_leaves_the_deploy_successful(self) -> None:
        self.commit(NEW, {**BASE, "src/agent/main.ts": "agent v2"})
        self.publish_images()
        self.host.state["failing"] = [["podman", "image", "prune", "--all", "--force", "--filter", "until=72h"]]
        self.host.save()
        self.assertEqual(self.deploy(NEW), (200, {"sha": NEW, "components": ["agent"]}))
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "green", "deployedSha": NEW})

    def test_every_roll_and_rollback_bakes_a_strictly_higher_agent_generation(self) -> None:
        self.commit(NEW, {**BASE, "src/agent/main.ts": "agent v2"})
        self.publish_images()
        ahead = 10 ** 15
        self.compose_path.write_text(compose.with_agent_generation(self.compose_path.read_text(), "agent-blue", ahead))
        self.assertEqual(self.deploy(NEW)[0], 200)
        self.assertEqual(self.generation("agent-green"), ahead + 1)
        self.assertEqual(self.supervisor.rollback_agent(), {"ok": True, "slot": "blue"})
        self.assertEqual(self.generation("agent-blue"), ahead + 2)
        self.assertEqual(self.host.calls("pm3")[-4][:2], ["start", "loylex-worker-blue"])

    def test_failed_bridge_health_restores_the_previous_bridge(self) -> None:
        self.commit(NEW, {**BASE, "src/bridge/server.ts": "bridge v2"})
        self.publish_images()
        self.host.state["unhealthy"] = ["loylex-bridge"]
        self.host.save()
        deployed = self.compose_path.read_text()
        status, body = self.deploy(NEW)
        self.assertEqual(status, 500)
        self.assertIn("bridge failed health verification", body["error"])
        self.assertEqual(self.compose_path.read_text(), deployed)
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "blue", "deployedSha": OLD})
        self.assertNotIn("prune", [call[1] for call in self.host.calls("podman") if len(call) > 1])
        self.assertEqual(self.host.calls("pm3"), [["restart", "loylex-bridge", "--no-build"]] * 2)

    def test_failed_agent_health_releases_the_slot_and_restores_the_bridge(self) -> None:
        self.commit(NEW, {**BASE, "src/shared/protocol.ts": "protocol"})
        self.publish_images()
        self.host.state["unhealthy"] = ["loylex-agent-green"]
        self.host.save()
        deployed = self.compose_path.read_text()
        status, body = self.deploy(NEW)
        self.assertEqual(status, 500)
        self.assertIn("green failed health verification", body["error"])
        self.assertEqual(self.compose_path.read_text(), deployed)
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "blue", "deployedSha": OLD})
        self.assertEqual(self.host.calls("pm3"), [
            ["restart", "loylex-bridge", "--no-build"],
            ["start", "loylex-worker-green", "--", "--force-recreate"],
            ["stop", "loylex-worker-green"],
            ["disable", "loylex-worker-green"],
            ["restart", "loylex-bridge", "--no-build"],
        ])
        self.assertEqual(self.host.load()["containers"]["loylex-agent-green"], "exited")

    def test_missing_image_fails_before_anything_restarts(self) -> None:
        self.commit(NEW, {**BASE, "src/agent/main.ts": "agent v2"})
        status, body = self.deploy(NEW)
        self.assertEqual(status, 500)
        self.assertIn("podman failed", body["error"])
        self.assertEqual(self.host.calls("pm3"), [])
        self.assertEqual(self.saved_state()["deployedSha"], OLD)

    def test_host_files_are_installed_and_what_changed_restarts(self) -> None:
        deployed = self.compose_path.read_text()
        (self.home / ".local/bin/loylex_retired.py").write_text("stale")
        self.commit(NEW, {**BASE, "deploy/scripts/loylex_deploy.py": "deploy v2", "deploy/systemd/loylex-backup.timer": "timer v2"})
        self.assertEqual(self.deploy(NEW), (200, {"sha": NEW, "components": ["host"]}))
        module = self.home / ".local/bin/loylex_deploy.py"
        self.assertEqual((module.read_text(), stat.S_IMODE(module.stat().st_mode)), ("deploy v2", 0o755))
        self.assertFalse((self.home / ".local/bin/loylex_retired.py").exists())
        self.assertEqual((self.home / ".config/systemd/user/loylex-backup.timer").read_text(), "timer v2")
        self.assertEqual(self.compose_path.read_text(), deployed)
        self.assertEqual(self.host.calls("pm3"), [])
        self.assertEqual(self.host.calls("systemctl"), [["--user", "daemon-reload"], ["--user", "restart", "loylex-backup.timer"]])
        self.assertEqual(self.host.calls("systemd-run"), [SUPERVISOR_RESTART])
        self.assertEqual(self.saved_state()["deployedSha"], NEW)

    def make_failing(self, *commands: list[str]) -> None:
        self.host.load()
        self.host.state.update(failing=list(commands), calls=[])
        self.host.save()

    def test_a_failed_drain_keeps_the_new_slot_restarts_the_supervisor_and_a_retry_finishes(self) -> None:
        self.commit(NEW, {**BASE, "src/agent/main.ts": "agent v2", "deploy/scripts/loylex_deploy.py": "deploy v2"})
        self.publish_images()
        self.make_failing(["pm3", "stop", "loylex-worker-blue"])
        self.assertEqual(self.deploy(NEW)[0], 500)
        self.assertEqual(self.image("agent-green"), f"{AGENT}@{digest('c')}")
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "green", "deployedSha": OLD})
        self.assertEqual(self.host.calls("systemd-run"), [SUPERVISOR_RESTART])
        self.make_failing()
        self.host.state["containers"]["loylex-agent-blue"] = "exited"
        self.host.save()
        self.assertEqual(self.deploy(NEW), (200, {"sha": NEW, "components": ["agent", "host"]}))
        self.assertEqual(self.host.calls("systemd-run"), [SUPERVISOR_RESTART])
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "blue", "deployedSha": NEW})

    def test_a_retry_after_a_failed_post_step_repeats_the_post_steps(self) -> None:
        self.commit(NEW, {**BASE, "deploy/scripts/loylex_deploy.py": "deploy v2", "deploy/systemd/loylex-backup.timer": "timer v2"})
        self.make_failing(["systemctl", "--user", "daemon-reload"])
        self.assertEqual(self.deploy(NEW)[0], 500)
        self.assertEqual(self.saved_state()["deployedSha"], OLD)
        self.make_failing()
        self.assertEqual(self.deploy(NEW), (200, {"sha": NEW, "components": ["host"]}))
        self.assertEqual(self.host.calls("systemctl"), [["--user", "daemon-reload"], ["--user", "restart", "loylex-backup.timer"]])
        self.assertEqual(self.host.calls("systemd-run"), [SUPERVISOR_RESTART])
        self.assertEqual(self.saved_state()["deployedSha"], NEW)

    def test_compose_change_with_the_same_dreamdb_pins_rolls_the_bridge_and_agent_only(self) -> None:
        self.commit(NEW, {**BASE, "deploy/compose/compose.yaml": TUNED})
        self.assertEqual(self.deploy(NEW), (200, {"sha": NEW, "components": ["host"]}))
        self.assertIn("  # tuned\n", self.compose_path.read_text())
        self.assertEqual(self.image("agent-green"), f"{AGENT}@{digest('a')}")
        self.assertEqual(self.image("bridge"), f"{BRIDGE}@{digest('0')}")
        self.assertEqual(self.host.calls("pm3"), [["restart", "loylex-bridge", "--no-build"], *PM3_AGENT_ROLL])
        self.assertFalse(any(call[0] == "pull" for call in self.host.calls("podman")))
        self.assertEqual(self.host.calls("systemctl") + self.host.calls("systemd-run"), [])
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "green", "deployedSha": NEW})


    def test_a_compose_file_with_a_placeholder_is_refused_before_anything_changes(self) -> None:
        placeholder = DECLARED.replace("\nservices:\n", f"\nservices:\n  # {compose.PLACEHOLDER}\n", 1)
        self.commit(NEW, {**BASE, "deploy/compose/compose.yaml": placeholder,
                          "deploy/scripts/loylex-supervisor": "new supervisor"})
        deployed = self.compose_path.read_text()
        status, body = self.deploy(NEW)
        self.assertEqual(status, 500)
        self.assertIn(f"Compose file still has {compose.PLACEHOLDER}", body["error"])
        self.assertEqual(self.compose_path.read_text(), deployed)
        self.assertEqual((self.home / ".local/bin/loylex-supervisor").read_text(), "supervisor")
        self.assertEqual(self.host.calls("pm3") + self.host.calls("systemctl"), [])
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "blue", "deployedSha": OLD})

    def commit_dreamdb_pin(self) -> None:
        repinned = DECLARED
        for service in compose.PROTECTED_REPOSITORIES:
            repinned = compose.replace_compose_image_line(repinned, service, f"{DREAMDB}@{digest('d')}")
        self.commit(NEW, {**BASE, "deploy/compose/compose.yaml": repinned})

    def test_a_new_dreamdb_pin_restarts_dreamdb_healthy_before_the_bridge(self) -> None:
        self.commit_dreamdb_pin()
        self.assertEqual(self.deploy(NEW), (200, {"sha": NEW, "components": ["host"]}))
        self.assertEqual([self.image("dreamdb-sync"), self.image("dreamdb-search")], [f"{DREAMDB}@{digest('d')}"] * 2)
        self.assertEqual(self.image("bridge"), f"{BRIDGE}@{digest('0')}")
        self.assertEqual(self.host.calls("pm3"), [
            ["restart", "loylex-dreamdb", "--no-build"], ["restart", "loylex-bridge", "--no-build"], *PM3_AGENT_ROLL,
        ])
        self.assertEqual([call[2] for call in self.host.calls("podman") if call[0] == "healthcheck"][:3],
                         ["loylex-dreamdb-sync", "loylex-dreamdb-search", "loylex-bridge"])
        self.assertFalse(any(call[0] == "pull" for call in self.host.calls("podman")))
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "green", "deployedSha": NEW})

    def test_unhealthy_dreamdb_restores_its_previous_pins_without_touching_the_bridge(self) -> None:
        self.commit_dreamdb_pin()
        self.host.state["unhealthy"] = ["loylex-dreamdb-search"]
        self.host.save()
        deployed = self.compose_path.read_text()
        status, body = self.deploy(NEW)
        self.assertEqual(status, 500)
        self.assertIn("dreamdb-search failed health verification", body["error"])
        self.assertEqual(self.compose_path.read_text(), deployed)
        self.assertEqual(self.host.calls("pm3"), [["restart", "loylex-dreamdb", "--no-build"]] * 2)
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "blue", "deployedSha": OLD})

    def test_unhealthy_bridge_after_a_dreamdb_pin_restores_dreamdb_then_the_bridge(self) -> None:
        self.commit_dreamdb_pin()
        self.host.state["unhealthy"] = ["loylex-bridge"]
        self.host.save()
        deployed = self.compose_path.read_text()
        status, body = self.deploy(NEW)
        self.assertEqual(status, 500)
        self.assertIn("bridge failed health verification", body["error"])
        self.assertEqual(self.compose_path.read_text(), deployed)
        self.assertEqual(self.host.calls("pm3"), [
            ["restart", "loylex-dreamdb", "--no-build"], ["restart", "loylex-bridge", "--no-build"],
        ] * 2)
        self.assertEqual(self.saved_state(), {"activeAgentSlot": "blue", "deployedSha": OLD})


class BridgeRoutesTest(SupervisorTestCase):
    def test_status_and_agent_rollback_require_the_bridge_token(self) -> None:
        approvals = Approvals(self.home / "approvals")
        self.addCleanup(approvals.database.close)
        origin = self.serve(BridgeServer(("127.0.0.1", 0), self.supervisor, approvals, "bridge-secret"))
        authorized = {"authorization": "Bearer bridge-secret"}

        def call(method: str, path: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
            status, body = request(origin, path, method, b"" if method == "POST" else None, headers, 1024 * 1024)
            return status, json.loads(body)

        self.assertEqual(call("GET", "/v1/bridge/status", {"authorization": "Bearer wrong"})[0], 401)
        self.assertEqual(call("POST", "/v1/bridge/rollback-agent", {})[0], 401)
        self.assertEqual(call("GET", "/v1/bridge/status", authorized), (200, {
            "deployedSha": OLD, "activeSlot": "blue",
            "components": {"bridge": "active", "agent-blue": "active", "agent-green": "inactive"},
        }))
        self.assertEqual(call("POST", "/v1/bridge/rollback-agent", authorized), (200, {"ok": True, "slot": "green"}))
        self.assertEqual(self.host.calls("pm3"), PM3_AGENT_ROLL)
        status = call("GET", "/v1/bridge/status", authorized)[1]
        self.assertEqual((status["activeSlot"], status["components"]["agent-blue"]), ("green", "inactive"))
        self.assertEqual(SUPERVISOR.Supervisor().status()["activeSlot"], "green")


class CommandTest(unittest.TestCase):
    def test_timeouts_and_missing_binaries_are_supervisor_errors(self) -> None:
        with self.assertRaisesRegex(SupervisorError, "sleep timed out after 1 seconds"):
            run_command(["sleep", "5"], timeout=1)
        with self.assertRaisesRegex(SupervisorError, "cannot start"):
            run_command(["/nonexistent/loylex"])

    def test_pm3_retries_a_transient_database_lock(self) -> None:
        supervisor = object.__new__(SUPERVISOR.Supervisor)
        outcomes = [SupervisorError("pm3 failed: database is locked")] * 2 + ["ok"]
        with (
            mock.patch.object(SUPERVISOR, "run_command", side_effect=outcomes) as command,
            mock.patch.object(SUPERVISOR.time, "sleep") as sleep,
        ):
            self.assertEqual(supervisor._run_pm3(["enable", "loylex-worker-blue"]), "ok")
        self.assertEqual((command.call_count, sleep.call_count), (3, 2))

    def test_supervisor_restart_leaves_container_monitors_running(self) -> None:
        unit = (SCRIPTS.parent / "systemd/loylex-supervisor.service").read_text()
        self.assertIn("KillMode=process", unit.splitlines())
