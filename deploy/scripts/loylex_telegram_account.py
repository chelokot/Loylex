import json
import queue
import subprocess
import threading
from typing import Any, Callable

from loylex_approval_host import ApprovalError


CALL = "telegram"
LOGIN = "telegram-login"
CLIENT = ["podman", "exec", "-i", "loylex-bridge", "python3", "/app/src/bridge/telegram-account/client.py"]
ANSWER_SECONDS = 600
ANSWERS: queue.SimpleQueue[str] = queue.SimpleQueue()
ASKING = threading.Event()


def exchange(order: dict[str, Any], answer: Callable[[str], str]) -> Any:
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


def snapshot(request: dict[str, Any]) -> dict[str, Any]:
    try:
        params = json.loads(request["params"])
    except ValueError as error:
        raise ApprovalError(f"params is not JSON: {error}") from None
    if not isinstance(params, dict):
        raise ApprovalError("params must be a JSON object")
    call = {"method": request["method"], "params": params}
    exchange({"action": "check", **call}, unasked)
    return {"kind": CALL, **call}


def call(saved: dict[str, Any]) -> str:
    result = exchange({"action": "call", "method": saved["method"], "params": saved["params"]}, unasked)
    return json.dumps(result, ensure_ascii=False)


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
