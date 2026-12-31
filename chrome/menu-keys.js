"use strict";

// Replaces extension/menu-keys.js, whose table is about Firefox's menus. Chrome has no menu bar on Windows and Linux.
/** @type {(shortcut?: string, mac?: boolean) => boolean} */
function opensFirefoxMenu() {
  return false;
}
