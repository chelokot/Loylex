import json
from typing import Any

from loylex_approval_text import code_block, details, escaped


SHOWN_TEXT = 300
ACTIONS = {
    "messages.sendMessage": ("Написать {peer}: «{message}»", {"peer", "message"}),
    "messages.getHistory": ("Прочитать переписку с {peer}, последних сообщений: {limit}", {"peer", "limit"}),
    "bots.addUsername": ("Добавить боту {bot} юзернейм @{username}", {"bot", "username"}),
    "bots.removeUsername": ("Снять с бота {bot} юзернейм @{username}", {"bot", "username"}),
    "auth.logOut": ("Отключить Loylex от аккаунта", set()),
}


def shown(value: Any) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    line = " ⏎ ".join(text.splitlines())
    printable = "".join(character if character.isprintable() else "�" for character in line)
    return escaped(printable if len(printable) <= SHOWN_TEXT else f"{printable[:SHOWN_TEXT]}… (целиком ниже)")


def action(method: str, params: dict[str, Any]) -> str:
    template, described = ACTIONS.get(method, (f"Вызвать {escaped(method)}", set()))
    if not described <= set(params):
        template, described = f"Вызвать {escaped(method)}", set()
    rest = [f"{shown(key)}: {shown(value)}" for key, value in params.items() if key not in described and value]
    return template.format(**{key: shown(params[key]) for key in described}) + (f" ({', '.join(rest)})" if rest else "")


def step(number: int, call: dict[str, Any]) -> str:
    pause = f"через {call['delay']} с: " if call["delay"] else ""
    stop = "" if call["expect"] is None else f". Если в ответе нет «{shown(call['expect'])}», остановиться"
    return f"{number}. {pause}{action(call['method'], call['params'])}{stop}"


def notice(chain: dict[str, Any]) -> str:
    calls = chain["calls"]
    return "\n\n".join([
        "**Действия в Telegram от имени Андрея**",
        f"Зачем, со слов Loylex: {shown(chain['purpose'])}",
        "\n".join(step(number, call) for number, call in enumerate(calls, 1)),
        details("Точные вызовы", code_block("json", json.dumps(calls, ensure_ascii=False, indent=2))),
    ])
