import html
import json
import os
import re
import signal
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import loylex_github as github
from loylex_approval_host import ApprovalError


OUTPUT_LIMIT = 64 * 1024
SHOWN_TEXT_LIMIT = 16_000
SHOWN_FILES = 100
GITHUB_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
MERGE_REJECTION_COMMENT = "Rejected by the operator in Telegram"
PULL_REQUEST_FIELDS = "id state headRefOid author { login }"


@dataclass(frozen=True)
class Outcome:
    succeeded: bool
    exit_code: int | None
    output: str


def escaped(text: str) -> str:
    return re.sub(r"([\\`*_\[\]<>&#|~!(){}$])", r"\\\1", text)


def code_block(language: str, text: str) -> str:
    fence = "`" * max(3, 1 + max((len(run) for run in re.findall(r"`+", text)), default=0))
    return f"{fence}{language}\n{text}\n{fence}"


def details(summary: str, body: str) -> str:
    return f"<details><summary>{html.escape(summary)}</summary>\n\n{body}\n\n</details>"


def tail(text: str) -> str:
    return text[-OUTPUT_LIMIT:]


def validate(request: dict[str, Any]) -> None:
    kind = request["kind"]
    fields = {"merge": {"kind", "pr"}, "command": {"kind", "command", "cwd", "timeoutSeconds"},
              "github": {"kind", "method", "path", "body"}}[kind]
    if set(request) != fields:
        raise ApprovalError(f"A {kind} request has exactly these fields: {', '.join(sorted(fields))}")
    if kind == "merge" and (type(request["pr"]) is not int or request["pr"] <= 0):
        raise ApprovalError("pr must be a positive pull request number")
    if kind == "command":
        command, cwd, timeout = request["command"], request["cwd"], request["timeoutSeconds"]
        if not isinstance(command, str) or not command.strip() or len(command) > SHOWN_TEXT_LIMIT:
            raise ApprovalError(f"command must be non-empty text of at most {SHOWN_TEXT_LIMIT} characters")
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
        if len(json.dumps(request["body"], ensure_ascii=False, indent=2)) > SHOWN_TEXT_LIMIT:
            raise ApprovalError(f"body must be at most {SHOWN_TEXT_LIMIT} characters as JSON")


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


def prepare(request: dict[str, Any]) -> tuple[dict[str, Any], str]:
    kind = request["kind"]
    if kind == "merge":
        number = request["pr"]
        pull = pull_request(
            number,
            "id state title headRefOid author { login } additions deletions changedFiles "
            f"files(first: {SHOWN_FILES}) {{ nodes {{ path additions deletions }} }}",
        )
        if pull["state"] != "OPEN":
            raise ApprovalError(f"Pull request #{number} is {pull['state'].lower()}")
        author = pull["author"]["login"] if pull["author"] is not None else "ghost"
        files = [f"- {escaped(item['path'])} +{item['additions']} −{item['deletions']}" for item in pull["files"]["nodes"]]
        if pull["changedFiles"] > len(files):
            files.append(f"- … {pull['changedFiles'] - len(files)} more")
        markdown = (
            f"**Merge PR #{number}: {escaped(pull['title'])}**\n\n"
            f"https://github.com/{github.REPOSITORY}/pull/{number}\n\n"
            f"Author {escaped(author)} · head {pull['headRefOid'][:7]}\n\n"
            + details(f"{pull['changedFiles']} files, +{pull['additions']} −{pull['deletions']}", "\n".join(files))
        )
        return {**request, "id": pull["id"], "head": pull["headRefOid"]}, markdown
    if kind == "command":
        cwd = request["cwd"] if request["cwd"] is not None else "~"
        markdown = (
            f"**Run a host command**\n\nWorking directory: {escaped(cwd)} · timeout {request['timeoutSeconds']} s\n\n"
            + details("bash -lc", code_block("bash", request["command"]))
        )
        return request, markdown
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
        if pull["headRefOid"] != snapshot["head"]:
            raise ApprovalError("The pull request head changed after the request; ask for a new approval")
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
    return run_command(snapshot["command"], Path(snapshot["cwd"]) if snapshot["cwd"] is not None else Path.home(),
                       snapshot["timeoutSeconds"])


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
