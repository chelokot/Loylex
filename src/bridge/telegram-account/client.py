import asyncio
import base64
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

from telethon import TelegramClient, errors, functions, types


ACCOUNT = Path("/data/telegram-account")
CALL_SECONDS = 120
METHOD = re.compile(r"([a-z]+)\.([a-z][A-Za-z]+)")


class AccountError(Exception):
    pass


def constructor(namespace: Any, name: str) -> Any:
    *groups, last = name.split(".")
    for group in groups:
        namespace = getattr(namespace, group, None)
    found = getattr(namespace, last[:1].upper() + last[1:], None)
    if not isinstance(found, type):
        raise AccountError(f"Unknown Telegram type {name}")
    return found


def decoded(value: Any) -> Any:
    if isinstance(value, list):
        return [decoded(item) for item in value]
    if not isinstance(value, dict):
        return value
    fields = {key: decoded(item) for key, item in value.items() if key != "_"}
    if "_" not in value:
        raise AccountError('Every nested object names its Telegram type in "_"')
    if value["_"] == "bytes":
        return base64.b64decode(fields["base64"], validate=True)
    return constructor(types, value["_"])(**fields)


def request(method: str, params: dict[str, Any]) -> Any:
    match = METHOD.fullmatch(method)
    if match is None:
        raise AccountError("method must look like messages.sendMessage")
    group, name = match.groups()
    build = constructor(functions, f"{group}.{name}Request")
    try:
        return build(**{key: decoded(value) for key, value in params.items()})
    except (KeyError, TypeError, ValueError) as error:
        raise AccountError(f"{method}: {error}") from None


def plain(value: Any) -> Any:
    if isinstance(value, bytes):
        return base64.b64encode(value).decode()
    if isinstance(value, datetime):
        return value.isoformat()
    return value.to_dict()


def client(app: dict[str, Any]) -> TelegramClient:
    return TelegramClient(str(ACCOUNT / "account"), app["apiId"], app["apiHash"], device_model="Loylex", system_version="Linux",
                          app_version="1.0", receive_updates=False)


def encoded(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, default=plain)


def emit(event: dict[str, Any]) -> None:
    print(encoded(event), flush=True)


async def ask(what: str) -> str:
    emit({"ask": what})
    answer = await asyncio.to_thread(sys.stdin.readline)
    if not answer:
        raise AccountError(f"The {what} never came")
    return json.loads(answer)


async def sign_in(telegram: TelegramClient, phone: str) -> Any:
    sent = await telegram.send_code_request(phone)
    try:
        return await telegram.sign_in(phone, await ask("code"), phone_code_hash=sent.phone_code_hash)
    except errors.SessionPasswordNeededError:
        return await telegram.sign_in(password=await ask("password"))


async def login(order: dict[str, Any]) -> str:
    ACCOUNT.mkdir(mode=0o700, exist_ok=True)
    app = {"apiId": order["apiId"], "apiHash": order["apiHash"]}
    telegram = client(app)
    await telegram.connect()
    try:
        if await telegram.is_user_authorized():
            raise AccountError("The account is already connected; call auth.logOut first")
        user = await sign_in(telegram, order["phone"])
        if user.id != order["userId"]:
            await telegram.log_out()
            raise AccountError("This is not the operator's account; logged out")
        (ACCOUNT / "app.json").write_text(json.dumps(app))
        return f"Connected as user {user.id}"
    finally:
        await telegram.disconnect()


async def call(telegram: TelegramClient, prepared: Any, delay: int) -> Any:
    await asyncio.sleep(delay)
    try:
        async with asyncio.timeout(CALL_SECONDS):
            return json.loads(encoded(await telegram(prepared)))
    except TimeoutError:
        raise AccountError(f"No answer in {CALL_SECONDS} s; check the result before resubmitting") from None


def contains(value: Any, text: str) -> bool:
    if isinstance(value, dict):
        return any(contains(item, text) for item in value.values())
    if isinstance(value, list):
        return any(contains(item, text) for item in value)
    return isinstance(value, str) and text in value


async def chain(order: dict[str, Any]) -> dict[str, Any]:
    steps = order["calls"]
    prepared = [request(step["method"], step["params"]) for step in steps]
    if not (ACCOUNT / "app.json").exists():
        raise AccountError("The account is not connected")
    telegram = client(json.loads((ACCOUNT / "app.json").read_text()))
    await telegram.connect()
    results: list[Any] = []
    try:
        for number, (step, ready) in enumerate(zip(steps, prepared), 1):
            if order.get("publicOnly") and step["method"].startswith("bots."):
                bot = await telegram.get_entity("@ChatWarsGame")
                if not isinstance(bot, types.User) or not bot.bot or bot.id != step["params"]["bot"]:
                    raise AccountError("Delegated bot is unavailable")
                ready.bot = await telegram.get_input_entity(bot)
            result = await call(telegram, ready, step["delay"])
            if order.get("publicOnly") and step["method"] == "contacts.resolveUsername":
                result = result["peer"]
            results.append(result)
            if step["expect"] is not None and not contains(results[-1], step["expect"]):
                raise AccountError(f"the result does not contain {step['expect']!r}")
        return {"results": results, "stopped": None}
    except (AccountError, errors.RPCError, ConnectionError, ValueError) as error:
        return {"results": results, "stopped": f"Stopped at call {number} of {len(steps)}: {error}"}
    finally:
        await telegram.disconnect()


async def run(order: dict[str, Any]) -> Any:
    if order["action"] == "check":
        for step in order["calls"]:
            request(step["method"], step["params"])
        return None
    return await {"login": login, "call": chain}[order["action"]](order)


def main() -> None:
    os.umask(0o077)
    try:
        emit({"result": asyncio.run(run(json.loads(sys.stdin.readline())))})
    except (AccountError, errors.RPCError, ConnectionError, ValueError) as error:
        emit({"error": f"{type(error).__name__}: {error}"})


if __name__ == "__main__":
    main()
