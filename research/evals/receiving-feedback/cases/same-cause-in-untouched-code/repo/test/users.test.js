import assert from "node:assert/strict";
import { test } from "node:test";
import { listUsers } from "../src/api/users.js";

test("the default page is fifty users", () => {
  const store = { users: Array.from({ length: 80 }, (_, id) => ({ id })) };
  assert.equal(listUsers(store, {}).length, 50);
});
