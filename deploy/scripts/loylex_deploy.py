import fnmatch
import io
import os
import stat
import tarfile
from pathlib import Path
from typing import Any, Callable

import loylex_github as github


COMPONENT_PATHS = {
    "bridge": ("src/bridge/**", "src/shared/**", "containers/bridge.Containerfile*"),
    "agent": (
        "src/agent/**", "src/shared/**", "containers/agent*", "containers/loylex-cli", "containers/*.sh",
        "AGENTS.md", "CLAUDE.md", "instructions/**", "skills/**", "memory-seed/**", "package.json", "bun.lock",
    ),
    "host": ("deploy/**",),
}
HOST_FILES = (
    ("deploy/scripts/loylex-supervisor", ".local/bin", 0o755),
    ("deploy/scripts/loylex-backup", ".local/bin", 0o755),
    ("deploy/scripts/loylex-sync-private-skills", ".local/bin", 0o755),
    ("deploy/scripts/loylex_*.py", ".local/bin", 0o755),
    ("deploy/compose/compose.yaml", "stack", 0o644),
    ("deploy/systemd/loylex-*", ".config/systemd/user", 0o644),
)
COMPOSE = "stack/compose.yaml"
UNITS = ("deploy/systemd/*",)
BACKUP_UNITS = ("deploy/systemd/loylex-backup.*",)
PRIVATE_SKILLS_UNITS = ("deploy/systemd/loylex-private-skills.*",)
SUPERVISOR_FILES = ("deploy/scripts/loylex-supervisor", "deploy/scripts/loylex_*.py", "deploy/systemd/loylex-supervisor.service")

FileState = tuple[bytes, int] | None


def head() -> str:
    return github.public(f"/repos/{github.REPOSITORY}/git/ref/heads/main")["object"]["sha"]


def matches(path: str, patterns: tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatchcase(path, pattern) for pattern in patterns)


def changed_paths(deployed: str, target: str, read: Callable[[str], Any]) -> set[str] | None:
    trees = [read(f"/repos/{github.REPOSITORY}/git/trees/{sha}?recursive=1") for sha in (deployed, target)]
    if any(tree["truncated"] for tree in trees):
        return None
    old, new = ({(item["path"], item["mode"], item["sha"]) for item in tree["tree"] if item["type"] != "tree"} for tree in trees)
    return {path for path, _, _ in old ^ new}


def touched(paths: set[str] | None, patterns: tuple[str, ...]) -> bool:
    return paths is None or any(matches(path, patterns) for path in paths)


def components(paths: set[str] | None) -> list[str]:
    return [name for name, patterns in COMPONENT_PATHS.items() if touched(paths, patterns)]


def host_files(sha: str) -> dict[str, tuple[bytes, int]]:
    files: dict[str, tuple[bytes, int]] = {}
    with tarfile.open(fileobj=io.BytesIO(github.tarball(sha)), mode="r:gz") as archive:
        for member in archive.getmembers():
            source = member.name.partition("/")[2]
            for pattern, directory, mode in HOST_FILES:
                content = archive.extractfile(member) if member.isfile() and fnmatch.fnmatchcase(source, pattern) else None
                if content is not None:
                    files[f"{directory}/{source.rpartition('/')[2]}"] = (content.read(), mode)
    return files


def state(path: Path) -> FileState:
    return (path.read_bytes(), stat.S_IMODE(path.stat().st_mode)) if path.exists() else None


def write(destination: Path, content: bytes, mode: int) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(destination.name + ".new")
    temporary.write_bytes(content)
    temporary.chmod(mode)
    os.replace(temporary, destination)


def replace_files(home: Path, files: dict[str, tuple[bytes, int]]) -> dict[str, FileState]:
    stale = [f".local/bin/{path.name}" for path in (home / ".local/bin").glob("loylex_*.py")]
    desired: dict[str, FileState] = {**{name: None for name in stale}, **files}
    originals: dict[str, FileState] = {}
    try:
        for name, wanted in desired.items():
            before = state(home / name)
            if before == wanted:
                continue
            originals[name] = before
            if wanted is None:
                (home / name).unlink()
            else:
                write(home / name, *wanted)
    except OSError:
        restore_files(home, originals)
        raise
    return originals


def restore_files(home: Path, originals: dict[str, FileState]) -> None:
    for name, before in originals.items():
        if before is None:
            (home / name).unlink(missing_ok=True)
        else:
            write(home / name, *before)

