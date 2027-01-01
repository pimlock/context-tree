"use strict";

let actionUpdating = false;
let actionExpiry;
let actionWindowId;
let actionPolicyId;
let actionSettingsRevision = 0;
const approveEverything = document.getElementById("approve-everything");

/** @param {keyof ActionSettingsActions} action @param {ActionSettingsActions[keyof ActionSettingsActions]} [params] */
async function callActionSettings(action, params = {}) {
  const reply = await browser.runtime.sendMessage({actionSettings: action, ...params});
  if (!reply.ok) throw new Error(replyError(reply));
  return reply.result;
}

function actionText(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

// What a tool may do afterwards with a context that it creates. Its access can change while the batch waits.
function createAccessText({changesUnasked}) {
  return changesUnasked ? t("actionCreateAccessUnasked") : t("actionCreateAccess");
}

// The steps of a pending batch, as the approval card lists them: what each does and the exact tabs. Websites write the
// titles, and tools the notes.
function actionStepGroups(record) {
  const contexts = new Map(record.snapshots.map(c => [c.id, c.name]));
  const names = new Map(
    record.steps.flatMap(step => step.before.flatMap(c => c.tabs.map(t => [t.id, plainText(t.title) || t.url]))),
  );
  return record.steps.map((step, index) => {
    const op = step.operation;
    const shown = [
      contexts.get(op.contextId),
      contexts.get(op.destinationId),
      names.get(op.tabId),
      names.get(op.parentId),
    ];
    const [context, destination, tab, parent] = ["{0}", "{1}", "{2}", "{3}"];
    const summaries = {
      create: () => t("actionStepCreate", context),
      archive: () =>
        step.windows > 1 ? tp("actionStepArchiveWindows", step.windows, context) : t("actionStepArchive", context),
      move: () => tp("actionStepMove", step.tabs.length, [context, destination]),
      close: () => tp("actionStepClose", step.tabs.length, context),
      note: () => (op.tabId ? t("actionStepNote", [tab, context]) : t("actionStepContextNote", context)),
      reparent: () =>
        op.parentId === null
          ? t("actionStepReparentRoot", [tab, context])
          : t("actionStepReparent", [tab, parent, context]),
    };
    const group = document.createElement("details");
    group.open = true;
    const summary = t("actionStepNumber", [formatNumber(index + 1), summaries[op.type]()]);
    group.append(appendNamed(document.createElement("summary"), summary, shown));
    if (step.tabs.length) {
      const tabs = document.createElement("ul");
      for (const tab of step.tabs) {
        const row = appendNamed(document.createElement("li"), "{0}", [plainText(tab.title) || tab.url]);
        row.append(`\n${tab.url}`);
        row.className = "action-tab";
        tabs.append(row);
      }
      group.append(tabs);
    }
    if (op.type === "create") {
      if (record.givesAccess) {
        group.createAccess = actionText("p", createAccessText(record));
        group.append(group.createAccess);
      }
      if (op.note) group.append(actionText("p", t("actionNewNote")), actionText("pre", plainLines(op.note)));
    } else if (op.note !== undefined) {
      const original = op.tabId
        ? (step.before[0].tabs.find(t => t.id === op.tabId)?.note ?? "")
        : (step.before[0].note ?? "");
      group.append(
        actionText("p", t("actionCurrentNote")),
        actionText("pre", plainLines(original) || t("actionEmptyNote")),
      );
      group.append(
        actionText("p", t("actionReplacementNote")),
        actionText("pre", plainLines(op.note) || t("actionClearNote")),
      );
    }
    return group;
  });
}

// What the approval card says for each context that the batch leaves without tabs, or null when no saved tab is lost.
function lostTabsWarning({lost, id}) {
  if (!lost?.length) return null;
  const warning = document.createElement("div");
  warning.id = `lost-tabs-${id}`;
  warning.className = "warning lost-tabs";
  for (const {name, tabs, unlisted} of lost) {
    const text =
      unlisted === tabs
        ? tp("actionLosesUnopenedTabs", tabs, "{0}")
        : [
            tp("actionLosesSavedTabs", tabs, "{0}"),
            ...(unlisted ? [tp("actionLosesAlsoUnopened", unlisted)] : []),
          ].join(" ");
    warning.append(appendNamed(document.createElement("p"), text, [name]));
  }
  return warning;
}

async function renderActionSettings() {
  const revision = ++actionSettingsRevision;
  const [policy, grant] = await Promise.all([callActionSettings("policy"), callActionSettings("window-status")]);
  if (revision !== actionSettingsRevision) return;
  const approvalsDisabled = policy?.enabled === true;
  actionPolicyId = policy?.id ?? null;
  approveEverything.checked = approvalsDisabled;
  approveEverything.disabled = false;
  document.getElementById("approve-everything-warning").hidden = !approvalsDisabled;
  const approveWindow = document.getElementById("action-approve-window");
  const state = document.getElementById("action-state");
  clearTimeout(actionExpiry);
  const activeWindow = !approvalsDisabled && grant?.expiresAt > Date.now();
  document.getElementById("action-window").hidden = !activeWindow;
  actionWindowId = activeWindow ? grant.id : undefined;
  if (activeWindow) {
    const until = formatDate(grant.expiresAt, {timeStyle: "medium"});
    document.getElementById("action-window-state").textContent = t("actionWindowStateAll", until);
  }
  const canApproveWindow = !approvalsDisabled && !activeWindow;
  approveWindow.disabled = actionUpdating;
  document.getElementById("action-window-row").hidden = !canApproveWindow;
  state.textContent = approvalsDisabled ? t("actionPromptsDisabled") : t("actionNonePending");
  if (activeWindow) actionExpiry = setTimeout(refreshActionSettings, Math.max(0, grant.expiresAt - Date.now()));
}

function refreshActionSettings() {
  return renderActionSettings().catch(error => {
    document.getElementById("action-status").textContent = error.message;
  });
}

// The switch's last state, when it was changed while another change was being saved.
let nextPolicy;
let turningPolicyOn = false;
let turnedPolicyOff;

async function changeActionSettings(action) {
  if (actionUpdating) {
    if (action === "set-policy") {
      nextPolicy = approveEverything.checked;
      // Saving can wait for a running batch. Turning it off must not, or a request waiting behind it runs unasked.
      if (turningPolicyOn && !nextPolicy) {
        turnedPolicyOff ??= callActionSettings("set-policy", {enabled: false, policyId: actionPolicyId});
      }
    }
    return;
  }
  actionUpdating = true;
  const buttons = ["action-approve-window", "action-window-revoke"].map(
    id => /** @type {HTMLButtonElement} */ (document.getElementById(id)),
  );
  buttons.forEach(button => {
    button.disabled = true;
  });
  const status = document.getElementById("action-status");
  status.textContent = "";
  try {
    const params =
      action === "set-policy"
        ? {enabled: approveEverything.checked, policyId: actionPolicyId}
        : action === "revoke-window"
          ? {windowId: actionWindowId}
          : {scope: /** @type {const} */ ("all-clients")};
    turningPolicyOn = params.enabled === true;
    await callActionSettings(action, params);
    await turnedPolicyOff;
    await renderActionSettings();
    const messages = {
      "approve-window": () => t("actionWindowEnabled"),
      "revoke-window": () => t("actionWindowStopped"),
      "set-policy": () => (approveEverything.checked ? t("actionPolicyEnabled") : t("actionPolicyDisabled")),
    };
    status.textContent = messages[action]();
  } catch (error) {
    await renderActionSettings().catch(() => {});
    status.textContent = error.message;
  } finally {
    actionUpdating = false;
    turningPolicyOn = false;
    turnedPolicyOff = undefined;
    buttons.forEach(button => {
      button.disabled = false;
    });
    // Starting or stopping the five minutes swaps one button for the other.
    const next = {"approve-window": "action-window-revoke", "revoke-window": "action-approve-window"}[action];
    if (next) document.getElementById(next).focus();
    const wanted = nextPolicy;
    nextPolicy = undefined;
    if (wanted !== undefined && wanted !== approveEverything.checked) {
      approveEverything.checked = wanted;
      await changeActionSettings("set-policy");
    }
  }
}

document.getElementById("action-approve-window").onclick = () => changeActionSettings("approve-window");
document.getElementById("action-window-revoke").onclick = () => changeActionSettings("revoke-window");
approveEverything.onchange = () => changeActionSettings("set-policy");
watchStorage(changes => {
  if ((changes["actionWindow.v1"] || changes["actionPolicy.v2"]) && !actionUpdating) {
    document.getElementById("action-status").textContent = "";
    refreshActionSettings();
  }
});
refreshActionSettings();
