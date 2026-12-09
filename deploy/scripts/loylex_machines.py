import base64
import http.client
import json
import re
import secrets
import threading
import time
from collections import deque
from typing import Any

from loylex_approval_host import ApprovalError, t3_crypto, t3_read, t3_tailnet_peers, t3_write


PORT = 7477
NAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\Z")
KEY_FILE = "machine-key.json"
RESPONSE_LIMIT = 1024 * 1024
STATUS_TIMEOUT_SECONDS = 30
STATUS_PER_MINUTE = 20
KEY_LOCK = threading.Lock()
STATUS_LOCK = threading.Lock()
STATUS_TIMES: deque[float] = deque()


def signing_key() -> dict[str, str]:
    with KEY_LOCK:
        key = t3_read(KEY_FILE)
        if key is None:
            key = t3_crypto({"operation": "key"})
            t3_write(KEY_FILE, key)
        return key


def unpadded(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def gateway_key(payload: dict[str, Any]) -> dict[str, Any]:
    if payload:
        raise ApprovalError("machine-key takes no fields")
    key = signing_key()
    point = b"\x04" + unpadded(key["x"]) + unpadded(key["y"])
    return {"publicKey": base64.urlsafe_b64encode(point).decode().rstrip("="), "port": PORT}


def address(machine: str) -> str:
    addresses = [address for name, address in t3_tailnet_peers().items() if name.split(".", 1)[0] == machine]
    if len(addresses) != 1:
        raise ApprovalError(f"{machine} is not a computer on this host's tailnet")
    return addresses[0]


def call(machine: str, target: str, path: str, order: dict[str, Any], timeout: int) -> dict[str, Any]:
    stamp = {"address": target, "issuedAt": int(time.time()), "nonce": secrets.token_hex(16)}
    body = json.dumps({"stamp": stamp, **order}, separators=(",", ":"))
    signature = t3_crypto({"operation": "sign", "key": signing_key(), "message": f"{path}\n{body}"})
    connection = http.client.HTTPConnection(target, PORT, timeout=timeout)
    try:
        connection.request("POST", path, body.encode(), {"Content-Type": "application/json", "Loylex-Signature": signature})
        response = connection.getresponse()
        data = response.read(RESPONSE_LIMIT + 1)
    except OSError as error:
        raise ApprovalError(f"No answer from {machine}: {error}; check before resubmitting") from None
    finally:
        connection.close()
    try:
        value = json.loads(data) if len(data) <= RESPONSE_LIMIT else None
    except ValueError:
        value = None
    if not isinstance(value, dict):
        raise ApprovalError(f"{machine} answered HTTP {response.status} without a readable JSON object")
    if response.status != 200:
        raise ApprovalError(f"{machine} refused (HTTP {response.status}): {value.get('error')}")
    return value


def run(snapshot: dict[str, Any]) -> tuple[int | None, str]:
    timeout = snapshot["timeoutSeconds"]
    order = {"command": snapshot["command"], "cwd": snapshot["cwd"], "timeoutSeconds": timeout}
    result = call(snapshot["machine"], snapshot["address"], "/run", order, timeout + 60)
    exit_code, output = result["exitCode"], result["output"]
    if exit_code is None:
        return None, f"{output}\n[killed by {snapshot['machine']} after {timeout} s]"
    return exit_code, output


def status(payload: dict[str, Any]) -> dict[str, Any]:
    if set(payload) != {"machine"} or not isinstance(payload["machine"], str) or not NAME.fullmatch(payload["machine"]):
        raise ApprovalError("Expected the tailnet name of a computer")
    with STATUS_LOCK:
        now = time.monotonic()
        while STATUS_TIMES and STATUS_TIMES[0] <= now - 60:
            STATUS_TIMES.popleft()
        if len(STATUS_TIMES) >= STATUS_PER_MINUTE:
            raise ApprovalError("Machine status rate limit reached")
        STATUS_TIMES.append(now)
    machine = payload["machine"]
    return {"machine": machine, "status": call(machine, address(machine), "/status", {}, STATUS_TIMEOUT_SECONDS)}
