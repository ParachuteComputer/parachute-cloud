/**
 * Cloud's side of core's seed packs (core/src/seed-packs.ts holds the content).
 *
 * Since T-476 a new vault starts empty: no pack is seeded at first materialization (Aaron: the welcome lives in the
 * app's empty state, the docs at parachute.computer). Packs stay available on request through
 * POST /api/packs/<name> (vault-do.ts handleApplyPack), which applies {@link withCloudGuideText}.
 *
 * What stays here: the `welcome_seeded` marker (vault-do.ts's bare create and first-request bookkeeping still read
 * it: "this vault was set up, never fill it") and the cloud corrections to core's guide text.
 */
import {
  GETTING_STARTED_PATH,
  TAGS_GRAPH_PATH,
  YOURS_TO_KEEP_PATH,
  type SeedPack,
} from "@openparachute/core/src/seed-packs.js";

// Re-exported so the tests assert against the same constants the packs write (content lives in core).
export {
  CAPTURE_ANYTHING_PATH,
  CONNECT_AI_PATH,
  GETTING_STARTED_PATH,
  GUIDE_TAG,
  NOTES_REQUIRED_TAGS,
  TAGS_GRAPH_PATH,
  WELCOME_PATH,
  YOURS_TO_KEEP_PATH,
} from "@openparachute/core/src/seed-packs.js";

/** Storage key for the per-DO "set up once" marker: since T-476 set at first materialization, with nothing seeded. */
export const WELCOME_SEEDED_KEY = "welcome_seeded";

/**
 * Cloud corrections to core's guide text (T-318). Core's guides, at the pinned
 * commit, say the Notes app puts `#capture` on whatever you write; it no longer
 * does unless the owner turns on "Tag new notes as an inbox" (Settings → Tag
 * roles). Each edit swaps one exact passage of core's text for the true one
 * and leaves the rest of the note byte-equal to core. welcome.test.ts checks
 * every `from` still appears in core, so a core-source.env bump that fixes the
 * text upstream fails loudly here instead of silently keeping a stale edit.
 * The new wording holds whether or not the vault declares `capture` (an
 * explicit welcome-pack apply declares it).
 *
 * T-476 picks: core's Yours to keep note now says the download is in the Parachute app's Settings › Your account.
 * On Cloud that screen isn't in the app yet; the download is on the account page, so the edit says that. Drop it
 * once the app's Settings › Your account ships (the core text is then true here too).
 */
export const CLOUD_GUIDE_EDITS: ReadonlyArray<{ path: string; from: string; to: string }> = [
  {
    path: TAGS_GRAPH_PATH,
    from: `everything half-finished. Your vault starts with just two:

- #capture — the Notes app puts it on whatever you write or speak in directly,
  marking your own raw words.
- #guide — these notes.
`,
    to: `everything half-finished. These guides carry #guide.

Want an inbox? In the Notes app, open Settings → Tag roles and turn on
"Tag new notes as an inbox". Then a new note you write or speak in without a
tag gets an inbox tag (#capture unless you change it), so you can sort it
later. It's off unless you turn it on.
`,
  },
  {
    path: GETTING_STARTED_PATH,
    from: `It ships
*nearly blank* — just a small welcome web and the \`capture\` tag the Notes view
uses; no predefined types.`,
    to: `It ships
*empty*: no notes, no tags, no predefined types (the welcome guides, tagged
\`guide\`, come only when someone adds them). (The Notes app tags new
notes \`capture\` only if the person turns on its inbox option, "Tag new notes
as an inbox".)`,
  },
  {
    path: YOURS_TO_KEEP_PATH,
    from: `On Parachute Cloud, it's Download everything, in Settings ›
Your account in the Parachute app.`,
    to: `On Parachute Cloud, it's Download everything, on your account
page (where you manage your plan and vaults).`,
  },
];

/** `pack` with {@link CLOUD_GUIDE_EDITS} applied to its notes (others untouched). */
export function withCloudGuideText(pack: SeedPack): SeedPack {
  return {
    ...pack,
    notes: pack.notes.map((note) => {
      let content = note.content;
      for (const edit of CLOUD_GUIDE_EDITS) {
        if (edit.path === note.path) content = content.replace(edit.from, () => edit.to);
      }
      return content === note.content ? note : { ...note, content };
    }),
  };
}
