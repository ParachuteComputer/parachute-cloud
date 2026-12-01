// The identity worker bundles the app's fonts as Data modules (wrangler.toml [[rules]], src/fonts.ts). A [[rules]]
// table placed above a top-level key swallows it (TOML): `workers_dev` would become the rule's, and the next deploy
// would drop the workers.dev fallback. Both must stay where wrangler reads them.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const conf = Bun.TOML.parse(readFileSync(join(import.meta.dir, "..", "workers", "identity", "wrangler.toml"), "utf8")) as Record<string, any>;

describe("identity wrangler.toml: the font rule", () => {
  test("woff2 files are Data modules, and the rule holds nothing else", () => {
    expect(conf.rules).toEqual([{ type: "Data", globs: ["**/*.woff2"], fallthrough: true }]);
  });
  test("the top-level keys stay top-level (workers.dev stays on)", () => {
    expect(conf.workers_dev).toBe(true);
    expect(conf.main).toBe("src/index.ts");
  });
});
