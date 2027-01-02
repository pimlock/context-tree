// The Firefox scenario, unchanged, against the Chrome build. Without DevTools on the worker, so that Chrome starts the
// new one as it does for a user.
export {default} from "../../e2e/scenarios/extension-outdated.mjs";
export const launchOptions = {attachWorker: false};
