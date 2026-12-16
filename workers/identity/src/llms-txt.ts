/**
 * Plain-text `/llms.txt` guide served by the identity worker on
 * `my.parachute.computer` (and every other Custom Domain on this worker).
 *
 * `my.parachute.computer` is a Custom Domain on `workers/identity` with
 * Static Assets (`not_found_handling = "single-page-application"`). Adding
 * `/llms.txt` to `CEREMONY_PREFIXES` (`route-manifest.ts`) and
 * `run_worker_first` (`wrangler.toml`) ensures HTTP-only agents fetching
 * `/llms.txt` get this plain-text guide instead of the SPA's HTML shell.
 */

/**
 * The guide, addressed at this door's own URLs so a personal door never sends agents to Cloud: `origin` is the
 * account door (`frontDoorOrigin`: /mcp, /console), `vaultUrl` a vault's advertised URL with `<vault>` for its name
 * (`vaultAdvertisedUrl`: my.parachute.computer/vault/<vault> in production, the vault worker's own origin on staging).
 */
export function llmsTxtBody(origin: string, vaultUrl: string): string {
  const o = origin.replace(/\/$/, "");
  const v = vaultUrl.replace(/\/$/, "");
  return `# Parachute

> Parachute is an agent-native knowledge graph of typed records, links, and attachments. Connect via MCP (OAuth 2.1 + dynamic client registration) or the HTTP REST API with a scoped vault key.

## Safety: Scoped Keys Only

- **Never** sign into a human's \`/console\` login link or borrow a browser session to act as an agent. A \`/console\` session holds full account-owner privileges (creating keys, approving OAuth apps, sharing, and deleting vaults).
- Always connect with either an OAuth MCP grant approved by the user or a scoped single-vault API key created on \`${o}/console\`.
- Send API keys in the \`Authorization: Bearer <key>\` header (never in a \`?key=\` query parameter).

## Connect via MCP

- Account MCP endpoint (all vaults the user approves): \`${o}/mcp\`
- Single-vault MCP endpoint: \`${v}/mcp\`
- Auth: OAuth 2.1 (PKCE S256) with dynamic client registration (discoverable at \`${o}/.well-known/oauth-protected-resource/mcp\`), or a scoped vault key via \`Authorization: Bearer <key>\`.
- Transport: Streamable HTTP JSON-RPC (\`POST\` with \`Accept: application/json, text/event-stream\`).

## Connect via HTTP REST API (No Custom MCP Required)

For agents and scripts without custom MCP support:

1. Ask the vault owner to create a scoped single-vault key (read or write) at \`${o}/console\`.
2. Send \`Authorization: Bearer <key>\` on every request under \`${v}/api\`.

Start with \`GET ${v}/api\`: the vault describes its HTTP API for your key (markdown; JSON with \`Accept: application/json\`), with every route you may call (a vault that answers it 404 is older: use the endpoints below). A refusal that names \`docs\` links its fix page. Key endpoints:

- \`GET ${v}/api/vault?include_stats=true\` — vault info, description, and stats
- \`GET ${v}/api/types?include_schema=true\` — record types and field schemas
- \`GET ${v}/api/records\` — list, filter, and search records (\`POST\`, \`PATCH /records/<id>\`, \`DELETE /records/<id>\` for writes)

## Documentation

- [Parachute Docs](https://parachute.computer/docs/)
- [Connect Your AI](https://parachute.computer/docs/use/connect-your-ai/)
- [Scripts and the REST API](https://parachute.computer/docs/build/scripts/)
- [Keys and Scopes](https://parachute.computer/docs/build/keys-and-scopes/)
- [Docs llms.txt index](https://parachute.computer/llms.txt)
`;
}

const LLMS_TXT_CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
};

const LLMS_TXT_HEADERS: Record<string, string> = {
  "content-type": "text/plain; charset=utf-8",
  "cache-control": "public, max-age=300",
  "x-content-type-options": "nosniff",
  ...LLMS_TXT_CORS_HEADERS,
};

/** CORS preflight for `/llms.txt`. */
export function llmsTxtPreflight(): Response {
  return new Response(null, { status: 204, headers: LLMS_TXT_CORS_HEADERS });
}

/** Serve `GET /llms.txt` and `HEAD /llms.txt` as plain text (never SPA HTML). */
export function handleLlmsTxt(request: Request, origin: string, vaultUrl: string): Response {
  const body = request.method.toUpperCase() === "HEAD" ? null : llmsTxtBody(origin, vaultUrl);
  return new Response(body, { status: 200, headers: LLMS_TXT_HEADERS });
}
