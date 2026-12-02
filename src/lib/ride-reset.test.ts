import { test } from "node:test";
import assert from "node:assert/strict";
import { ridesToClear } from "./ride-reset";

test("marked rides stay in the list, the rest is cleared", () => {
  assert.deepEqual(ridesToClear(["a", "b", "c"], ["b"]), ["a", "c"]);
});
test("with nothing marked every ride is cleared", () => {
  assert.deepEqual(ridesToClear(["a", "b"], []), ["a", "b"]);
});
