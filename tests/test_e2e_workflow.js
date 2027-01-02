"use strict";

const assert = require("node:assert/strict");
const {spawnSync} = require("node:child_process");
const {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {test} = require("node:test");

const ROOT = join(__dirname, "..");
const read = path => readFileSync(join(ROOT, path), "utf8");
const workflow = read(".github/workflows/e2e.yml");

/** The list under a key such as `paths:`, without its quotes. */
function list(text, key) {
  const lines = text.split("\n");
  const start = lines.findIndex(line => line.trim() === `${key}:`);
  assert.ok(start >= 0, `no ${key}`);
  const items = [];
  for (const line of lines.slice(start + 1)) {
    const item = /^\s+- "?([^"]+)"?$/.exec(line);
    if (!item) break;
    items.push(item[1]);
  }
  return items;
}

test("every Firefox scenario runs in a workflow, by the command that runs them on a developer's computer", () => {
  assert.match(workflow, /^ {8}run: scripts\/test\.sh e2e-all$/m);
  const script = read("scripts/test.sh");
  const body = /^run_e2e_all\(\) \{\n([\s\S]*?)\n\}/m.exec(script)[1];
  assert.match(body, /node tests\/e2e\/vm\.mjs run --all /);
  assert.match(body, /--retry 1 /, "once more, and no more often");
  assert.match(body, /\$\{GITHUB_STEP_SUMMARY:\+--summary "\$GITHUB_STEP_SUMMARY"\}/);
  assert.match(script, /^ {4}e2e-all\) run_e2e_all ;;$/m);
  // Firefox runs in the container there too, and nothing leaves a scenario out or lets a failure pass.
  assert.doesNotMatch(workflow, /install_firefox\.sh "|FIREFOX_BIN|drive\.mjs|continue-on-error|--skip|\|\| true/);
  assert.doesNotMatch(body, /\|\|/);
});

test("the scenarios run for a pull request that can change their result, for main, and on demand", () => {
  assert.match(workflow, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n/m);
  assert.match(workflow, /^ {2}workflow_dispatch:$/m);
  const paths = list(workflow, "paths");
  for (const path of [
    "extension/**",
    "tests/e2e/**",
    "tests/vm/**",
    "native-rs/**",
    "scripts/test.sh",
    "mise.toml",
    ".github/workflows/e2e.yml",
  ]) {
    assert.ok(paths.includes(path), `a change to ${path} runs the scenarios`);
  }
  // What the image and the native host are made from (tests/e2e/vm.mjs, tests/e2e/image/prepare.sh).
  const image = /files: \[\.\.\.own, ("[^\]]+")\]/.exec(read("tests/e2e/vm.mjs"))[1];
  for (const file of image.match(/[\w/.]+/g)) assert.ok(paths.includes(`tests/${file}`), file);
  const host = /find ([\w./ -]+) -type f -print0/.exec(read("tests/e2e/image/prepare.sh"))[1];
  for (const folder of host.split(" ")) assert.ok(paths.includes(`${folder}/**`), folder);
  // What scenarios use from outside tests/e2e.
  const outside = new Set();
  for (const file of readdirSync(join(ROOT, "tests/e2e/scenarios"))) {
    const text = read(`tests/e2e/scenarios/${file}`);
    for (const [, path] of text.matchAll(/"\.\.\/\.\.\/\.\.\/([\w./-]+)"/g)) outside.add(path);
    for (const [, path] of text.matchAll(/"((?:bridge|scripts|api|alfred|docs|chrome)\/[\w./-]+)"/g)) outside.add(path);
  }
  assert.deepEqual([...outside].sort(), ["bridge/sidebery.py", "scripts/release.js"]);
  for (const path of ["bridge/**", "pyproject.toml", "uv.lock", "scripts/release.js"]) assert.ok(paths.includes(path));
});

test("the workflow can only read, gives way to a newer run, ends by itself, and pins what the others pin", () => {
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m);
  assert.equal(workflow.match(/permissions:/g).length, 1, "no job asks for more");
  assert.doesNotMatch(workflow, /secrets\.|github\.token|GH_TOKEN/);
  assert.match(workflow, /^concurrency:\n {2}group: e2e-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: true\n/m);
  assert.match(workflow, /^ {4}timeout-minutes: \d+$/m);
  const chrome = read(".github/workflows/chrome.yml");
  const uses = text => [...text.matchAll(/uses: (\S+@[0-9a-f]{40} # v[\d.]+)$/gm)].map(([, action]) => action).sort();
  assert.deepEqual(uses(workflow), uses(chrome));
  assert.equal(workflow.match(/uses: /g).length, uses(workflow).length, "every action is pinned to a commit");
  const mise = text => /^ {10}version: (\S+)$/m.exec(text)[1];
  assert.equal(mise(workflow), mise(chrome));
  // As many scenarios at once as the workflow says, and two anywhere else.
  const places = env =>
    spawnSync(process.execPath, ["-e", 'import("./tests/vm/docker.mjs").then(vm => console.log(vm.MAX_FIREFOXES))'], {
      cwd: ROOT,
      encoding: "utf8",
      env: {...process.env, CT_MAX_FIREFOXES: env},
    }).stdout.trim();
  const most = /^ {6}CT_MAX_FIREFOXES: "(\d)"$/m.exec(workflow)[1];
  assert.deepEqual([places(most), places(""), places("many")], [most, "2", "2"]);
  assert.match(read("scripts/test.sh"), /--jobs "\$\{CT_MAX_FIREFOXES:-2\}" /);
  // The name of the check, which a ruleset would require.
  assert.match(workflow, /^name: Firefox scenarios$/m);
  assert.match(workflow, /^ {2}e2e:\n {4}name: Firefox scenarios$/m);
});

/** The shell script of the step named `name`. */
function stepScript(name) {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`      - name: ${name}`);
  assert.ok(start >= 0, `e2e.yml has no step named "${name}"`);
  const run = lines.indexOf("        run: |", start);
  const length = lines.slice(run + 1).findIndex(line => line && !line.startsWith(" ".repeat(10)));
  return lines
    .slice(run + 1, length < 0 ? undefined : run + 1 + length)
    .map(line => line.slice(10))
    .join("\n");
}

test("a run that did not pass leaves its report and screenshots, and nothing else is uploaded", t => {
  const upload = /uses: actions\/upload-artifact@[\s\S]*?\n(?= {6}- )/.exec(workflow)[0];
  assert.match(upload, /^ {10}path: tests\/e2e\/artifacts$/m);
  assert.equal(upload.match(/path:/g).length, 1);
  assert.ok(Number(/retention-days: (\d+)/.exec(upload)[1]) <= 7);
  assert.match(read(".gitignore"), /^tests\/e2e\/artifacts\/$/m, "so a checkout has nothing there before the run");

  const dir = mkdtempSync(join(tmpdir(), "ct-e2e-workflow-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const reports = {passed: {ok: true}, failed: {ok: false}, "failed-try1": {ok: false}, unknown: {ok: null}};
  for (const [name, report] of Object.entries(reports)) {
    mkdirSync(join(dir, "tests/e2e/artifacts", name), {recursive: true});
    writeFileSync(join(dir, "tests/e2e/artifacts", name, "report.json"), JSON.stringify(report));
    writeFileSync(join(dir, "tests/e2e/artifacts", name, "01-page.png"), "");
  }
  mkdirSync(join(dir, "tests/e2e/artifacts/no-report"));
  const script = stepScript("Keep the reports and screenshots of the runs that did not pass");
  const keep = () => spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {cwd: dir, encoding: "utf8"});
  const {status, stderr} = keep();
  assert.equal(status, 0, stderr);
  const kept = ["failed", "failed-try1", "no-report", "unknown"];
  assert.deepEqual(readdirSync(join(dir, "tests/e2e/artifacts")).sort(), kept);
  assert.deepEqual(readdirSync(join(dir, "tests/e2e/artifacts/failed")).sort(), ["01-page.png", "report.json"]);
  rmSync(join(dir, "tests"), {recursive: true});
  assert.equal(keep().status, 0, "also when no scenario ran");
});

test("a list of runs says what failed, what passed only when run again, and what is unknown", async () => {
  const {summarize} = await import("./e2e/vm.mjs");
  const ok = (seconds = 5) => ({mark: "ok", seconds, out: "/out", error: null});
  const fail = error => ({mark: "FAIL", seconds: 7, out: "/out", error});
  const all = summarize([
    {name: "b", tries: [ok(9)]},
    {name: "a", tries: [ok()]},
  ]);
  assert.deepEqual(
    {...all, markdown: all.markdown.split("\n")[0]},
    {
      failed: [],
      unknown: [],
      again: [],
      code: 0,
      lines: ["2 of 2 runs passed."],
      notes: [],
      markdown: "## Firefox scenarios: all 2 passed",
    },
  );
  assert.match(
    summarize([{name: "a", tries: [ok()]}], {seconds: 130, jobs: 2}).markdown,
    /^1 run in 2 min 10 s, 2 at a time\. /m,
  );
  assert.deepEqual(summarize([{name: "a", tries: [ok()]}]).lines, [], "a single run has said it already");

  const mixed = summarize(
    [
      {name: "steady", tries: [ok(3)]},
      {name: "broken", tries: [fail("Error: first"), fail("Error: 100% | <b>broken</b>")]},
      {name: "again", tries: [fail("Error: once"), ok(4)]},
      {name: "memory", tries: [{mark: "????", seconds: 2, out: "/out", error: "out of memory"}]},
    ],
    {browser: "chrome"},
  );
  assert.equal(mixed.code, 1);
  assert.deepEqual([mixed.failed, mixed.again, mixed.unknown], [["broken"], ["again"], ["memory"]]);
  assert.deepEqual(mixed.lines, [
    "2 of 4 runs passed.",
    "Failed: broken",
    "Passed only when run again: again",
    "Unknown, run again: memory",
  ]);
  assert.deepEqual(mixed.notes, [
    "::error title=Chrome scenario failed::broken: Error: 100%25 | <b>broken</b>",
    "::error title=Chrome scenario unknown::memory: out of memory",
    "::warning title=Chrome scenario passed only when run again::again: Error: once",
  ]);
  const markdown = mixed.markdown.split("\n");
  assert.equal(markdown[0], "## Chrome scenarios: 1 of 4 failed, 1 unknown, 1 passed only when run again");
  assert.ok(markdown.includes("| `broken` | 7 s, then 7 s | Error: 100% \\| \\<b>broken\\</b> |"), mixed.markdown);
  assert.ok(markdown.includes("| Scenario | Time | First failure |"));
  assert.ok(markdown.includes("| `again` | 7 s, then 4 s | Error: once |"), mixed.markdown);
  assert.ok(markdown.includes("| `memory` | 2 s | out of memory |"));
  assert.ok(!mixed.markdown.includes("steady` |"), "what passed at once is only counted");

  // A run that passed when run again does not fail the list, and one that is only unknown ends with its own code.
  assert.equal(summarize([{name: "again", tries: [fail("Error: once"), ok()]}]).code, 0);
  assert.equal(summarize([{name: "memory", tries: [{mark: "????", seconds: 2, error: "out of memory"}]}]).code, 3);
});

test("instructions say where all scenarios run", () => {
  assert.ok(read("CONTRIBUTING.md").includes(".github/workflows/e2e.yml"));
  for (const skill of ["implement-issue", "review-pr", "verify-extension"]) {
    assert.ok(read(`.agents/skills/${skill}/SKILL.md`).includes("Firefox scenarios"), skill);
  }
});
