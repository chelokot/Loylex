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
CALL_LIMIT = 20
DELAY_LIMIT_SECONDS = 300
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
