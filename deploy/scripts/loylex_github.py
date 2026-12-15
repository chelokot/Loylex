import base64
import json
from typing import Any

from loylex_approval_host import secret
from loylex_http import HttpError, request


API = "https://api.github.com"
CODELOAD = "https://codeload.github.com"
GIT = "https://github.com"
REPOSITORY = "chelokot/Loylex"
HEADERS = {
    "Accept": "application/vnd.github+json",
    "User-Agent": "Loylex-Supervisor",
    "X-GitHub-Api-Version": "2022-11-28",
}
RESPONSE_LIMIT = 8 * 1024 * 1024
TARBALL_LIMIT = 64 * 1024 * 1024


def parsed(path: str, status: int, data: bytes) -> Any:
    if status != 200:
        raise HttpError(f"GitHub {path} failed (HTTP {status})")
    return json.loads(data)


def public(path: str) -> Any:
    return parsed(path, *request(API, path, "GET", None, HEADERS, RESPONSE_LIMIT))


def authenticated(path: str) -> Any:
    return parsed(path, *operator("GET", path, None))


def operator(method: str, path: str, body: Any) -> tuple[int, bytes]:
    headers = {**HEADERS, "Authorization": f"Bearer {secret('loylex-github-token')}"}
    if body is None:
        return request(API, path, method, None, headers, RESPONSE_LIMIT)
    headers["Content-Type"] = "application/json"
    return request(API, path, method, json.dumps(body).encode(), headers, RESPONSE_LIMIT)


def git_environment() -> dict[str, str]:
    credentials = base64.b64encode(f"x-access-token:{secret('loylex-github-token')}".encode()).decode()
    return {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"http.{GIT}/.extraHeader",
            "GIT_CONFIG_VALUE_0": f"Authorization: Basic {credentials}"}


def graphql(query: str, variables: dict[str, Any]) -> dict[str, Any]:
    status, data = operator("POST", "/graphql", {"query": query, "variables": variables})
    response = json.loads(data)
    if "errors" in response:
        raise HttpError(f"GitHub: {response['errors'][0]['message']}")
    if status != 200:
        raise HttpError(f"GitHub GraphQL failed (HTTP {status})")
    return response["data"]


def tarball(sha: str) -> bytes:
    status, data = request(
        CODELOAD, f"/{REPOSITORY}/tar.gz/{sha}", "GET", None, {"User-Agent": HEADERS["User-Agent"]}, TARBALL_LIMIT
    )
    if status != 200:
        raise HttpError(f"GitHub tarball {sha} failed (HTTP {status})")
    return data
