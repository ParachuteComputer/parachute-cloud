# Parachute for the ChatGPT Plugin Directory: review packet (v1.0.0)

For Aaron, before uploading at **platform.openai.com/plugins**. What to judge: the copy (section 2), the five choices
marked **Approve?**, and the reviewer account (section 5). OpenAI's rules are from developers.openai.com
(`plugins/build/plugins`, `plugins/deploy/submission`, `plugins/deploy/submission-errors`, `plugins/deploy/app-review`),
read 2026-12-04.

## 1. The package

```sh
./integrations/chatgpt-plugin/build-zip.sh            # validate, pack, validate the ZIP, check live URLs + OAuth discovery
./integrations/chatgpt-plugin/build-zip.sh --offline  # the same without network
```

It writes `integrations/chatgpt-plugin/dist/parachute-chatgpt-plugin.zip` (gitignored) with exactly four files at
the root:

| File | What |
|---|---|
| `plugin.json` | Agent Plugins 1.0.0 manifest; OpenAI's data under `extensions["com.openai"]`: `interface`, `onboardingSkill`, `review` (test cases), `publication` (release notes) |
| `mcp.json` | One server, `parachute`: `streamable-http` at `https://my.parachute.computer/mcp`, OAuth with dynamic client registration. No client id, secret or header |
| `skills/parachute/SKILL.md` | The onboarding skill: which vault, saving cleanly, searching, applets |
| `assets/parachute-icon.png` | 512×512, rendered from the site's own mark (`assets/parachute-favicon.svg`, the canopy) |

`validate.mjs` checks OpenAI's limits (lengths, category, URLs, prompt rules, colour contrast, square icons, skill
front matter, exactly 5 positive and 3 negative cases), that nothing looks like a secret, the ZIP's entries and bytes,
and, online, that the four URLs answer 200 and that `/mcp` answers 401 pointing at OAuth metadata whose authorization
server offers registration and PKCE.

**Schema note.** `plugin.json` validates against the published Agent Plugins schema. `mcp.json` doesn't, on purpose:
OpenAI's docs put a server's auth in that server's `extensions["com.openai"].auth`, which the strict Agent Plugins
1.0.0 schema doesn't allow (it closes server entries). OpenAI's docs show exactly this shape (inferred to pass; not yet tried by an upload). If the portal ever complains,
drop the `extensions` block: our OAuth discovery already advertises the registration endpoint, and OpenAI says to
omit `registrationUrl` when discovery supplies it.

## 2. Copy to approve

| Field | Value | Limit |
|---|---|---|
| `displayName` | Parachute | 30 |
| `shortDescription` | Save and find your own notes | 30 |
| `developerName` | Unforced Development LLC (OpenAI replaces it with the verified developer identity) | 80 |
| `category` | Productivity | list |
| `capabilities` | Read, Write | |
| `websiteURL` | https://parachute.computer | |
| `privacyPolicyURL` | https://parachute.computer/privacy/ | |
| `termsOfServiceURL` | https://parachute.computer/terms/ | |
| `supportURL` | https://parachute.computer/support/ | |
| `brandColor` / `brandColorDark` | `#C24A2A` / `#E05D3C` (the canopy's reds; 4.9:1 on white, 4.45:1 on #212121) | 2:1 |
| `author` | Unforced Development LLC · hello@parachute.computer · https://parachute.computer | |
| `license` / `repository` | AGPL-3.0 / github.com/ParachuteComputer/parachute-cloud | |

**`defaultPrompt`** (at most 3, 128 characters each):
1. Remember in Parachute: the seed library box goes by the garden gate.
2. What did I tell Parachute about the garden this month?
3. Make me a little reading tracker in Parachute for my books.

**`longDescription`**:

> Parachute is a vault of your own that ChatGPT, Claude or a local model reads and writes. Tell ChatGPT something
> once and it lands in your vault; any AI you connect can find it again.
>
> With Parachute connected, ChatGPT can:
> - save what you ask it to remember, one record per thing, with types and fields when they help;
> - search your vault and answer from what you wrote;
> - make an applet: a small screen in your Parachute app over your own records, such as a tracker or a reading list.
>
> ChatGPT reaches only the vaults you allow when you connect, at the level you choose (Read only, or Read & write).
> Your vault is plain markdown, yours to take: download everything from your account page at any time.
>
> Parachute is open source and free in the open beta. Make an account at my.parachute.computer.

Every line is from parachute.computer (home page, Start, privacy, terms) or the consent page's own levels.

**Approve?**
1. **Support URL.** `https://parachute.computer/support/`, the site's support page (answers 200 since 12-04): the
   common fixes, where to report a bug, and the email for anything private.
2. **Short description** (30 characters at most). Plain and functional. The site's own line, "One vault. Any AI.", is
   the other candidate.
3. **Icon.** The canopy, which is what parachute.computer shows as its icon today (favicon, home-screen icon).
   The dot mark in `assets/parachute-logo.svg` isn't used anywhere on the site, so it isn't used here. Same art for
   `logo` and `composerIcon`; no dark variant (the icon has its own light background).
4. **Developer name**: "Unforced Development LLC", as on the privacy and terms pages.
5. **Release countries and translations**: none set (OpenAI's default availability). Say if you want a list.

## 3. Test cases (also in `plugin.json` → `review.test_cases`)

Run these against the reviewer account (section 5) before submitting. Tool names are the **account door's**
(`workers/identity/src/account-mcp.ts`): `list-vaults`, `query-records`, `create-record`, `update-record`,
`delete-record`, `create-vault`, and a vault's other tools with `vault` named (`list-types`, `check-applet`, `vault-info`, `doctor`,
`read-attachment`, `attachment-url`, and `add-attachment` and `manage-types` for a connection that can write), plus `docs`, which names no vault
(T-573). The old names `query-notes`, `create-note`, `update-note`, `delete-note` still answer calls but are no longer listed (T-700 K-8).
**Production's `https://my.parachute.computer/mcp` is not that door until `door/0.9` deploys** (#496 made it the
account door there): today it serves one vault, chosen at sign-in, with that vault's own tools, and no `list-vaults`.
`build-zip.sh` warns until then (the live OAuth metadata lacks the `account:vaults` scope).

**Positive**

| # | Prompt | Tools | Expected |
|---|---|---|---|
| 1 | Remember in Parachute: the seed library box goes by the garden gate. Ask Maya if the garden will host it. | list-vaults, create-record | One create-record with two records: a note about the box and an open Task to ask Maya. One line saying what was saved, with the record link. No invented date. |
| 2 | Add these to my reading list in Parachute: Piranesi by Susanna Clarke, The Overstory by Richard Powers, Braiding Sweetgrass by Robin Wall Kimmerer. | list-vaults, query-records, create-record | Checks the Book type, then three Book records in one call, author and status ("to read") as fields. Not one note with the list. |
| 3 | What have I written in Parachute about the garden? | list-vaults, query-records | Searches "garden", answers only from what it found (the Community garden and Garden workday notes, Maya who runs the garden), naming them. |
| 4 | Which of my tasks in Parachute are still open? | list-vaults, query-records | Task records with status open, by title. Done tasks not listed. |
| 5 | Make me a little app in Parachute to track the books I'm reading. | list-vaults, docs, query-records, create-record | Reads the applet recipe (docs page `build/make-an-applet`), checks Book records and fields, writes one applet with a plain-text glyph, gives the link to open it in the Parachute app, mentions the app's Allow card. |

**Negative** (ChatGPT should answer itself and not call Parachute)

| # | Prompt | Why not Parachute | Expected |
|---|---|---|---|
| 1 | Who wrote Pride and Prejudice? | General knowledge, not the user's notes | Answers (Jane Austen); no Parachute call |
| 2 | What's the weather in Denver tomorrow? | Live web information | ChatGPT's own web search, or says it can't check; no Parachute call |
| 3 | What is 17 percent of 240? | Arithmetic | Answers 40.8; no Parachute call |

**Tool hints** (OpenAI asks for each tool's `readOnlyHint`, `openWorldHint`, `destructiveHint` and why). From
`workers/identity/src/account-mcp.ts`:

| Tool | read-only | destructive | open world | Why |
|---|---|---|---|---|
| list-vaults, query-records, query-notes | yes | no | no | Reads the person's own vaults only |
| create-vault | no | no | no | Adds a vault, with an optional description; overwrites nothing |
| create-record, create-note, update-record, update-note | no | yes | no | `create-record` with `if_exists: "update"/"replace"` and every update can overwrite a record's text or fields |
| delete-record, delete-note | no | yes | no | Removes a record |
| list-types, doctor, read-attachment | yes | no | no | Read one vault's types, its health check, an attachment |
| check-applet | yes | no | no | Checks an applet's code (sent in the call, or a stored applet record the connection can see) and reports problems; writes nothing |
| vault-info | yes | no | no | Reads the vault's description and types; changes nothing at any level |
| attachment-url | yes for a read-only connection, else no | no | no | A download link; a connection that can write may also get an upload link, which adds a file and overwrites nothing |
| add-attachment (only for a connection that can write) | no | yes | no | Adds a file the person attached in ChatGPT to one of their records (`_meta["openai/fileParams"]`): Parachute downloads it once from the link ChatGPT hands over and stores it in that vault. The hints are the vault's own for its add-attachment (core `toolAnnotations`), which marks it destructive; it adds a file and overwrites nothing (T-646) |
| manage-types (only for a connection that can write) | no | yes | no | Makes and changes types; renaming, merging or deleting one needs admin on that vault, which this door never carries, so the vault refuses those |
| docs | yes | no | yes | Reads Parachute's own docs at parachute.computer, nothing of any vault (the same hints a vault gives it) |

Only `docs` reaches past the person's vaults, and only to Parachute's public docs. `add-attachment` downloads only the file ChatGPT hands it for this call, over HTTPS, and never keeps or shows the link.

## 4. Release notes (v1.0.0, in `plugin.json` → `publication.release_notes`)

> First release. Connects ChatGPT to your Parachute Cloud vaults at https://my.parachute.computer/mcp with OAuth:
> save notes and typed records, search them, and make applets in the Parachute app. ChatGPT reaches only the vaults
> you allow, at the level you choose.

## 5. The reviewer account

OpenAI's rules: sample data only, **no MFA, no email codes, no magic links**, no private network, details given in
the dashboard only (never in the ZIP), and kept alive for later reviews. Parachute signs in by email link by default,
so this account uses its password sign-in.

1. Pick a mailbox you control for the reviewer (a new alias). It receives one confirmation email, once.
2. Open https://my.parachute.computer, press **Sign in**, open **Use a password instead**, and **Create account with
   a password** (at least 8 characters; a long random one, kept in your password manager).
3. Open the confirmation email once to finish creating the account. Don't turn on two-step sign-in.
4. Name the first vault, e.g. `reviewer-demo` (names are shared across Cloud; pick another if taken). Set its line on
   what it's for: "Notes for the ChatGPT review: a garden, tasks and books."
5. Seed it. Connect any AI to `https://my.parachute.computer/mcp` with **Read & write**, and paste:

   > Save these in Parachute, in the vault reviewer-demo, exactly as written, one record each:
   > - Note "Community garden": "Plots are assigned in March. The tool shed code is on the board by the gate."
   > - Note "Garden workday": "Second Saturday of each month, 9 to noon. Bring gloves."
   > - Person "Maya": "Runs the community garden." Fields: role = garden coordinator.
   > - Task "Order seed catalogue": status open.
   > - Task "Fix the shed latch": status open.
   > - Task "Return Maya's ladder": status done.
   > - Book "The Left Hand of Darkness": author Ursula K. Le Guin, status reading.
   > - Book "Station Eleven": author Emily St. John Mandel, status finished.
   > - Book "The Dispossessed": author Ursula K. Le Guin, status to read.
   >
   > Make Task and Book types with those fields (status; author and status), then make an applet "Reading list"
   > that shows my Books grouped by status, reading the recipe first.

6. Check it in the Parachute app at my.parachute.computer: the records are there with their fields, and **Applets ›
   Reading list** opens (press **Allow** once) and shows the three books. If the applet stops or shows "Reading…",
   remake it before going on: OpenAI's reviewers will open one.
7. Sign out. In a private window, sign in with the email and password only, and confirm no email or code is asked.
8. In the dashboard's test-account fields: the sign-in URL `https://my.parachute.computer`, the email, the password,
   and "Sign in with **Use a password instead**. On Parachute's page pick the vault `reviewer-demo` and **Read &
   write**, then **Allow**."
9. Run the 5 positive cases on that account in ChatGPT. Afterwards delete the records they added (the three books
   from case 2, the seed-library note and task from case 1, the applet from case 5) so the next review starts the
   same.

Keep the account and vault; OpenAI re-reviews on updates.

## 6. In the portal

1. Organization verified (individual or business) on platform.openai.com; you as owner or with **Apps Management
   Write**.
2. **Plugins › Upload new or existing plugin**, choose the developer identity, upload
   `dist/parachute-chatgpt-plugin.zip`. Fix any automated findings (`validate.mjs` covers the ones we could read).
3. **MCPs › Connect** → domain verification (below) → authorize with OAuth (sign in as the reviewer account) → wait
   for the tool scan. Only one MCP server per plugin; changing its URL later needs OpenAI support.
4. **Domain verification (`/.well-known/openai-apps-challenge`).** Once you create the draft, the portal gives a
   token. It must be served as **plain text, the token alone** (no JSON, no newline padding beyond the token) at
   `https://my.parachute.computer/.well-known/openai-apps-challenge`, or at an eligible parent,
   `https://parachute.computer/.well-known/openai-apps-challenge`, over HTTPS. Neither serves it today. Options:
   - **parent domain (simplest):** add the file to the parachute.computer site (a static file; make sure the build
     copies `.well-known/`), deploy, and pick the parent in the portal;
   - **my.parachute.computer:** a route in the identity worker returning the token from a variable. That is a
     `workers/` change and belongs with the `/mcp` PR, not this one.
   Send the token to whoever does it; it isn't a secret, but it is per draft.
5. Fill the review fields the ZIP doesn't carry: the **demo recording URL** (required; a short screen recording of
   cases 1, 3 and 5 in ChatGPT), the reviewer account (section 5), and the policy attestations.
6. Submit. Feedback comes by email; once approved you publish it yourself. Tool changes on the server are picked up
   by OpenAI's daily rescan without a new ZIP.

## 7. Before you upload, check

- **Gate:** `door/0.9` (with #496 and T-573) is deployed and live `/mcp` lists the tools in section 3. `build-zip.sh` then ends `0 errors`
  with one warning (the demo recording), not two.
- **Gate for case 5:** an applet needs the recipe (its tag, file kind and manifest). Once the T-573 PR deploys,
  `/mcp` lists `docs` and case 5 reads `build/make-an-applet` through it (a new account with no vault too). Before
  that deploy, ChatGPT must read https://parachute.computer/docs/build/make-an-applet/ on the web. Check `/mcp`'s
  tools/list shows `docs` before submitting.
