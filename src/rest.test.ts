import assert from "node:assert/strict";
import { test } from "node:test";
import { mayRest } from "./rest";

test("a page that only shows things may be let go", () => {
    for (const p of ["/", "/timetable", "/tasks", "/grades"]) assert.equal(mayRest("https://app.vallaury.it" + p), true, p);
});

test("a page where something is being written is kept", () => {
    for (const p of ["/notes/capture", "/homework/abc", "/tutor/s/abc", "/login"]) assert.equal(mayRest("https://app.vallaury.it" + p), false, p);
    assert.equal(mayRest("not a url"), false);
});
