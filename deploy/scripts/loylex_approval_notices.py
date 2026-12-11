import json
from typing import Any

import loylex_approval_kinds as kinds


RICH_MESSAGE_LIMIT = 32_768


def footer(state: str, exit_code: int | None, output: str) -> str:
    if state == "done":
        return "✅ Done" + ("" if exit_code is None else f" · exit {exit_code}")
    if state == "failed":
        detail = f"exit {exit_code}" if exit_code is not None else kinds.escaped(output.strip().splitlines()[-1][:300])
        return f"❌ Failed · {detail}"
    return {"executing": "✅ Approved, running", "approved": "👀 Approved on GitHub, waiting for merge",
            "rejected": f"❌ {kinds.escaped(output)}"}[state]


def notice_content(message: dict[str, Any]) -> str:
    return json.dumps([message.get("rich_message"), message.get("reply_markup")], sort_keys=True)
