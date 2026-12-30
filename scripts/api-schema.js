"use strict";

// Writes api/v3.schema.json from extension/api-schema.js. The add-on's package then has only files written by hand, so
// addons.mozilla.org needs no source code with it. Run after editing the schema:
//   node scripts/api-schema.js

const {readFileSync, writeFileSync} = require("node:fs");
const {join} = require("node:path");

const root = join(__dirname, "..");
const source = join(root, "extension/api-schema.js");
const target = join(root, "api/v3.schema.json");

function render(text) {
  const [, json] = /^const API_SCHEMA = JSON\.parse\(String\.raw`([^`]*)`\);\n$/m.exec(text) ?? [];
  if (!json) throw new Error("extension/api-schema.js has no API_SCHEMA.");
  return `${JSON.stringify(JSON.parse(json), null, 2)}\n`;
}

if (require.main === module) writeFileSync(target, render(readFileSync(source, "utf8")));

module.exports = {render};
