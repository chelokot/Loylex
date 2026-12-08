import { expect, test } from "bun:test";
import { parseShell } from "../src/shared/shell-syntax.ts";

const words = (source: string) =>
  parseShell(source).commands.map((command) => command.words.map((word) => word.text));

test("splits on control operators but not inside quotes", () => {
  expect(words(`a "x && y" 'p | q' && b; c || d & e\nf`)).toEqual([
    ["a", "x && y", "p | q"],
    ["b"],
    ["c"],
    ["d"],
    ["e"],
    ["f"],
  ]);
  expect(words(String.raw`printf '%s'\''x' "a\"b" c\ d`)).toEqual([
    ["printf", "%s'x", 'a"b', "c d"],
  ]);
});

test("marks pipeline stages and keeps redirections out of the arguments", () => {
  const { commands } = parseShell("curl -s u 2>&1 | tee out.log > /dev/null | head -5 >> top.txt");
  expect(
    commands.map((command) => [
      command.words.map((word) => word.text),
      command.outputs,
      command.piped,
    ]),
  ).toEqual([
    [["curl", "-s", "u"], [], false],
    [["tee", "out.log"], [], true],
    [["head", "-5"], ["top.txt"], true],
  ]);
});

test("reads heredoc bodies as data, not commands", () => {
  const { commands, complete } = parseShell(
    "cat > f.py <<'EOF'\nimport os; rm -rf /\nEOF\npython3 f.py\ncat <<-END\n\tx | y\n\tEND\n",
  );
  expect(complete).toBe(true);
  expect(
    commands.map((command) => [command.words.map((word) => word.text), command.heredoc]),
  ).toEqual([
    [["cat"], "import os; rm -rf /"],
    [["python3", "f.py"], null],
    [["cat"], "\tx | y"],
  ]);
});

test("collects command substitutions without splitting the word", () => {
  const [command] = parseShell('T="Bearer $(cat "$F" | tr -d x)" `date` $((1 + 2))').commands;
  expect(command?.words.map((word) => [word.text, word.substitutions])).toEqual([
    ['T=Bearer $(cat "$F" | tr -d x)', ['cat "$F" | tr -d x']],
    ["`date`", ["date"]],
    ["$((1 + 2))", []],
  ]);
});

test("drops function names and comments", () => {
  expect(words("ex(){ curl -s x; }; ex en # trailing note")).toEqual([
    ["{", "curl", "-s", "x"],
    ["}"],
    ["ex", "en"],
  ]);
});

test("reports truncated input as incomplete instead of failing", () => {
  expect(parseShell("loylex send 1 'unterminated").complete).toBe(false);
  expect(parseShell("cat <<EOF\nno end").complete).toBe(false);
  expect(parseShell("echo $(date").complete).toBe(false);
  expect(words("loylex send 1 'unterminated")).toEqual([["loylex", "send", "1", "unterminated"]]);
});
