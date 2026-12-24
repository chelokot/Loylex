import io
import os
import subprocess
import tarfile
import tempfile
import time
import unittest
from pathlib import Path


SCRIPT_PATH = Path(__file__).parents[1] / "deploy/scripts/loylex-backup"
SIZED_PODMAN = """case "$3" in
  loylex-gateway-data) printf '%0100d' 0 ;;
  loylex-bridge-data) printf '%020d' 0 ;;
  loylex-dreamdb) printf '%0300d' 0 ;;
  loylex-agent-home|loylex-workspace) cat "$HOME/fixtures/$3.tar" ;;
  loylex-memory) printf '%04d' 0 ;;
esac"""
TARRED_PODMAN = 'case "$3" in loylex-agent-home|loylex-workspace) cat "$HOME/fixtures/$3.tar" ;; *) printf archive ;; esac'


def make_tar(names: list[str], size: int = 3, hard_links: tuple[tuple[str, str], ...] = ()) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for name in names:
            info = tarfile.TarInfo(name)
            info.size = size
            archive.addfile(info, io.BytesIO(bytes(size)))
        for name, target in hard_links:
            info = tarfile.TarInfo(name)
            info.type = tarfile.LNKTYPE
            info.linkname = target
            archive.addfile(info)
    return buffer.getvalue()


class BackupTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.home = self.root / "home"
        self.bin = self.root / "bin"
        self.bin.mkdir()

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def write_executable(self, name: str, content: str) -> None:
        path = self.bin / name
        path.write_text(content)
        path.chmod(0o755)

    def run_backup(self) -> subprocess.CompletedProcess[str]:
        environment = os.environ | {
            "HOME": str(self.home),
            "PATH": f"{self.bin}:/usr/bin:/bin",
        }
        return subprocess.run(
            ["/usr/bin/bash", str(SCRIPT_PATH)],
            env=environment,
            text=True,
            capture_output=True,
            check=False,
        )

    def write_fixtures(self, home_names: list[str], workspace_names: list[str]) -> None:
        fixtures = self.home / "fixtures"
        fixtures.mkdir(parents=True, exist_ok=True)
        (fixtures / "loylex-agent-home.tar").write_bytes(make_tar(home_names))
        (fixtures / "loylex-workspace.tar").write_bytes(make_tar(workspace_names))

    def prepare_commands(self, podman_body: str) -> None:
        if not (self.home / "fixtures").exists():
            self.write_fixtures(["./keep"], ["./keep"])
        self.write_executable(
            "date",
            "#!/usr/bin/env bash\nprintf '20260921T070000Z\\n'\n",
        )
        self.write_executable("podman", f"#!/usr/bin/env bash\n{podman_body}\n")
        self.write_executable(
            "zstd",
            "#!/usr/bin/env bash\nwhile [[ $# -gt 0 ]]; do\n  if [[ $1 == -o ]]; then\n    output=$2\n    shift 2\n  else\n    shift\n  fi\ndone\ncat > \"$output\"\n",
        )

    def test_prunes_expired_backups_before_exporting(self) -> None:
        expired = self.home / "backups/loylex/expired"
        expired.mkdir(parents=True)
        old_time = time.time() - 16 * 24 * 60 * 60
        os.utime(expired, (old_time, old_time))
        self.prepare_commands(
            'test ! -d "$HOME/backups/loylex/expired"\n' + TARRED_PODMAN,
        )

        result = self.run_backup()

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(expired.exists())
        destination = self.home / "backups/loylex/20260921T070000Z"
        self.assertEqual(len(list(destination.glob("*.tar.zst"))), 6)

    def test_removes_incomplete_backup_after_export_failure(self) -> None:
        self.prepare_commands("exit 1")

        result = self.run_backup()

        self.assertNotEqual(result.returncode, 0)
        destination = self.home / "backups/loylex/20260921T070000Z"
        self.assertFalse(destination.exists())
        self.assertFalse((self.home / "backups/loylex-manifests/20260921T070000Z.tsv").exists())

    def test_writes_size_manifest_without_archive_contents(self) -> None:
        self.prepare_commands(SIZED_PODMAN)

        result = self.run_backup()

        self.assertEqual(result.returncode, 0, result.stderr)
        manifests = self.home / "backups/loylex-manifests"
        manifest = manifests / "20260921T070000Z.tsv"
        self.assertEqual(
            manifest.read_text().splitlines(),
            [
                "volume\tbytes",
                "loylex-gateway-data\t100",
                "loylex-bridge-data\t20",
                "loylex-dreamdb\t300",
                "loylex-agent-home\t10240",
                "loylex-memory\t4",
                "loylex-workspace\t10240",
                "total\t20904",
            ],
        )
        self.assertEqual(manifest.stat().st_mode & 0o777, 0o644)
        self.assertEqual(manifests.stat().st_mode & 0o777, 0o755)

    def test_prunes_backups_older_than_three_days(self) -> None:
        old = self.home / "backups/loylex/old"
        recent = self.home / "backups/loylex/recent"
        old.mkdir(parents=True)
        recent.mkdir(parents=True)
        for directory, days in ((old, 4), (recent, 1)):
            stamp = time.time() - days * 24 * 60 * 60
            os.utime(directory, (stamp, stamp))
        self.prepare_commands(TARRED_PODMAN)

        result = self.run_backup()

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(old.exists())
        self.assertTrue(recent.exists())

    def test_drops_regenerable_bulk_from_large_volumes_only(self) -> None:
        self.write_fixtures(
            ["./.cache/a", "./.rustup/b", "./lts/proj/.lake/c", "./v/lib/python3/site-packages/d", "./.codex/auth.json", "./work/x"],
            ["./tmp/a", "./platform_frameworks_base/b", "./Loylex/node_modules/c", "./Loylex/src"],
        )
        self.prepare_commands(TARRED_PODMAN)

        result = self.run_backup()

        self.assertEqual(result.returncode, 0, result.stderr)
        destination = self.home / "backups/loylex/20260921T070000Z"

        for volume, expected in (
            ("loylex-agent-home", ["./.codex/auth.json", "./work/x"]),
            ("loylex-workspace", ["./Loylex/src"]),
        ):
            with tarfile.open(destination / f"{volume}.tar.zst") as archive:
                self.assertEqual(sorted(m.name for m in archive), expected)
        for volume in ("loylex-gateway-data", "loylex-bridge-data", "loylex-dreamdb"):
            self.assertEqual((destination / f"{volume}.tar.zst").read_text(), "archive")

    def test_drops_files_over_20_mb_except_sessions_and_git_history(self) -> None:
        kept = ["./.codex/sessions/a.jsonl", "./.claude/projects/b.jsonl", "./repo/.git/objects/pack/c"]
        self.write_fixtures(["./keep"], ["./keep"])
        (self.home / "fixtures/loylex-agent-home.tar").write_bytes(
            make_tar(["./models/d.onnx", *kept], 20_000_001, (("./models/e.onnx", "./models/d.onnx"),))
        )
        self.prepare_commands(TARRED_PODMAN)

        result = self.run_backup()

        self.assertEqual(result.returncode, 0, result.stderr)
        archive_path = self.home / "backups/loylex/20260921T070000Z/loylex-agent-home.tar.zst"
        with tarfile.open(archive_path) as archive:
            self.assertEqual(sorted(m.name for m in archive), sorted(kept))

    def test_prunes_manifests_older_than_thirty_days(self) -> None:
        manifests = self.home / "backups/loylex-manifests"
        manifests.mkdir(parents=True)
        expired = manifests / "20260801T042000Z.tsv"
        recent = manifests / "20260915T042000Z.tsv"
        expired.write_text("volume\tbytes\n")
        recent.write_text("volume\tbytes\n")
        old_time = time.time() - 31 * 24 * 60 * 60
        os.utime(expired, (old_time, old_time))
        self.prepare_commands(SIZED_PODMAN)

        result = self.run_backup()

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(expired.exists())
        self.assertTrue(recent.exists())


if __name__ == "__main__":
    unittest.main()
