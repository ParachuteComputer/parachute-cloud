/**
 * The engine's DDL on a fresh SQLite file, as written by the ROLLBACK engine:
 * parachute-core 0b4905b9 (packages/vault/core), Schema 35, T-701 C8 (FTS
 * indexing of attachment transcripts via `notes_attachment_text` and the 4th
 * `notes_fts` column `transcripts`, with no schema version bump).
 *
 * Production is still on Schema 32 (b77fc25), so Schema 35 has not crossed
 * into production yet; the first forward-only Schema 35 deploy will ship with
 * this DDL, making 0b4905b9 the new rollback baseline (superseding b154175f,
 * which was never deployed to production).
 *
 * Generated under bun:sqlite: that engine's BunSqliteStore on `:memory:`, then
 * the same four notes as before ("x [[Nowhere]]", A/Same, B/Same, "[[Same]]";
 * at Schema 35 their unresolved and ambiguous links are rows of `links`), then
 *   SELECT type, name, tbl_name, sql FROM sqlite_master
 *   WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name
 */
export const ROLLBACK_ENGINE = "parachute-core 0b4905b908277d64755f2076a9d21688cc437f05";
export const ROLLBACK_ENGINE_DDL: {
  schema_version: number;
  objects: { type: string; name: string; tbl_name: string; sql: string | null }[];
} =
{
 "schema_version": 35,
 "objects": [
  {
   "type": "index",
   "name": "idx_attachments_note",
   "tbl_name": "attachments",
   "sql": "CREATE INDEX idx_attachments_note ON attachments(note_id)"
  },
  {
   "type": "index",
   "name": "idx_attachments_path",
   "tbl_name": "attachments",
   "sql": "CREATE INDEX idx_attachments_path ON attachments(path)"
  },
  {
   "type": "index",
   "name": "idx_history_compact_candidates",
   "tbl_name": "history_compact_state",
   "sql": "CREATE INDEX idx_history_compact_candidates ON history_compact_state(refused, stored DESC)"
  },
  {
   "type": "index",
   "name": "idx_mcp_mint_ledger_session",
   "tbl_name": "mcp_mint_ledger",
   "sql": "CREATE INDEX idx_mcp_mint_ledger_session ON mcp_mint_ledger(parent_jti, vault_name)"
  },
  {
   "type": "index",
   "name": "idx_note_blobs_delta_of",
   "tbl_name": "note_blobs",
   "sql": "CREATE INDEX idx_note_blobs_delta_of ON note_blobs(delta_of)"
  },
  {
   "type": "index",
   "name": "idx_note_tags_note",
   "tbl_name": "note_tags",
   "sql": "CREATE INDEX idx_note_tags_note ON note_tags(note_id, tag_name)"
  },
  {
   "type": "index",
   "name": "idx_note_tags_tag",
   "tbl_name": "note_tags",
   "sql": "CREATE INDEX idx_note_tags_tag ON note_tags(tag_name, note_id)"
  },
  {
   "type": "index",
   "name": "idx_note_vectors_stale",
   "tbl_name": "note_vectors",
   "sql": "CREATE INDEX idx_note_vectors_stale ON note_vectors(model, content_hash)"
  },
  {
   "type": "index",
   "name": "idx_note_versions_hash",
   "tbl_name": "note_versions",
   "sql": "CREATE INDEX idx_note_versions_hash ON note_versions(content_hash)"
  },
  {
   "type": "index",
   "name": "idx_note_versions_note",
   "tbl_name": "note_versions",
   "sql": "CREATE INDEX idx_note_versions_note ON note_versions(note_id, version_ix DESC)"
  },
  {
   "type": "index",
   "name": "idx_note_versions_note_hash",
   "tbl_name": "note_versions",
   "sql": "CREATE INDEX idx_note_versions_note_hash ON note_versions(note_id, content_hash)"
  },
  {
   "type": "index",
   "name": "idx_note_versions_superseded",
   "tbl_name": "note_versions",
   "sql": "CREATE INDEX idx_note_versions_superseded ON note_versions(superseded_at)"
  },
  {
   "type": "index",
   "name": "idx_notes_created",
   "tbl_name": "notes",
   "sql": "CREATE INDEX idx_notes_created ON notes(created_at)"
  },
  {
   "type": "index",
   "name": "idx_notes_created_by",
   "tbl_name": "notes",
   "sql": "CREATE INDEX idx_notes_created_by ON notes(created_by)"
  },
  {
   "type": "index",
   "name": "idx_notes_created_via",
   "tbl_name": "notes",
   "sql": "CREATE INDEX idx_notes_created_via ON notes(created_via)"
  },
  {
   "type": "index",
   "name": "idx_notes_last_updated_by",
   "tbl_name": "notes",
   "sql": "CREATE INDEX idx_notes_last_updated_by ON notes(last_updated_by)"
  },
  {
   "type": "index",
   "name": "idx_notes_last_updated_via",
   "tbl_name": "notes",
   "sql": "CREATE INDEX idx_notes_last_updated_via ON notes(last_updated_via)"
  },
  {
   "type": "index",
   "name": "idx_notes_path_ext_unique",
   "tbl_name": "notes",
   "sql": "CREATE UNIQUE INDEX idx_notes_path_ext_unique ON notes(path, extension) WHERE path IS NOT NULL"
  },
  {
   "type": "index",
   "name": "idx_notes_path_nocase",
   "tbl_name": "notes",
   "sql": "CREATE INDEX idx_notes_path_nocase ON notes(path COLLATE NOCASE) WHERE path IS NOT NULL"
  },
  {
   "type": "index",
   "name": "idx_notes_updated",
   "tbl_name": "notes",
   "sql": "CREATE INDEX idx_notes_updated ON notes(updated_at, id)"
  },
  {
   "type": "index",
   "name": "idx_notes_updated_ms",
   "tbl_name": "notes",
   "sql": "CREATE INDEX idx_notes_updated_ms ON notes(updated_at_ms, id)"
  },
  {
   "type": "index",
   "name": "idx_record_types_note",
   "tbl_name": "record_types",
   "sql": "CREATE INDEX idx_record_types_note ON record_types(note_id, type_name)"
  },
  {
   "type": "index",
   "name": "idx_tokens_vault_name",
   "tbl_name": "tokens",
   "sql": "CREATE INDEX idx_tokens_vault_name ON tokens(vault_name)"
  },
  {
   "type": "index",
   "name": "links_by_was",
   "tbl_name": "links",
   "sql": "CREATE INDEX links_by_was ON links(was_id) WHERE state = 'orphaned'"
  },
  {
   "type": "index",
   "name": "links_by_words",
   "tbl_name": "links",
   "sql": "CREATE INDEX links_by_words ON links(text_key, state) WHERE state <> 'external'"
  },
  {
   "type": "index",
   "name": "links_ext",
   "tbl_name": "links",
   "sql": "CREATE INDEX links_ext ON links(text_key, relationship, created_at) WHERE state = 'external'"
  },
  {
   "type": "index",
   "name": "links_in",
   "tbl_name": "links",
   "sql": "CREATE INDEX links_in ON links(target_id, relationship) WHERE target_id IS NOT NULL"
  },
  {
   "type": "index",
   "name": "record_types_by_type",
   "tbl_name": "record_types",
   "sql": "CREATE INDEX record_types_by_type ON record_types(type_name, note_id)"
  },
  {
   "type": "table",
   "name": "attachments",
   "tbl_name": "attachments",
   "sql": "CREATE TABLE attachments (\n  id TEXT PRIMARY KEY,\n  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,\n  path TEXT NOT NULL,\n  mime_type TEXT NOT NULL,\n  metadata TEXT DEFAULT '{}',\n  created_at TEXT NOT NULL\n)"
  },
  {
   "type": "table",
   "name": "history_compact_state",
   "tbl_name": "history_compact_state",
   "sql": "CREATE TABLE history_compact_state (\n      note_id TEXT PRIMARY KEY, versions INTEGER NOT NULL, stored INTEGER NOT NULL,\n      live INTEGER NOT NULL, refused INTEGER NOT NULL DEFAULT 0, refreshed_at INTEGER NOT NULL\n    )"
  },
  {
   "type": "table",
   "name": "history_import_receipts",
   "tbl_name": "history_import_receipts",
   "sql": "CREATE TABLE history_import_receipts (\n      note_id TEXT PRIMARY KEY,\n      run_id TEXT NOT NULL REFERENCES history_import_runs(run_id),\n      state_digest TEXT NOT NULL,\n      imported_count INTEGER NOT NULL,\n      retained_count INTEGER NOT NULL,\n      pruned_imported INTEGER NOT NULL,\n      pruned_native INTEGER NOT NULL,\n      completed_at TEXT NOT NULL\n    )"
  },
  {
   "type": "table",
   "name": "history_import_refs",
   "tbl_name": "history_import_refs",
   "sql": "CREATE TABLE history_import_refs (\n      note_id TEXT NOT NULL REFERENCES history_import_receipts(note_id),\n      import_ix INTEGER NOT NULL CHECK(import_ix >= 0),\n      source_commit TEXT NOT NULL,\n      source_blob TEXT NOT NULL,\n      PRIMARY KEY(note_id, import_ix)\n    )"
  },
  {
   "type": "table",
   "name": "history_import_runs",
   "tbl_name": "history_import_runs",
   "sql": "CREATE TABLE history_import_runs (\n      run_id TEXT PRIMARY KEY,\n      source_fingerprint TEXT NOT NULL,\n      tip TEXT NOT NULL,\n      options_digest TEXT NOT NULL,\n      status TEXT NOT NULL CHECK(status IN ('applying', 'complete')),\n      created_at TEXT NOT NULL\n    )"
  },
  {
   "type": "table",
   "name": "indexed_fields",
   "tbl_name": "indexed_fields",
   "sql": "CREATE TABLE indexed_fields (\n  field TEXT PRIMARY KEY,\n  sqlite_type TEXT NOT NULL,\n  declarer_tags TEXT NOT NULL DEFAULT '[]'\n)"
  },
  {
   "type": "table",
   "name": "key_names",
   "tbl_name": "key_names",
   "sql": "CREATE TABLE key_names (via TEXT PRIMARY KEY, name TEXT, kind TEXT, seen_at TEXT NOT NULL)"
  },
  {
   "type": "table",
   "name": "links",
   "tbl_name": "links",
   "sql": "CREATE TABLE links (\n  source_id    TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,\n  via          TEXT NOT NULL CONSTRAINT links_via CHECK (via IN ('body', 'field', 'direct')),\n  relationship TEXT NOT NULL,\n  written      TEXT NOT NULL,\n  text_key     TEXT NOT NULL,\n  state        TEXT NOT NULL CONSTRAINT links_state CHECK (state IN ('bound', 'missing', 'ambiguous', 'orphaned', 'external')),\n  target_id    TEXT REFERENCES notes(id),\n  was_id       TEXT,\n  scope        TEXT,\n  bound_at     TEXT,\n  metadata     TEXT NOT NULL DEFAULT '{}',\n  created_at   TEXT NOT NULL,\n  CONSTRAINT links_bound CHECK (\n    (state = 'bound' AND target_id IS NOT NULL AND bound_at IS NOT NULL) OR (state <> 'bound' AND target_id IS NULL AND bound_at IS NULL)\n  ),\n  CONSTRAINT links_orphaned CHECK ((state = 'orphaned') = (was_id IS NOT NULL)),\n  CONSTRAINT links_external CHECK (state <> 'external' OR (scope IS NULL AND was_id IS NULL)),\n  PRIMARY KEY (source_id, via, relationship, text_key)\n)"
  },
  {
   "type": "table",
   "name": "mcp_mint_ledger",
   "tbl_name": "mcp_mint_ledger",
   "sql": "CREATE TABLE mcp_mint_ledger (\n  jti TEXT PRIMARY KEY,\n  parent_jti TEXT NOT NULL,\n  vault_name TEXT NOT NULL,\n  label TEXT NOT NULL,\n  scopes TEXT,\n  scoped_tags TEXT,\n  created_at TEXT NOT NULL,\n  expires_at TEXT,\n  revoked_at TEXT\n)"
  },
  {
   "type": "table",
   "name": "note_blobs",
   "tbl_name": "note_blobs",
   "sql": "CREATE TABLE note_blobs (\n  hash       TEXT PRIMARY KEY,\n  content    TEXT NOT NULL,\n  byte_size  INTEGER NOT NULL,\n  encoding TEXT,\n  delta_of TEXT REFERENCES note_blobs(hash)\n)"
  },
  {
   "type": "table",
   "name": "note_tags",
   "tbl_name": "note_tags",
   "sql": "CREATE TABLE note_tags (\n  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,\n  tag_name TEXT NOT NULL REFERENCES tags(name),\n  PRIMARY KEY (note_id, tag_name)\n)"
  },
  {
   "type": "table",
   "name": "note_vectors",
   "tbl_name": "note_vectors",
   "sql": "CREATE TABLE note_vectors (\n  note_id      TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,\n  chunk_ix     INTEGER NOT NULL DEFAULT 0,\n  vector       BLOB NOT NULL,\n  dims         INTEGER NOT NULL,\n  model        TEXT NOT NULL,\n  content_hash TEXT NOT NULL,\n  embedded_at  TEXT NOT NULL,\n  PRIMARY KEY (note_id, chunk_ix)\n)"
  },
  {
   "type": "table",
   "name": "note_versions",
   "tbl_name": "note_versions",
   "sql": "CREATE TABLE note_versions (\n  note_id       TEXT NOT NULL,\n  version_ix    INTEGER NOT NULL,\n  content_hash  TEXT REFERENCES note_blobs(hash),\n  path          TEXT,\n  metadata      TEXT,\n  extension     TEXT,\n  superseded_at TEXT NOT NULL,\n  actor         TEXT,\n  via           TEXT,\n  -- The write stamp (0.9.1): the kind of the key in via (person, agent, app, service), NULL when via is no named\n  -- key. Additive, with no schema number: see ensureRevisionKeyKind.\n  via_kind      TEXT,\n  op            TEXT NOT NULL,\n  content_len   INTEGER NOT NULL,\n  encoding      TEXT,\n  created_at    TEXT,\n  -- Schema 35 (D7): on a delete version only, the outgoing links the record wrote (JSON), for its restore.\n  links         TEXT,\n  PRIMARY KEY (note_id, version_ix)\n)"
  },
  {
   "type": "table",
   "name": "notes",
   "tbl_name": "notes",
   "sql": "CREATE TABLE notes (\n  id TEXT PRIMARY KEY,\n  content TEXT DEFAULT '',\n  path TEXT,\n  metadata TEXT DEFAULT '{}',\n  created_at TEXT NOT NULL,\n  updated_at TEXT,\n  extension TEXT NOT NULL DEFAULT 'md',\n  created_by TEXT,\n  created_via TEXT,\n  last_updated_by TEXT,\n  last_updated_via TEXT,\n  updated_at_ms INTEGER\n)"
  },
  {
   "type": "table",
   "name": "notes_attachment_text",
   "tbl_name": "notes_attachment_text",
   "sql": "CREATE TABLE notes_attachment_text (\n  note_id TEXT PRIMARY KEY,\n  text TEXT NOT NULL\n) WITHOUT ROWID"
  },
  {
   "type": "table",
   "name": "notes_field_text",
   "tbl_name": "notes_field_text",
   "sql": "CREATE TABLE notes_field_text (\n  note_id TEXT PRIMARY KEY,\n  text TEXT NOT NULL\n) WITHOUT ROWID"
  },
  {
   "type": "table",
   "name": "notes_fts",
   "tbl_name": "notes_fts",
   "sql": "CREATE VIRTUAL TABLE notes_fts USING fts5(\n  path,\n  content,\n  fields,\n  transcripts,\n  content='notes_fts_source',\n  content_rowid='rid',\n  tokenize='porter unicode61'\n)"
  },
  {
   "type": "table",
   "name": "notes_fts_config",
   "tbl_name": "notes_fts_config",
   "sql": "CREATE TABLE 'notes_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID"
  },
  {
   "type": "table",
   "name": "notes_fts_data",
   "tbl_name": "notes_fts_data",
   "sql": "CREATE TABLE 'notes_fts_data'(id INTEGER PRIMARY KEY, block BLOB)"
  },
  {
   "type": "table",
   "name": "notes_fts_docsize",
   "tbl_name": "notes_fts_docsize",
   "sql": "CREATE TABLE 'notes_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB)"
  },
  {
   "type": "table",
   "name": "notes_fts_idx",
   "tbl_name": "notes_fts_idx",
   "sql": "CREATE TABLE 'notes_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID"
  },
  {
   "type": "table",
   "name": "oauth_clients",
   "tbl_name": "oauth_clients",
   "sql": "CREATE TABLE oauth_clients (\n  client_id TEXT PRIMARY KEY,\n  client_name TEXT,\n  redirect_uris TEXT,\n  created_at TEXT NOT NULL\n)"
  },
  {
   "type": "table",
   "name": "oauth_codes",
   "tbl_name": "oauth_codes",
   "sql": "CREATE TABLE oauth_codes (\n  code TEXT PRIMARY KEY,\n  client_id TEXT NOT NULL,\n  code_challenge TEXT NOT NULL,\n  code_challenge_method TEXT NOT NULL DEFAULT 'S256',\n  scope TEXT NOT NULL DEFAULT 'full',\n  redirect_uri TEXT NOT NULL,\n  expires_at TEXT NOT NULL,\n  used INTEGER NOT NULL DEFAULT 0,\n  created_at TEXT NOT NULL,\n  vault_name TEXT\n)"
  },
  {
   "type": "table",
   "name": "record_types",
   "tbl_name": "record_types",
   "sql": "CREATE TABLE record_types (\n  note_id   TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,\n  type_name TEXT NOT NULL REFERENCES types(name) ON UPDATE CASCADE,\n  PRIMARY KEY (note_id, type_name)\n)"
  },
  {
   "type": "table",
   "name": "schema_version",
   "tbl_name": "schema_version",
   "sql": "CREATE TABLE schema_version (\n  version INTEGER PRIMARY KEY,\n  applied_at TEXT NOT NULL\n)"
  },
  {
   "type": "table",
   "name": "tags",
   "tbl_name": "tags",
   "sql": "CREATE TABLE tags (\n  name        TEXT PRIMARY KEY,\n  description TEXT,\n  created_at  TEXT,\n  updated_at  TEXT,\n  created_by  TEXT,\n  created_via TEXT\n)"
  },
  {
   "type": "table",
   "name": "tokens",
   "tbl_name": "tokens",
   "sql": "CREATE TABLE tokens (\n  token_hash TEXT PRIMARY KEY,\n  label TEXT NOT NULL,\n  permission TEXT NOT NULL DEFAULT 'admin',\n  scopes TEXT,\n  scoped_tags TEXT,\n  scope_tag TEXT,\n  scope_path_prefix TEXT,\n  expires_at TEXT,\n  created_at TEXT NOT NULL,\n  last_used_at TEXT,\n  vault_name TEXT,\n  created_via TEXT,\n  parent_jti TEXT,\n  revoked_at TEXT\n)"
  },
  {
   "type": "table",
   "name": "triggers",
   "tbl_name": "triggers",
   "sql": "CREATE TABLE triggers (\n  name TEXT PRIMARY KEY,\n  events TEXT NOT NULL DEFAULT '[]',\n  \"when\" TEXT NOT NULL DEFAULT '{}',\n  action TEXT NOT NULL DEFAULT '{}',\n  created_at TEXT NOT NULL,\n  updated_at TEXT NOT NULL\n)"
  },
  {
   "type": "table",
   "name": "types",
   "tbl_name": "types",
   "sql": "CREATE TABLE types (\n  name          TEXT PRIMARY KEY,\n  description   TEXT,\n  fields        TEXT NOT NULL DEFAULT '{}',\n  parents       TEXT NOT NULL DEFAULT '[]',\n  relationships TEXT,\n  origin        TEXT NOT NULL DEFAULT 'user',\n  hidden        INTEGER NOT NULL DEFAULT 0,\n  created_at    TEXT,\n  updated_at    TEXT,\n  created_by    TEXT,\n  created_via   TEXT\n)"
  },
  {
   "type": "trigger",
   "name": "attachments_fts_delete",
   "tbl_name": "attachments",
   "sql": "CREATE TRIGGER attachments_fts_delete AFTER DELETE ON attachments\nWHEN (CASE WHEN json_valid(old.metadata) THEN CASE WHEN json_type(old.metadata, '$.transcript') = 'text' THEN json_extract(old.metadata, '$.transcript') END END) IS NOT NULL BEGIN\n  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) SELECT 'delete', n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = old.note_id;\n  DELETE FROM notes_attachment_text WHERE note_id = old.note_id AND EXISTS (SELECT 1 FROM notes WHERE id = old.note_id);\n  INSERT INTO notes_attachment_text(note_id, text) SELECT n.id, t FROM notes n, (SELECT (SELECT group_concat(t, char(10, 10)) FROM (SELECT (CASE WHEN json_valid(a.metadata) THEN CASE WHEN json_type(a.metadata, '$.transcript') = 'text' THEN json_extract(a.metadata, '$.transcript') END END) AS t FROM attachments a WHERE a.note_id = old.note_id ORDER BY a.created_at, a.id) WHERE t <> '') AS t) WHERE n.id = old.note_id AND t IS NOT NULL;\n  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) SELECT n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = old.note_id;\nEND"
  },
  {
   "type": "trigger",
   "name": "attachments_fts_insert",
   "tbl_name": "attachments",
   "sql": "CREATE TRIGGER attachments_fts_insert AFTER INSERT ON attachments\nWHEN (CASE WHEN json_valid(new.metadata) THEN CASE WHEN json_type(new.metadata, '$.transcript') = 'text' THEN json_extract(new.metadata, '$.transcript') END END) IS NOT NULL BEGIN\n  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) SELECT 'delete', n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = new.note_id;\n  DELETE FROM notes_attachment_text WHERE note_id = new.note_id AND EXISTS (SELECT 1 FROM notes WHERE id = new.note_id);\n  INSERT INTO notes_attachment_text(note_id, text) SELECT n.id, t FROM notes n, (SELECT (SELECT group_concat(t, char(10, 10)) FROM (SELECT (CASE WHEN json_valid(a.metadata) THEN CASE WHEN json_type(a.metadata, '$.transcript') = 'text' THEN json_extract(a.metadata, '$.transcript') END END) AS t FROM attachments a WHERE a.note_id = new.note_id ORDER BY a.created_at, a.id) WHERE t <> '') AS t) WHERE n.id = new.note_id AND t IS NOT NULL;\n  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) SELECT n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = new.note_id;\nEND"
  },
  {
   "type": "trigger",
   "name": "attachments_fts_move",
   "tbl_name": "attachments",
   "sql": "CREATE TRIGGER attachments_fts_move AFTER UPDATE OF note_id ON attachments\nWHEN old.note_id IS NOT new.note_id AND ((CASE WHEN json_valid(old.metadata) THEN CASE WHEN json_type(old.metadata, '$.transcript') = 'text' THEN json_extract(old.metadata, '$.transcript') END END) IS NOT NULL OR (CASE WHEN json_valid(new.metadata) THEN CASE WHEN json_type(new.metadata, '$.transcript') = 'text' THEN json_extract(new.metadata, '$.transcript') END END) IS NOT NULL) BEGIN\n  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) SELECT 'delete', n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = old.note_id;\n  DELETE FROM notes_attachment_text WHERE note_id = old.note_id AND EXISTS (SELECT 1 FROM notes WHERE id = old.note_id);\n  INSERT INTO notes_attachment_text(note_id, text) SELECT n.id, t FROM notes n, (SELECT (SELECT group_concat(t, char(10, 10)) FROM (SELECT (CASE WHEN json_valid(a.metadata) THEN CASE WHEN json_type(a.metadata, '$.transcript') = 'text' THEN json_extract(a.metadata, '$.transcript') END END) AS t FROM attachments a WHERE a.note_id = old.note_id ORDER BY a.created_at, a.id) WHERE t <> '') AS t) WHERE n.id = old.note_id AND t IS NOT NULL;\n  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) SELECT n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = old.note_id;\n  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) SELECT 'delete', n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = new.note_id;\n  DELETE FROM notes_attachment_text WHERE note_id = new.note_id AND EXISTS (SELECT 1 FROM notes WHERE id = new.note_id);\n  INSERT INTO notes_attachment_text(note_id, text) SELECT n.id, t FROM notes n, (SELECT (SELECT group_concat(t, char(10, 10)) FROM (SELECT (CASE WHEN json_valid(a.metadata) THEN CASE WHEN json_type(a.metadata, '$.transcript') = 'text' THEN json_extract(a.metadata, '$.transcript') END END) AS t FROM attachments a WHERE a.note_id = new.note_id ORDER BY a.created_at, a.id) WHERE t <> '') AS t) WHERE n.id = new.note_id AND t IS NOT NULL;\n  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) SELECT n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = new.note_id;\nEND"
  },
  {
   "type": "trigger",
   "name": "attachments_fts_update",
   "tbl_name": "attachments",
   "sql": "CREATE TRIGGER attachments_fts_update AFTER UPDATE OF metadata ON attachments\nWHEN old.note_id IS new.note_id AND (CASE WHEN json_valid(old.metadata) THEN CASE WHEN json_type(old.metadata, '$.transcript') = 'text' THEN json_extract(old.metadata, '$.transcript') END END) IS NOT (CASE WHEN json_valid(new.metadata) THEN CASE WHEN json_type(new.metadata, '$.transcript') = 'text' THEN json_extract(new.metadata, '$.transcript') END END) BEGIN\n  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) SELECT 'delete', n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = new.note_id;\n  DELETE FROM notes_attachment_text WHERE note_id = new.note_id AND EXISTS (SELECT 1 FROM notes WHERE id = new.note_id);\n  INSERT INTO notes_attachment_text(note_id, text) SELECT n.id, t FROM notes n, (SELECT (SELECT group_concat(t, char(10, 10)) FROM (SELECT (CASE WHEN json_valid(a.metadata) THEN CASE WHEN json_type(a.metadata, '$.transcript') = 'text' THEN json_extract(a.metadata, '$.transcript') END END) AS t FROM attachments a WHERE a.note_id = new.note_id ORDER BY a.created_at, a.id) WHERE t <> '') AS t) WHERE n.id = new.note_id AND t IS NOT NULL;\n  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) SELECT n.rowid, COALESCE(n.path, ''), n.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = n.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = n.id), '') FROM notes n WHERE n.id = new.note_id;\nEND"
  },
  {
   "type": "trigger",
   "name": "links_orphan_target",
   "tbl_name": "notes",
   "sql": "CREATE TRIGGER links_orphan_target BEFORE DELETE ON notes BEGIN\n  UPDATE links SET state = 'orphaned', was_id = OLD.id, target_id = NULL, bound_at = NULL\n   WHERE target_id = OLD.id AND source_id <> OLD.id;\nEND"
  },
  {
   "type": "trigger",
   "name": "notes_fts_delete",
   "tbl_name": "notes",
   "sql": "CREATE TRIGGER notes_fts_delete AFTER DELETE ON notes BEGIN\n  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) VALUES('delete', old.rowid, COALESCE(old.path, ''), old.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = old.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = old.id), ''));\n  DELETE FROM notes_field_text WHERE note_id = old.id;\n  DELETE FROM notes_attachment_text WHERE note_id = old.id;\nEND"
  },
  {
   "type": "trigger",
   "name": "notes_fts_insert",
   "tbl_name": "notes",
   "sql": "CREATE TRIGGER notes_fts_insert AFTER INSERT ON notes BEGIN\n  DELETE FROM notes_field_text WHERE note_id = new.id;\n  INSERT INTO notes_field_text(note_id, text) SELECT new.id, t FROM (SELECT COALESCE(CASE WHEN json_valid(new.metadata) THEN (SELECT group_concat(CASE type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE value END, ' ') FROM json_tree(new.metadata) WHERE type NOT IN ('object', 'array')) END, '') AS t) WHERE t <> '';\n  DELETE FROM notes_attachment_text WHERE note_id = new.id;\n  INSERT INTO notes_attachment_text(note_id, text) SELECT new.id, t FROM (SELECT (SELECT group_concat(t, char(10, 10)) FROM (SELECT (CASE WHEN json_valid(a.metadata) THEN CASE WHEN json_type(a.metadata, '$.transcript') = 'text' THEN json_extract(a.metadata, '$.transcript') END END) AS t FROM attachments a WHERE a.note_id = new.id ORDER BY a.created_at, a.id) WHERE t <> '') AS t) WHERE t IS NOT NULL;\n  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) VALUES (new.rowid, COALESCE(new.path, ''), new.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = new.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = new.id), ''));\nEND"
  },
  {
   "type": "trigger",
   "name": "notes_fts_update",
   "tbl_name": "notes",
   "sql": "CREATE TRIGGER notes_fts_update AFTER UPDATE OF content, path, metadata ON notes\nWHEN old.content IS NOT new.content OR old.path IS NOT new.path OR old.metadata IS NOT new.metadata BEGIN\n  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) VALUES('delete', old.rowid, COALESCE(old.path, ''), old.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = old.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = old.id), ''));\n  DELETE FROM notes_field_text WHERE note_id = old.id;\n  INSERT OR REPLACE INTO notes_field_text(note_id, text) SELECT new.id, t FROM (SELECT COALESCE(CASE WHEN json_valid(new.metadata) THEN (SELECT group_concat(CASE type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE value END, ' ') FROM json_tree(new.metadata) WHERE type NOT IN ('object', 'array')) END, '') AS t) WHERE t <> '';\n  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) VALUES (new.rowid, COALESCE(new.path, ''), new.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = new.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = new.id), ''));\nEND"
  },
  {
   "type": "view",
   "name": "notes_fts_source",
   "tbl_name": "notes_fts_source",
   "sql": "CREATE VIEW notes_fts_source AS\n  SELECT n.rowid AS rid, COALESCE(n.path, '') AS path, n.content AS content, COALESCE(f.text, '') AS fields, COALESCE(x.text, '') AS transcripts\n  FROM notes n LEFT JOIN notes_field_text f ON f.note_id = n.id LEFT JOIN notes_attachment_text x ON x.note_id = n.id"
  },
  {
   "type": "view",
   "name": "record_names",
   "tbl_name": "record_names",
   "sql": "CREATE VIEW record_names AS\n  SELECT note_id, type_name AS name, 'type' AS space FROM record_types\n  UNION ALL\n  SELECT note_id, tag_name AS name, 'tag' AS space FROM note_tags"
  }
 ]
};
