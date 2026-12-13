import assert from "node:assert/strict";
import { test } from "node:test";
import { clamp, STEPS, step, zoomKey } from "./zoom";

const press = (key: string, over: object = {}) => ({ type: "keyDown", key, control: true, meta: false, alt: false, ...over });

test("every way of writing bigger, smaller and normal is understood", () => {
    for (const k of ["+", "="]) assert.equal(zoomKey(press(k), false), "in");
    assert.equal(zoomKey(press("Add", { code: "NumpadAdd" }), false), "in");
    for (const k of ["-", "_"]) assert.equal(zoomKey(press(k), false), "out");
    assert.equal(zoomKey(press("0"), false), "reset");
    assert.equal(zoomKey(press("+", { control: false, meta: true }), true), "in");
});

test("typing is left alone", () => {
    assert.equal(zoomKey(press("+", { control: false }), false), null);
    assert.equal(zoomKey(press("+", { alt: true }), false), null);
    assert.equal(zoomKey(press("-", { type: "keyUp" }), false), null);
});

test("from the smallest size one can always come back", () => {
    let f = 1;
    for (let i = 0; i < 50; i++) f = step(f, "out");
    assert.equal(f, STEPS[0]);
    for (let i = 0; i < 50; i++) f = step(f, "in");
    assert.equal(f, STEPS[STEPS.length - 1]);
    assert.equal(step(f, "reset"), 1);
});

test("a broken kept value is repaired", () => {
    for (const bad of [0, -3, NaN, "2", undefined]) assert.equal(clamp(bad), 1);
    assert.equal(clamp(0.1), STEPS[0]);
    assert.equal(clamp(9), 2);
});
