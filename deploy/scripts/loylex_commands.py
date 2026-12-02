import subprocess
from pathlib import Path


class SupervisorError(Exception):
    pass


class ConflictError(SupervisorError):
    pass


def run_command(command: list[str], timeout: int = 900, cwd: Path | None = None) -> str:
    result = subprocess.run(command, check=False, capture_output=True, text=True, timeout=timeout, cwd=cwd)
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or f"exit code {result.returncode}"
        raise SupervisorError(f"{command[0]} failed: {detail}")
    return result.stdout.strip()
