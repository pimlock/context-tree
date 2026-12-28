#!/usr/bin/env node
// Look up a version on addons.mozilla.org and download its signed file once AMO approves it.
// Used by .github/workflows/release.yml so a release can upload now and collect the signed file later,
// for example after a human review. Reads WEB_EXT_API_KEY and WEB_EXT_API_SECRET, like web-ext.
//   node scripts/amo.js collect X.Y.Z OUT.xpi [--wait SECONDS]
// Prints the file status to stdout: missing (never uploaded), unreviewed (awaiting review), or public
// (approved; the signed file is now at OUT.xpi, checked against AMO's hash). With --wait, polls until the
// file is public or the time runs out. Exits 1 if AMO rejected or disabled the version, or on any error.
"use strict";

const {createHash, createHmac, randomUUID} = require("node:crypto");
const {writeFileSync} = require("node:fs");

const API = "https://addons.mozilla.org/api/v5/";
const ADDON_ID = "context-tree@pimlock.github.io";
const POLL_INTERVAL_MS = 30_000;
// The waits before asking again after a network error or a 5xx answer.
const RETRY_MS = [5_000, 20_000, 60_000];

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

// AMO's JWT: HS256, issuer is the API key, at most five minutes long. https://mozilla.github.io/addons-server/topics/api/auth.html
function makeJwt(key, secret, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const header = base64url(JSON.stringify({alg: "HS256", typ: "JWT"}));
  const payload = base64url(JSON.stringify({iss: key, jti: randomUUID(), iat, exp: iat + 60}));
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function createClient({key, secret, fetch = globalThis.fetch, api = API, addonId = ADDON_ID, sleep = pauseFor}) {
  if (!key || !secret) throw new Error("Set WEB_EXT_API_KEY and WEB_EXT_API_SECRET.");
  // The answer with its whole body, as the connection can also break in the middle of it.
  const request = async (url, waits = RETRY_MS) => {
    let problem;
    try {
      const headers = {Authorization: `JWT ${makeJwt(key, secret)}`, Accept: "application/json"};
      const response = await fetch(url, {headers});
      const answer = {ok: response.ok, status: response.status, bytes: Buffer.from(await response.arrayBuffer())};
      if (answer.status < 500 || !waits.length) return answer;
      problem = `AMO returned ${answer.status}`;
    } catch (error) {
      if (!waits.length) throw error;
      problem = `AMO did not answer (${error.cause?.code ?? error.message})`;
    }
    console.error(`${problem}. Asking again in ${waits[0] / 1000} s.`);
    await sleep(waits[0]);
    return request(url, waits.slice(1));
  };

  // The "v" prefix makes AMO look the version up by number rather than by id.
  async function getVersion(version) {
    const url = new URL(`addons/addon/${encodeURIComponent(addonId)}/versions/v${encodeURIComponent(version)}/`, api);
    const response = await request(url);
    if (response.status === 404) return {status: "missing"};
    if (!response.ok) throw new Error(`AMO returned ${response.status} for version ${version}.`);
    const data = JSON.parse(response.bytes);
    if (data.version !== version || !data.file)
      throw new Error(`AMO returned an unexpected record for version ${version}.`);
    return {
      status: data.is_disabled ? "disabled" : data.file.status,
      url: data.file.url,
      hash: data.file.hash,
      editUrl: data.edit_url,
    };
  }

  async function download(info, out) {
    const response = await request(new URL(info.url));
    if (!response.ok) throw new Error(`Downloading the signed file failed with ${response.status}.`);
    const {bytes} = response;
    const expected = /^sha256:([0-9a-f]{64})$/.exec(info.hash ?? "");
    if (!expected) throw new Error(`AMO gave no SHA-256 hash for the signed file (${info.hash}).`);
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected[1])
      throw new Error(`The signed file's SHA-256 ${actual} does not match AMO's ${expected[1]}.`);
    writeFileSync(out, bytes);
  }

  return {getVersion, download};
}

async function collect(client, version, out, {waitMs = 0, intervalMs = POLL_INTERVAL_MS, sleep, log = () => {}} = {}) {
  const pause = sleep ?? pauseFor;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const info = await client.getVersion(version);
    if (info.status === "public") {
      await client.download(info, out);
      log(`Version ${version} is signed. Saved ${out}.`);
      return "public";
    }
    if (info.status === "disabled") {
      throw new Error(`AMO rejected or disabled version ${version}.${info.editUrl ? ` See ${info.editUrl}` : ""}`);
    }
    if (info.status !== "missing" && info.status !== "unreviewed") {
      throw new Error(`AMO reports an unknown status "${info.status}" for version ${version}.`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      log(`Version ${version} is ${info.status} on AMO.${info.editUrl ? ` ${info.editUrl}` : ""}`);
      return info.status;
    }
    log(`Version ${version} is ${info.status} on AMO. Checking again in ${Math.round(intervalMs / 1000)} s.`);
    await pause(Math.min(intervalMs, remaining));
  }
}

async function main(argv) {
  const [command, version, out, ...rest] = argv;
  if (command !== "collect" || !version || !out)
    throw new Error("Usage: amo.js collect X.Y.Z OUT.xpi [--wait SECONDS]");
  let waitMs = 0;
  if (rest.length) {
    if (rest[0] !== "--wait" || !/^\d+$/.test(rest[1] ?? "") || rest.length !== 2)
      throw new Error("Expected --wait SECONDS.");
    waitMs = Number(rest[1]) * 1000;
  }
  const client = createClient({key: process.env.WEB_EXT_API_KEY, secret: process.env.WEB_EXT_API_SECRET});
  const status = await collect(client, version, out, {waitMs, log: message => console.error(message)});
  console.log(status);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`amo: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {collect, createClient, makeJwt};
