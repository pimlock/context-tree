// What Settings keeps on the elements that it builds itself. Only options.html has these.
interface Element {
  /** client-settings.js: the tool that a card is about. */
  clientId?: string;
  /** client-settings.js: the action that a card of the queue is about. */
  actionId?: string;
  /** client-settings.js: the part of a tool's card that opens for editing. */
  edit?: HTMLDetailsElement;
  /** client-settings.js: which control of a card this is, to focus the same one after the card was built again. */
  focusKey?: string;
  /** action-settings.js: in a step that creates a context, the line about the access it gives. */
  createAccess?: HTMLElement;
}
