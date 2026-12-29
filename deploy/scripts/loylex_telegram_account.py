import json
import queue
import ssl
import subprocess
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

from loylex_approval_host import ApprovalError


CALL = "telegram"
LOGIN = "telegram-login"
CLIENT = ["podman", "exec", "-i", "loylex-bridge", "python3", "/app/src/bridge/telegram-account/client.py"]
HUB_CONFIG_PATH = Path.home() / ".config/loylex/personal-hub-tg.json"
ANSWER_SECONDS = 600
CALL_LIMIT = 20
DELAY_LIMIT_SECONDS = 300
ANSWERS: queue.SimpleQueue[str] = queue.SimpleQueue()
ASKING = threading.Event()


def _hub_config() -> dict[str, Any] | None:
    if not HUB_CONFIG_PATH.exists():
        return None
    try:
        data = json.loads(HUB_CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("url"), str) and isinstance(data.get("token"), str):
            return data
    except (OSError, ValueError):
        return None
    return None


def _hub_exchange(cfg: dict[str, Any], order: dict[str, Any]) -> Any:
    payload = json.dumps(order).encode("utf-8")
    req = urllib.request.Request(
        cfg["url"],
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {cfg['token']}",
        },
    )
    timeout = DELAY_LIMIT_SECONDS + 45
    ctx = ssl.create_default_context()
    if cfg.get("insecure"):
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and "error" in parsed:
                raise ApprovalError(str(parsed["error"])) from None
        except ValueError:
            pass
        raise ApprovalError(f"Personal Hub Telegram RPC failed (HTTP {error.code})") from None
    except (OSError, ValueError) as error:
        raise ApprovalError(f"Personal Hub Telegram RPC unreachable: {error}") from None
    if "error" in body:
        raise ApprovalError(str(body["error"]))
    if "result" in body:
        return body["result"]
    raise ApprovalError("Personal Hub Telegram RPC returned neither result nor error")


def exchange(order: dict[str, Any], answer: Callable[[str], str]) -> Any:
    if order.get("action") in ("check", "call"):
        cfg = _hub_config()
        if cfg is not None:
            return _hub_exchange(cfg, order)
    with subprocess.Popen(CLIENT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as process:
        try:
            process.stdin.write(json.dumps(order) + "\n")
            process.stdin.flush()
            for line in process.stdout:
                event = json.loads(line)
                if "error" in event:
                    raise ApprovalError(event["error"])
                if "result" in event:
                    return event["result"]
                process.stdin.write(json.dumps(answer(event["ask"])) + "\n")
                process.stdin.flush()
        except BrokenPipeError:
            pass
        finally:
            process.kill()
    raise ApprovalError("The Telegram client in the bridge stopped without an answer; check before resubmitting")


def unasked(what: str) -> str:
    raise ApprovalError(f"The Telegram client unexpectedly asked for the {what}")


def is_call(value: Any) -> bool:
    return (isinstance(value, dict) and set(value) == {"method", "params", "delay", "expect"}
            and isinstance(value["method"], str) and isinstance(value["params"], dict)
            and type(value["delay"]) is int and value["delay"] >= 0
            and (value["expect"] is None or isinstance(value["expect"], str)))


def snapshot(request: dict[str, Any]) -> dict[str, Any]:
    try:
        calls = json.loads(request["calls"])
    except ValueError as error:
        raise ApprovalError(f"calls is not JSON: {error}") from None
    if not isinstance(calls, list) or not 1 <= len(calls) <= CALL_LIMIT or not all(is_call(call) for call in calls):
        raise ApprovalError(f'calls is a list of 1 to {CALL_LIMIT} objects {{"method": text, "params": object, '
                            '"delay": seconds before the call, "expect": null or text its result must contain}')
    if sum(call["delay"] for call in calls) > DELAY_LIMIT_SECONDS:
        raise ApprovalError(f"The delays may add up to {DELAY_LIMIT_SECONDS} s")
    exchange({"action": "check", "calls": calls}, unasked)
    return {"kind": CALL, "purpose": request["purpose"], "calls": calls}


def run_calls(saved: dict[str, Any]) -> tuple[bool, str]:
    outcome = exchange({"action": "call", "calls": saved["calls"], **({"publicOnly": True} if saved.get("publicOnly") else {})}, unasked)
    results = json.dumps(outcome["results"], ensure_ascii=False)
    if outcome["stopped"] is None:
        return True, results
    return False, f"{results}\n{outcome['stopped']}"


def login(saved: dict[str, Any], user: int, notify: Callable[[str], None]) -> str:
    def answer(what: str) -> str:
        while not ANSWERS.empty():
            ANSWERS.get()
        ASKING.set()
        try:
            notify(what)
            return ANSWERS.get(timeout=ANSWER_SECONDS)
        except queue.Empty:
            raise ApprovalError(f"The {what} did not come in {ANSWER_SECONDS // 60} min") from None
        finally:
            ASKING.clear()

    return exchange({"action": "login", "userId": user, **{key: saved[key] for key in ("apiId", "apiHash", "phone")}}, answer)


def submit_answer(payload: dict[str, Any]) -> dict[str, Any]:
    if set(payload) != {"answer"} or not isinstance(payload["answer"], str) or not payload["answer"]:
        raise ApprovalError("answer must be non-empty text")
    if not ASKING.is_set():
        raise ApprovalError("No Telegram login is waiting for an answer")
    ANSWERS.put(payload["answer"])
    return {"accepted": True}
