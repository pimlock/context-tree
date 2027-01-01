"use strict";

const REVIEW_DIGEST = /^[0-9a-f]{64}$/;

function pairingCode(digest) {
  return digest.slice(0, 16).match(/.{4}/g).join("-");
}

async function tokenDigest(token) {
  const encoded = new TextEncoder().encode(token);
  const hash = await crypto.subtle.digest("SHA-256", encoded);
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function reviewUrl(url) {
  if (!/^https?:\/\//i.test(url ?? "")) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null; // An imported context can hold an address that no open tab could have.
  }
  if (parsed.username || parsed.password) return null;
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

// Firefox titles untitled or loading pages with their URL, so a title can repeat the stripped query or fragment.
function reviewTitle(title, url, link) {
  const parsed = new URL(url);
  const hidden = [parsed.search, parsed.hash]
    .filter(part => part.length > 1)
    .flatMap(part => {
      try {
        return [part, decodeURI(part)];
      } catch {
        return [part];
      }
    });
  if (!hidden.length) return title;
  const text = String(title ?? "");
  const bare = link.replace(/^https?:\/\//i, "");
  const prefix = text.replace(/^https?:\/\//i, "");
  return hidden.some(part => text.includes(part)) || prefix.startsWith(bare + "?") || prefix.startsWith(bare + "#")
    ? link
    : title;
}

function issueTags(note) {
  const matches = note.matchAll(/^\s*work#([1-9]\d{0,8})[ \t]*$/gim);
  return [...new Set([...matches].map(match => Number(match[1])))];
}

/** @returns {Promise<Reply>} */
function reviewResult(callback) {
  return serialize(async turn => {
    try {
      return {ok: true, result: await callback(turn)};
    } catch (error) {
      return errorReply(error);
    }
  });
}
