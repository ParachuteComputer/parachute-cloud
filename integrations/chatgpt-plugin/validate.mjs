#!/usr/bin/env node
// Checks the ChatGPT plugin package against OpenAI's Plugin Directory rules (developers.openai.com/plugins/deploy/
// submission and submission-errors, read 2026-12-04) and the Agent Plugins 1.0.0 schemas.
//
//   node validate.mjs                 the package files in this folder
//   node validate.mjs --zip <path>    also the built ZIP: its entries, their bytes, and `unzip -t`
//   node validate.mjs --online        also the live URLs and the MCP server's OAuth discovery (read-only GETs)
//
// Exits 1 on any error. Warnings don't fail.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const MCP_URL = "https://my.parachute.computer/mcp";
const PACKAGE_FILES = ["plugin.json", "mcp.json", "skills/parachute/SKILL.md", "assets/parachute-icon.png"];
const CATEGORIES = [
  "Productivity", "Creativity", "Developer Tools", "Business & Operations", "Data & Analytics", "Communication",
  "Education & Research", "Security", "Finance", "Healthcare", "Travel", "Entertainment", "Other",
];
const PLUGIN_ROOT_KEYS = ["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"];
const MIB = 1024 * 1024;

const args = process.argv.slice(2);
const zipArg = args.includes("--zip") ? args[args.indexOf("--zip") + 1] : null;
const online = args.includes("--online");

const errors = [];
const warnings = [];
const err = (m) => errors.push(m);
const warn = (m) => warnings.push(m);

function readJson(rel) {
  try {
    return JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
  } catch (e) {
    err(`${rel}: not valid JSON (${e.message})`);
    return null;
  }
}

const oneLine = (s) => typeof s === "string" && !/[\r\n]/.test(s);
function text(where, v, max, { line = true, required = true } = {}) {
  if (v === undefined) return required ? err(`${where}: required`) : undefined;
  if (typeof v !== "string" || v.trim() === "") return err(`${where}: must be a non-empty string`);
  if (line && !oneLine(v)) err(`${where}: must be one line`);
  if (v.length > max) err(`${where}: ${v.length} characters, at most ${max}`);
}
function httpsUrl(where, v, max = 1024) {
  if (typeof v !== "string") return err(`${where}: required`);
  let u;
  try {
    u = new URL(v);
  } catch {
    return err(`${where}: not a URL`);
  }
  if (u.protocol !== "https:") err(`${where}: must be https`);
  if (u.username || u.password) err(`${where}: must not carry credentials`);
  if (v.length > max) err(`${where}: longer than ${max}`);
}

// WCAG contrast of two #RRGGBB colours.
function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = c.map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

function packagePath(where, p) {
  if (typeof p !== "string" || !p.startsWith("./")) return err(`${where}: must be a path starting with ./`), null;
  const abs = resolve(ROOT, p);
  if (relative(ROOT, abs).startsWith("..") || normalize(p).includes("..")) return err(`${where}: outside the package`), null;
  if (!existsSync(abs) || !statSync(abs).isFile()) return err(`${where}: ${p} is not a file in the package`), null;
  const rel = relative(ROOT, abs);
  if (!PACKAGE_FILES.includes(rel)) err(`${where}: ${rel} is not one of the files build-zip.sh packs`);
  return abs;
}

function pngSize(abs) {
  const b = readFileSync(abs);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || !sig.every((x, i) => b[i] === x) || b.toString("ascii", 12, 16) !== "IHDR") return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), bytes: b.length };
}

function checkImage(where, p) {
  const abs = packagePath(where, p);
  if (!abs) return;
  if (!abs.endsWith(".png")) return err(`${where}: this package ships PNG icons`);
  const s = pngSize(abs);
  if (!s) return err(`${where}: not a readable PNG`);
  if (s.w !== s.h) err(`${where}: ${s.w}x${s.h}, must be square`);
  if (s.w < 48 || s.w > 4096) err(`${where}: ${s.w}px, must be 48 to 4096`);
  if (s.bytes > 5 * MIB) err(`${where}: larger than 5 MiB`);
  if (s.w !== 512) warn(`${where}: ${s.w}px; the brief asks for 512`);
}

// --- plugin.json ---------------------------------------------------------------------------------------------------
const plugin = readJson("plugin.json");
if (plugin) {
  for (const k of Object.keys(plugin)) if (!PLUGIN_ROOT_KEYS.includes(k)) err(`plugin.json: unknown root key ${k} (the schema is closed)`);
  if (plugin.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json") err("plugin.json: $schema must be the Agent Plugins 1.0.0 schema");
  // Both rules: Agent Plugins' pattern (lowercase, digits, . and -) and OpenAI's (ASCII letters, digits, _ and -).
  const name = typeof plugin.name === "string" ? plugin.name : "";
  if (!/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name) || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name) || name.length > 64) {
    err("plugin.json: name must be lowercase letters, digits and single hyphens, at most 64");
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(plugin.version ?? "") || plugin.version.length > 64) err("plugin.json: version must be semver");
  text("plugin.json description", plugin.description, 1024, { line: false });
  if (!plugin.author) err("plugin.json: author.name is required");
  else {
    text("author.name", plugin.author.name, 120);
    if (plugin.author.email && !/^[^@\s]+@[^@\s]+\.[a-z]+$/i.test(plugin.author.email)) err("author.email: not an email");
    if (plugin.author.url) httpsUrl("author.url", plugin.author.url, 2048);
  }
  if (plugin.homepage) httpsUrl("homepage", plugin.homepage, 2048);
  if ((plugin.keywords ?? []).length > 25) err("keywords: at most 25");

  const oai = plugin.extensions?.["com.openai"];
  if (!oai || typeof oai !== "object") err('plugin.json: extensions["com.openai"] is required');
  else {
    const i = oai.interface ?? {};
    if (!oai.interface) err("com.openai.interface: required");
    text("interface.displayName", i.displayName, 30);
    if (/\b(mcp|plugin)\b/i.test(i.displayName ?? "")) err("interface.displayName: no MCP or Plugin suffix");
    text("interface.shortDescription", i.shortDescription, 30);
    text("interface.longDescription", i.longDescription, 4000, { line: false });
    text("interface.developerName", i.developerName, 80);
    if (!CATEGORIES.includes(i.category)) err(`interface.category: ${i.category} is not one of OpenAI's categories`);
    if (!Array.isArray(i.capabilities) || i.capabilities.length === 0 || i.capabilities.length > 20) err("interface.capabilities: 1 to 20 labels");
    else i.capabilities.forEach((c, n) => text(`interface.capabilities[${n}]`, c, 120));
    for (const k of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) httpsUrl(`interface.${k}`, i[k]);
    const prompts = typeof i.defaultPrompt === "string" ? [i.defaultPrompt] : i.defaultPrompt;
    if (prompts !== undefined) {
      if (!Array.isArray(prompts) || prompts.length > 3) err("interface.defaultPrompt: at most 3");
      else {
        prompts.forEach((p, n) => {
          text(`interface.defaultPrompt[${n}]`, p, 128);
          if (/@\w/.test(p)) err(`interface.defaultPrompt[${n}]: no @mentions`);
        });
        const norm = prompts.map((p) => String(p).trim().replace(/\s+/g, " ").toLowerCase());
        if (new Set(norm).size !== norm.length) err("interface.defaultPrompt: must be unique");
      }
    }
    for (const [k, bg] of [["brandColor", "#FFFFFF"], ["brandColorDark", "#212121"]]) {
      if (i[k] === undefined) continue;
      if (!/^#[0-9a-fA-F]{6}$/.test(i[k])) err(`interface.${k}: must be #RRGGBB`);
      else if (contrast(i[k], bg) < 2) err(`interface.${k}: contrast ${contrast(i[k], bg).toFixed(2)}:1 against ${bg}, needs 2:1`);
    }
    for (const k of ["logo", "composerIcon"]) checkImage(`interface.${k}`, i[k]);
    for (const k of ["logoDark", "composerIconDark"]) if (i[k] !== undefined) checkImage(`interface.${k}`, i[k]);

    // Onboarding skill: OpenAI's skill rules, plus this package's own (< 200 lines).
    const skillAbs = packagePath("com.openai.onboardingSkill", oai.onboardingSkill);
    if (skillAbs) {
      const md = readFileSync(skillAbs, "utf8").replace(/\r\n/g, "\n");
      const fm = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(md);
      if (!fm) err("SKILL.md: must start with front matter between --- lines");
      else {
        const field = (k) => (new RegExp(`^${k}:\\s*(.+)$`, "m").exec(fm[1]) ?? [])[1]?.trim();
        const name = field("name");
        const description = field("description");
        // Plain YAML scalars can't hold ": " or start with a quote-less special character; quote them if they must.
        for (const [k, v] of [["name", name], ["description", description]]) {
          if (v && !/^["']/.test(v) && (/:\s/.test(v) || /\s#/.test(v) || /^[&*!|>%@`{[]/.test(v))) err(`SKILL.md: ${k} isn't a valid plain YAML value; quote it`);
        }
        if (!name) err("SKILL.md: name is required");
        if (!description) err("SKILL.md: description is required");
        else if (description.length > 1024) err("SKILL.md: description over 1024 characters");
        if (name && `${plugin.name}:${name}`.length > 64) err("SKILL.md: plugin:skill name over 64 characters");
        if (!fm[2].trim()) err("SKILL.md: body is empty");
        if (!relative(join(ROOT, "skills"), dirname(skillAbs)) || relative(join(ROOT, "skills"), dirname(skillAbs)).includes("/")) err("SKILL.md: its folder must be an immediate child of skills/");
      }
      const lines = md.split("\n").length;
      if (lines >= 200) err(`SKILL.md: ${lines} lines, keep it under 200`);
    }

    // Review: exactly 5 positive and 3 negative cases, and release notes.
    const tc = oai.review?.test_cases;
    if (!tc) err("com.openai.review.test_cases: required for MCP review");
    else {
      if (!Array.isArray(tc.positive) || tc.positive.length !== 5) err("review.test_cases.positive: exactly 5");
      else tc.positive.forEach((c, n) => {
        for (const k of ["description", "prompt", "tools_triggered", "expected_behavior"]) text(`review positive[${n}].${k}`, c[k], 4000, { line: false });
      });
      if (!Array.isArray(tc.negative) || tc.negative.length !== 3) err("review.test_cases.negative: exactly 3");
      else tc.negative.forEach((c, n) => {
        for (const k of ["description", "prompt", "expected_behavior"]) text(`review negative[${n}].${k}`, c[k], 4000, { line: false });
      });
    }
    if (!oai.review?.demo_recording_url) warn("review.demo_recording_url: not set (required at submission; add it in the dashboard or here once recorded)");
    text("publication.release_notes", oai.publication?.release_notes, 4000, { line: false });
    for (const k of ["test_credentials", "reviewer_instructions"]) if (JSON.stringify(oai).includes(`"${k}"`)) err(`com.openai: ${k} belongs in the dashboard, never the ZIP`);
  }
}

// --- mcp.json ------------------------------------------------------------------------------------------------------
const mcp = readJson("mcp.json");
if (mcp) {
  for (const k of Object.keys(mcp)) if (!["$schema", "mcpServers"].includes(k)) err(`mcp.json: unknown root key ${k}`);
  if (mcp.$schema !== "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json") err("mcp.json: $schema must be the Agent Plugins 1.0.0 MCP schema");
  const servers = Object.entries(mcp.mcpServers ?? {});
  if (servers.length !== 1) err(`mcp.json: exactly one server (OpenAI connects one per plugin), found ${servers.length}`);
  for (const [name, s] of servers) {
    if (!name.trim()) err("mcp.json: a server name is empty");
    if (s.type !== "streamable-http") err(`mcp.json ${name}: type must be streamable-http`);
    if (s.url !== MCP_URL) err(`mcp.json ${name}: url must be ${MCP_URL}`);
    httpsUrl(`mcp.json ${name}.url`, s.url);
    if (s.headers && Object.keys(s.headers).length) err(`mcp.json ${name}: no headers in a public submission`);
    const auth = s.extensions?.["com.openai"]?.auth;
    if (!auth) err(`mcp.json ${name}: com.openai auth is required`);
    else {
      if (auth.type !== "oauth") err(`mcp.json ${name}: auth.type must be oauth`);
      if (auth.client?.mode !== "dcr") err(`mcp.json ${name}: auth.client.mode must be dcr`);
      for (const k of ["clientId", "clientSecret", "client_id", "client_secret"]) {
        if (JSON.stringify(auth).includes(`"${k}"`)) err(`mcp.json ${name}: ${k} must not be in a dcr client`);
      }
    }
  }
}

// --- secrets and sizes, over every packed file ---------------------------------------------------------------------
const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9_-]{16,}/, "an API key (sk-…)"],
  [/\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{16,}/, "a GitHub token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS key"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, "a JWT"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{16,}/, "a bearer token"],
  [/"(?:client_?secret|clientSecret|api_?key|apiKey|password|access_token|refresh_token)"\s*:/i, "a credential field"],
  [/\bpvk_[A-Za-z0-9]{8,}/, "a Parachute vault key"],
];
let total = 0;
for (const rel of PACKAGE_FILES) {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) {
    err(`${rel}: missing`);
    continue;
  }
  const size = statSync(abs).size;
  total += size;
  if (size === 0) err(`${rel}: empty`);
  if (size > 5 * MIB) err(`${rel}: larger than 5 MiB`);
  if (rel.endsWith(".png")) continue;
  const body = readFileSync(abs, "utf8");
  for (const [re, what] of SECRET_PATTERNS) if (re.test(body)) err(`${rel}: looks like it holds ${what}`);
}

// --- the built ZIP -------------------------------------------------------------------------------------------------
if (zipArg) {
  const zip = resolve(zipArg);
  if (!existsSync(zip)) err(`zip: ${zipArg} not found`);
  else {
    try {
      execFileSync("unzip", ["-tq", zip], { stdio: "pipe" });
    } catch (e) {
      err(`zip: unzip -t failed: ${String(e.stdout ?? e.message).trim()}`);
    }
    const entries = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).split("\n").filter((l) => l && !l.endsWith("/"));
    const want = [...PACKAGE_FILES].sort();
    if (JSON.stringify([...entries].sort()) !== JSON.stringify(want)) err(`zip: entries ${JSON.stringify(entries)}, want exactly ${JSON.stringify(want)}`);
    for (const e of entries) {
      if (!PACKAGE_FILES.includes(e)) continue;
      const inZip = execFileSync("unzip", ["-p", zip, e], { maxBuffer: 10 * MIB });
      if (!inZip.equals(readFileSync(join(ROOT, e)))) err(`zip: ${e} differs from the file in the folder (rebuild)`);
    }
    const zs = statSync(zip).size;
    if (zs > 100 * MIB) err("zip: over 100 MB");
    console.log(`zip: ${relative(process.cwd(), zip)}, ${entries.length} files, ${zs} bytes`);
  }
}

// --- live checks (read-only GETs) ----------------------------------------------------------------------------------
if (online && plugin && mcp) {
  const i = plugin.extensions?.["com.openai"]?.interface ?? {};
  const get = async (url, init) => {
    try {
      return await fetch(url, { redirect: "follow", headers: { "user-agent": "parachute-plugin-validate" }, ...init });
    } catch (e) {
      err(`online: ${url}: ${e.message}`);
      return null;
    }
  };
  for (const k of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) {
    const r = await get(i[k]);
    if (r && r.status !== 200) err(`online: interface.${k} ${i[k]} answered ${r.status}`);
  }
  const r = await get(MCP_URL, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  const challenge = r?.headers.get("www-authenticate") ?? "";
  const prmUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  if (!r || r.status !== 401 || !prmUrl) err(`online: ${MCP_URL} without a token should answer 401 with resource_metadata (got ${r?.status}, "${challenge}")`);
  else {
    const prm = await (await get(prmUrl))?.json().catch(() => null);
    if (prm?.resource !== MCP_URL) err(`online: ${prmUrl} names resource ${prm?.resource}, want ${MCP_URL}`);
    // The test cases and the skill start with list-vaults, which only the account door offers (its scope is
    // account:vaults). Until the /mcp PR makes /mcp that door, this stays a warning: don't submit on it.
    if (!prm?.scopes_supported?.includes("account:vaults")) {
      warn(`online: ${MCP_URL} isn't the account door yet (scopes ${JSON.stringify(prm?.scopes_supported)}, no account:vaults): list-vaults, which every positive case calls, isn't there. Don't submit until the /mcp PR is live`);
    }
    const issuer = prm?.authorization_servers?.[0];
    const as = issuer ? await (await get(`${issuer}/.well-known/oauth-authorization-server`))?.json().catch(() => null) : null;
    if (!as?.registration_endpoint) err("online: the authorization server advertises no registration_endpoint (DCR)");
    if (!as?.code_challenge_methods_supported?.includes("S256")) err("online: the authorization server doesn't advertise PKCE S256");
    if (as) console.log(`online: ${MCP_URL} -> ${prmUrl} -> ${issuer} (registration ${as.registration_endpoint})`);
  }
}

for (const w of warnings) console.log(`warning: ${w}`);
for (const e of errors) console.log(`error: ${e}`);
console.log(`${errors.length} errors, ${warnings.length} warnings`);
process.exit(errors.length ? 1 : 0);
