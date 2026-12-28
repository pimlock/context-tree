"use strict";

const assert = require("node:assert/strict");
const {createHash, createHmac} = require("node:crypto");
const {mkdtempSync, readFileSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {test} = require("node:test");

const {collect, createClient, makeJwt} = require("../scripts/amo.js");

const SIGNED = Buffer.from("signed xpi bytes");
const SIGNED_HASH = `sha256:${createHash("sha256").update(SIGNED).digest("hex")}`;
const DOWNLOAD = "https://addons.mozilla.org/firefox/downloads/file/42/context_tree-0.7.0.xpi";

// A fake AMO: answers the version detail endpoint from a list of states, one per call, then the download.
function fakeAmo(states, {bytes = SIGNED} = {}) {
  const calls = [];
  const retries = [];
  const fetch = async (url, options) => {
    calls.push({url: String(url), auth: options.headers.Authorization});
    if (String(url) === DOWNLOAD) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
      };
    }
    const state = states.length > 1 ? states.shift() : states[0];
    if (state === "offline") throw new TypeError("fetch failed");
    if (state === "broken off") {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => {
          throw new TypeError("terminated");
        },
      };
    }
    const reply = (status, data) => ({
      ok: status === 200,
      status,
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(data)).buffer,
    });
    if (state === "missing") return reply(404, {detail: "Not found."});
    if (state === "error") return reply(503, {});
    if (state === "denied") return reply(401, {});
    return reply(200, {
      version: "0.7.0",
      is_disabled: state === "author-disabled",
      edit_url: "https://addons.mozilla.org/developers/addon/x/versions/1",
      file: {status: state === "author-disabled" ? "public" : state, url: DOWNLOAD, hash: SIGNED_HASH},
    });
  };
  const sleep = async ms => retries.push(ms);
  return {calls, retries, client: createClient({key: "user:1:2", secret: "s3cret", fetch, sleep})};
}

function out() {
  return join(mkdtempSync(join(tmpdir(), "amo-")), "context_tree-0.7.0.xpi");
}

test("requests carry a short-lived HS256 JWT signed with the API secret", () => {
  const token = makeJwt("user:1:2", "s3cret", 1_700_000_000_000);
  const [header, payload, signature] = token.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), {alg: "HS256", typ: "JWT"});
  const claims = JSON.parse(Buffer.from(payload, "base64url"));
  assert.equal(claims.iss, "user:1:2");
  assert.equal(claims.iat, 1_700_000_000);
  assert.ok(claims.exp > claims.iat && claims.exp - claims.iat <= 300);
  assert.match(claims.jti, /^[0-9a-f-]{36}$/);
  assert.equal(signature, createHmac("sha256", "s3cret").update(`${header}.${payload}`).digest("base64url"));
  assert.notEqual(makeJwt("user:1:2", "s3cret").split(".")[1], makeJwt("user:1:2", "s3cret").split(".")[1]);
  assert.throws(() => createClient({key: "", secret: "x", fetch() {}}), /WEB_EXT_API_KEY/);
});

test("an approved version is downloaded, checked against AMO's hash, and saved", async () => {
  const {calls, client} = fakeAmo(["public"]);
  const file = out();
  assert.equal(await collect(client, "0.7.0", file), "public");
  assert.deepEqual(readFileSync(file), SIGNED);
  assert.equal(
    calls[0].url,
    "https://addons.mozilla.org/api/v5/addons/addon/context-tree%40pimlock.github.io/versions/v0.7.0/",
  );
  assert.equal(calls[1].url, DOWNLOAD);
  for (const call of calls) assert.match(call.auth, /^JWT [\w-]+\.[\w-]+\.[\w-]+$/);
});

test("a held or missing version is reported without waiting or downloading", async () => {
  for (const state of ["unreviewed", "missing"]) {
    const {calls, client} = fakeAmo([state]);
    const file = out();
    assert.equal(await collect(client, "0.7.0", file), state);
    assert.equal(calls.length, 1);
    assert.equal(existsSync(file), false);
  }
});

test("waiting polls until AMO approves, and gives up cleanly at the deadline", async () => {
  const slept = [];
  const sleep = async ms => slept.push(ms);
  const approved = fakeAmo(["missing", "unreviewed", "unreviewed", "public"]);
  assert.equal(await collect(approved.client, "0.7.0", out(), {waitMs: 60_000, intervalMs: 10, sleep}), "public");
  assert.equal(slept.length, 3);

  const held = fakeAmo(["unreviewed"]);
  let now = 0;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const status = await collect(held.client, "0.7.0", out(), {
      waitMs: 25,
      intervalMs: 10,
      sleep: async ms => {
        now += ms;
      },
    });
    assert.equal(status, "unreviewed");
    assert.equal(held.calls.length, 4);
  } finally {
    Date.now = realNow;
  }
});

test("a network error or a 5xx answer does not end the collecting at once", async () => {
  const {retries, client} = fakeAmo(["offline", "error", "broken off", "public"]);
  const file = out();
  assert.equal(await collect(client, "0.7.0", file), "public");
  assert.deepEqual(readFileSync(file), SIGNED);
  assert.deepEqual(retries, [5_000, 20_000, 60_000]);

  const down = fakeAmo(["offline"]);
  await assert.rejects(collect(down.client, "0.7.0", out()), /fetch failed/);
  assert.equal(down.calls.length, 4);
  // An answer that will not change by itself is final.
  const denied = fakeAmo(["denied"]);
  await assert.rejects(collect(denied.client, "0.7.0", out()), /AMO returned 401/);
  assert.equal(denied.calls.length, 1);
});

test("rejected, disabled, tampered or failed lookups stop the release", async () => {
  await assert.rejects(collect(fakeAmo(["disabled"]).client, "0.7.0", out()), /rejected or disabled.*versions\/1/);
  await assert.rejects(collect(fakeAmo(["author-disabled"]).client, "0.7.0", out()), /rejected or disabled/);
  await assert.rejects(collect(fakeAmo(["error"]).client, "0.7.0", out()), /AMO returned 503/);
  await assert.rejects(collect(fakeAmo(["mystery"]).client, "0.7.0", out()), /unknown status "mystery"/);
  const file = out();
  await assert.rejects(
    collect(fakeAmo(["public"], {bytes: Buffer.from("tampered")}).client, "0.7.0", file),
    /does not match AMO's/,
  );
  assert.equal(existsSync(file), false);
});
