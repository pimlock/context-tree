"use strict";

// Firefox keeps window and tab values with the session. Chrome keeps none and gives every window and tab a new
// ID when it brings them back. So the worker keeps a copy of the values in storage.local, next to hashes of each tab's address
// and title, and gives them back to the windows that it recognizes: after a restart, after the extension was reloaded, and
// after Reopen Closed Window. A window that it cannot tell for sure gets nothing.
//
// The hashes are enough to recognize a page, and don't tell which one it was.
//
// A window is {id, values, tabs: [{id, url, title, values}]}. Each open one has a key of its own, so that a change writes
// only its window. The index is {version, salt, open: [window ID], lost: [window]}. A window goes to `lost` when it closes,
// because the windows of a browser that quits close one by one before it is gone.

const BLANK_PAGES = new Set(["", "about:blank", "about:newtab", "chrome://newtab/"]);
const isBlankPage = ({url}) => BLANK_PAGES.has(url ?? "");
// Until a page has a title, Chrome shows its address, without the parts that the address bar leaves out.
const bareAddress = text =>
  text
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "");
const hasOwnTitle = ({url, title}) => Boolean(title) && !isBlankPage({url}) && bareAddress(title) !== bareAddress(url);
// Of the tabs in both windows together, how many must have found their counterpart, and by how much more than with any
// other window.
const MATCH_MIN = 0.5;
const MATCH_MARGIN = 0.2;
// Of two equally good windows, the one that closed this much later wins.
const LOST_LATER_MS = 5000;

// Up to this many steps, two lists are compared in full.
const ALIGN_LIMIT = 4_000_000;

// The first of one with the first of the other, and so on, wherever they are in the lists.
function pairCopies(saved, open, key) {
  const places = Map.groupBy(open, key);
  return saved.flatMap(tab => {
    const other = places.get(key(tab))?.shift();
    return other ? [[tab, other]] : [];
  });
}

// Pairs in order, as in a diff: the longest common sequence of both lists by `key`.
function alignTabs(saved, open, key) {
  let start = 0;
  while (start < saved.length && start < open.length && key(saved[start]) === key(open[start])) start++;
  let end = 0;
  const shorter = Math.min(saved.length, open.length) - start;
  while (end < shorter && key(saved.at(-1 - end)) === key(open.at(-1 - end))) end++;
  const middle = tabs => tabs.slice(start, tabs.length - end);
  const same = (from, to) => saved.slice(from, to).map((tab, index) => [tab, open.at(from + index)]);
  return [...same(0, start), ...alignRest(middle(saved), middle(open), key), ...(end ? same(-end) : [])];
}

function alignRest(saved, open, key) {
  if (!saved.length || !open.length) return [];
  if (saved.length * open.length > ALIGN_LIMIT) return pairCopies(saved, open, key);
  const [a, b] = [saved.map(key), open.map(key)];
  const lengths = Array.from({length: a.length + 1}, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const pairs = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) pairs.push([saved[i++], open[j++]]);
    else if (lengths[i + 1][j] >= lengths[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

// [[saved tab, open tab], …]. First tabs with the same ID and address, for a browser that kept running, then the same
// address and title in the same order, then the same address, then tabs that moved.
function matchTabs(saved, open) {
  const pairs = [];
  const used = new Set();
  const add = found => {
    for (const pair of found) {
      pairs.push(pair);
      for (const tab of pair) used.add(tab);
    }
  };
  const left = tabs => tabs.filter(tab => !used.has(tab));
  const openById = new Map(open.map(tab => [tab.id, tab]));
  add(saved.map(tab => [tab, openById.get(tab.id)]).filter(([tab, other]) => other && other.url === tab.url));
  add(alignTabs(left(saved), left(open), ({url, title}) => JSON.stringify([url, title])));
  add(alignTabs(left(saved), left(open), ({url}) => url));
  // Out of order, a page counts only if it is there once on both sides.
  const single = tabs => {
    const counts = new Map();
    for (const {url} of tabs) counts.set(url, (counts.get(url) ?? 0) + 1);
    return new Map(tabs.filter(tab => !isBlankPage(tab) && counts.get(tab.url) === 1).map(tab => [tab.url, tab]));
  };
  const moved = single(left(open));
  add([...single(left(saved))].flatMap(([url, tab]) => (moved.has(url) ? [[tab, moved.get(url)]] : [])));
  return pairs;
}

function compareWindows(saved, open) {
  const pages = tabs => tabs.filter(tab => !isBlankPage(tab));
  const [before, now] = [pages(saved.tabs), pages(open.tabs)];
  const total = before.length + now.length;
  // Most windows have little in common, which is quick to see.
  const shared = pairCopies(before, now, ({url}) => url).length;
  if (saved.id !== open.id && 2 * shared < MATCH_MIN * total) return {saved, open, pairs: [], score: 0};
  const pairs = matchTabs(saved.tabs, open.tabs);
  const score = total ? (2 * pairs.filter(([tab]) => !isBlankPage(tab)).length) / total : 0;
  const isSame = saved.id === open.id && pairs.some(([a, b]) => a.id === b.id);
  return {saved, open, pairs, score: isSame ? score + 1 : score};
}

// [{saved, open, pairs, score}] for the windows that can be told for sure.
function matchWindows(saved, open) {
  let candidates = saved
    .flatMap(window => open.map(other => compareWindows(window, other)))
    .filter(({score}) => score >= MATCH_MIN)
    .sort((a, b) => b.score - a.score || (b.saved.lostAt ?? 0) - (a.saved.lostAt ?? 0));
  const matches = [];
  const isClear = best =>
    candidates.every(other => {
      if (other === best || (other.saved !== best.saved && other.open !== best.open)) return true;
      if (best.score - other.score >= MATCH_MARGIN) return true;
      // An older copy of the same window, such as from before its context was parked and opened again.
      return other.open === best.open && (best.saved.lostAt ?? 0) - (other.saved.lostAt ?? 0) >= LOST_LATER_MS;
    });
  for (;;) {
    const best = candidates.find(isClear);
    if (!best) return matches;
    matches.push(best);
    candidates = candidates.filter(({saved, open}) => saved !== best.saved && open !== best.open);
  }
}

// `unlessGone(where)` is compat.js's: the catch of a task that nobody waits for, which reports its failure as the worker's
// own scripts do, unless it says that something is gone or that Chrome is quitting.
// biome-ignore lint/correctness/noUnusedVariables: compat.js, loaded after this one, uses it.
function sessionCopy(chrome, prefix, sessionKey, unlessGone) {
  const COPY_KEY = "ct.sessionCopy";
  // In storage.session: this run of the browser has its values. Empty again after a restart and a reload.
  const RESTORED_KEY = "ct.restored";
  const VERSION = 2;
  // As many closed windows and tabs as Chrome remembers.
  const LOST_LIMIT = 25;
  const LOST_MS = 7 * 24 * 60 * 60 * 1000;
  const SAVE_MS = 1000;
  const POLL_MS = 50;
  // Windows count as complete once nothing has changed in them for this long.
  const QUIET_MS = 300;
  const RESTORE_WAIT_MS = 5000;

  // One task at a time. The next one runs after a task that failed, and the failure goes to whoever queued the task.
  let queue = Promise.resolve();
  const inTurn = task => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const windowKey = id => `${COPY_KEY}.${id}`;
  // chrome.storage gives objects back with their keys in another order.
  const canonical = value =>
    JSON.stringify(value, (_key, item) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
        : item,
    );

  async function readIndex() {
    const index = (await chrome.storage.local.get(COPY_KEY))[COPY_KEY];
    return index?.version === VERSION ? index : {version: VERSION, salt: crypto.randomUUID(), open: [], lost: []};
  }

  // The index, with the windows in place of their IDs.
  async function readCopy() {
    const index = await readIndex();
    const stored = index.open.length ? await chrome.storage.local.get(index.open.map(windowKey)) : {};
    return {...index, open: index.open.flatMap(id => stored[windowKey(id)] ?? [])};
  }

  // Writes what differs from `before`, all at once, so that a crash leaves either the old copy or the new one.
  async function writeCopy(before, {open, lost, ...index}) {
    const values = {[COPY_KEY]: {...index, open: open.map(({id}) => id), lost}};
    const old = {[COPY_KEY]: {...before, open: before.open.map(({id}) => id)}};
    for (const window of before.open) old[windowKey(window.id)] = window;
    for (const window of open) values[windowKey(window.id)] = window;
    const changed = Object.entries(values).filter(([key, value]) => canonical(value) !== canonical(old[key]));
    if (changed.length) await chrome.storage.local.set(Object.fromEntries(changed));
    const gone = Object.keys(old).filter(key => !Object.hasOwn(values, key));
    if (gone.length) await chrome.storage.local.remove(gone);
  }

  // Text -> its hash. Only what the last windows had is kept.
  let hashes = new Map();
  async function hashOf(text, salt) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt} ${text}`));
    return btoa(String.fromCharCode(...new Uint8Array(bytes, 0, 12)));
  }
  // The windows with hashes for the addresses and titles of their tabs. Blank pages keep theirs, without a title.
  async function hashed(windows, salt) {
    const tabs = windows.flatMap(window => window.tabs).filter(tab => !isBlankPage(tab));
    const texts = [...new Set(tabs.flatMap(({url, title}) => [url, title]))];
    const known = hashes;
    hashes = new Map(await Promise.all(texts.map(async text => [text, known.get(text) ?? (await hashOf(text, salt))])));
    const now = hashes;
    return windows.map(window => ({
      ...window,
      tabs: window.tabs.map(tab =>
        isBlankPage(tab) ? {...tab, title: ""} : {...tab, url: now.get(tab.url), title: now.get(tab.title)},
      ),
    }));
  }
  const openWindows = async () =>
    (await chrome.windows.getAll({populate: true, windowTypes: ["normal"]}))
      .filter(window => !window.incognito)
      .map(({id, tabs}) => ({
        id,
        tabs: tabs.map(tab => ({id: tab.id, url: tab.url || tab.pendingUrl || "", title: tab.title ?? ""})),
      }));

  // The windows with their values, from storage.session. A window without any is not worth a copy.
  async function withValues(windows) {
    const stored = await chrome.storage.session.get(null);
    const byOwner = new Map();
    for (const [name, value] of Object.entries(stored)) {
      if (!name.startsWith(prefix)) continue;
      const [, kind, id, key] = name.slice(prefix.length).match(/^(window|tab)\.(\d+)\.(.*)$/) ?? [];
      if (!kind) continue;
      const owner = `${kind}.${id}`;
      byOwner.set(owner, {...byOwner.get(owner), [key]: value});
    }
    return windows
      .map(window => ({
        ...window,
        values: byOwner.get(`window.${window.id}`) ?? {},
        tabs: window.tabs.map(tab => ({...tab, values: byOwner.get(`tab.${tab.id}`) ?? {}})),
      }))
      .filter(({values, tabs}) => Object.keys(values).length || tabs.some(tab => Object.keys(tab.values).length));
  }

  const lose = (windows, lost) => {
    const lostAt = Date.now();
    return [...windows.map(window => ({...window, lostAt})), ...lost];
  };
  const recent = lost => lost.filter(({lostAt}) => Date.now() - lostAt < LOST_MS).slice(0, LOST_LIMIT);

  const snapshot = async (windows, salt) => hashed(await withValues(windows), salt);

  async function save() {
    const copy = await readCopy();
    const windows = await openWindows();
    const ids = new Set(windows.map(({id}) => id));
    const gone = copy.open.filter(({id}) => !ids.has(id));
    const lost = recent(gone.length ? lose(gone, copy.lost) : copy.lost);
    await writeCopy(copy, {...copy, open: await snapshot(windows, copy.salt), lost});
  }

  let saving = null;
  function saveSoon() {
    if (saving) return;
    saving = setTimeout(() => {
      saving = null;
      void inTurn(save).catch(unlessGone("session-copy.js: save the copy"));
    }, SAVE_MS);
  }

  async function giveBack(matches) {
    const values = {};
    const existing = await chrome.storage.session.get(null);
    const put = (kind, id, own) => {
      for (const [key, value] of Object.entries(own)) {
        const name = sessionKey(kind, id, key);
        if (!Object.hasOwn(existing, name)) values[name] = value;
      }
    };
    for (const {saved, open, pairs} of matches) {
      put("window", open.id, saved.values);
      for (const [from, to] of pairs) put("tab", to.id, from.values);
    }
    await chrome.storage.session.set(values);
  }

  // Waits until windows stop changing, and no longer than it takes for all saved ones to be there.
  async function settledWindows(isDone) {
    let [before, since] = ["", Date.now()];
    for (const start = Date.now(); ; await sleep(POLL_MS)) {
      const windows = await openWindows();
      if ((await isDone(windows)) || Date.now() - start > RESTORE_WAIT_MS) return windows;
      const now = JSON.stringify(windows.map(({id, tabs}) => [id, tabs.map(tab => [tab.id, tab.url])]));
      if (now !== before) [before, since] = [now, Date.now()];
      // A browser that has just started may have no window yet.
      else if (windows.length && Date.now() - since >= QUIET_MS) return windows;
    }
  }

  async function restore() {
    if ((await chrome.storage.session.get(RESTORED_KEY))[RESTORED_KEY]) return;
    const copy = await readCopy();
    const saved = lose(copy.open, copy.lost);
    if (saved.length) {
      const tabs = copy.open.reduce((sum, window) => sum + window.tabs.length, 0);
      const isBack = async windows =>
        tabs > 0 &&
        windows.reduce((sum, window) => sum + window.tabs.length, 0) >= tabs &&
        matchWindows(copy.open, await hashed(windows, copy.salt)).length === copy.open.length;
      const matches = matchWindows(saved, await hashed(await settledWindows(isBack), copy.salt));
      await giveBack(matches);
      // At once, so that a crash right after the start finds these windows in the copy too.
      const used = new Set(matches.map(match => match.saved));
      const lost = recent(saved.filter(window => !used.has(window)));
      await writeCopy(copy, {...copy, open: await snapshot(await openWindows(), copy.salt), lost});
    }
    await chrome.storage.session.set({[RESTORED_KEY]: true});
    saveSoon();
  }

  // Window ID -> {tabs, isTaken, done}: a window that opened while the browser runs, and may be a closed one coming back.
  const arriving = new Map();

  // Chrome creates the tabs of a closed window with their titles, which no other new tab has before its page loads. So a
  // window that only shows the same pages is not taken for the closed one.
  async function recognize(windowId, arrival) {
    const {lost, salt} = await readIndex();
    if (!lost.length) return;
    for (
      let [count, since] = [0, Date.now()];
      Date.now() - since < QUIET_MS && !arrival.isTaken;
      await sleep(POLL_MS)
    ) {
      if (arrival.tabs.length === count) {
        if (!arrival.tabs.some(hasOwnTitle) && Date.now() - since > 2 * POLL_MS) return;
      } else [count, since] = [arrival.tabs.length, Date.now()];
    }
    if (arrival.isTaken || !arrival.tabs.some(hasOwnTitle)) return;
    const [match] = matchWindows(lost, await hashed([{id: windowId, tabs: arrival.tabs}], salt));
    if (!match || match.pairs.some(([from, to]) => !isBlankPage(from) && from.title !== to.title)) return;
    await giveBack([match]);
    const copy = await readCopy();
    const others = copy.lost.filter(({id, lostAt}) => id !== match.saved.id || lostAt !== match.saved.lostAt);
    await writeCopy(copy, {...copy, open: await snapshot(await openWindows(), copy.salt), lost: others});
  }

  // After a failure the windows have the values that they had, or none, and whoever asks goes on.
  const restored = inTurn(restore).catch(unlessGone("session-copy.js: give the values back after a start"));
  // Has the browser start the worker right away, before anything asks for a value.
  chrome.runtime.onStartup.addListener(() => {});
  chrome.windows.onCreated.addListener(window => {
    if (window.incognito || window.type !== "normal") return;
    const arrival = {tabs: [], isTaken: false};
    arriving.set(window.id, arrival);
    arrival.done = restored
      .then(() => inTurn(save))
      .then(() => inTurn(() => recognize(window.id, arrival)))
      .catch(unlessGone("session-copy.js: recognize a window that opened"))
      .finally(() => {
        arriving.delete(window.id);
        saveSoon();
      });
  });
  chrome.tabs.onCreated.addListener(tab => {
    const url = tab.url || tab.pendingUrl || "";
    arriving.get(tab.windowId)?.tabs.push({id: tab.id, url, title: tab.title ?? ""});
    saveSoon();
  });
  chrome.tabs.onUpdated.addListener((_id, {url, title}) => {
    if (url !== undefined || title !== undefined) saveSoon();
  });
  chrome.tabs.onRemoved.addListener((_id, {isWindowClosing}) => {
    if (!isWindowClosing) saveSoon();
  });
  for (const event of [chrome.tabs.onMoved, chrome.tabs.onAttached, chrome.windows.onRemoved])
    event.addListener(saveSoon);

  return {
    owns: key => key.startsWith(COPY_KEY),
    saveSoon,
    // For a task that moves values of tabs, so that it runs after the values were given back.
    inTurn,
    // Until then, the values of the window and its tabs are not known.
    async ready(windowId) {
      await restored;
      await arriving.get(windowId)?.done;
    },
    // The extension opened this window itself, and says what it is.
    async take(windowId) {
      await restored;
      const arrival = arriving.get(windowId);
      if (arrival) arrival.isTaken = true;
    },
  };
}
