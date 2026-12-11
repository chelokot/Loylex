import json
import subprocess
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from approval_fixtures import ApprovalTestCase
from host_fakes import FakeServer
import loylex_approval_host as host
import loylex_machines as machines
from loylex_approval_host import ApprovalError


VERIFY_SCRIPT = r'''
const input = JSON.parse(await Bun.stdin.text());
const point = Buffer.from(input.publicKey, 'base64url');
const key = await crypto.subtle.importKey('raw', point, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['verify']);
const valid = await crypto.subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, key, Buffer.from(input.signature, 'base64url'), new TextEncoder().encode(input.message));
console.log(JSON.stringify(valid));
'''


def bun(script: str, payload: dict[str, Any]) -> Any:
    return json.loads(subprocess.run(["bun", "-e", script], input=json.dumps(payload).encode(), capture_output=True, check=True).stdout)


def verified(public_key: str, path: str, body: bytes, signature: str) -> bool:
    return bun(VERIFY_SCRIPT, {"publicKey": public_key, "message": f"{path}\n{body.decode()}", "signature": signature})


class MachineTestCase(ApprovalTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.answers: dict[str, tuple[int, Any]] = {
            "/run": (200, {"exitCode": 3, "output": "out\nerr\n"}),
            "/status": (200, {"cpu": {"threads": 32}}),
        }
        self.machine = FakeServer(lambda _, path, __, ___: self.answers[path])
        self.addCleanup(self.machine.close)
        for patch in (
            mock.patch.object(Path, "home", return_value=self.host.home),
            mock.patch.object(machines, "t3_crypto", side_effect=lambda payload: bun(host.T3_CRYPTO_SCRIPT, payload)),
            mock.patch.object(machines, "t3_tailnet_peers", return_value={"fedora-pc-odesa.tail1234.ts.net": "127.0.0.1"}),
            mock.patch.object(machines, "PORT", self.machine.server.server_port),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def operation(self, command: str = "nvidia-smi; exit 3", machine: str = "fedora-pc-odesa") -> dict[str, Any]:
        return {"kind": "machine", "machine": machine, "command": command, "cwd": "/var/home/chelokot", "timeoutSeconds": 30}

    def signed_requests(self) -> list[tuple[str, dict[str, Any]]]:
        public_key = self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None, "operation": {"kind": "machine-key"}})["publicKey"]
        requests = []
        for method, path, body, headers in self.machine.requests:
            self.assertEqual(method, "POST")
            self.assertTrue(verified(public_key, path, body, headers["loylex-signature"]))
            requests.append((path, json.loads(body)))
        return requests


class MachineTest(MachineTestCase):
    def test_notice_shows_the_exact_command_and_approval_sends_it_signed_to_that_machine(self) -> None:
        command = "printf '```\\n' && rocm-smi"
        identifier = self.submit(self.operation(command))
        markdown = self.telegram.sent("sendRichMessage")[-1]["rich_message"]["markdown"]
        self.assertIn("**Run on fedora-pc-odesa**", markdown)
        self.assertIn("Working directory: /var/home/chelokot · timeout 30 s", markdown)
        self.assertIn(f"````bash\n{command}\n````", markdown)
        self.assertEqual(self.machine.requests, [])

        self.callback(identifier)
        status = self.wait_execution(identifier)

        self.assertEqual(status, {"id": identifier, "state": "failed", "result": {"exitCode": 3, "output": "out\nerr\n"}})
        [(path, order)] = self.signed_requests()
        self.assertEqual(path, "/run")
        self.assertEqual({key: order[key] for key in ("command", "cwd", "timeoutSeconds")},
                         {"command": command, "cwd": "/var/home/chelokot", "timeoutSeconds": 30})
        self.assertEqual(order["stamp"]["address"], "127.0.0.1")
        self.assertRegex(order["stamp"]["nonce"], r"\A[0-9a-f]{32}\Z")

    def test_rejected_and_unknown_machines_never_reach_a_computer(self) -> None:
        identifier = self.submit(self.operation())
        self.callback(identifier, action="cancel")
        self.assertEqual(self.approvals.status(identifier)["state"], "rejected")
        with self.assertRaisesRegex(ApprovalError, "fedora-laptop is not a computer on this host's tailnet"):
            self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None, "operation": self.operation(machine="fedora-laptop")})
        with self.assertRaisesRegex(ApprovalError, "machine must be the tailnet name"):
            self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None, "operation": self.operation(machine="../odesa")})
        self.assertEqual(self.machine.requests, [])

    def test_a_refusal_by_the_machine_fails_the_request_with_its_reason(self) -> None:
        self.answers["/run"] = (401, {"error": "unauthorized"})
        identifier = self.submit(self.operation())
        self.callback(identifier)
        status = self.wait_execution(identifier)
        self.assertEqual((status["state"], status["result"]["output"]), ("failed", "fedora-pc-odesa refused (HTTP 401): unauthorized"))

    def test_status_is_read_without_approval_and_signed_with_the_same_key(self) -> None:
        status = self.approvals.submit({"chatId": -100, "replyId": 10, "threadId": None,
                                        "operation": {"kind": "machine-status", "machine": "fedora-pc-odesa"}})
        self.assertEqual(status, {"machine": "fedora-pc-odesa", "status": {"cpu": {"threads": 32}}})
        self.assertEqual(self.telegram.sent("sendRichMessage"), [])
        [(path, order)] = self.signed_requests()
        self.assertEqual((path, set(order), order["stamp"]["address"]), ("/status", {"stamp"}, "127.0.0.1"))


if __name__ == "__main__":
    unittest.main()
