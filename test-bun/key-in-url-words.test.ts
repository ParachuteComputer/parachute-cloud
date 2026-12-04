// T-576: both workers refuse a key in the address (`?key=`) with the same words. Two copies (the workers share no
// module), held equal here.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const constant = (file: string) => {
  const m = /export const KEY_IN_URL_MESSAGE = "([^"]+)"/.exec(readFileSync(resolve(import.meta.dir, "..", file), "utf8"));
  expect(m, file).not.toBeNull();
  return m![1];
};

test("the vault worker and the account door say the same thing about ?key=", () => {
  expect(constant("workers/identity/src/account-mcp-http.ts")).toBe(constant("workers/vault/src/auth.ts"));
});
