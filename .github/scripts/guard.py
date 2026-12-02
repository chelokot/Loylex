import fnmatch
import json
import os
import sys
import urllib.request
from pathlib import Path
from typing import Any


PROTECTED_PATHS = Path(__file__).parents[1] / "protected-paths"
FILE_LIMIT = 3000
PAGE_SIZE = 100


def protected(paths: set[str], patterns: list[str]) -> list[str]:
    return sorted(path for path in paths if any(fnmatch.fnmatchcase(path, pattern) for pattern in patterns))


def get(path: str) -> Any:
    request = urllib.request.Request(f"{os.environ['GITHUB_API_URL']}{path}", headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {os.environ['GITHUB_TOKEN']}",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def changed_paths(pull: str) -> set[str]:
    paths: set[str] = set()
    for page in range(1, FILE_LIMIT // PAGE_SIZE + 1):
        files = get(f"{pull}/files?per_page={PAGE_SIZE}&page={page}")
        paths.update(item["filename"] for item in files)
        paths.update(item["previous_filename"] for item in files if "previous_filename" in item)
        if len(files) < PAGE_SIZE:
            break
    return paths


def main() -> int:
    pull = f"/repos/{os.environ['GITHUB_REPOSITORY']}/pulls/{os.environ['PR_NUMBER']}"
    head = os.environ["HEAD_SHA"]
    before = get(pull)
    if before["changed_files"] > FILE_LIMIT:
        print(f"The pull request changes {before['changed_files']} files; GitHub lists at most {FILE_LIMIT}: needs operator approval")
        return 1
    paths = changed_paths(pull)
    if before["head"]["sha"] != head or get(pull)["head"]["sha"] != head:
        print(f"The pull request head moved away from {head}; the run for the new head decides")
        return 1
    matched = protected(paths, PROTECTED_PATHS.read_text().split())
    if matched:
        print("\n".join(matched))
        print(f"{len(matched)} protected paths changed: needs operator approval")
        return 1
    print("No protected paths changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
