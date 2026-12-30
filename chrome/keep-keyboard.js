"use strict";

// Replaces extension/keep-keyboard.js, which recognizes the switch that a close makes by what only Firefox reports.
/** @type {<Result>(windowId: number, close: () => Result, reopenedId?: number) => Result} */
function keepKeyboard(_windowId, close) {
  return close();
}
