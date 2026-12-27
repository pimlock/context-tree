"use strict";

// Settings → Tabs and contexts: saves all contexts to a file, and loads some from one. The background makes and reads the
// files (contexts-file-store.js). This page only passes their text on, shows what is in one, and asks what to load.

{
  const saveButton = document.getElementById("save-contexts");
  const chooseButton = document.getElementById("load-contexts");
  const status = document.getElementById("contexts-file-status");
  const panel = document.getElementById("contexts-file-panel");
  const PROBLEMS = {
    address: ({title, context}) => t("fileProblemAddress", [title || t("fileUntitled"), context]),
    damaged: ({title, context}) => t("fileProblemDamaged", [title || t("fileUntitled"), context]),
    long: ({title, context}) => t("fileProblemLong", [title || t("fileUntitled"), context]),
    context: ({context}) => t("fileProblemContext", context || t("fileUnnamed")),
    group: ({context}) => t("fileProblemGroup", context),
    container: () => t("fileProblemContainer"),
  };
  // More of them than this start closed.
  const OPEN_PROBLEMS = 5;
  let working = false;
  let savedUrl;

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

  function problemList({count, list: known}) {
    if (!count) return null;
    const lines = known.map(problem => element("li", "", PROBLEMS[problem.kind](problem)));
    if (count > known.length) lines.push(element("li", "", tp("fileMoreProblems", count - known.length)));
    const details = element(
      "details",
      "",
      element("summary", "", tp("fileProblems", count)),
      element("ul", "", ...lines),
    );
    details.open = count <= OPEN_PROBLEMS;
    return details;
  }

  // ---------- Save ----------
  async function save() {
    show(t("fileSaving"));
    const saved = await call("contexts-file.create");
    if (!saved.contexts && !saved.archived) return show(t("fileNothingToSave"));
    const file = new Blob([saved.text], {type: "application/json"});
    // The browser can still be asking where to save the last one, but not after another click here.
    if (savedUrl) URL.revokeObjectURL(savedUrl);
    savedUrl = URL.createObjectURL(file);
    const link = element("a");
    link.href = savedUrl;
    link.download = saved.name;
    link.click();
    show(t("fileSaved", [saved.name, countsText(saved)]), problemList(saved.problems));
    if (saved.isTooLarge || file.size > CONTEXTS_FILE.maxBytes) {
      panel.append(element("p", "warning", t("fileSavedTooLarge")));
      panel.hidden = false;
    }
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
      containers.node,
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
    const here = {contexts: () => t("fileHere"), archive: () => t("fileHereArchived")}[context.here]?.();
    const renamed = !context.here && context.newName ? t("fileNewName", context.newName) : "";
    const label = element(
      "label",
      "check",
      checkbox,
      element(
        "span",
        "",
        element("strong", "", element("bdi", "", plainText(context.name))),
        element("span", "description", joinTexts([tp("paletteTabCount", context.tabs), here, renamed])),
      ),
    );
    return {context, kind, index, checkbox, label};
  }

  // What happens to tabs whose containers this browser does not have, for the contexts that are chosen.
  function containerChoice({containers, canCreateContainers}) {
    const checkbox = element("input");
    checkbox.type = "checkbox";
    const title = element("strong");
    const about = element("span", "description");
    const node = canCreateContainers
      ? element("label", "check", checkbox, element("span", "", title, about))
      : element("p", "", about);
    const refresh = contexts => {
      const missing = new Map();
      for (const context of contexts) {
        for (const [index, tabs] of Object.entries(context.missing ?? {})) {
          missing.set(index, (missing.get(index) ?? 0) + tabs);
        }
      }
      const tabs = [...missing.values()].reduce((sum, count) => sum + count, 0);
      node.hidden = !tabs;
      if (!tabs) return;
      const names = list([...missing.keys()].map(index => plainText(containers[index])));
      title.textContent = tp("fileCreateContainers", missing.size, [names]);
      about.textContent = canCreateContainers ? tp("fileMissingContainers", tabs) : tp("fileNoContainers", tabs);
    };
    return {node, checkbox, refresh};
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
