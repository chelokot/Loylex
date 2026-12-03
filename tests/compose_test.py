import os
import re
import subprocess
import sys
import unittest

from host_fakes import DECLARED_COMPOSE as DECLARED, SCRIPTS, FakeHost
import loylex_compose as compose
from loylex_commands import SupervisorError

SHA = "abcdef0" + "1" * 33


class ComposeTest(unittest.TestCase):
    def test_replaces_only_expected_compose_service_image(self) -> None:
        content = (
            "services:\n"
            "  bridge:\n"
            "    image: ghcr.io/chelokot/loylex-bridge@sha256:old\n"
            "  agent-blue:\n"
            "    image: ghcr.io/chelokot/loylex-agent:main\n"
            "  agent-green:\n"
            "    image: ghcr.io/chelokot/loylex-agent:main\n"
            "volumes:\n"
        )
        updated = compose.replace_compose_image_line(
            content, "agent-blue", "ghcr.io/chelokot/loylex-agent@sha256:new"
        )
        self.assertIn("agent-blue:\n    image: ghcr.io/chelokot/loylex-agent@sha256:new", updated)
        self.assertIn("agent-green:\n    image: ghcr.io/chelokot/loylex-agent:main", updated)

    def test_rejects_missing_or_ambiguous_compose_service_image(self) -> None:
        for content in (
            "services:\n  agent-blue:\n    restart: on-failure\n",
            "services:\n"
            "  agent-blue:\n"
            "    image: ghcr.io/chelokot/loylex-agent:main\n"
            "    image: ghcr.io/chelokot/loylex-agent:old\n",
            "services:\n  agent-blue:\n    image: example/image:main\n",
        ):
            with self.subTest(content=content), self.assertRaises(SupervisorError):
                compose.compose_image(content, "agent-blue")

    def test_carrying_deployed_images_keeps_declared_settings(self) -> None:
        deployed = DECLARED
        for service, repository in compose.SERVICE_REPOSITORIES.items():
            deployed = compose.replace_compose_image_line(deployed, service, f"{repository}@sha256:{service}")
        declared = DECLARED.replace("\nservices:\n", "\nservices:\n  # declared change\n", 1)
        deployed = compose.with_agent_generation(compose.with_agent_generation(deployed, "agent-blue", 7), "agent-green", 9)
        result = compose.carry_deployed_pins(deployed, declared)
        for service, repository in compose.SERVICE_REPOSITORIES.items():
            self.assertEqual(compose.compose_image(result, service), f"{repository}@sha256:{service}")
        self.assertEqual([compose.agent_generation(result, service) for service in compose.AGENT_SERVICES], [7, 9])
        pinned = ("    image:", compose.GENERATION)
        self.assertEqual(
            [line for line in result.splitlines() if not line.startswith(pinned)],
            [line for line in declared.splitlines() if not line.startswith(pinned)],
        )

    def test_the_next_agent_generation_is_above_every_slot_even_with_a_clock_behind(self) -> None:
        ahead = 10 ** 15
        content = compose.with_agent_generation(DECLARED, "agent-green", ahead)
        self.assertEqual(compose.next_agent_generation(content), ahead + 1)
        self.assertGreater(compose.next_agent_generation(DECLARED), 1_700_000_000_000)


class InstallerSecretsTest(unittest.TestCase):
    def test_installer_creates_every_secret_the_compose_file_mounts(self) -> None:
        installer = (SCRIPTS / "install-host.sh").read_text()
        external = set(re.findall(r"^  ([\w-]+):\n    external: true$", DECLARED.partition("\nsecrets:\n")[2], re.M))
        mounted = set(re.findall(r"^      - (?:source: )?(loylex-[\w-]+)$", DECLARED, re.M))
        from_operator_files = set(re.findall(r'^  "(loylex-[\w-]+)=', installer, re.M))
        generated = set(re.findall(r"podman secret create (loylex-[\w-]+) ", installer))
        self.assertEqual(mounted, external)
        self.assertEqual(external, from_operator_files | generated)


class PinCommandTest(unittest.TestCase):
    def setUp(self) -> None:
        self.host = FakeHost()
        self.addCleanup(self.host.close)

    def pin(self, content: str = DECLARED) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPTS / "loylex_compose.py"), SHA],
            input=content, capture_output=True, text=True, env=os.environ, check=False,
        )

    def test_a_placeholder_is_refused_before_any_image_is_pulled(self) -> None:
        placeholder = DECLARED.replace("name: loylex\n", f"name: loylex\nx-app-id: {compose.PLACEHOLDER}\n", 1)
        result = self.pin(placeholder)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertIn(f"Compose file still has {compose.PLACEHOLDER} on lines 2;", result.stderr)
        self.assertEqual(self.host.calls("podman"), [])

    def test_pins_every_service_to_the_digest_of_the_full_commit_sha_image(self) -> None:
        self.host.state["images"] = {
            "ghcr.io/chelokot/loylex-bridge:sha-abcdef0": "sha256:" + "c" * 64,
            "ghcr.io/chelokot/loylex-agent:sha-abcdef0": "sha256:" + "c" * 64,
            f"ghcr.io/chelokot/loylex-bridge:sha-{SHA}": "sha256:" + "b" * 64,
            f"ghcr.io/chelokot/loylex-agent:sha-{SHA}": "sha256:" + "a" * 64,
        }
        self.host.save()
        result = self.pin()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(compose.compose_image(result.stdout, "bridge"), "ghcr.io/chelokot/loylex-bridge@sha256:" + "b" * 64)
        generations = {compose.agent_generation(result.stdout, slot) for slot in compose.AGENT_SERVICES}
        self.assertEqual(len(generations), 1)
        self.assertGreater(generations.pop(), 1_700_000_000_000)
        for slot in ("agent-blue", "agent-green"):
            self.assertEqual(compose.compose_image(result.stdout, slot), "ghcr.io/chelokot/loylex-agent@sha256:" + "a" * 64)

    def test_a_short_sha_image_alone_is_not_the_commit_image(self) -> None:
        self.host.state["images"] = {f"ghcr.io/chelokot/loylex-{name}:sha-abcdef0": "sha256:" + "c" * 64 for name in ("bridge", "agent")}
        self.host.save()
        result = self.pin()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertIn("podman failed", result.stderr)
