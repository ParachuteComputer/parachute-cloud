/**
 * A typed key's scope when the engine gives no expansion for the types it names. Today's engine always gives one for a
 * non-empty list, so only the engine's function is replaced here (never Cloud's own): the answer must permit nothing,
 * not read as "no scope", which is the whole vault.
 */
import { expect, it, vi } from "vitest";

vi.mock("@openparachute/core/src/rest/scope.js", async (original) => ({
  ...(await original<typeof import("@openparachute/core/src/rest/scope.js")>()),
  expandTokenTagScopeNow: () => null,
}));

import { tagVisibleInScope } from "@openparachute/core/src/rest/scope.js";
import { scopeQueryParams, tagScopeFor } from "../src/cloud-scope.ts";

it("no expansion for named types is an empty scope, never the whole vault", () => {
  const roots = ["recipe"];
  const scope = tagScopeFor({} as never, roots);
  expect(scope.raw).toEqual(["recipe"]);
  expect([...scope.allowed!]).toEqual([]);
  expect(tagVisibleInScope("diary", scope.allowed, scope.raw)).toBe(false);
  // a query for a type the key can't see is rewritten, as for any scoped key (an unscoped one passes through)
  expect(scopeQueryParams(new URLSearchParams("type=diary"), scope).get("type")).not.toBe("diary");
});
