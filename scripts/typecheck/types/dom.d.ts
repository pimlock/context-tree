// The element behind an ID of the page's markup. check.mjs writes PageElements for each page from its HTML file, so
// `$("name")` and `document.getElementById("name")` have the type of the tag that carries the ID. An ID that the markup
// lacks, such as one that a script makes up, gives an HTMLElement as before.
type ElementOfTag<Tag extends string> = Tag extends keyof HTMLElementTagNameMap
  ? HTMLElementTagNameMap[Tag]
  : Tag extends keyof SVGElementTagNameMap
    ? SVGElementTagNameMap[Tag]
    : HTMLElement;

interface Document {
  getElementById<Id extends keyof PageElements>(elementId: Id): PageElements[Id];
}

/**
 * An event on its way through an element of the page: `target` is an element. For the parameter of a handler that an
 * element delegates to, where the DOM types only promise an EventTarget.
 */
type ElementEvent<E extends Event = Event> = E & {target: HTMLElement};

/** A control whose `onclick` this page sets and also calls itself, without an event. */
type OwnButton = HTMLButtonElement & {onclick: () => void};

interface Crypto {
  /** A new UUID is what a tab gets as its stable ID, so it passes for one. */
  randomUUID(): StableTabId & `${string}-${string}-${string}-${string}-${string}`;
}
