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

// ---------- For the pages that show nothing else about the saved contexts (Archive, Settings, #583) ----------

// A page with the notice for saved contexts that can't be read, a clock, and the listeners of its window.
function contextsNotice() {
  const listeners = [];
  const timers = [];
  const frames = [];
  const state = {now: 1000, asked: 0};
  const element = {
    children: [],
    append(line) {
      element.children.push(line);
    },
  };
  const line = () => ({
    textContent: "",
    remove() {
      element.children = element.children.filter(child => child !== this);
    },
  });
  const sandbox = vm.createContext({
    document: {createElement: line},
    window: {addEventListener: (type, listener) => listeners.push({type, listener})},
    performance: {now: () => state.now},
    requestAnimationFrame: run => frames.push(run),
    setTimeout: (run, ms) => timers.push({run, ms}),
    clearTimeout: id => {
      if (id) timers[id - 1] = null;
    },
  });
  vm.runInContext(source("page-notice.js"), sandbox);
  sandbox.element = element;
  sandbox.ask = () => state.asked++;
  const run = code => vm.runInContext(code, sandbox);
  run("const shown = createContextsNotice(element, ask)");
  // An event as the window gets it. False when the guard stopped it.
  const fire = (type, extra = {}) => {
    let stopped = false;
    const event = {type, detail: 1, screenX: 10, screenY: 10, timeStamp: state.now, ...extra};
    event.preventDefault = event.stopPropagation = () => {
      stopped = true;
    };
    for (const item of listeners) if (item.type === type) item.listener(event);
    return !stopped;
  };
  return {
    run,
    state,
    fire,
    lines: () => element.children.map(child => child.textContent),
    delays: () => timers.flatMap(timer => (timer ? [timer.ms] : [])),
    // The frame that shows a change has been drawn.
    draw: () => {
      for (const frame of frames.splice(0)) frame();
    },
    elapse: () => {
      for (const [index, timer] of [...timers.entries()]) {
        if (!timer) continue;
        timers[index] = null;
        timer.run();
      }
    },
  };
}

test("the notice for saved contexts that can't be read asks again every five seconds, until a request works (#583)", () => {
  const h = contextsNotice();
  assert.equal(h.run("shown.isShown()"), false);
  h.run(`shown.show({message: "Not read.", code: "contextsNotRead"})`);
  assert.deepEqual([h.lines(), h.delays(), h.run("shown.isShown()")], [["Not read."], [5000], true]);
  h.elapse();
  assert.equal(h.state.asked, 1);
  assert.deepEqual(h.delays(), [], "the answer arms it again");
  h.run(`shown.show({message: "Not read.", code: "contextsNotRead"})`);
  assert.deepEqual([h.lines(), h.delays()], [["Not read."], [5000]]);
  h.run("shown.show()");
  assert.deepEqual([h.lines(), h.delays(), h.run("shown.isShown()")], [[], [], false]);
});

test("when the notice comes or goes, a press of a mouse that did not move does nothing for a moment (#583)", () => {
  for (const change of ["comes", "goes"]) {
    const h = contextsNotice();
    const show = () => h.run(`shown.show({message: "Not read."})`);
    h.fire("mousemove");
    if (change === "goes") {
      show();
      h.draw();
      h.state.now += 5000;
      h.run("shown.show()");
    } else show();
    // Before the frame that shows it, and for 600 ms after it.
    assert.equal(h.fire("mousedown"), false, change);
    assert.equal(h.fire("mouseup"), false);
    assert.equal(h.fire("click"), false, "the click of that press");
    h.draw();
    h.state.now += 599;
    assert.equal(h.fire("mousedown"), false);
    assert.equal(h.fire("click"), false);
    assert.equal(h.fire("click", {detail: 0}), true, "Enter on a button is no press");
    h.state.now += 1;
    assert.equal(h.fire("mousedown"), true, "seen for long enough");
    assert.equal(h.fire("click"), true);

    // A mouse that moves after the change is aimed at what is there now.
    const moved = contextsNotice();
    moved.fire("mousemove");
    moved.run(`shown.show({message: "Not read."})`);
    moved.draw();
    moved.state.now += 100;
    assert.equal(moved.fire("mousemove"), true, "the same place is no move");
    assert.equal(moved.fire("mousedown"), false);
    moved.fire("mousemove", {screenX: 11});
    assert.equal(moved.fire("mousedown"), true);
    assert.equal(moved.fire("click"), true);
  }
});

test("a notice with the same words is no change, and holds no mouse (#583)", () => {
  const h = contextsNotice();
  h.fire("mousemove");
  h.run(`shown.show({message: "Not read."})`);
  h.draw();
  h.state.now += 5000;
  h.run(`shown.show({message: "Not read."})`);
  assert.equal(h.fire("mousedown"), true);
  assert.equal(h.fire("click"), true);
});
