"use strict";

// Maps the Firefox WebExtension APIs Context Tree uses onto Chrome's. Loaded before every other script, in pages and
// in the service worker. Declaring `browser` lexically shadows any `browser` global Chrome itself provides.
// biome-ignore lint/correctness/noUnusedVariables: the extension's scripts, loaded after this one, use it.
const browser = (() => {
  const inWorker = typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope;
  const MAX_RECENTLY_CLOSED = 25;
  const SESSION_PREFIX = "ct.session.";
  const ERROR_MARKER = "__contextTreeError";
  const NEW_TAB_PAGE = "chrome://newtab/";
  const showsNewTabPage = tab => [tab.url, tab.pendingUrl].includes(NEW_TAB_PAGE);
  // What this file refuses on purpose, because Chrome cannot do it: a stable code and the English text, as for the
  // extension's own errors in errors.js, to which the build adds these. So the worker does not report them, and the
  // pages translate them, with the `error_<code>` messages in chrome/messages.json.
  const REFUSALS = Object.freeze({
    closedTabNormalWindow: "A closed tab can be reopened only in a normal window.",
    containersUnavailable: "Containers are not available in Chrome.",
  });
  const refusal = code => Object.assign(new Error(REFUSALS[code]), {code, params: []});

  // For the catch of a call that this file goes on after: reports the failure as the worker's own scripts do, with
  // reportUnlessGone of errors.js, and goes on with `value`. That one says nothing when a tab or a window is gone or
  // Chrome is quitting, and puts any other failure in the console and in the list that error.list answers with.
  // errors.js loads after this file, so it is looked up when a call has failed. Where there is none, the failure goes to
  // the console, whatever it says: no page loads errors.js, and of these places a page runs only the one for its own
  // window, as its scripts call nothing else that has one.
  const unlessGone = (where, value) => error => {
    // biome-ignore lint/correctness/noUndeclaredVariables: errors.js, which the worker loads after this file, has it.
    if (typeof reportUnlessGone === "function") return reportUnlessGone(where, value)(error);
    console.error(`Context Tree: ${where}:`, error);
    return value;
  };

  const extend = (target, overrides) =>
    new Proxy(target ?? {}, {
      get: (object, name) => {
        if (Object.hasOwn(overrides, name)) return overrides[name];
        const value = object[name];
        return typeof value === "function" ? value.bind(object) : value;
      },
      has: (object, name) => Object.hasOwn(overrides, name) || name in object,
    });

  // Chrome passes sendResponse instead of using the listener's returned promise; a rejection is sent as a marker the
  // sending side turns back into an error, as Firefox rejects the sender's promise.
  function promiseMessageEvent(event) {
    const wrapped = new WeakMap();
    return {
      addListener(listener) {
        const callback = (message, sender, sendResponse) => {
          const result = listener(message, sender);
          if (!result || typeof result.then !== "function") return false;
          result.then(sendResponse, error => sendResponse({[ERROR_MARKER]: String(error?.message ?? error)}));
          return true;
        };
        wrapped.set(listener, callback);
        event.addListener(callback);
      },
      removeListener: listener => event.removeListener(wrapped.get(listener)),
      hasListener: listener => wrapped.has(listener) && event.hasListener(wrapped.get(listener)),
    };
  }

  async function sendMessage(...args) {
    const reply = await chrome.runtime.sendMessage(...args);
    if (reply && typeof reply === "object" && Object.hasOwn(reply, ERROR_MARKER)) throw new Error(reply[ERROR_MARKER]);
    return reply;
  }

  // Chrome tells a missing native host from one whose manifest does not allow the extension. Firefox has one message
  // for both, which the extension explains.
  const HOST_NOT_FOUND = new Set([
    "Specified native messaging host not found.",
    "Access to the specified native messaging host is forbidden.",
  ]);

  // Firefox fills port.error when a native host disconnects; Chrome only sets runtime.lastError during the event.
  function connectNative(name) {
    const port = chrome.runtime.connectNative(name);
    const onDisconnect = {
      addListener: listener =>
        port.onDisconnect.addListener(() => {
          const error = chrome.runtime.lastError;
          if (error) {
            const missing = HOST_NOT_FOUND.has(error.message);
            port.error = {message: missing ? `No such native application ${name}` : error.message};
          }
          listener(port);
        }),
    };
    return extend(port, {onDisconnect});
  }

  // Firefox keeps window and tab values in the session, including across restarts and Reopen Closed Window.
  // Chrome has no such store: these live in storage.session, which lasts until the browser quits, and a reopened
  // window or tab gets a new ID. session-copy.js, in the worker, finds the values of those that came back.
  const sessionKey = (kind, id, key) => `${SESSION_PREFIX}${kind}.${id}.${key}`;
  // Chrome's words for a window or a tab that is gone become Firefox's, which the extension knows from these values.
  // Any other failure stays Chrome's, for whoever asked.
  const asFirefox = (chromeText, firefoxText) => error => {
    if (error?.message !== chromeText) throw error;
    throw new Error(firefoxText);
  };
  const ensureWindow = id =>
    chrome.windows.get(id).catch(asFirefox(`No window with id: ${id}.`, `Invalid window ID: ${id}`));
  const copy =
    // biome-ignore lint/correctness/noUndeclaredVariables: session-copy.js, which only the worker loads, has it.
    inWorker && typeof sessionCopy === "function" ? sessionCopy(chrome, SESSION_PREFIX, sessionKey, unlessGone) : null;
  // A tab that Chrome unloads gets a new ID, and replaced-tabs.js, in the worker, moves its values to that one.
  const replaced =
    // biome-ignore lint/correctness/noUndeclaredVariables: replaced-tabs.js, which only the worker loads, has it.
    inWorker && typeof replacedTabs === "function" ? replacedTabs(chrome, SESSION_PREFIX, unlessGone, copy) : null;
  // A tab that has just got its ID has its values only once they are there.
  const ensureTab = async id => {
    const tab = await chrome.tabs.get(id).catch(asFirefox(`No tab with id: ${id}.`, `Invalid tab ID: ${id}`));
    await replaced?.arrived(id);
    return tab;
  };
  const sessionValues = (kind, ensure) => ({
    async set(id, key, value) {
      await ensure(id);
      if (kind === "window") await copy?.take(id);
      await chrome.storage.session.set({[sessionKey(kind, id, key)]: value});
      copy?.saveSoon();
    },
    async get(id, key) {
      const owner = await ensure(id);
      await copy?.ready(kind === "tab" ? owner.windowId : id);
      const name = sessionKey(kind, id, key);
      return (await chrome.storage.session.get(name))[name];
    },
    async remove(id, key) {
      await ensure(id);
      await chrome.storage.session.remove(sessionKey(kind, id, key));
      copy?.saveSoon();
    },
  });
  const windowValues = sessionValues("window", ensureWindow);
  const tabValues = sessionValues("tab", ensureTab);

  async function forgetValues(kind, id) {
    // A tab that closes right after it got this ID: its values are forgotten once they are under it.
    if (kind === "tab") await replaced?.arrived(id);
    const prefix = `${SESSION_PREFIX}${kind}.${id}.`;
    const stored = await chrome.storage.session.get(null);
    const keys = Object.keys(stored).filter(key => key.startsWith(prefix));
    if (keys.length) await chrome.storage.session.remove(keys);
  }
  if (inWorker) {
    // The windows of a Chrome that quits close one by one, and it then refuses every call.
    const forget = kind => id =>
      void forgetValues(kind, id).catch(unlessGone(`compat.js: forget the values of a closed ${kind}`));
    chrome.windows.onRemoved.addListener(forget("window"));
    chrome.tabs.onRemoved.addListener(forget("tab"));
  }

  // Chrome does not say in which window a tab closed, so the worker notes it as tabs close, for each new entry of Chrome's
  // list by session ID: {[sessionId]: [windowId, …]}. Chrome numbers the entries in the order the tabs closed. When it
  // lists fewer of them than closed, as for the tabs of a closing window, the entry gets every window it may be from.
  // Entries from before the browser started have none, as their windows are gone. The IDs, like this record, last until
  // Chrome quits.
  const CLOSED_TABS_KEY = "ct.closedTabWindows";
  // {id, windowId} of each closed tab that is not noted yet.
  const closedIn = [];
  // IDs of tabs that never left the new-tab page. Chrome does not list them when they close.
  const NEW_TABS_KEY = "ct.newTabs";
  // Tabs that were reopened in a window that is not theirs and close there. Their own window is still gone.
  const strayTabs = new Set();
  let noted = Promise.resolve();
  const sessionRecord = async key => (await chrome.storage.session.get(key))[key];
  const closedTabWindows = () => sessionRecord(CLOSED_TABS_KEY);

  async function noteClosedTabs() {
    const before = await closedTabWindows();
    const listed = (await chrome.sessions.getRecentlyClosed()).flatMap(({tab}) => (tab ? [tab.sessionId] : []));
    const newTabs = (await sessionRecord(NEW_TABS_KEY)) ?? [];
    const closedNewTabs = closedIn.filter(({id}) => newTabs.includes(id)).map(({id}) => id);
    if (closedNewTabs.length) {
      closedIn.splice(0, Infinity, ...closedIn.filter(({id}) => !newTabs.includes(id)));
      await chrome.storage.session.set({[NEW_TABS_KEY]: newTabs.filter(id => !closedNewTabs.includes(id))});
    }
    const added = listed.filter(id => !Object.hasOwn(before ?? {}, id)).sort((a, b) => a - b);
    // The event of a tab that is already listed can still be on its way, and is then what notes these entries.
    if (before && added.length > closedIn.length) return;
    const windows = closedIn.splice(0).map(({windowId}) => windowId);
    if (before && !added.length) return;
    const windowsOf = id => {
      if (!before) return [];
      return added.length === windows.length ? [windows[added.indexOf(id)]] : [...new Set(windows)];
    };
    const entries = listed.map(id => [id, before?.[id] ?? windowsOf(id)]);
    await chrome.storage.session.set({[CLOSED_TABS_KEY]: Object.fromEntries(entries)});
  }
  async function noteNewTab(id, isNew) {
    const newTabs = (await sessionRecord(NEW_TABS_KEY)) ?? [];
    if (newTabs.includes(id) === isNew) return;
    await chrome.storage.session.set({
      [NEW_TABS_KEY]: isNew ? [...newTabs, id] : newTabs.filter(other => other !== id),
    });
  }
  // A tab that Chrome unloads gets a new ID (replaced-tabs.js).
  async function noteReplacedTab(added, removed) {
    const newTabs = (await sessionRecord(NEW_TABS_KEY)) ?? [];
    if (!newTabs.includes(removed)) return;
    await chrome.storage.session.set({[NEW_TABS_KEY]: newTabs.map(id => (id === removed ? added : id))});
  }
  function queueNote(note = noteClosedTabs) {
    noted = noted.then(note).catch(unlessGone("compat.js: note closed tabs"));
  }
  if (inWorker) {
    queueNote();
    chrome.tabs.onCreated.addListener(tab => {
      if (showsNewTabPage(tab)) queueNote(() => noteNewTab(tab.id, true));
    });
    chrome.tabs.onUpdated.addListener((id, {url}) => {
      if (url && url !== NEW_TAB_PAGE) queueNote(() => noteNewTab(id, false));
    });
    chrome.tabs.onRemoved.addListener((id, {windowId}) => {
      closedIn.push({id, windowId: strayTabs.delete(id) ? null : windowId});
      queueNote();
    });
    chrome.tabs.onReplaced.addListener((added, removed) => {
      if (strayTabs.delete(removed)) strayTabs.add(added);
      queueNote(() => noteReplacedTab(added, removed));
    });
  }

  // A closed tab as Firefox reports it, in its window. A tab whose window is gone has window 0 and `windowIsGone`. When
  // the tab may be from several windows and one of them is open, nobody can tell: it gets window -1, which is no window's.
  // Chrome says 0 for when a closed tab was last viewed, which would mean long ago, so the time is left out.
  function closedTab(tab, windows, open) {
    const isGone = windows && !windows.some(id => open.has(id));
    const windowId = !windows || isGone ? 0 : windows.length === 1 ? windows[0] : -1;
    return {
      ...tab,
      windowId,
      lastAccessed: tab.lastAccessed || undefined,
      nodeIsLost: true,
      ...(isGone && {windowIsGone: true}),
    };
  }

  // Chrome reopens a tab in its window. When that one is gone, it takes any other, so for such a tab the caller names the
  // window it has to come back in. The window it came up in shows the tab it showed before.
  async function restoreSession(sessionId, windowId) {
    if (windowId === undefined) return chrome.sessions.restore(sessionId);
    // Only a normal window takes tabs of others.
    const {type} = await chrome.windows.get(windowId);
    if (type !== "normal") throw refusal("closedTabNormalWindow");
    const shown = await chrome.tabs.query({active: true});
    const {tab} = await chrome.sessions.restore(sessionId);
    if (tab.windowId === windowId) return {tab};
    try {
      await chrome.tabs.move(tab.id, {windowId, index: -1});
    } catch (error) {
      strayTabs.add(tab.id);
      await chrome.tabs.remove(tab.id).catch(failure => {
        // It is no tab that closes in a window that is not its own, then.
        strayTabs.delete(tab.id);
        return unlessGone("compat.js: close a tab reopened in another window")(failure);
      });
      throw error;
    }
    const moved = await chrome.tabs.update(tab.id, {active: true});
    const viewed = shown.find(other => other.windowId === tab.windowId);
    if (viewed) {
      const shownAgain = chrome.tabs.update(viewed.id, {active: true});
      await shownAgain.catch(unlessGone("compat.js: show the tab that the other window showed"));
    }
    return {tab: moved};
  }

  // Chrome gives lastModified in seconds, Firefox in milliseconds. A blank tab is left out: Chrome also lists those that
  // the extension closes itself, such as the first tab of a window it opens a context in, and there is nothing to reopen.
  async function recentlyClosed(filter = {}) {
    await noted;
    const [sessions, windows, open] = await Promise.all([
      chrome.sessions.getRecentlyClosed({
        maxResults: Math.min(filter.maxResults ?? MAX_RECENTLY_CLOSED, MAX_RECENTLY_CLOSED),
      }),
      closedTabWindows(),
      chrome.windows.getAll(),
    ]);
    const openIds = new Set(open.map(({id}) => id));
    return sessions
      .filter(({tab}) => tab?.url !== "about:blank")
      .map(({tab, ...session}) => ({
        ...session,
        ...(tab && {tab: closedTab(tab, windows?.[tab.sessionId], openIds)}),
        lastModified: session.lastModified * 1000,
      }));
  }

  const sessions = extend(chrome.sessions, {
    setWindowValue: windowValues.set,
    getWindowValue: windowValues.get,
    removeWindowValue: windowValues.remove,
    setTabValue: tabValues.set,
    getTabValue: tabValues.get,
    removeTabValue: tabValues.remove,
    getRecentlyClosed: recentlyClosed,
    restore: restoreSession,
    // Chrome cannot remove entries from its recently closed list.
    forgetClosedTab: async () => {},
    forgetClosedWindow: async () => {},
  });

  // The extension stores only in storage.local; the session values above must not reach its change listeners.
  const storageChanged = event => {
    const wrapped = new WeakMap();
    return {
      addListener(listener) {
        const callback = (changes, area) => {
          if (area !== "session" && !(copy && Object.keys(changes).every(copy.owns))) listener(changes, area);
        };
        wrapped.set(listener, callback);
        event.addListener(callback);
      },
      removeListener: listener => event.removeListener(wrapped.get(listener)),
      hasListener: listener => wrapped.has(listener),
    };
  };

  // Chrome rejects Firefox-only creation properties. Tabs open loaded: Chrome cannot create a discarded tab.
  function createTab(options) {
    const {discarded: _discarded, title: _title, cookieStoreId: _cookieStoreId, ...rest} = options;
    return chrome.tabs.create(rest);
  }

  // Chrome always adds a new address to the tab's history.
  function updateTab(id, options) {
    const {loadReplace: _loadReplace, ...rest} = options;
    return chrome.tabs.update(id, rest);
  }

  // Chrome's own duplicate takes no options: it always shows the copy, right after its source, and pins the copy of a
  // pinned tab, which Firefox does not.
  async function duplicateTab(id, {active = true, index} = {}) {
    const {windowId} = await chrome.tabs.get(id);
    const [viewed] = active ? [] : await chrome.tabs.query({windowId, active: true});
    let copy = await chrome.tabs.duplicate(id);
    try {
      if (copy.pinned) copy = await chrome.tabs.update(copy.id, {pinned: false});
      if (index !== undefined && index !== copy.index) copy = await chrome.tabs.move(copy.id, {index});
      if (viewed) await chrome.tabs.update(viewed.id, {active: true});
    } catch (error) {
      await chrome.tabs.remove(copy.id).catch(unlessGone("compat.js: close a copy that could not be placed"));
      throw error;
    }
    return viewed ? {...copy, active: false} : copy;
  }

  // Firefox puts tabs that move together right behind each other. Chrome counts one index up per tab, which leaves gaps
  // when they come from before their new place.
  async function moveTabs(ids, {index, ...options}) {
    if (!Array.isArray(ids)) return chrome.tabs.move(ids, {index, ...options});
    const moved = [];
    for (const id of ids) {
      const last = moved.length ? await chrome.tabs.get(moved.at(-1).id) : null;
      const tab = last && (await chrome.tabs.get(id));
      const isBefore = last && tab.windowId === last.windowId && tab.index < last.index;
      moved.push(await chrome.tabs.move(id, {index: last ? last.index + (isBefore ? 0 : 1) : index, ...options}));
    }
    return moved;
  }

  // Firefox's onUpdated takes a filter on the changed properties; Chrome's takes none.
  function filteredUpdates(event) {
    const wrapped = new WeakMap();
    return {
      addListener(listener, filter) {
        const properties = filter?.properties;
        const callback = (tabId, changes, tab) => {
          if (!properties || properties.some(name => Object.hasOwn(changes, name))) listener(tabId, changes, tab);
        };
        wrapped.set(listener, callback);
        event.addListener(callback);
      },
      removeListener: listener => event.removeListener(wrapped.get(listener)),
      hasListener: listener => wrapped.has(listener),
    };
  }

  // Chrome gives a tab opened with Ctrl+T the tab before it as its opener, as if a link there had opened it, and keeps
  // that opener when the user then goes to a page. Firefox gives it none. The extension opens its own child tabs with a
  // stored parent, so none of them needs the opener of a new-tab page.
  const newTabIds = new Set();
  if (inWorker) {
    chrome.tabs.onRemoved.addListener(id => newTabIds.delete(id));
    chrome.tabs.onReplaced.addListener((added, removed) => {
      if (newTabIds.delete(removed)) newTabIds.add(added);
    });
  }

  function withoutNewTabOpener(tab) {
    if (tab.openerTabId === undefined || !(newTabIds.has(tab.id) || showsNewTabPage(tab))) return tab;
    const {openerTabId: _opener, ...rest} = tab;
    return rest;
  }

  // Under Firefox's address, the extension puts a new tab where Settings says. The opener is the tab viewed before it,
  // which the extension itself does not know when Chrome has just started its worker again.
  const asFirefoxNewTab = tab =>
    showsNewTabPage(tab)
      ? {...withoutNewTabOpener(tab), url: "about:newtab", previousTabId: tab.openerTabId}
      : withoutNewTabOpener(tab);

  function createdTabs(event) {
    const wrapped = new WeakMap();
    return {
      addListener(listener) {
        const callback = tab => {
          if (showsNewTabPage(tab)) newTabIds.add(tab.id);
          listener(asFirefoxNewTab(tab));
        };
        wrapped.set(listener, callback);
        event.addListener(callback);
      },
      removeListener: listener => event.removeListener(wrapped.get(listener)),
      hasListener: listener => wrapped.has(listener) && event.hasListener(wrapped.get(listener)),
    };
  }

  // The extension moves a split view as Firefox does, as one unit. Chrome separates its tabs when they move and counts the
  // index in another way, so here they are ordinary tabs.
  function withoutSplit(tab) {
    const {splitViewId: _split, ...rest} = tab;
    return rest;
  }

  // A tab that goes from the new-tab page to a site keeps that page's address until the site answers. Here it has none
  // yet, like any other tab that waits, so that the extension takes `pendingUrl`.
  const leavesNewTabPage = ({url, pendingUrl}) => url === NEW_TAB_PAGE && /^https?:/.test(pendingUrl ?? "");
  const withoutLeftPage = tab => (leavesNewTabPage(tab) ? {...tab, url: ""} : tab);

  // A page can ask its user whether to leave it when its tab or its window is closed. Chrome then answers in another
  // way than Firefox, and the extension waits for Firefox's answers.
  const LEAVE_PROMPT_WAIT_MS = 5000;

  // Firefox answers windows.remove when the window is gone, and never if the user stays on the page. Chrome answers at
  // once, with the prompt still open. So this waits until Chrome reports the window as closed, which it also does when
  // the user leaves later, or the window closes in another way.
  function removeWindow(id) {
    return new Promise((resolve, reject) => {
      const onRemoved = closed => {
        if (closed !== id) return;
        chrome.windows.onRemoved.removeListener(onRemoved);
        resolve();
      };
      chrome.windows.onRemoved.addListener(onRemoved);
      const refused = error => {
        chrome.windows.onRemoved.removeListener(onRemoved);
        reject(error);
      };
      // A window that is gone when Chrome has answered needs no wait.
      const look = () =>
        chrome.windows.get(id).then(
          () => {},
          () => onRemoved(id),
        );
      chrome.windows.remove(id).then(look, refused);
    });
  }

  // Firefox answers tabs.remove when the user has answered, also with "Stay on page". Chrome answers when the tabs are
  // gone, so never if the user stays, and does not tell that. So the wait ends by itself, and the answer is then
  // {closed}: Chrome's own answer, for the extension to know that the tabs that are still open can still close. Until
  // that one comes, they count as tabs whose page may still ask.
  function removeTabs(ids) {
    let timer;
    const closed = chrome.tabs.remove(ids);
    const late = new Promise(resolve => {
      timer = setTimeout(() => resolve({closed}), LEAVE_PROMPT_WAIT_MS);
    });
    return Promise.race([closed.then(() => undefined), late]).finally(() => clearTimeout(timer));
  }

  // Firefox leaves out a tab that it does not unload. Chrome fails for one, such as a tab that is unloaded already
  // (kCannotDiscardTab). A tab that fails in another way is left out too, and reported unless it is gone: the extension
  // looks afterwards which tabs are unloaded. Chrome answers with the tab as it is now, which has a new ID when it got
  // new contents (replaced-tabs.js). tabs.onReplaced tells that too, and came before the answer whenever that was tried.
  const discardTab = id =>
    chrome.tabs.discard(id).then(
      tab => {
        if (tab && tab.id !== id) replaced?.replace(tab.id, id);
      },
      error => {
        if (error?.message !== `Cannot discard tab with id: ${id}.`) unlessGone("compat.js: tabs.discard")(error);
      },
    );

  const tabs = extend(chrome.tabs, {
    remove: removeTabs,
    get: async id => asFirefoxNewTab(await chrome.tabs.get(id)),
    query: async filter =>
      (await chrome.tabs.query(filter)).map(tab => withoutLeftPage(withoutSplit(withoutNewTabOpener(tab)))),
    onCreated: createdTabs(chrome.tabs.onCreated),
    create: createTab,
    update: updateTab,
    duplicate: duplicateTab,
    move: moveTabs,
    discard: ids => Promise.all([ids].flat().map(discardTab)),
    onUpdated: filteredUpdates(chrome.tabs.onUpdated),
  });

  // A page knows its window only asynchronously, but sidePanel.open must run inside the user's action, so the
  // window is looked up as the page loads.
  let currentWindowId;
  if (!inWorker && chrome.windows) {
    chrome.windows
      .getCurrent()
      .then(win => {
        currentWindowId = win.id;
        globalThis.contextTreeWindowId = win.id;
      })
      .catch(unlessGone("compat.js: the page's window"));
  }

  // Chrome's side panel replaces the sidebar. It cannot be closed or retitled from here, so toggle only opens it.
  const sidebarAction = {
    toggle: () => chrome.sidePanel.open({windowId: currentWindowId}),
    open: () => chrome.sidePanel.open({windowId: currentWindowId}),
    setTitle: async () => {},
  };

  // Chrome's action popup is set per tab or globally, not per window; a popup of null goes back to the manifest's.
  const defaultPopup = () => chrome.runtime.getManifest().action?.default_popup ?? "";
  const browserAction = extend(chrome.action, {
    setPopup: ({popup}) => chrome.action.setPopup({popup: popup ?? defaultPopup()}),
  });

  // Chrome has no "sidebar" view type; the side panel is the view showing sidebar.html in the window.
  const extension = extend(chrome.extension, {
    getViews(filter = {}) {
      if (filter.type !== "sidebar") return chrome.extension.getViews(filter);
      return chrome.extension
        .getViews()
        .filter(
          view =>
            view.location.pathname === "/sidebar.html" &&
            (filter.windowId === undefined || view.contextTreeWindowId === filter.windowId),
        );
    },
  });

  // The pages know commands by their Firefox names.
  const FIREFOX_COMMAND_NAMES = {
    _execute_action: "_execute_browser_action",
    "toggle-sidebar": "_execute_sidebar_action",
  };
  const commands = extend(chrome.commands, {
    getAll: async () =>
      (await chrome.commands.getAll()).map(command => ({
        ...command,
        name: FIREFOX_COMMAND_NAMES[command.name] ?? command.name,
      })),
    openShortcutSettings: () => chrome.tabs.create({url: "chrome://extensions/shortcuts"}),
  });
  // The shortcut counts as the user's action only while its event runs, so the panel opens before anything is awaited.
  // Each press is recorded in globalThis.contextTreeSidebarCommands (the last SIDEBAR_COMMANDS_KEPT), and a failure is
  // reported, so a shortcut that does nothing shows whether Chrome sent the command and why the panel did not open.
  if (inWorker) {
    const SIDEBAR_COMMANDS_KEPT = 10;
    const pressed = [];
    globalThis.contextTreeSidebarCommands = pressed;
    chrome.commands.onCommand.addListener((command, tab) => {
      if (command !== "toggle-sidebar") return;
      const entry = {at: Date.now(), windowId: tab?.windowId ?? null, result: "pending"};
      pressed.push(entry);
      if (pressed.length > SIDEBAR_COMMANDS_KEPT) pressed.shift();
      // A window without a tab of its own, such as DevTools, can have focus: a note rather than a fault.
      if (tab?.windowId === undefined) {
        entry.result = "no tab";
        console.warn("Toggle sidebar: the focused window has no tab, so there is no side panel to open");
        return;
      }
      chrome.sidePanel.open({windowId: tab.windowId}).then(
        () => {
          entry.result = "opened";
        },
        error => {
          entry.result = `failed: ${error?.message ?? error}`;
          unlessGone("compat.js: Toggle sidebar: the side panel did not open")(error);
        },
      );
    });
  }

  const contextualIdentities = {
    query: async () => [],
    create: async () => {
      throw refusal("containersUnavailable");
    },
  };

  const runtime = extend(chrome.runtime, {
    onMessage: promiseMessageEvent(chrome.runtime.onMessage),
    sendMessage,
    connectNative,
  });

  const overrides = {
    runtime,
    sessions,
    tabs,
    sidebarAction,
    browserAction,
    extension,
    commands,
    contextualIdentities,
    storage: extend(chrome.storage, {onChanged: storageChanged(chrome.storage.onChanged)}),
    // A page that can't use windows has none to close.
    ...(chrome.windows && {windows: extend(chrome.windows, {remove: removeWindow})}),
  };
  return extend(chrome, overrides);
})();
