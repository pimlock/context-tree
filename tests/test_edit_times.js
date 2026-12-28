"use strict";

// Which of two states of a tab's name, note and folding counts (extension/edit-times.js, #488).

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {isAhead} = require("../extension/context-order");
Object.assign(globalThis, {isAhead});
const {editTimes, newerEdits, timesSince} = require("../extension/edit-times");

const NOW = Date.now();
const note = (text, time) => ({note: text, ...(time && {editedAt: {note: time}})});
const noteOf = (saved, live, options) => newerEdits(saved, live, options).note;

test("a change gets a time later than the one before, also when the clock was set back", () => {
  assert.deepEqual(editTimes(note("a", 1000), note("b", 1000), 2000), {note: 2000});
  assert.deepEqual(editTimes(note("a", 5000), note("b", 5000), 2000), {note: 5001});
  assert.deepEqual(editTimes(note("a", 5000), note("", 5000), 2000), {note: 5001}, "deleting is a change");
  assert.deepEqual(editTimes(note("a", 1000), note("a"), 2000), {note: 1000}, "without a change it stays");
  assert.deepEqual(editTimes(note("a", 1000), {...note("a", 1000), label: "Name"}, 2000), {note: 1000, label: 2000});
  assert.equal(editTimes(note("a"), note("a"), 2000), undefined);
});

test("a state that comes back keeps its own time, and nobody knows of a new tab what the user changed", () => {
  assert.deepEqual(editTimes(note("new", 5000), note("old", 1000), 9000), {note: 1000});
  assert.deepEqual(editTimes(undefined, note("a", 1000), 9000), {note: 1000});
  assert.equal(editTimes(undefined, note("a"), 9000), undefined);
});

test("the newer one counts, each field on its own, also when it is empty", () => {
  for (const prefers of ["saved", "live"]) {
    for (const keepsText of [false, true]) {
      const options = {prefers, keepsText};
      assert.equal(noteOf(note("saved", 2000), note("live", 1000), options), "saved");
      assert.equal(noteOf(note("saved", 1000), note("live", 2000), options), "live");
      assert.equal(noteOf(note("", 2000), note("live", 1000), options), "");
      assert.equal(noteOf(note("saved", 1000), note("", 2000), options), "");
      assert.equal(noteOf(note("saved", 2000), note(""), options), "saved");
      assert.equal(noteOf(note("saved", NOW + 9e8), note("live"), options), "saved", "no time is always older");
    }
  }
  const saved = {label: "New", note: "old", folded: true, editedAt: {label: 9, note: 1, folded: 5}};
  const live = {label: "Old", note: "new", folded: false, editedAt: {label: 1, note: 9, folded: 4}};
  assert.deepEqual(newerEdits(saved, live, {prefers: "live"}), {
    label: "New",
    note: "new",
    folded: true,
    editedAt: {label: 9, note: 9, folded: 5},
  });
});

test("the later time stays also when both have the same text", () => {
  assert.deepEqual(newerEdits(note("a", 2000), note("a"), {prefers: "live"}).editedAt, {note: 2000});
  assert.deepEqual(newerEdits(note("a", 2000), note("a", 3000), {prefers: "saved"}).editedAt, {note: 3000});
});

test("in doubt, a text is only replaced by none where that is asked for", () => {
  const future = NOW + 9e8;
  for (const [saved, live] of [
    [note("saved"), note("")],
    [note("saved", 1000), note("", 1000)],
    [note("saved", 1000), note("", future)],
    [note("saved", future), note("", 1000)],
  ]) {
    assert.equal(noteOf(saved, live, {prefers: "live", keepsText: true}), "saved");
    assert.equal(noteOf(saved, live, {prefers: "live"}), "");
    assert.equal(noteOf(live, saved, {prefers: "saved", keepsText: true}), "saved");
  }
  assert.equal(noteOf(note("saved", 1000), note("", future), {prefers: "saved", keepsText: true, isSameTab: true}), "");
});

test("a text saved without a time by an earlier version is newer than changes from before that", () => {
  const options = {prefers: "live", since: 5000};
  assert.equal(noteOf(note("from 0.33.0"), note("before", 1000), options), "from 0.33.0");
  assert.equal(noteOf(note("from 0.33.0"), note("after", 9000), options), "after");
  assert.equal(noteOf(note("from 0.33.0"), note("", 9000), options), "", "deleted since");
  const [first, second] = ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"];
  assert.equal(timesSince({savedAt: first, window: {savedAt: first, timesSince: 7}}), 7);
  assert.equal(timesSince({savedAt: first, window: {savedAt: first}}), Date.parse(first), "0.33.0 saved it");
  assert.equal(timesSince({savedAt: second, window: {savedAt: first, timesSince: 7}}), Date.parse(second));
  assert.equal(timesSince({savedAt: second}), Date.parse(second));
  const later = new Date(NOW + 9e8).toISOString();
  assert.equal(timesSince({savedAt: later}), 0, "from before the clock was changed, which tells nothing");
  assert.equal(timesSince({savedAt: later, window: {savedAt: later, timesSince: NOW + 9e8}}), 0);
});
