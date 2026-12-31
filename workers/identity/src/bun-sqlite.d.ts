// Type-only ambient declaration for `@openparachute/core` modules that import `bun:sqlite` in type positions
// (`skills.ts`, `tag-hierarchy.ts`, `grants.ts`), reached transitively via `import type` from `mcp-short.ts` / `types.ts`
// or `typed-keys.test.ts`. Completely erased at runtime; keeps `workers/identity` free of `@types/bun` global DOM/fetch conflicts.
declare module "bun:sqlite" {
  export class Database {
    prepare(sql: string): {
      get(...params: unknown[]): unknown;
      all(...params: unknown[]): unknown[];
      run(...params: unknown[]): unknown;
    };
    query(sql: string): {
      get(...params: unknown[]): unknown;
      all(...params: unknown[]): unknown[];
      run(...params: unknown[]): unknown;
    };
    exec(sql: string): void;
  }
}
