"use strict";

// Settings → Tabs and contexts: saves all contexts to a file, and loads some from one. The background makes and reads the
// files (contexts-file-store.js). This page only passes their text on, shows what is in one, and asks what to load.

{
  const saveButton = document.getElementById("save-contexts");
  const chooseButton = document.getElementById("load-contexts");
  const status = document.getElementById("contexts-file-status");
  const panel = document.getElementById("contexts-file-panel");
  // {0} and {1} stand for the title and the context, which can be anything and must not pass for our own words.
  const PROBLEMS = {
    address: () => t("fileProblemAddress", ["{0}", "{1}"]),
    damaged: () => t("fileProblemDamaged", ["{0}", "{1}"]),
    long: () => t("fileProblemLong", ["{0}", "{1}"]),
    loading: () => t("fileProblemLoading", ["{0}", "{1}"]),
    context: () => t("fileProblemContext", "{1}"),
    group: () => t("fileProblemGroup", "{1}"),
    container: () => t("fileProblemContainer"),
  };
  // How many containers a line names, and how much of each name.
  const NAMED_CONTAINERS = 3;
  const CONTAINER_NAME_LENGTH = 40;
  // More of them than this start closed.
  const OPEN_PROBLEMS = 5;
  let working = false;
  let savedUrl;

  /** @type {MethodCall} */
  const call = async (method, params = {}) => {
    const reply = await browser.runtime.sendMessage({v: 1, method, params});
    if (!reply.ok) throw new Error(replyError(reply));
    return reply.result;
  };

  const element = (tag, className, ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
  };

  const actionButton = (label, className, onclick) => {
    const button = element("button", className, label);
    button.type = "button";
    button.onclick = onclick;
    return button;
  };

  function show(text, ...nodes) {
    status.className = "file-status";
    status.textContent = text;
    panel.replaceChildren(...nodes.filter(Boolean));
    panel.hidden = !panel.children.length;
  }

  function showError(error) {
    show(error.message);
    status.classList.add("warning");
  }

  // One at a time. The focus stays where it is, or goes to the message when `work` took its place away.
  async function perform(work) {
    if (working) return;
    working = true;
    const pressed = document.activeElement;
    try {
      await work();
    } catch (error) {
      showError(error);
    } finally {
      working = false;
    }
    if (pressed?.isConnected === false && document.activeElement === document.body) status.focus();
  }

  const list = items => new Intl.ListFormat(messageLanguage).format(items);

  function countsText({contexts, archived, tabs}) {
    return list([
      ...(contexts || !archived ? [tp("fileContextCount", contexts)] : []),
      ...(archived ? [tp("fileArchivedCount", archived)] : []),
      tp("paletteTabCount", tabs),
    ]);
  }

  function problemList({count, list: known}, isSaved = false) {
    if (!count) return null;
    const lines = known.map(({kind, title, context}) =>
      showNamed(element("li"), PROBLEMS[kind](), title || t("fileUntitled"), context || t("fileUnnamed")),
    );
    if (count > known.length) lines.push(element("li", "", tp("fileMoreProblems", count - known.length)));
    const details = element(
      "details",
      "",
      element("summary", "", isSaved ? tp("fileSaveProblems", count) : tp("fileProblems", count)),
      element("ul", "", ...lines),
    );
    details.open = count <= OPEN_PROBLEMS;
    return details;
  }

  // ---------- Save ----------
  async function save() {
    show(t("fileSaving"));
    const saved = await call("contexts-file.create");
    if (!saved.contexts && !saved.archived) {
      return show(
        t("fileNothingToSave"),
        saved.unnamed && element("p", "warning", tp("fileUnnamedWindows", saved.unnamed)),
      );
    }
    const file = new Blob([saved.text], {type: "application/json"});
    // The browser can still be asking where to save the last one, but not after another click here.
    if (savedUrl) URL.revokeObjectURL(savedUrl);
    savedUrl = URL.createObjectURL(file);
    const link = element("a");
    link.href = savedUrl;
    link.download = saved.name;
    link.click();
    const isTooLarge = saved.isTooLarge || file.size > CONTEXTS_FILE.maxBytes;
    show(
      t("fileSaved", [saved.name, countsText(saved)]),
      saved.isStale && element("p", "warning", t("fileSavedStale")),
      isTooLarge && element("p", "warning", t("fileSavedTooLarge")),
      saved.unnamed && element("p", "warning", tp("fileUnnamedWindows", saved.unnamed)),
      problemList(saved.problems, true),
    );
  }

  saveButton.onclick = () => perform(save);

  // ---------- Load ----------
  const input = element("input");
  input.id = "contexts-file-input";
  input.type = "file";
  input.accept = ".json,application/json";
  input.hidden = true;
  chooseButton.after(input);
  chooseButton.onclick = () => {
    if (!working) input.click();
  };
  input.onchange = () => {
    const [file] = input.files;
    // So that the same file can be chosen again.
    input.value = "";
    if (file) void perform(() => preview(file));
  };

  async function preview(file) {
    show(t("loading"));
    if (file.size > CONTEXTS_FILE.maxBytes) throw new Error(t("error_fileTooLarge"));
    const text = await file.text();
    const content = await call("contexts-file.read", {text});
    if (!content.contexts.length && !content.archive.length) {
      return show(t("fileEmpty"), problemList(content.problems));
    }
    showPreview(file.name, text, content);
  }

  function showPreview(name, text, content) {
    const heading = showNamed(element("h3"), t("filePreview", "{0}"), name);
    heading.tabIndex = -1;
    const about = element("p", "description", t("filePreviewHelp"));
    if (content.savedAt) about.prepend(`${t("fileSavedOn", formatDate(new Date(content.savedAt)))} `);
    const rows = [
      ...content.contexts.map((context, index) => choice(context, "contexts", index)),
      ...content.archive.map((context, index) => choice(context, "archive", index)),
    ];
    const chosen = () => rows.filter(({checkbox}) => checkbox.checked);
    const containers = containerChoice(content);
    const load = actionButton(t("fileLoad"), "primary", () =>
      perform(async () => {
        const indexes = kind => chosen().flatMap(row => (row.kind === kind ? [row.index] : []));
        await loadChosen({
          text,
          contexts: indexes("contexts"),
          archive: indexes("archive"),
          createContainers: containers.checkbox.checked,
        });
      }),
    );
    const refresh = () => {
      load.disabled = !chosen().length;
      containers.refresh(chosen().map(({context}) => context));
    };
    const tickAll = checked => () => {
      for (const {checkbox} of rows) checkbox.checked = checked;
      refresh();
    };
    const group = (kind, title) => {
      const labels = rows.flatMap(row => (row.kind === kind ? [row.label] : []));
      return labels.length && element("fieldset", "context-choices", element("legend", "", title), ...labels);
    };
    for (const {checkbox} of rows) checkbox.onchange = refresh;
    const actions = element(
      "div",
      "actions",
      load,
      actionButton(t("cancel"), "", () => {
        show("");
        chooseButton.focus();
      }),
    );
    show(
      "",
      heading,
      about,
      rows.length > 1 &&
        element(
          "div",
          "actions selection-actions",
          actionButton(t("selectAll"), "quiet", tickAll(true)),
          actionButton(t("deselectAll"), "quiet", tickAll(false)),
        ),
      group("contexts", t("fileContexts")),
      group("archive", t("archiveTitlePage")),
      containers.existing,
      containers.missing,
      problemList(content.problems),
      actions,
    );
    refresh();
    heading.focus({preventScroll: true});
    panel.scrollIntoView({block: "nearest"});
  }

  // One context of the file with its checkbox. What is here already starts without a tick.
  function choice(context, kind, index) {
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.checked = !context.here;
    // Loading it again would bring them back.
    const lacksContainers = context.missing !== undefined;
    const here = {
      contexts: () => (lacksContainers ? t("fileHereWithoutContainers") : t("fileHere")),
      archive: () => (lacksContainers ? t("fileHereArchivedWithoutContainers") : t("fileHereArchived")),
    }[context.here]?.();
    const about = element("span", "description", joinTexts([tp("paletteTabCount", context.tabs), here]));
    if (context.newName) {
      about.append(" · ");
      appendNamed(about, t("fileNewName", "{0}"), [context.newName]);
    }
    const label = element(
      "label",
      "check",
      checkbox,
      element("span", "", element("strong", "", element("bdi", "", plainText(context.name))), about),
    );
    return {context, kind, index, checkbox, label};
  }

  // Shows a message about containers, which has {0} in place of their names.
  function showContainers(node, message, names) {
    const shown = names.slice(0, NAMED_CONTAINERS);
    const places = shown.map((_, index) => `{${index}}`);
    if (names.length > shown.length) places.push(tp("fileMoreContainers", names.length - shown.length));
    const short = shown.map(name =>
      name.length > CONTAINER_NAME_LENGTH ? `${name.slice(0, CONTAINER_NAME_LENGTH)}…` : name,
    );
    showNamed(
      node,
      message.replace("{0}", () => list(places)),
      ...short,
    );
  }

  // Where the tabs of the chosen contexts go: into containers that the user has, whose logins then apply, and into missing
  // ones, which can be created.
  function containerChoice({containers, canCreateContainers}) {
    const checkbox = element("input");
    checkbox.type = "checkbox";
    const title = element("strong");
    const about = element("span", "description");
    const existing = element("p", "description");
    const missing = canCreateContainers
      ? element("label", "check", checkbox, element("span", "", title, about))
      : element("p", "", about);
    const count = (contexts, kind) => {
      const counts = new Map();
      for (const context of contexts) {
        for (const [index, tabs] of Object.entries(context[kind] ?? {}))
          counts.set(index, (counts.get(index) ?? 0) + tabs);
      }
      const names = [...counts.keys()].map(index => plainText(containers[index]));
      return {names, tabs: [...counts.values()].reduce((sum, tabs) => sum + tabs, 0)};
    };
    const refresh = contexts => {
      const known = count(contexts, "existing");
      existing.hidden = !known.tabs;
      if (known.tabs) showContainers(existing, tp("fileExistingContainers", known.tabs, ["{0}"]), known.names);
      const lacking = count(contexts, "missing");
      missing.hidden = !lacking.tabs;
      if (!lacking.tabs) return;
      const isTooMany = canCreateContainers && lacking.names.length > CONTEXTS_FILE.maxNewContainers;
      checkbox.disabled = isTooMany;
      if (isTooMany) checkbox.checked = false;
      showContainers(title, tp("fileCreateContainers", lacking.names.length, ["{0}"]), lacking.names);
      about.textContent = isTooMany
        ? t("error_fileTooManyContainers")
        : canCreateContainers
          ? tp("fileMissingContainers", lacking.tabs)
          : tp("fileNoContainers", lacking.tabs);
    };
    return {existing, missing, checkbox, refresh};
  }

  async function loadChosen(params) {
    status.textContent = t("loading");
    const {undo, problems, ...counts} = await call("contexts-file.load", params);
    const undoButton = actionButton(t("fileUndo"), "", () =>
      perform(async () => {
        const {containersKept} = await call("contexts-file.undo", undo);
        show([t("fileUndone"), containersKept && tp("fileContainersKept", containersKept)].filter(Boolean).join(" "));
      }),
    );
    show(t("fileLoaded", countsText(counts)), problemList(problems), element("div", "actions", undoButton));
  }
}
