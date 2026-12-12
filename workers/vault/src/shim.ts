/**
 * DatabaseShim — a `bun:sqlite`-`Database`-shaped adapter over a Cloudflare
 * Durable Object `SqlStorage` handle.
 *
 * `@openparachute/core` is dependency-pure: its `Store` implementation never
 * constructs a database, it takes an injected `Database` handle and calls a
 * tiny synchronous surface on it — `prepare(sql) -> { get, all, run }`,
 * `query(sql)` (a `prepare` alias), and `exec(sql)`. DO's `SqlStorage` is also
 * synchronous, so the adapter is mechanical.
 *
 * Two constructs cannot be passed through verbatim and are intercepted here for
 * the Phase-0 spike:
 *
 *  1. Transaction control (`BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`).
 *     DO's `sql.exec` throws on explicit transaction statements — the object is
 *     itself the transaction boundary. For the spike we no-op them and COUNT
 *     them (+ capture the core call-site) so Phase 1 can replace the ~13
 *     imperative `BEGIN/COMMIT` blocks with a `store.transaction(cb)` that DO
 *     backs with `ctx.storage.transactionSync`.
 *
 *  2. Durability PRAGMAs (`journal_mode`/`synchronous`/`wal_autocheckpoint`).
 *     DO owns durability; these are meaningless. `journal_mode` is READ back by
 *     `applyConnectionPragmas` (it expects a `{ journal_mode: "wal" }` row), so
 *     we synthesize that row; the rest are no-ops.
 *
 * Everything else — including the introspection PRAGMAs `table_info` /
 * `table_xinfo` and `PRAGMA foreign_keys = ON` — is passed straight through to
 * real DO SQLite. Those are the Phase-0 unknowns; we deliberately let them hit
 * the platform so the spike measures real behavior.
 */

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface InterceptRecord {
  kind: "transaction" | "pragma";
  stmt: string;
  /** First engine (`@openparachute/core`) frame in the call stack, if resolvable. */
  caller?: string;
}

// Leading keyword(s) that mean "transaction control" — blocked by DO sql.exec.
const TXN_RE = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
// Durability PRAGMAs DO does not honor (it manages the WAL itself).
const NOOP_PRAGMA_RE = /^\s*PRAGMA\s+(journal_mode|synchronous|wal_autocheckpoint)\b/i;
// journal_mode is read back and must yield a plausible row.
const JOURNAL_PRAGMA_RE = /^\s*PRAGMA\s+journal_mode\b/i;

/**
 * DO's `sql.exec` supports multi-statement strings, leading comments, and
 * trigger `BEGIN...END` bodies — but throws "SQL code did not contain a
 * statement" if the final segment (after the last `;`) is comment/whitespace
 * only. Core's `SCHEMA_SQL` ends with a comment block, so peel trailing
 * comments + whitespace before handing the string to DO. (Empty-after-strip
 * ⇒ nothing to run.)
 *
 * Invariant: only trusted, first-party schema/migration SQL reaches `exec()`
 * (core's `SCHEMA_SQL` + `migrateToVN`). User input never flows here — all
 * user-supplied values arrive as bound params through `prepare()` — so this
 * lexical strip does not need to reason about comment markers inside string
 * literals.
 */
function stripTrailingComments(sql: string): string {
  let s = sql;
  for (;;) {
    const before = s;
    s = s.replace(/\s+$/, "");
    s = s.replace(/--[^\n]*$/, "");
    s = s.replace(/\/\*[\s\S]*?\*\/\s*$/, "");
    if (s === before) return s;
  }
}

function coreCaller(): string | undefined {
  const stack = new Error().stack;
  if (!stack) return undefined;
  for (const line of stack.split("\n")) {
    if (line.includes("parachute-vault/core") || line.includes("packages/vault/core") || line.includes("@openparachute/core")) {
      return line.trim().replace(/^at\s+/, "");
    }
  }
  return undefined;
}

/**
 * The engine's scoped full-text search (core notes.ts `searchVisibleOnly`) ranks a typed key's matches in a throwaway
 * FTS5 table it makes as `temp.visible_search_<n>` and drops in the same synchronous call. Durable Object SQLite
 * refuses the temp schema (SQLITE_AUTH), so here that one table lives in the main schema under the same name for the
 * length of the call: the make, fill, rank and drop run with no await between them, so no other request sees it. It
 * costs real writes (every visible match is copied in), and a table left behind by a crash mid-call is dropped only
 * when its own number comes round again (the engine numbers them per isolate). Only names of that exact shape are
 * moved; any other `temp.` stays refused. Remove once the engine ranks without a temp table (T-700 C-2 open item).
 */
const SCRATCH_TEMP_RE = /\btemp\.(visible_search_\d+)\b/g;
const SCRATCH_CREATE_RE = /^\s*CREATE\s+VIRTUAL\s+TABLE\s+temp\.(visible_search_\d+)\b/i;

/** `query` with the engine's scratch search table moved out of the temp schema (see {@link SCRATCH_TEMP_RE}). */
export function scratchTableSql(query: string): string {
  return query.includes("temp.visible_search_") ? query.replace(SCRATCH_TEMP_RE, "$1") : query;
}

class StatementShim {
  constructor(
    private readonly sql: SqlStorage,
    private readonly query: string,
    private readonly db: DatabaseShim,
  ) {}

  get(...params: unknown[]): unknown {
    if (JOURNAL_PRAGMA_RE.test(this.query)) return { journal_mode: "wal" };
    const rows = this.sql
      .exec(this.query, ...(params as SqlStorageValue[]))
      .toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  all(...params: unknown[]): unknown[] {
    if (JOURNAL_PRAGMA_RE.test(this.query)) return [{ journal_mode: "wal" }];
    return this.sql.exec(this.query, ...(params as SqlStorageValue[])).toArray();
  }

  run(...params: unknown[]): RunResult {
    if (JOURNAL_PRAGMA_RE.test(this.query)) return { changes: 0, lastInsertRowid: 0 };
    const cursor = this.sql.exec(this.query, ...(params as SqlStorageValue[]));
    // Drain so the statement executes fully and the counters settle. RETURNING
    // statements produce rows we discard here (core reads those via `.get`).
    cursor.toArray();
    return { changes: cursor.rowsWritten, lastInsertRowid: 0 };
  }
}

export class DatabaseShim {
  /** Transaction-control statements no-op'd (the Phase-1 refactor target). */
  readonly txnIntercepts: InterceptRecord[] = [];
  /** Durability PRAGMAs no-op'd. */
  readonly pragmaNoops: InterceptRecord[] = [];

  constructor(
    private readonly sql: SqlStorage,
    private readonly storage: DurableObjectStorage,
  ) {}

  /**
   * Native DO transaction (commit-on-return / rollback-on-throw). Core's free
   * `transaction(db, fn)` helper duck-type-prefers this when the injected db
   * exposes it (vault#523 / core txn.ts), so every free-transaction site —
   * renameTag / mergeTags / batchTag / createNotes AND the boot migrations in
   * schema.ts — runs as a REAL `ctx.storage.transactionSync` instead of hitting
   * the counted no-op BEGIN interception in `exec` below. Result: those ops
   * become genuinely DO-atomic (a mid-block throw rolls the whole thing back).
   *
   * The async batch path (core `transactionAsync`, e.g. a multi-note POST)
   * can't map onto this (its callback is synchronous and forbids awaiting); it
   * uses `transactionAsync` below instead.
   */
  transactionSync<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  /**
   * Native DO transaction around an ASYNC body (commit when it resolves, roll back when it rejects): core's
   * `transactionAsync` prefers it (core txn.ts), so a batch (a multi-note POST, MCP create-note / update-note
   * `notes`, the blow-away import) is all or nothing here as on bun. Before, that path's BEGIN/COMMIT reached
   * `exec` below as counted no-ops and a batch that failed on its third note kept the first two (audit L2-05,
   * test/batch-atomic.test.ts). The body awaits only the store facade over this same synchronous connection.
   */
  transactionAsync<T>(fn: () => Promise<T>): Promise<T> {
    return this.storage.transaction(() => fn());
  }

  prepare(query: string): StatementShim {
    const created = SCRATCH_CREATE_RE.exec(query);
    if (created) this.sql.exec(`DROP TABLE IF EXISTS ${created[1]}`);
    return new StatementShim(this.sql, scratchTableSql(query), this);
  }

  /** bun:sqlite's one-shot `run(sql, ...params)`: core uses it for the scratch FTS table a scoped search builds. */
  run(query: string, ...params: unknown[]): RunResult {
    return this.prepare(query).run(...params);
  }

  // bun:sqlite exposes `.query` as a caching `prepare`; core uses it once.
  query(query: string): StatementShim {
    return new StatementShim(this.sql, query, this);
  }

  exec(sql: string): void {
    if (TXN_RE.test(sql)) {
      // DO's sql.exec throws on explicit BEGIN/COMMIT (the one construct that
      // can't be shimmed), so any raw transaction statement is a COUNTED NO-OP.
      //
      // Nothing should land here: `Store.transaction` (upsertTagRecord) routes
      // through `DoSqliteStore.transactionSync`, the free `transaction(db, fn)`
      // sites (renameTag / mergeTags / batchTag / createNotes, the boot
      // migrations) duck-type-prefer this shim's `transactionSync`, and core's
      // async batch seam (`transactionAsync`) prefers its `transactionAsync`
      // (ctx.storage.transaction; audit L2-05). The conformance tripwire
      // (cloud#26) asserts a GLOBAL 0 across boot, those ops and a batch.
      this.txnIntercepts.push({ kind: "transaction", stmt: sql.trim(), caller: coreCaller() });
      return;
    }
    if (NOOP_PRAGMA_RE.test(sql)) {
      this.pragmaNoops.push({ kind: "pragma", stmt: sql.trim() });
      return;
    }
    // Pass-through: DDL, DML, SCHEMA_SQL (multi-statement), and the
    // introspection / foreign_keys PRAGMAs the spike is here to measure.
    const cleaned = stripTrailingComments(sql);
    if (cleaned === "") return;
    this.sql.exec(cleaned);
  }

  // Some direct-open core paths (backup, auth-status) call `.close()`; the
  // Store boot path does not, but provide a no-op so the surface is complete.
  close(): void {}
}
