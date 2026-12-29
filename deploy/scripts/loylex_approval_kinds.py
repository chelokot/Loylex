import base64
import json
import os
import re
import signal
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import loylex_deploy as deploy
import loylex_github as github
import loylex_machines as machines
import loylex_telegram_account as telegram_account
import loylex_telegram_notice as telegram_notice
from loylex_approval_host import ApprovalError, command
from loylex_approval_text import code_block, details, escaped


OUTPUT_LIMIT = 64 * 1024
SHOWN_FILES = 100
SESSION_MINUTES = 60
GITHUB_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
MERGE_REJECTION_COMMENT = "Rejected in Telegram"
BASE_BRANCH = "main"
MANUAL_REVIEW = (
    "AGENTS.md", "CLAUDE.md", "instructions/**", ".github/**", "skills/github-approval/**",
    "deploy/scripts/loylex_approval*.py", "deploy/scripts/loylex_direct_access.py",
    "deploy/scripts/loylex_supervisor_http.py", "src/bridge/live-access.ts", "src/bridge/server.ts",
    "src/bridge/requests.ts", "src/shared/access.ts", "src/agent/session/socket.ts",
)
PULL_REQUEST_FIELDS = "id state headRefOid baseRefName baseRefOid author { login }"
REPOSITORY_NAME = re.compile(r"[A-Za-z0-9-]+/[A-Za-z0-9._-]+")
BRANCH_NAME = re.compile(r"(?!.*\.\.)[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*")


@dataclass(frozen=True)
class Outcome:
    succeeded: bool
    exit_code: int | None
    output: str


def tail(text: str) -> str:
    return text[-OUTPUT_LIMIT:]


def validate(request: dict[str, Any]) -> None:
    kind = request["kind"]
    fields = {"merge": {"kind", "pr"}, "command": {"kind", "command", "cwd", "timeoutSeconds"},
              "machine": {"kind", "machine", "command", "cwd", "timeoutSeconds"},
              "machine-session": {"kind", "machine", "minutes"},
              "github": {"kind", "method", "path", "body"},
              "pull-request": {"kind", "repository", "base", "title", "body", "patch"},
              telegram_account.CALL: {"kind", "purpose", "calls"},
              telegram_account.LOGIN: {"kind", "apiId", "apiHash", "phone"}}[kind]
    if kind == "merge" and "expectedHead" in request:
        fields.add("expectedHead")
        if not isinstance(request["expectedHead"], str) or not re.fullmatch("[a-f0-9]{40}", request["expectedHead"]):
            raise ApprovalError("Expected the full reviewed commit SHA")
    if set(request) != fields:
        raise ApprovalError(f"A {kind} request has exactly these fields: {', '.join(sorted(fields))}")
    if kind == "merge" and (type(request["pr"]) is not int or request["pr"] <= 0):
        raise ApprovalError("pr must be a positive pull request number")
    if kind in {"machine", "machine-session"} and (not isinstance(request["machine"], str) or not machines.NAME.fullmatch(request["machine"])):
        raise ApprovalError("machine must be the tailnet name of a computer")
    if kind == "machine-session" and (type(request["minutes"]) is not int or not 1 <= request["minutes"] <= SESSION_MINUTES):
        raise ApprovalError(f"minutes must be between 1 and {SESSION_MINUTES}")
    if kind in {"command", "machine"}:
        command, cwd, timeout = request["command"], request["cwd"], request["timeoutSeconds"]
        if not isinstance(command, str) or not command.strip():
            raise ApprovalError("command must be non-empty text")
        if cwd is not None and (not isinstance(cwd, str) or not cwd.startswith("/") or "\n" in cwd):
            raise ApprovalError("cwd must be null or an absolute path")
        if type(timeout) is not int or not 1 <= timeout <= 3600:
            raise ApprovalError("timeoutSeconds must be between 1 and 3600")
    if kind == "github":
        path = request["path"]
        if request["method"] not in GITHUB_METHODS:
            raise ApprovalError("method must be POST, PUT, PATCH or DELETE")
        if not isinstance(path, str) or not re.fullmatch(r"/[!-~]{0,2047}", path) or path.startswith("//"):
            raise ApprovalError("path must be an api.github.com path starting with /")
    if kind == telegram_account.CALL and not (isinstance(request["calls"], str) and isinstance(request["purpose"], str) and request["purpose"].strip()):
        raise ApprovalError("purpose must say in plain words what for, and calls must be a JSON list as text")
    if kind == telegram_account.LOGIN:
        if type(request["apiId"]) is not int or not isinstance(request["apiHash"], str) or not re.fullmatch(r"[0-9a-f]{32}", request["apiHash"]):
            raise ApprovalError("apiId and apiHash must come from my.telegram.org")
        if not isinstance(request["phone"], str) or not re.fullmatch(r"\+[0-9]{7,15}", request["phone"]):
            raise ApprovalError("phone must be an international number starting with +")
    if kind == "pull-request":
        if not isinstance(request["repository"], str) or not REPOSITORY_NAME.fullmatch(request["repository"]):
            raise ApprovalError("repository must be OWNER/NAME")
        if not isinstance(request["base"], str) or not BRANCH_NAME.fullmatch(request["base"]):
            raise ApprovalError("base must be a branch name")
        if not isinstance(request["title"], str) or not request["title"].strip() or "\n" in request["title"]:
            raise ApprovalError("title must be one non-empty line")
        if not isinstance(request["body"], str):
            raise ApprovalError("body must be text")
        if not isinstance(request["patch"], str) or not request["patch"].startswith("From "):
            raise ApprovalError("patch must be git format-patch --stdout output")


def pull_request(number: int, fields: str) -> dict[str, Any]:
    owner, name = github.REPOSITORY.split("/")
    data = github.graphql(
        "query($owner: String!, $name: String!, $number: Int!) { viewer { login } "
        f"repository(owner: $owner, name: $name) {{ pullRequest(number: $number) {{ {fields} }} }} }}",
        {"owner": owner, "name": name, "number": number},
    )
    pull = data["repository"]["pullRequest"]
    if pull is None:
        raise ApprovalError(f"Pull request #{number} does not exist")
    return {**pull, "viewer": data["viewer"]["login"]}


def merge_paths(number: int, base: str, head: str) -> tuple[list[str], list[str]]:
    repository = f"/repos/{github.REPOSITORY}"
    merge_base = github.authenticated(f"{repository}/compare/{base}...{head}?per_page=1")["merge_base_commit"]["sha"]
    paths = deploy.changed_paths(merge_base, head, github.authenticated)
    if paths is None:
        raise ApprovalError(f"Pull request #{number} is too large to list every path; review and merge it on GitHub")
    listing = github.authenticated(f"{repository}/contents/.github/protected-paths?ref={BASE_BRANCH}")
    patterns = tuple(base64.b64decode(listing["content"]).decode().split())
    protected = sorted(path for path in paths if deploy.matches(path, patterns))
    return protected, sorted(paths.difference(protected))


def prepare(request: dict[str, Any]) -> tuple[dict[str, Any], str]:
    kind = request["kind"]
    if kind == "merge":
        number = request["pr"]
        pull = pull_request(number, f"title {PULL_REQUEST_FIELDS}")
        if pull["state"] != "OPEN":
            raise ApprovalError(f"Pull request #{number} is {pull['state'].lower()}")
        if pull["baseRefName"] != BASE_BRANCH:
            raise ApprovalError(f"Pull request #{number} targets {pull['baseRefName']}; only merges into {BASE_BRANCH} are approved")
        head, base = pull["headRefOid"], pull["baseRefOid"]
        protected, others = merge_paths(number, base, head)
        if "expectedHead" in request:
            if request["expectedHead"] != head:
                raise ApprovalError("The reviewed pull request head changed")
            if deploy.touched(set(protected + others), MANUAL_REVIEW):
                raise ApprovalError("Access controls require the operator button; submit without expectedHead")
        author = pull["author"]["login"] if pull["author"] is not None else "ghost"
        files = [*(f"- **{escaped(path)}**" for path in protected), *(f"- {escaped(path)}" for path in others)]
        if len(files) > SHOWN_FILES:
            files = [*files[:SHOWN_FILES], f"- … {len(files) - SHOWN_FILES} more"]
        markdown = (
            f"**Merge PR #{number}: {escaped(pull['title'])}**\n\n"
            f"https://github.com/{github.REPOSITORY}/pull/{number}\n\n"
            f"Author {escaped(author)} · head {head[:7]} · base {BASE_BRANCH} {base[:7]}\n\n"
            f"**{len(protected)} protected paths changed**\n\n"
            + details(f"{len(protected) + len(others)} paths, protected first", "\n".join(files))
        )
        return {**request, "id": pull["id"], "head": head, "base": base}, markdown
    if kind == "command":
        cwd = request["cwd"] if request["cwd"] is not None else "~"
        markdown = (
            f"**Run a host command**\n\nWorking directory: {escaped(cwd)} · timeout {request['timeoutSeconds']} s\n\n"
            + details("bash -lc", code_block("bash", request["command"]))
        )
        return request, markdown
    if kind == "machine":
        cwd = request["cwd"] if request["cwd"] is not None else "~"
        markdown = (
            f"**Run on {escaped(request['machine'])}**\n\nWorking directory: {escaped(cwd)} · timeout {request['timeoutSeconds']} s\n\n"
            + code_block("bash", request["command"])
        )
        return {**request, "address": machines.address(request["machine"])}, markdown
    if kind == "machine-session":
        markdown = (
            f"**Access to {escaped(request['machine'])} for {request['minutes']} min**\n\n"
            "While it is open, Loylex runs commands on this computer without asking again. "
            "Every command and its result is added here."
        )
        return {**request, "address": machines.address(request["machine"])}, markdown
    if kind == telegram_account.CALL:
        chain = telegram_account.snapshot(request)
        return chain, telegram_notice.notice(chain)
    if kind == telegram_account.LOGIN:
        return request, (
            "**Connect the operator's Telegram account**\n\n"
            f"App {request['apiId']} · phone ending {request['phone'][-2:]}\n\n"
            "Telegram sends a login code. The session stays in the bridge, and every later call needs its own approval."
        )
    if kind == "pull-request":
        repository, base = request["repository"], request["base"]
        base_sha = github.authenticated(f"/repos/{repository}/branches/{base}")["commit"]["sha"]
        markdown = (
            f"**Open a pull request on {escaped(repository)} as the operator**\n\n{escaped(request['title'])}\n\n"
            f"https://github.com/{repository} · base {escaped(base)} {base_sha[:7]}\n\n"
            + details("Description", code_block("markdown", request["body"])) + "\n\n"
            + details("Patch", code_block("diff", request["patch"]))
        )
        return {**request, "baseSha": base_sha}, markdown
    body = json.dumps(request["body"], ensure_ascii=False, indent=2)
    markdown = (
        f"**GitHub API call as the operator**\n\n{escaped(request['method'])} {escaped(request['path'])}\n\n"
        + details("Body", code_block("json", body))
    )
    return request, markdown


def execute(snapshot: dict[str, Any]) -> Outcome:
    kind = snapshot["kind"]
    if kind == "merge":
        pull = pull_request(snapshot["pr"], PULL_REQUEST_FIELDS)
        if (pull["headRefOid"], pull["baseRefName"], pull["baseRefOid"]) != (snapshot["head"], BASE_BRANCH, snapshot["base"]):
            raise ApprovalError("The pull request head or base changed after the request; ask for a new approval")
        if "expectedHead" in snapshot:
            checks = github.authenticated(f"/repos/{github.REPOSITORY}/commits/{snapshot['head']}/check-runs?check_name=check")
            runs = [run for run in checks["check_runs"] if run["name"] == "check" and run["app"]["slug"] == "github-actions"]
            if len(runs) != 1 or runs[0]["conclusion"] != "success":
                raise ApprovalError("The reviewed commit needs a successful GitHub Actions check")
        if pull["author"] is None or pull["author"]["login"] != pull["viewer"]:
            github.graphql(
                "mutation($id: ID!, $head: GitObjectID!) { addPullRequestReview(input: "
                "{pullRequestId: $id, commitOID: $head, event: APPROVE}) { clientMutationId } }",
                {"id": snapshot["id"], "head": snapshot["head"]},
            )
        github.graphql(
            "mutation($id: ID!, $head: GitObjectID!) { mergePullRequest(input: "
            "{pullRequestId: $id, expectedHeadOid: $head, mergeMethod: REBASE}) { clientMutationId } }",
            {"id": snapshot["id"], "head": snapshot["head"]},
        )
        return Outcome(True, None, f"Merged https://github.com/{github.REPOSITORY}/pull/{snapshot['pr']}")
    if kind == "github":
        status, data = github.operator(snapshot["method"], snapshot["path"], snapshot["body"])
        return Outcome(200 <= status < 300, None, tail(f"HTTP {status}\n{data.decode(errors='replace')}"))
    if kind == "pull-request":
        return open_pull_request(snapshot)
    if kind == telegram_account.CALL:
        succeeded, output = telegram_account.run_calls(snapshot)
        return Outcome(succeeded, None, tail(output))
    if kind == "machine":
        exit_code, output = machines.run(snapshot)
        return Outcome(exit_code == 0, exit_code, tail(output))
    return run_command(snapshot["command"], Path(snapshot["cwd"]) if snapshot["cwd"] is not None else Path.home(),
                       snapshot["timeoutSeconds"])


def open_pull_request(snapshot: dict[str, Any]) -> Outcome:
    repository = snapshot["repository"]
    login = github.authenticated("/user")["login"]
    if repository.split("/")[0] == login:
        fork = repository
    else:
        status, data = github.operator("POST", f"/repos/{repository}/forks", {"default_branch_only": True})
        if status != 202:
            return Outcome(False, None, tail(f"Fork failed: HTTP {status}\n{data.decode(errors='replace')}"))
        fork = json.loads(data)["full_name"]
    environment = github.git_environment()
    with tempfile.TemporaryDirectory() as directory:
        git = ["git", "-C", directory, "-c", f"user.name={login}", "-c", f"user.email={login}@users.noreply.github.com"]
        command([*git, "init", "-q"])
        command([*git, "fetch", "-q", "--depth=1", f"{github.GIT}/{repository}.git", snapshot["baseSha"]],
                timeout=600, environment=environment)
        command([*git, "checkout", "-q", "FETCH_HEAD"])
        command([*git, "am", "-q", "--keep-cr"], snapshot["patch"].encode())
        head = command([*git, "rev-parse", "HEAD"]).decode().strip()
        branch = f"loylex-{head[:12]}"
        command([*git, "push", "-q", f"{github.GIT}/{fork}.git", f"HEAD:refs/heads/{branch}"],
                timeout=600, environment=environment)
    status, data = github.operator("POST", f"/repos/{repository}/pulls", {
        "title": snapshot["title"], "body": snapshot["body"], "base": snapshot["base"],
        "head": f"{fork.split('/')[0]}:{branch}",
    })
    if status != 201:
        return Outcome(False, None, tail(f"Pushed {fork}:{branch}, but the pull request failed: HTTP {status}\n"
                                         f"{data.decode(errors='replace')}"))
    return Outcome(True, None, f"Opened {json.loads(data)['html_url']} from {fork}:{branch} at {head[:7]}")


def run_command(command: str, cwd: Path, timeout: int) -> Outcome:
    with tempfile.TemporaryFile() as output:
        try:
            process = subprocess.Popen(["bash", "-lc", command], cwd=cwd, stdin=subprocess.DEVNULL,
                                       stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as error:
            return Outcome(False, None, f"Cannot start the command in {cwd}: {error.strerror}")
        try:
            exit_code: int | None = process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            exit_code = None
        size = os.fstat(output.fileno()).st_size
        output.seek(max(0, size - OUTPUT_LIMIT))
        text = output.read().decode(errors="replace")
    if exit_code is None:
        return Outcome(False, None, tail(f"{text}\n[killed after {timeout} s]"))
    return Outcome(exit_code == 0, exit_code, text)


def reject(snapshot: dict[str, Any]) -> None:
    if snapshot["kind"] == "merge":
        github.graphql(
            "mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) "
            "{ clientMutationId } closePullRequest(input: {pullRequestId: $id}) { clientMutationId } }",
            {"id": snapshot["id"], "body": MERGE_REJECTION_COMMENT},
        )


def merge_state(snapshot: dict[str, Any]) -> str:
    pull = pull_request(snapshot["pr"], "state viewerLatestReview { state }")
    if pull["state"] != "OPEN":
        return pull["state"].lower()
    review = pull["viewerLatestReview"]
    return "approved" if review is not None and review["state"] == "APPROVED" else "open"
