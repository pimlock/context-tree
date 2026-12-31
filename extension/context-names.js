"use strict";

// When two context names are the same, shared by the background, the palette and the sidebar.

// Characters that show nothing. Unicode's own list lacks Braille's blank, the marks of annotations, the sign for an
// embedded object and the empty note head.
const UNSEEN = /[\p{Cc}\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\u2800\ufff9-\ufffc\u{1d159}]/gu;
// The flags of England, Scotland and Wales are a black flag with letters that show nothing. Anywhere else such letters are
// hidden text.
const LETTERED_FLAGS = ["gbeng", "gbsct", "gbwls"].map(code =>
  String.fromCodePoint(0x1f3f4, ...[...code].map(letter => 0xe0000 + letter.codePointAt(0)), 0xe007f),
);
const FLAG = new RegExp(`(${LETTERED_FLAGS.join("|")})`, "u");
const HIDDEN_LETTER = /[\u{e0000}-\u{e007f}]/gu;
// What changes how the character before it looks, in emoji and in the scripts that have such variants. Alone, or after
// another character, it shows nothing.
const VARIANT = /(?<=\p{Emoji})[\ufe0e\ufe0f]|(?<=\p{Script=Han})[\ufe00-\ufe02\u{e0100}-\u{e01ef}]/u;
// A joiner between two letters of a script that needs them, such as Persian, or between emoji.
const JOINED = /[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}]/u;
const PLAIN_SCRIPT = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;
const JOINER = new RegExp(
  `(?<=(?!${PLAIN_SCRIPT.source})${JOINED.source})\\p{Join_Control}(?=(?!${PLAIN_SCRIPT.source})${JOINED.source})`,
  "u",
);
const SHAPING = new RegExp(`(${VARIANT.source}|${JOINER.source})`, "u");

// Changes the text between the matches of a pattern with one group, and keeps the matches.
function between(text, pattern, change) {
  return text
    .split(pattern)
    .map((part, index) => (index % 2 ? part : change(part)))
    .join("");
}

// Names that look the same get the same key: without what shows nothing, and whatever the case, the spaces, and the way
// letters are encoded. Letters of other alphabets that look alike stay different.
function nameKey(name) {
  const plain = text => between(text.replace(/\s+/gu, " "), FLAG, part => part.replace(UNSEEN, "")).normalize("NFKC");
  // Taking a character out can join a letter with its accent, and normalizing can give a character that shows nothing.
  const folded = plain(plain(name)).toUpperCase().toLowerCase();
  return plain(folded).replace(/ +/g, " ").trim();
}

function isEqualName(one, other) {
  return one.toLowerCase() === other.toLowerCase();
}

// The one of `names` that is in the way of a new `name`: an equal one, or else one that looks the same.
function usedName(names, name) {
  const key = nameKey(name);
  return names.find(other => isEqualName(other, name)) ?? names.find(other => nameKey(other) === key);
}

// The name that a new `name` only looks like, or undefined. The user can't see why such a name is taken.
function lookAlike(names, name) {
  const used = name && usedName(names, name);
  return used && !isEqualName(used, name) ? used : undefined;
}

// The start of a text, at most `length` long, and never with half an emoji at its end.
function cutText(text, length) {
  return text.length > length ? text.slice(0, length).replace(/[\ud800-\udbff]$/, "") : text;
}

// A name that the user chose, without letters that show nothing.
function withoutHiddenText(name) {
  return between(name, FLAG, part => part.replace(HIDDEN_LETTER, ""));
}

// A name from a tool as it is saved: what shows nothing goes, unless it shapes what is around it, and spaces are single.
// Empty if nothing visible is left.
function cleanName(name) {
  const visible = part => between(part, SHAPING, text => text.replace(UNSEEN, ""));
  const plain = between(name.replace(/\s/gu, " "), FLAG, visible).replace(/ +/g, " ").normalize("NFC").trim();
  return nameKey(plain) ? plain : "";
}

if (typeof module === "object" && module.exports)
  Object.assign(module.exports, {nameKey, isEqualName, usedName, lookAlike, cutText, withoutHiddenText, cleanName});
