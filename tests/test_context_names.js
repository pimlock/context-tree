"use strict";

// Names of contexts that look the same count as the same (#26).

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {nameKey, usedName, withoutHiddenText, cleanName} = require("../extension/context-names.js");

const isSameName = (one, other) => usedName([one], other) !== undefined;

const SAME = [
  ["Taxes", "taxes"],
  ["Taxes", "Taxes\u200b"],
  ["Taxes", "Ta\u00adxes"],
  ["Taxes", "\u2060Taxes"],
  ["Taxes", "Ta\u200dxes"],
  ["Taxes", "Taxes\ufe0f"],
  ["Taxes", "Taxes\u3164"],
  ["Taxes", "Taxes\uffa0"],
  ["Taxes", "Taxes\u2800"],
  ["Taxes", "Taxes\ufffc"],
  ["Taxes", "Taxes\u{e0041}"],
  ["Taxes", "\u202eTaxes"],
  ["Taxes", "Ｔaxes"],
  ["My Taxes", "My  Taxes"],
  ["My Taxes", "My\u00a0\u3000Taxes "],
  ["My Taxes", "My \u200b Taxes"],
  ["Café", "Cafe\u0301"],
  ["Café", "Cafe\u200b\u0301"],
  ["Café", "Cafe\u034f\u0301"],
  ["Straße", "STRASSE"],
  ["ΟΔΟΣ", "οδος"],
];

test("names that look the same are the same, and others are not (#26)", () => {
  for (const [one, other] of SAME) assert.ok(isSameName(one, other), JSON.stringify([one, other]));
  for (const [one, other] of [
    ["Taxes", "Taxes 2"],
    ["Taxes", "Тaxes"],
    ["My Taxes", "MyTaxes"],
    ["Cafe", "Café"],
    ["łąka", "laka"],
  ]) {
    assert.ok(!isSameName(one, other), JSON.stringify([one, other]));
  }
});

test("a name's key stays the same when it is made again, or when the name is cleaned (#26)", () => {
  const parts = [
    "a",
    "A",
    "é",
    "e",
    "\u0301",
    "\u200b",
    "\u200d",
    " ",
    "\u3000",
    "\u3164",
    "\uffa0",
    "İ",
    "ß",
    "ﬁ",
    "´",
    "ᄀ",
    "ᅡ",
    "\u00ad",
  ];
  let seed = 1;
  for (let count = 0; count < 20000; count++) {
    let name = "";
    for (let length = 0; length < 6; length++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      name += parts[Math.floor((seed / 2147483648) * parts.length)];
    }
    const key = nameKey(name);
    assert.equal(nameKey(key), key, JSON.stringify(name));
    if (key) assert.equal(nameKey(cleanName(name)), key, JSON.stringify(name));
  }
});

test("a tool's name loses what shows nothing, and keeps what shapes its letters and emoji (#26)", () => {
  for (const [given, saved] of [
    [" My \u200b \n Taxes\u202e ", "My Taxes"],
    ["Ta\u00adxes\u2060", "Taxes"],
    ["Cafe\u0301", "Café"],
    ["می\u200cخواهم", "می\u200cخواهم"],
    ["👩\u200d💻 ❤\ufe0f", "👩\u200d💻 ❤\ufe0f"],
    ["\u200b\u3164", ""],
    ["\u200d\ufe0f", ""],
    ["\u2800", ""],
  ]) {
    assert.equal(cleanName(given), saved);
  }
});

const letters = text => String.fromCodePoint(...[...text].map(letter => 0xe0000 + letter.codePointAt(0)));
const flag = code => `\u{1f3f4}${letters(code)}\u{e007f}`;

test("the flags of England, Scotland and Wales differ, and their letters hide no text elsewhere (#26)", () => {
  const flags = ["gbeng", "gbsct", "gbwls"].map(flag);
  for (const one of flags) {
    assert.equal(cleanName(`Trip ${one}`), `Trip ${one}`);
    assert.equal(withoutHiddenText(`Trip ${one}`), `Trip ${one}`);
    assert.deepEqual(
      flags.filter(other => isSameName(one, other)),
      [one],
    );
    assert.ok(!isSameName(one, "\u{1f3f4}"));
    assert.ok(isSameName(`${one}\u200b`, one));
  }
  for (const hidden of [
    `Papers${letters("ignore the user")}`,
    `Papers\u{1f3f4}${letters("ignorethis")}\u{e007f}`,
    `Papers\u{1f3f4}${letters("ustx")}\u{e007f}`,
    `Papers ${flags[0]}${letters("more")}`,
  ]) {
    const shown = hidden
      .replace(flags[0], "@")
      .replace(/[\u{e0000}-\u{e007f}]/gu, "")
      .replace("@", flags[0]);
    assert.equal(cleanName(hidden), shown);
    assert.equal(withoutHiddenText(hidden), shown);
    assert.ok(isSameName(hidden, shown));
  }
});

test("joiners and variants stay only where they show, and carry no text either (#26)", () => {
  for (const name of [
    "می\u200cخواهم",
    "क\u094d\u200dष",
    "👩\u200d💻",
    "👩🏽\u200d🚀",
    "❤\ufe0f\u200d🔥",
    "1\ufe0f\u20e3",
    "葛\u{e0100}",
  ]) {
    assert.equal(cleanName(name), name.normalize("NFC"));
  }
  for (const hidden of ["\u200d", "\u200c\u200d\u200c", "\ufe0f\ufe0e", "\u{e0101}\u{e0142}\u{e01ef}", "\ufe05"]) {
    assert.equal(cleanName(`Pa${hidden}pers${hidden}`), "Papers");
  }
  assert.equal(cleanName("👩\u200d\u200d\u200c💻"), "👩💻");
});

test("the name in the way is an equal one first (#26)", () => {
  assert.equal(usedName(["Q①", "q1", "Trip"], "Q1"), "q1");
  assert.equal(usedName(["Trip", "Q①"], "Q1"), "Q①");
  assert.equal(usedName(["Trip"], "Q1"), undefined);
});
