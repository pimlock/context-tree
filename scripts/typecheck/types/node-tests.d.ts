// A few scripts end with `if (typeof module === "object" && module.exports) Object.assign(module.exports, …)`, so
// that the Node tests can `require` them. No browser page has `module`.
declare const module: undefined | {exports: object};
