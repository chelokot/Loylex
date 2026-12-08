import { expect, test } from "bun:test";
import { commandActivity } from "../src/agent/command-activity.ts";

const label = (command: string) => {
  const activity = commandActivity(command);
  return (
    activity && (activity.detail === null ? activity.verb : `${activity.verb} '${activity.detail}'`)
  );
};

test("names the main command behind cd, env, timeout and other wrappers", () => {
  expect(
    label(
      "cd ~/vh && mkdir -p out && timeout 60 curl -s https://thunderstore.io/api/v1/package/?x=1 -o out/p.json",
    ),
  ).toBe("Fetched 'thunderstore.io/api/v1/package'");
  expect(
    label(
      "cd ~/rl && MUJOCO_GL=egl OMP_NUM_THREADS=1 setsid nohup ~/rl-venv/bin/python -I record.py a.zip > rec.log 2>&1",
    ),
  ).toBe("Ran Python 'record.py'");
  expect(label("sudo -u loylex env -u HOME /usr/bin/time -f %e git -C ~/src status --short")).toBe(
    "Checked git 'status'",
  );
});

test("prefers the command that matters over the reads, listings and cleanup around it", () => {
  expect(
    label(
      "cd ~ && mkdir -p vh && curl -s https://thunderstore.io/c/valheim/api/v1/package/ -o vh/pk.json; ls -la vh/pk.json; python3 -I -c \"import json; print(len(json.load(open('vh/pk.json'))))\"",
    ),
  ).toBe("Fetched 'thunderstore.io/c/valheim/api/v1/package'");
  expect(label("loylex query messages search '{}' > ~/q.json; rm -f ~/q.json")).toBe(
    "Searched archive 'messages'",
  );
  expect(
    label(
      "cat > /tmp/r.md <<'EOF'\nПривет | всем; `x`\nEOF\nloylex send -1001756869879 \"$(cat /tmp/r.md)\" --reply-to 5",
    ),
  ).toBe("Sent message '$(cat /tmp/r.md)'");
  expect(
    label("loylex send -1001 '**Готово**: PR #43 смержен\n\nДетали ниже' --reply-to 7 --thread 9"),
  ).toBe("Sent message 'Готово: PR 43 смержен'");
});

test("treats later pipeline stages as filters of the first one", () => {
  expect(
    label(
      "curl -s https://api.github.com/repos/a/b | python3 -I -c 'import json,sys; print(json.load(sys.stdin))' | head -5",
    ),
  ).toBe("Fetched 'api.github.com/repos/a/b'");
  expect(label("cat src/a.ts | grep -n foo | wc -l")).toBe("Read 'src/a.ts'");
  expect(label("echo '{}' | python3 -c 'import sys; print(sys.stdin.read())'")).toBe("Ran Python");
});

test("describes reading, searching and editing files", () => {
  expect(label("sed -n 40,70p /workspace/Loylex/skills/telegram/SKILL.md")).toBe(
    "Read '/workspace/Loylex/skills/telegram/SKILL.md'",
  );
  expect(label("head -n 20 a.txt b.txt c.txt")).toBe("Read 'a.txt +2'");
  expect(label("grep -rn -A3 'toolActivity' src tests | head -30")).toBe(
    "Searched files for 'toolActivity'",
  );
  expect(label("rg -e 'a|b' src")).toBe("Searched files for 'a|b'");
  expect(label("sed -i 's/a/b/' src/x.ts")).toBe("Edited 'src/x.ts'");
  expect(label("find skills -maxdepth 2 -name SKILL.md")).toBe("Found files 'skills/**/SKILL.md'");
  expect(label("echo hi >> notes.txt")).toBe("Wrote 'notes.txt'");
});

test("describes git, packages, tests and scripts", () => {
  expect(label("git clone -q --depth 1 https://github.com/ExposedCat/lifebox-tg.git")).toBe(
    "Cloned 'github.com/ExposedCat/lifebox-tg'",
  );
  expect(
    label('git add -A && git commit -qm "Describe tools\n\nBody" && git push -q -u origin tools'),
  ).toBe("Pushed 'tools'");
  expect(label("git add -A && git commit -q -F - <<'EOF'\nShip it\n\nBody\nEOF")).toBe(
    "Committed 'Ship it'",
  );
  expect(label("~/venv/bin/pip install -q --index-url https://x torch torchvision")).toBe(
    "Installed 'torch +1'",
  );
  expect(label("python3 -m pip install requests")).toBe("Installed 'requests'");
  expect(label("pip show idna")).toBe("Ran 'pip show'");
  expect(label("cd /workspace/Loylex; timeout 900 bun run check 2>&1 | tail -8")).toBe(
    "Ran tests 'check'",
  );
  expect(label("bun test tests/a.test.ts")).toBe("Ran tests");
  expect(label("node e2e.mjs https://x.y")).toBe("Ran Node 'e2e.mjs'");
  expect(label("python3 - <<'E'\nimport os\nprint(os.getcwd())\nE")).toBe("Ran Python");
  expect(label("bash -lc 'cd x && npm install left-pad'")).toBe("Installed 'left-pad'");
  expect(label("./ctx.sh 869948 0 2 2>/dev/null | cut -c1-200")).toBe("Ran 'ctx.sh'");
});

test("calls out requests that change something remotely", () => {
  expect(
    label("curl -s -X PUT http://loylex-bridge:8787/v1/github/repos/o/r/pulls/3/merge -d '{}'"),
  ).toBe("Called GitHub API 'PUT repos/o/r/pulls/3/merge'");
  expect(
    label("curl -s https://api.example.com/graphql -H 'content-type: application/json' -d '{}'"),
  ).toBe("Posted to 'api.example.com/graphql'");
  expect(label("curl -sG https://en.wikipedia.org/w/api.php --data-urlencode action=query")).toBe(
    "Fetched 'en.wikipedia.org/w/api.php'",
  );
  expect(label("curl -s -G https://en.wikipedia.org/w/api.php --data-urlencode action=query")).toBe(
    "Fetched 'en.wikipedia.org/w/api.php'",
  );
});

test("shows what an archive or memory query asks for", () => {
  expect(
    label(
      `cd /workspace/Loylex; for w in vorp pord ворп; do echo "== $w"; loylex query messages search "{\\"filter\\": {\\"and\\": [{\\"terms\\": {\\"field\\": \\"chat_id\\", \\"values\\": [-1001756869879]}}, {\\"text\\": {\\"field\\": \\"text\\", \\"query\\": \\"$w\\"}}]}, \\"limit\\": 8}" 2>&1 | head -20; done`,
    ),
  ).toBe(`Searched archive 'messages chat_id=-1001756869879 text~"{vorp,pord,ворп}"'`);
  expect(
    label(
      `loylex query messages query '{"filter": {"or": [{"range": {"field": "message_id", "min": 5000}}, {"not": {"exists": {"field": "text"}}}]}, "limit": 200}'`,
    ),
  ).toBe(`Queried archive 'messages (message_id≥5000 or not has text)'`);
  expect(
    label(
      `loylex query events aggregate '{"filter": {"range": {"field": "at", "min": "2026-12-01", "max": "2026-12-08"}}, "aggs": {}}'`,
    ),
  ).toBe(`Aggregated archive 'events 2026-12-01≤at≤2026-12-08'`);
  expect(label(`loylex query messages documents '{"ids": ["-100:1", "-100:2"]}'`)).toBe(
    "Read archive 'messages -100:1 +1'",
  );
  expect(label("loylex query messages search @/tmp/q.json")).toBe(
    "Searched archive 'messages q.json'",
  );
  expect(label(`loylex memory query "select text from turns where seq > ?" '[5]'`)).toBe(
    "Queried memory 'select text from turns where seq > ?'",
  );
});

test("summarizes loops and waits", () => {
  expect(label('for p in a b c; do curl -s "https://thunderstore.io/api/package/$p/"; done')).toBe(
    "Fetched 'thunderstore.io/api/package/{a,b,c}'",
  );
  expect(label("for i in 1 2; do curl -s https://x.org/api; done")).toBe("Fetched 'x.org/api ×2'");
  expect(
    label('until ! pgrep -f "bun run check" >/dev/null; do sleep 3; done; tail -15 out.log'),
  ).toBe("Waited for 'bun run check'");
  expect(label("while true; do sleep 5; done")).toBe("Waited for");
});

test("looks inside command substitutions and nested shells", () => {
  expect(label('sha=$(git rev-parse HEAD); echo "$sha"')).toBe("Checked git 'rev-parse HEAD'");
  expect(
    label(
      "timeout 300 bash -c 'until loylex approve status abc | grep -q done; do sleep 10; done'",
    ),
  ).toBe("Waited for 'abc'");
  expect(label('ex(){ curl -s "https://$1.wikipedia.org/wiki/$2"; }; ex en Kyiv')).toBe(
    "Fetched '$1.wikipedia.org/wiki/$2'",
  );
});

test("leaves commands without anything to describe to the caller", () => {
  expect(commandActivity("")).toBeNull();
  expect(commandActivity("export A=1; set -e; true")).toBeNull();
  expect(label("cd ~/src")).toBe("Changed directory '~/src'");
});
