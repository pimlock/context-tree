"use strict";

// A page's notice (extension/page-notice.js): what keeps the sidebar or the palette from showing its content. The pages'
// own tests show when it comes and goes: tests/test_sidebar_tree.js and tests/test_palette.js.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const {source} = require("./helpers/firefox");

function notice() {
  const writes = [];
  class Line {
    #text = "";
    get textContent() {
      return this.#text;
    }
    set textContent(text) {
      writes.push(text);
      this.#text = text;
    }
    remove() {
      element.children = element.children.filter(child => child !== this);
    }
  }
  const element = {
    children: [],
    append(line) {
      element.children.push(line);
    },
  };
  const sandbox = vm.createContext({document: {createElement: () => new Line()}});
  vm.runInContext(source("page-notice.js"), sandbox);
  sandbox.element = element;
  const run = code => vm.runInContext(code, sandbox);
  run("const shown = createPageNotice(element)");
  return {run, writes, lines: () => element.children.map(line => line.textContent)};
}

test("a notice shows its text once, and a text that is shown already is not written again", () => {
  const {run, writes, lines} = notice();
  assert.deepEqual(lines(), [], "empty, so the page's CSS takes it out of view");
  run(`shown.show("contexts", "The contexts can't be read.")`);
  assert.deepEqual(lines(), ["The contexts can't be read."]);
  run(`shown.show("contexts", "The contexts can't be read.")`);
  assert.deepEqual(writes, ["The contexts can't be read."], "a screen reader would read it out again");
  run(`shown.show("contexts", "They are from a newer version.")`);
  assert.deepEqual(lines(), ["They are from a newer version."]);
  run(`shown.show("contexts")`);
  assert.deepEqual(lines(), []);
  run(`shown.show("contexts", "")`);
  assert.deepEqual(lines(), []);
});

test("notices of two kinds share the place, each on a line of its own", () => {
  const {run, lines} = notice();
  run(`shown.show("contexts", "One."); shown.show("saving", "Two.")`);
  assert.deepEqual(lines(), ["One.", "Two."]);
  run(`shown.show("contexts")`);
  assert.deepEqual(lines(), ["Two."]);
  run(`shown.show("contexts", "One again.")`);
  assert.deepEqual(lines(), ["Two.", "One again."]);
  run(`shown.show("saving")`);
  assert.deepEqual(lines(), ["One again."]);
});

test("a page tells the two refusals of the context store from every other failure, and asks again within its wait", () => {
  const {run} = notice();
  assert.equal(run(`refusesContexts({code: "contextsNotRead"})`), true);
  assert.equal(run(`refusesContexts({code: "contextsNewer"})`), true);
  assert.equal(run(`refusesContexts({code: "windowNotFound"})`), false);
  assert.equal(run(`refusesContexts(new Error("Storage failed"))`), false);
  assert.equal(run(`refusesContexts(undefined)`), false);
  // The background's names for them, and how long it waits before it tries a failed start again.
  assert.match(source("errors.js"), /error\?\.code === "contextsNotRead" \|\| error\?\.code === "contextsNewer"/);
  const [, retry] = /const CONTEXTS_RETRY_MS = (\d+);/.exec(source("context-store.js"));
  assert.ok(run("CONTEXTS_ASK_AGAIN_MS") <= Number(retry));
});
