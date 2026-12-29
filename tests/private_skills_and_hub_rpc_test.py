import importlib.machinery
import importlib.util
import io
import json
import sys
import tarfile
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy/scripts"))

import loylex_telegram_account as account
from loylex_approval_host import ApprovalError

SYNC_SCRIPT = Path(__file__).resolve().parents[1] / "deploy/scripts/loylex-sync-private-skills"
_loader = importlib.machinery.SourceFileLoader("loylex_sync_private_skills", str(SYNC_SCRIPT))
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
assert _spec is not None
sync_mod = importlib.util.module_from_spec(_spec)
_loader.exec_module(sync_mod)


def make_tarball(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name=f"chelokot-agents-private-abc123/{name}")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class PrivateSkillsSyncTest(unittest.TestCase):
    def test_syncs_only_personal_skills_and_loylex_private_md(self) -> None:
        tarball = make_tarball({
            "LOYLEX_PRIVATE.md": b"# Personal\n",
            "AGENTS.md": b"# Oriane secret stuff\n",
            "ENVIRONMENT.md": b"# Passwords\n",
            "oriane/architecture.md": b"# Oriane\n",
            "skills/personal-machines-network/SKILL.md": b"---\nname: personal-machines-network\n---\n",
            "skills/personal-hub-dashboard/SKILL.md": b"---\nname: personal-hub-dashboard\n---\n",
            "skills/oriane-backend/SKILL.md": b"---\nname: oriane-backend\n---\n",
        })
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "sync"
            count = sync_mod.sync_from_tarball(tarball, target)
            self.assertEqual(count, 3)
            self.assertTrue((target / "LOYLEX_PRIVATE.md").is_file())
            self.assertTrue((target / "skills/personal-machines-network/SKILL.md").is_file())
            self.assertTrue((target / "skills/personal-hub-dashboard/SKILL.md").is_file())
            self.assertFalse((target / "AGENTS.md").exists())
            self.assertFalse((target / "ENVIRONMENT.md").exists())
            self.assertFalse((target / "oriane").exists())
            self.assertFalse((target / "skills/oriane-backend").exists())


class TelegramHubRpcTest(unittest.TestCase):
    def test_routes_check_and_call_through_personal_hub_when_configured(self) -> None:
        received: list[tuple[str, dict]] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                auth = self.headers.get("Authorization", "")
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                received.append((auth, body))
                if auth != "Bearer test-token":
                    self.send_response(401)
                    self.end_headers()
                    self.wfile.write(json.dumps({"error": "Unauthorized"}).encode())
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                if body["action"] == "check":
                    self.wfile.write(json.dumps({"result": None}).encode())
                else:
                    self.wfile.write(json.dumps({"result": {"results": [{"ok": True}], "stopped": None}}).encode())

            def log_message(self, format: str, *args: object) -> None:
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "personal-hub-tg.json"
                cfg_path.write_text(json.dumps({
                    "url": f"http://127.0.0.1:{server.server_port}/api/tg/rpc",
                    "token": "test-token",
                }))
                with mock.patch.object(account, "HUB_CONFIG_PATH", cfg_path):
                    res_check = account.exchange({"action": "check", "calls": []}, account.unasked)
                    self.assertIsNone(res_check)
                    ok, out = account.run_calls({"calls": [{"method": "users.getUsers", "params": {}, "delay": 0, "expect": None}]})
                    self.assertTrue(ok)
                    self.assertEqual(out, '[{"ok": true}]')
            self.assertEqual(len(received), 2)
            self.assertEqual(received[0][0], "Bearer test-token")
        finally:
            server.shutdown()
            server.server_close()

    def test_hub_error_raises_approval_error(self) -> None:
        class ErrHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.send_response(400)
                self.end_headers()
                self.wfile.write(json.dumps({"error": "Bad method"}).encode())

            def log_message(self, format: str, *args: object) -> None:
                pass

        server = HTTPServer(("127.0.0.1", 0), ErrHandler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "personal-hub-tg.json"
                cfg_path.write_text(json.dumps({
                    "url": f"http://127.0.0.1:{server.server_port}/api/tg/rpc",
                    "token": "test-token",
                }))
                with mock.patch.object(account, "HUB_CONFIG_PATH", cfg_path):
                    with self.assertRaisesRegex(ApprovalError, "Bad method"):
                        account.exchange({"action": "check", "calls": []}, account.unasked)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
