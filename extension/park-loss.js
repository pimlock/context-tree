"use strict";

// Says in a question what goes when a window is parked, switched away from or archived: saved tabs that aren't open in it,
// and saved pages that are newer than those it shows. Newer pages can be kept, and then nothing that is saved goes.

const PARK_LOSS_TITLES = 5;
// Fewer when there are two lists.
const PARK_LOSS_TITLES_BOTH = 3;

// What a context would lose: {drops, newerPages}, both as {id, title}, and `mayReplacePages`, whether other pages can be newer
// too. Nothing is asked about those alone.
const parkLoss = ({drops = [], newerPages = [], mayReplacePages = false}) => ({drops, newerPages, mayReplacePages});
const hasParkLoss = ({drops, newerPages}) => drops.length + newerPages.length > 0;

// Fills the box, which stays away when nothing goes. A dialog reads it aloud with aria-describedby, also while it is
// hidden, so it is emptied then. `open` runs when the user would rather have the tabs back.
function showParkLoss(box, {drops, newerPages, mayReplacePages}, open) {
  box.hidden = !drops.length && !newerPages.length;
  box.replaceChildren();
  if (box.hidden) return;
  const isBoth = drops.length > 0 && newerPages.length > 0;
  const make = (name, text) => Object.assign(document.createElement(name), {textContent: text});
  const titles = tabs => {
    const count = isBoth ? PARK_LOSS_TITLES_BOTH : PARK_LOSS_TITLES;
    const list = document.createElement("ul");
    for (const {title} of tabs.slice(0, count)) {
      const item = make("li", plainText(title));
      item.dir = "auto";
      list.append(item);
    }
    if (tabs.length > count) list.append(make("li", tp("paletteMore", tabs.length - count)));
    return list;
  };
  const withOthers = text => (mayReplacePages ? `${text} ${t("parkReplacesPages")}` : text);
  if (!newerPages.length) {
    const button = make("button", tp("openMissingTabs", drops.length));
    button.type = "button";
    button.onclick = open;
    return box.append(make("p", withOthers(tp("parkDropsTabs", drops.length))), titles(drops), button);
  }
  if (isBoth) box.append(make("p", tp("parkMissingTabs", drops.length)), titles(drops));
  box.append(
    make("p", tp("parkNewerPages", newerPages.length)),
    titles(newerPages),
    make("p", withOthers(t("parkLosesRest"))),
  );
}

// A question that is asked again names more than the one that was just answered. It takes a moment to read, so the second
// half of a double click or press, or keys that are still held, must not answer it as well.
const READ_AFTER = 1000;
// Longer than the gap between two repeats of a held key. Firefox on Linux can report each as a new press, without
// `repeat`, so every one that comes too soon puts off the answer.
const HELD_GAP = 600;
let answersFrom = 0;

// Whether a click or key press answers the open question. It counts from when the user pressed, also when the page was busy.
/** @param {{repeat?: boolean, timeStamp: number}} event a click, or a key press, which can repeat */
function isAnswer({repeat, timeStamp}) {
  if (!repeat && !(timeStamp < answersFrom)) return true;
  answersFrom = Math.max(answersFrom, timeStamp + HELD_GAP);
  return false;
}

// The buttons of such a question: `keep` is there only for newer pages, and is then the main one (see the styles). `labels` has the text of
// `confirm` for both cases. `isAgain`: the background refused the answer to the question before.
// `button`: the one that `confirm` is in, when that is only its label.
/**
 * @param {HTMLElement} confirm @param {HTMLElement} keep @param {{drops: unknown[], newerPages: unknown[]}} loss
 * @param {string[]} labels @param {{isAgain?: boolean, button?: HTMLElement}} [options]
 */
function showParkChoices(
  confirm,
  keep,
  {drops, newerPages},
  [label, labelAsItIs],
  {isAgain = false, button = confirm} = {},
) {
  answersFrom = isAgain ? performance.now() + READ_AFTER : 0;
  for (const choice of [button, keep]) {
    choice.onclick = event => {
      if (!isAnswer(event)) event.preventDefault();
    };
  }
  const canKeep = newerPages.length > 0;
  keep.hidden = !canKeep;
  keep.textContent = drops.length ? t("keepTabsAndPages") : tp("keepNewerPages", newerPages.length);
  confirm.textContent = canKeep ? labelAsItIs : label;
}

// What archiving an open context does. `windows`: how many it has.
function archiveHint(windows = 1) {
  if (windows < 2) return t("archiveHintOpen");
  return windows === 2 ? t("archiveHintBoth") : tp("archiveHintWindows", windows);
}

// The answer for the background: to keep all of it, or what the user saw and agreed to lose.
function parkLossParams({drops, newerPages}, keeps = false) {
  if (keeps) return {keeps};
  const ids = tabs => tabs.map(tab => tab.id);
  return {...(drops.length && {drops: ids(drops)}), ...(newerPages.length && {replaces: ids(newerPages)})};
}

// Whether the background found more to lose than the page knew.
const isParkLossError = error => ["savedTabsNotOpen", "savedPagesNewer"].includes(error.code);
