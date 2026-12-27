"use strict";

// When two context names are the same, shared by the background, the palette and the sidebar.

// Characters that show nothing. Unicode's own list lacks Braille's blank, the marks of annotations, the sign for an
// embedded object and the empty note head.
const UNSEEN = /[\p{Cc}\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\u2800\ufff9-\ufffc\u{1d159}]/gu;
// Those that change how the letters or signs around them look: joiners and variants, as in Persian and in emoji.
const SHAPING = /\p{Join_Control}|\p{Variation_Selector}|[\u{e0020}-\u{e007f}]/u;

// Names that look the same get the same key: without what shows nothing, and whatever the case, the spaces, and the way
// letters are encoded. Letters of other alphabets that look alike stay different.
function nameKey(name) {
  const plain = text => text.replace(/\s+/gu, " ").replace(UNSEEN, "").normalize("NFKC");
  // Taking a character out can join a letter with its accent, and normalizing can give a character that shows nothing.
  const folded = plain(plain(name)).toUpperCase().toLowerCase();
  return plain(folded).replace(/ +/g, " ").trim();
}

function isSameName(one, other) {
  return nameKey(one) === nameKey(other);
}

// A name from a tool as it is saved: what shows nothing goes, unless it shapes what is around it, and spaces are single.
// Empty if nothing visible is left.
function cleanName(name) {
  const plain = name
    .replace(/\s/gu, " ")
    .replace(UNSEEN, character => (SHAPING.test(character) ? character : ""))
    .replace(/ +/g, " ")
    .normalize("NFC")
    .trim();
  return nameKey(plain) ? plain : "";
}

if (typeof module === "object" && module.exports) module.exports = {nameKey, isSameName, cleanName};
