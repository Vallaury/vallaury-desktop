/**
 * Zoom, decided by the app itself. The system's menu shortcuts depend on the keyboard layout ("Ctrl and +" often never arrives, while
 * "Ctrl and -" does), which leaves a person with a small page and no way back. Here every key that means bigger, smaller or normal is read.
 */
export const STEPS = [0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

export type Move = "in" | "out" | "reset";
export type Key = { type: string; key: string; code?: string; control: boolean; meta: boolean; alt: boolean };

/** What a key press asks for, or null. AltGr (control and alt together) is left to typing. */
export function zoomKey(k: Key, mac: boolean): Move | null {
    if (k.type !== "keyDown" || k.alt || !(mac ? k.meta : k.control)) return null;
    if (k.key === "+" || k.key === "=" || k.code === "NumpadAdd") return "in";
    if (k.key === "-" || k.key === "_" || k.code === "NumpadSubtract") return "out";
    if (k.key === "0" || k.code === "Numpad0") return "reset";
    return null;
}

/** A kept value that is broken or out of range becomes a usable one: nobody stays stuck with an unreadable page. */
export function clamp(factor: unknown): number {
    if (typeof factor !== "number" || !Number.isFinite(factor) || factor <= 0) return 1;
    return Math.min(STEPS[STEPS.length - 1]!, Math.max(STEPS[0]!, factor));
}

export function step(factor: number, move: Move): number {
    if (move === "reset") return 1;
    const now = clamp(factor);
    const next = move === "in" ? STEPS.find((s) => s > now + 0.001) : [...STEPS].reverse().find((s) => s < now - 0.001);
    return next ?? now;
}
