"use strict";

// The Archive page (extension/archive-page.js) while the saved contexts can't be read (#583): the archive is stored
// with them, so the page says so where the archived contexts would be listed, and is back by itself.
// tests/test_archive.js has the archive itself, and tests/e2e/scenarios/contexts-not-read.mjs the page in Firefox.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const {source, settle} = require("./helpers/firefox");
const {pageContext, fullText} = require("./helpers/i18n");

const REFUSALS = {
  en: "Your saved contexts could not be read just now. They are still stored, so don't remove Context Tree. Free some disk space or restart your browser, then try again.",
  pl: "Nie udało się teraz odczytać zapisanych kontekstów. Nadal są zapisane, więc nie usuwaj Context Tree. Zwolnij miejsce na dysku lub uruchom przeglądarkę ponownie i spróbuj jeszcze raz.",
};
const ARCHIVED = [
  {
    id: "old",
    name: "Old trip",
    note: "",
    archivedAt: Date.UTC(2026, 10, 1),
    tabs: [{id: "o1", parentId: null, title: "Flights", url: "https://example.com/flights", note: ""}],
  },
];

class Node {
  constructor(tag = "div") {
    this.tagName = tag;
    this.children = [];
    this.textContent = "";
    this.hidden = false;
    this.value = "";
    this.style = {setProperty() {}};
  }
  append(...items) {
    this.children.push(...items);
  }
  replaceChildren(...items) {
    this.children = items;
  }
  remove() {
    this.parent.children = this.parent.children.filter(child => child !== this);
  }
  setAttribute() {}
  focus() {}
}

// The page as it loads, with a background whose store refuses with the code in `store.refuses`.
async function archivePage({locale = "en", refuses = "contextsNotRead"} = {}) {
  const store = {refuses};
  const elements = new Map();
  const get = id => elements.get(id) ?? elements.set(id, new Node()).get(id);
  // As archive.html has it.
  get("archive-empty").textContent = "Loading…";
  const notice = get("page-notice");
  notice.append = line => {
    line.parent = notice;
    notice.children.push(line);
  };
  const timers = [];
  const sent = [];
  const sandbox = pageContext(
    {
      document: {getElementById: get, createElement: tag => new Node(tag), activeElement: null},
      window: {addEventListener() {}},
      performance,
      requestAnimationFrame: () => 0,
      setTimeout: (run, ms) => timers.push({run, ms}),
      clearTimeout: id => {
        if (id) timers[id - 1] = null;
      },
      Intl,
      browser: {
        runtime: {
          sendMessage: async message => {
            sent.push(message.method);
            if (store.refuses) return {ok: false, error: REFUSALS.en, code: store.refuses};
            return {
              ok: true,
              result: message.method === "archive.list" ? structuredClone(ARCHIVED) : {name: "Old trip"},
            };
          },
        },
        storage: {onChanged: {addListener() {}}},
      },
    },
    locale,
  );
  for (const file of ["search-match.js", "page-notice.js", "archive-page.js"]) {
    vm.runInContext(source(file), sandbox, {filename: file});
  }
  await settle();
  return {
    get,
    store,
    sent,
    run: code => vm.runInContext(code, sandbox),
    notice: () => notice.children.map(line => line.textContent),
    delays: () => timers.flatMap(timer => (timer ? [timer.ms] : [])),
    listed: () => get("archive-list").children.map(row => fullText(row.children[0].children[0])),
    async elapse() {
      for (const [index, timer] of [...timers.entries()]) {
        if (!timer) continue;
        timers[index] = null;
        timer.run();
      }
      await settle();
    },
  };
}

test("the Archive page says that the saved contexts can't be read where it lists them, not that it is loading (#583)", async () => {
  for (const locale of ["en", "pl"]) {
    const h = await archivePage({locale});
    assert.deepEqual(h.notice(), [REFUSALS[locale]], locale);
    assert.equal(h.get("archive-empty").hidden, true, "no line says Loading…");
    assert.equal(h.get("archive-list").hidden, true);
    assert.equal(h.get("archive-status").textContent, "", "not as a message above the list as well");
    assert.deepEqual(h.delays(), [5000], "it asks again by itself");
  }
});

test("the Archive page is back by itself once the saved contexts are read, with what was typed in its search (#583)", async () => {
  const h = await archivePage();
  h.get("archive-search").value = "trip";
  const [line] = h.get("page-notice").children;
  await h.elapse();
  assert.deepEqual(h.sent, ["archive.list", "archive.list"]);
  assert.equal(h.get("page-notice").children[0], line, "the same line: a screen reader does not read it again");
  assert.deepEqual(h.delays(), [5000]);

  h.store.refuses = null;
  await h.elapse();
  assert.deepEqual(h.notice(), []);
  assert.deepEqual(h.listed(), ["Old trip"]);
  assert.deepEqual([h.get("archive-list").hidden, h.get("archive-empty").hidden], [false, true]);
  assert.equal(h.get("archive-search").value, "trip");
  assert.deepEqual(h.delays(), [], "and it stops asking");
});

test("an action of the Archive page that is refused for the saved contexts brings the notice in place of the list (#583)", async () => {
  // Chrome can start its background again under an open page.
  const h = await archivePage({refuses: null});
  assert.deepEqual([h.notice(), h.listed()], [[], ["Old trip"]]);
  h.store.refuses = "contextsNewer";
  await h.run(`restore({id: "old", name: "Old trip"}, false)`);
  assert.equal(h.notice().length, 1);
  assert.equal(h.get("archive-list").hidden, true, "what it lists can't be restored, opened or deleted now");
  assert.equal(h.get("archive-status").textContent, "");
  h.store.refuses = null;
  await h.elapse();
  assert.deepEqual([h.notice(), h.get("archive-list").hidden, h.listed()], [[], false, ["Old trip"]]);
});
