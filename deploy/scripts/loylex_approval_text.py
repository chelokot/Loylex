import html
import re


def escaped(text: str) -> str:
    return re.sub(r"([\\`*_\[\]<>&#|~!(){}$])", r"\\\1", text)


def code_block(language: str, text: str) -> str:
    fence = "`" * max(3, 1 + max((len(run) for run in re.findall(r"`+", text)), default=0))
    return f"{fence}{language}\n{text}\n{fence}"


def details(summary: str, body: str) -> str:
    return f"<details><summary>{html.escape(summary)}</summary>\n\n{body}\n\n</details>"
