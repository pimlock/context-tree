"use strict";

// When the user last changed a tab's name, note and folding, as `editedAt: {label, note, folded}`, stored with the tab and
// with what its context has saved of it. Firefox can bring back a window from before the last changes, after a crash or
// when the user reopens it, and then these times tell which of the two is newer, for each field on its own.

const TEXT_FIELDS = ["label", "note"];
const USER_FIELDS = [...TEXT_FIELDS, "folded"];

const editTime = (node, field) => node?.editedAt?.[field] ?? 0;
const editedValue = (node, field) => (field === "folded" ? node.folded === true : (node[field] ?? ""));

// The times of `next`, which takes the place of `previous`. A field that changes gets the time of now, but at least a later
// one than before, so that the order stays right when the computer's clock is set back. If `next` brings a time of its own
// for it, it is an earlier or a later state that comes back, and keeps that. Of a tab that nothing is known of yet, nobody
// can tell what the user changed.
function editTimes(previous, next, now = Date.now()) {
  const times = {};
  for (const field of USER_FIELDS) {
    const [before, given] = [editTime(previous, field), editTime(next, field)];
    const isChanged = previous && editedValue(previous, field) !== editedValue(next, field);
    const time =
      isChanged && (!given || given === before) ? Math.max(now, before + 1) : isChanged ? given : given || before;
    if (time) times[field] = time;
  }
  return Object.keys(times).length ? times : undefined;
}

// The name, note, folding and times that count of a tab that the context has `saved`, and that is open as `live`: the newer
// one of each. What was saved without a time counts as changed at `since` (see `timesSince`).
//
// It is in doubt when no time tells, or when only one of two is in the future, from before the clock was changed. Within
// one and the same tab, the times always tell (`isSameTab`). In doubt, the one that `prefers` names counts, but with
// `keepsText`, a name or note is never replaced by none.
/**
 * @param {TabNode} saved @param {TabNode} live
 * @param {{prefers?: string, since?: number, keepsText?: boolean, isSameTab?: boolean}} [options]
 * @returns {Pick<TabNode, "label" | "note" | "folded" | "editedAt">}
 */
function newerEdits(saved, live, {prefers, since = 0, keepsText = false, isSameTab = false} = {}) {
  const next = {};
  const times = {};
  for (const field of USER_FIELDS) {
    const [here, there] = [editedValue(saved, field), editedValue(live, field)];
    const liveTime = editTime(live, field);
    const savedTime = editTime(saved, field) || (liveTime && here !== there ? since : 0);
    const isOnlyOne = keepsText && field !== "folded" && Boolean(here) !== Boolean(there);
    const isInDoubt =
      savedTime === liveTime ||
      (!isSameTab && savedTime > 0 && liveTime > 0 && isAhead(savedTime) !== isAhead(liveTime)) ||
      // Most tabs never had a note, and that has no time either.
      (isOnlyOne && !here && !editTime(saved, field));
    let isSaved = savedTime > liveTime;
    if (isInDoubt && here !== there) isSaved = isOnlyOne ? Boolean(here) : prefers === "saved";
    const newer = isSaved ? saved : live;
    next[field] = field === "label" ? newer.label || null : editedValue(newer, field);
    if (editTime(newer, field)) times[field] = editTime(newer, field);
  }
  return {...next, editedAt: Object.keys(times).length ? times : undefined};
}

// Until when changes of a context were saved without their times: by an earlier version, also after going back to one. Such
// a version makes the context's `window` anew with each save, and so leaves out this value. A time in the future is from
// before the clock was changed, and tells nothing.
/** @param {Pick<SavedContext, "window" | "savedAt">} context */
function timesSince({window, savedAt}) {
  const isLast = window?.savedAt === savedAt && window?.timesSince !== undefined;
  const time = isLast ? window.timesSince : Date.parse(savedAt) || 0;
  return isAhead(time) ? 0 : time;
}

if (typeof module === "object" && module.exports) Object.assign(module.exports, {editTimes, newerEdits, timesSince});
