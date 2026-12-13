/** Pure rules for giving the memory of a window back while the app waits in the tray. */

/** How long a window stays hidden before it is let go. Updates that install while hidden wait less, so they go first. */
export const REST_AFTER_MS = 15 * 60_000;

/** Pages where something may be half written or half done: their window is never let go. */
export function mayRest(url: string): boolean {
    try {
        return !/^\/(notes|homework|tutor|study|board|login|c)(\/|$)/.test(new URL(url).pathname);
    } catch {
        return false;
    }
}

/** Runs in the page: true only when every field is empty. A page with anything filled in is kept (frameworks hide what was typed from "default" values). */
export const NOTHING_TYPED = `![...document.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea")].some((e) => e.value !== "") && ![...document.querySelectorAll("[contenteditable=true]")].some((e) => e.textContent.trim() !== "") && !document.querySelector("[aria-modal=true], dialog[open]")`;
