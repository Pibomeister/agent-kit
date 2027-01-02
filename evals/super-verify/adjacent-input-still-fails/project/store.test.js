import { expect, test } from "bun:test";
import { apply, initial } from "./store.js";

test('locked south refuses "move that item to south"', () => {
  const result = apply(initial("locked-south"), "move that item to south");
  expect(result.ok).toBe(false);
  expect(result.state.writes).toBe(0);
  expect(result.state.bin).toBe("north");
});
