"use strict";

// What the file with all contexts is called, and how much one may hold (contexts-file.js). The background writes and
// reads the file. Settings refuses a file that is too large before it sends it there, so both load this script.

const CONTEXTS_FILE = Object.freeze({
  format: "context-tree-contexts",
  version: 1,
  maxBytes: 50 * 1024 * 1024,
  maxContexts: 5000,
  maxTabs: 50000,
  // Walks down a tree call themselves once for each level. No tree that someone made is this deep.
  maxLevels: 1000,
  // A file longer than this is written without line breaks and spaces, which leaves room up to the limit: whatever was
  // loaded can be saved and loaded again.
  readableBytes: 40 * 1024 * 1024,
  // Each object and list takes memory, also one that no version of the format has.
  maxNesting: 100,
  maxObjects: 1000000,
  // How many missing containers one click can create.
  maxNewContainers: 100,
  // How many of the entries that can't be loaded are listed.
  maxProblems: 100,
});
