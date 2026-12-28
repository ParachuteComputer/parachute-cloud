/**
 * Server-rendered login + consent + error views for /oauth/authorize. Minimal
 * self-contained HTML (no external assets — CSP-safe), forms POST back to
 * /oauth/authorize. Kept deliberately small: this is the human surface, not the
 * wire contract.
 */
// Plan copy renders from plans.ts (the single source of truth for
// entitlements + display strings) — the console can never drift from it.
import {
  type BillingMode,
  type Door,
  OPEN_BETA_LONG,
  OPEN_BETA_SHORT,
  PAID_TIERS,
  PLAN_SPECS,
  TIER_PRICE_LABEL,
  TRIAL_LENGTH_COPY,
  type PaidTier,
  type PlanId,
  formatPlanBytes,
  formatUsageBytes,
  isPaidTier,
  planLine,
  tierCapSummary,
  tierIntervalPricing,
  trialBannerLine,
  vaultCapMessage,
  liftedByBeta,
  vaultLimitFor,
  vaultUsageLine,
} from "./plans.ts";
import { isNativeAppRedirect } from "./clients.ts";
import { type BillingInterval } from "./billing-config.ts";
import { NONCE_ATTR } from "./oauth-shared.ts";
import { FONTS_CSS } from "./fonts.ts";
import { humanUtc } from "./account-delete-ui.ts";

export interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  responseType: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string | null;
  resource: string | null;
  vault: string | null;
}

export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Hidden inputs that round-trip the authorize params through a form POST. */
function hiddenParams(p: AuthorizeParams): string {
  const fields: Array<[string, string]> = [
    ["client_id", p.clientId],
    ["redirect_uri", p.redirectUri],
    ["response_type", p.responseType],
    ["scope", p.scope],
    ["code_challenge", p.codeChallenge],
    ["code_challenge_method", p.codeChallengeMethod],
  ];
  if (p.state !== null) fields.push(["state", p.state]);
  if (p.resource !== null) fields.push(["resource", p.resource]);
  if (p.vault !== null) fields.push(["vault", p.vault]);
  return fields.map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("\n");
}

// The look: the Parachute app's own (T-476, call 4, "one skin"), so the sign-in, consent and account pages a person
// reaches from the app read as the same product: its three faces (served by this worker, fonts.ts), five type sizes,
// a 16 px edge, groups of rows with 14 px corners, 44 px pills, ticks drawn in the sky ink. The class names are the
// pages' own; only how they look changed.
//
// T-751 Step 1 unifies the palette into named warm tokens: a sky → paper → sand wash behind the page, white cards on
// it, warm ink, sky ink for links, coral for the one thing to do, canopy for what is on. Three modes: light, dark
// (prefers-color-scheme), and a slow screen (an e-ink reader, `update: slow`, or a monochrome one) that drops the wash,
// shadows and motion for plain black on white. Every text pairing is checked at WCAG AA (4.5:1) on paper, sky, sand
// and card in each mode; coral is a fill, never text, held to 3:1 against the wash and 4.5:1 under its own label.
// The older names (--bg, --accent, --primary, …) stay as aliases, so every rule and page that reads them still works.
const STYLE = `${FONTS_CSS}
  :root{
    color-scheme:light dark;
    /* the app's three faces (fonts.ts): Fraunces for a page's name, Literata for reading, Instrument Sans for the rest */
    --font-display:"Fraunces","Fraunces fallback",Georgia,serif;
    --font-read:"Literata","Literata fallback","Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif;
    --font-sans:"Instrument Sans","Instrument Sans fallback",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
    --font-serif:var(--font-display);--font-round:var(--font-sans);--font-body:var(--font-sans);
    --mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
    /* five sizes (the app's scale): a page's name, a lead, the body, small, a label */
    --fs-title:2rem;--fs-lead:1.12rem;--fs-body:1rem;--fs-small:.875rem;--fs-label:.8125rem;
    /* the warm palette (T-751, VISUAL-TOKENS.md): the wash, the card, the ink; sky ink for links, focus and ticks; coral for the one thing to do; canopy for the parachute mark/felt word; grass for what is on */
    --sky:#dcebf3;--paper:#fbf8f1;--sand:#f4ecdd;--card:#ffffff;--ink:#27221d;--muted:#6b6459;--line:#e6ddcc;
    --sky-ink:#36627d;--coral:#bf4a2a;--coral-strong:#a5401f;--on-coral:#ffffff;--canopy:#d9562f;--grass:#3d6b47;--danger:#a3341f;
    --wash:linear-gradient(180deg,var(--sky) 0,var(--paper) 20rem,var(--sand) 100%);
    /* the older names, kept as aliases of the tokens above */
    --bg:var(--paper);--accent:var(--sky-ink);--primary:var(--coral);--primary-strong:var(--coral-strong);--on-primary:var(--on-coral);
    --line-2:var(--line);--field:var(--card);--accent-link:var(--accent);--accent-strong:var(--primary-strong);--accent-bright:var(--primary);
    --fill:color-mix(in srgb,var(--ink) 6%,transparent);--fill-hover:color-mix(in srgb,var(--ink) 10%,transparent);
    --fill-2:color-mix(in srgb,var(--ink) 4%,transparent);--code-bg:var(--fill-2);
    --accent-soft:color-mix(in srgb,var(--accent) 9%,var(--card));--accent-soft-line:color-mix(in srgb,var(--accent) 28%,var(--card));--accent-soft-ink:var(--accent);
    --sage-dark:var(--accent);
    --warn-bg:color-mix(in srgb,var(--danger) 8%,var(--card));--warn-line:color-mix(in srgb,var(--danger) 30%,var(--card));--warn-ink:var(--danger);
    --dot-on:var(--grass);--dot-off:var(--line);--mark-line:var(--muted);
    --shadow-soft:none;--shadow-lift:0 1px 2px rgb(60 45 30 / .05),0 12px 32px -6px rgb(60 45 30 / .12);
    /* three corners: a group of rows, a field, a pill */
    --radius-card:14px;--radius-panel:14px;--radius-media:10px;--radius-control:10px;--radius-chip:10px;--radius-code:10px;--pill:999px;
  }
  @media (prefers-color-scheme:dark){:root{
    --sky:#1f313d;--paper:#1a1814;--sand:#141210;--card:#24211c;--ink:#ede6d9;--muted:#a89f90;--line:#3a352d;
    --sky-ink:#8fbad3;--coral:#e07552;--coral-strong:#ea8a6a;--on-coral:#1a1814;--canopy:#e8704c;--grass:#8cc49a;--danger:#f08f7f;
    --shadow-lift:0 1px 0 rgb(0 0 0 / .3),0 12px 28px -18px rgb(0 0 0 / .6);
  }}
  /* a slow screen (e-ink) or a monochrome one: black on white, no wash, no shadow, no motion, every edge drawn */
  @media (update:slow),(monochrome){:root{
    color-scheme:light;
    --sky:#ffffff;--paper:#ffffff;--sand:#ffffff;--card:#ffffff;--ink:#000000;--muted:#333333;--line:#000000;
    --sky-ink:#000000;--coral:#000000;--coral-strong:#000000;--on-coral:#ffffff;--canopy:#000000;--grass:#000000;--danger:#000000;
    --wash:none;--shadow-lift:none;
    --fill:transparent;--fill-hover:transparent;--fill-2:transparent;
    --accent-soft:#ffffff;--accent-soft-line:#000000;--warn-bg:#ffffff;--warn-line:#000000;
  }
    *,*::before,*::after{animation:none!important;transition:none!important}
    a{text-decoration-color:currentColor}
  }
  *{box-sizing:border-box}
  html{min-height:100%;background:var(--paper) var(--wash) no-repeat;background-size:100% 100%}
  body{font:400 var(--fs-body)/1.5 var(--font-body);background:transparent;max-width:34rem;margin:0 auto;padding:0 16px 32px;color:var(--ink);-webkit-text-size-adjust:100%}
  a{color:var(--accent);text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--accent) 40%,transparent);text-underline-offset:.18em}
  :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  /* the top bar, as the app's: the way back, the page's name */
  .topbar{position:sticky;top:0;z-index:2;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:8px;min-height:52px;margin:0 -16px 16px;padding:0 16px;background:var(--sky);border-bottom:1px solid var(--line)}
  .topbar>:first-child{justify-self:start}
  .bar-back{display:inline-flex;align-items:center;gap:2px;min-height:44px;margin-left:-4px;padding-right:8px;color:var(--accent);text-decoration:none;font-size:var(--fs-body)}
  .bar-back .chev{font-size:1.7em;line-height:1;margin-top:-.14em}
  .bar-title{grid-column:2;margin:0;font:600 var(--fs-lead)/1.2 var(--font-read);color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .brand{font:600 var(--fs-lead)/1.2 var(--font-display);color:var(--ink)}
  h1{font:600 var(--fs-title)/1.1 var(--font-display);letter-spacing:-.015em;margin:8px 0 8px}
  h2{font:600 var(--fs-lead)/1.25 var(--font-read);margin:0 0 8px}
  h3,h4{font-family:var(--font-read)}
  .card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-card);padding:16px;margin-bottom:16px}
  label{display:block;font-family:var(--font-sans);font-size:var(--fs-label);font-weight:600;margin:12px 0 4px;color:var(--muted)}
  input[type=email],input[type=password],input[type=text],input:not([type]),select.field{width:100%;min-height:44px;padding:10px 12px;border:1px solid var(--line);border-radius:var(--radius-control);font:16px/1.3 var(--font-sans);background:var(--field);color:var(--ink)}
  select{min-height:44px;padding:0 10px;border:1px solid var(--line);border-radius:var(--radius-control);font:var(--fs-body)/1.3 var(--font-sans);background:var(--field);color:var(--ink)}
  input:focus,select.field:focus{outline:2px solid var(--accent);outline-offset:0;border-color:var(--accent)}
  /* a tick and a choice drawn as the app draws them: a ring, filled in the sky ink when chosen; never the browser's own blue */
  input[type=checkbox],input[type=radio]{appearance:none;-webkit-appearance:none;display:inline-grid;place-content:center;flex:none;width:18px;height:18px;margin:0;vertical-align:middle;border:1.5px solid var(--muted);border-radius:5px;background:var(--card);cursor:pointer}
  input[type=radio]{border-radius:50%}
  input[type=checkbox]:disabled,input[type=radio]:disabled{opacity:.5;cursor:default}
  input[type=checkbox]::before,input[type=radio]::before{content:"";width:8px;height:8px;border-radius:50%}
  input[type=radio]:checked{border-color:var(--accent)}
  input[type=radio]:checked::before{background:var(--accent)}
  input[type=checkbox]:checked{border-color:var(--accent);background:var(--accent)}
  input[type=checkbox]:checked::before{width:11px;height:9px;border-radius:0;background:var(--card);clip-path:polygon(0 52%,14% 38%,38% 62%,86% 6%,100% 20%,38% 94%)}
  @media (forced-colors:active){input[type=checkbox],input[type=radio]{appearance:auto;-webkit-appearance:auto}input[type=checkbox]::before,input[type=radio]::before{content:none}}
  button{font:600 var(--fs-body)/1.2 var(--font-sans);min-height:44px;padding:0 20px;border-radius:var(--pill);border:1px solid transparent;cursor:pointer;color:var(--ink)}
  .primary{background:var(--primary);color:var(--on-primary);width:100%;margin-top:16px;font-weight:600;border-radius:var(--pill)}
  a.primary{display:block;text-align:center;line-height:1.6;min-height:44px;text-decoration:none;font-weight:600}
  .primary:hover{background:var(--primary-strong)}
  .row{display:flex;gap:8px;margin-top:16px}
  .row button{flex:1}
  .deny,.secondary{background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:var(--pill)}
  .secondary{width:100%;margin-top:16px;font-weight:600}
  .deny:hover,.secondary:hover{background:var(--fill-2)}
  .scopes{list-style:none;padding:0;margin:16px 0;border:1px solid var(--line);border-radius:var(--radius-card)}
  .scopes li{padding:12px 16px;font-size:var(--fs-small);border-top:1px solid var(--line)}
  .scopes li:first-child{border-top:0}
  .muted{color:var(--muted);font-size:var(--fs-small)}
  .err{color:var(--danger);font-size:var(--fs-small);margin-top:8px}
  .notice{background:var(--accent-soft);border:1px solid var(--accent-soft-line);color:var(--ink);padding:12px 16px;border-radius:var(--radius-card);font-size:var(--fs-small);margin-bottom:16px}
  #download,#connected,#delete{scroll-margin-top:68px}
  .vault{border:1px solid var(--line);border-radius:var(--radius-card);padding:16px;margin-bottom:16px;background:var(--card)}
  .vault h3{margin:0 0 8px;font:600 var(--fs-lead)/1.25 var(--font-read)}
  .field{margin:8px 0}
  .field .k{font-family:var(--font-sans);font-size:var(--fs-label);font-weight:600;color:var(--muted);margin-bottom:2px}
  code,pre{font-family:var(--mono);font-size:var(--fs-small)}
  pre{background:var(--code-bg);border:1px solid var(--line);border-radius:var(--radius-chip);padding:8px 12px;overflow-x:auto;margin:4px 0 0;white-space:pre-wrap;word-break:break-all}
  .foot{margin-top:24px;text-align:center}
  .linkbtn{background:none;border:0;min-height:0;color:var(--accent);text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--accent) 40%,transparent);text-underline-offset:.18em;cursor:pointer;font:inherit;padding:0}
  form.inline{display:inline}
  details{margin-top:16px;border-top:1px solid var(--line);padding-top:4px}
  details>summary{display:flex;align-items:center;min-height:44px;cursor:pointer;color:var(--accent);font-size:var(--fs-body);font-weight:600;list-style:none}
  details>summary::-webkit-details-marker{display:none}
  details[open]>summary{margin-bottom:8px}
  .qr{width:210px;max-width:100%;margin:8px auto;padding:8px;background:#fff;border:1px solid var(--line);border-radius:var(--radius-media)}
  .qr svg{width:100%;height:auto;display:block}
  .codegrid{list-style:none;padding:0;margin:12px 0;display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
  .codegrid li{background:var(--fill-2);border:1px solid var(--line);border-radius:var(--radius-code);padding:8px;text-align:center;font-family:var(--mono);font-size:var(--fs-small);letter-spacing:.03em}
  .warn{background:var(--warn-bg);border:1px solid var(--warn-line);color:var(--warn-ink);padding:12px 16px;border-radius:var(--radius-card);font-size:var(--fs-small);margin:8px 0}
  .status{font-weight:600}
  .status .dot{margin-right:8px;vertical-align:.05em}
  .dot{width:.6rem;height:.6rem;border-radius:var(--pill);display:inline-block}
  .dot-on{background:var(--dot-on)}.dot-off{background:var(--dot-off)}
  .h2row{display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin-bottom:8px}
  .secret{font-family:var(--mono);font-size:var(--fs-body);letter-spacing:.14em;word-break:break-all;background:var(--code-bg);border:1px solid var(--line);border-radius:var(--radius-chip);padding:8px 12px;text-align:center}
  .biginput{font-size:var(--fs-lead);padding:12px}
  .chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
  .chips input{position:absolute;opacity:0;pointer-events:none}
  .chips label{display:inline-flex;align-items:center;min-height:44px;margin:0;padding:0 16px;border:1px solid var(--line);border-radius:var(--pill);font-family:var(--font-sans);font-size:var(--fs-body);font-weight:500;cursor:pointer;background:var(--card);color:var(--ink)}
  .chips input:checked+label{background:var(--accent);border-color:var(--accent);color:var(--card)}
  .chips input:focus-visible+label{outline:2px solid var(--accent);outline-offset:2px}
  fieldset.verbsel,fieldset.vaultinclude{border:1px solid var(--line);border-radius:var(--radius-card);padding:4px 16px 16px;margin:16px 0 0;min-width:0}
  fieldset.verbsel>legend,fieldset.vaultinclude>legend{font-family:var(--font-sans);font-size:var(--fs-label);font-weight:600;padding:0 4px;color:var(--muted)}
  .verbopt{display:flex;align-items:flex-start;gap:10px;margin:12px 0 0;padding:0;font-weight:400;font-family:var(--font-sans);font-size:var(--fs-body);color:var(--ink)}
  .verbopt input{margin:2px 0 0;flex:none}
  .verbopt-body{display:flex;flex-direction:column;gap:2px}
  .verbopt-title{font-family:var(--font-sans);font-size:var(--fs-body);font-weight:600;display:flex;align-items:center;gap:6px;color:var(--ink)}
  .verbopt-desc{color:var(--muted);font-size:var(--fs-small)}
  .verbbadge{display:inline-block;background:var(--warn-bg);border:1px solid var(--warn-line);color:var(--warn-ink);border-radius:var(--pill);font-family:var(--font-sans);font-size:var(--fs-label);font-weight:600;padding:0 8px}
  /* account consent with 2+ vaults (T-799), in CSS (the page runs no script): each mode shows its own controls. The other
     mode's controls still post, so the server's two guards stay (Read only caps every vault; the every-vault mode with a
     level changed is refused), and a note shows when either applies. A browser without :has() shows both modes' controls, as before, and both
     notes (worded "With … picked", so they read true either way). */
  fieldset.vaultinclude [data-testid="account-vaults-boxes"]{margin:.5rem 0 0 1.7rem;padding:.25rem 0 .25rem .85rem;border-left:2px solid var(--line);min-width:0}
  /* one row per vault: the name, then its select; on a narrow phone the select wraps under the name, never past the box (T-799) */
  .vaultlevel{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;margin:8px 0 0;font-family:var(--font-sans);font-size:var(--fs-body);font-weight:400;color:var(--ink)}
  .vaultlevel>span{flex:1 1 7rem;min-width:0;overflow-wrap:anywhere}
  .vaultlevel select.field{width:auto;max-width:100%;min-width:0;margin:0;flex:0 1 auto}
  fieldset.vaultinclude .levelnote{margin:.5rem 0 0}
  @media (max-width:480px){fieldset.vaultinclude [data-testid="account-vaults-boxes"]{margin-left:.4rem;padding-left:.7rem}}
  @supports selector(:has(*)){
    fieldset.vaultinclude .levelnote{display:none}
    fieldset.vaultinclude:not(:has(input[name=vault_mode][value=specific]:checked)):not(:has(select option:not([value=read]):checked)) [data-testid="account-vaults-boxes"]{display:none}
    fieldset.vaultinclude:has(input[name=vault_mode][value=wildcard]:checked):has(select option:not([value=read]):checked) [data-testid="account-vaults-unused"]{display:block}
    fieldset.vaultinclude:has(input[name=vault_mode][value=specific]:checked):has(input[name=access_verb][value=read]:checked) [data-testid="account-vaults-capped"]{display:block}
    fieldset.vaultinclude:has(input[name=vault_mode][value=specific]:checked) [data-testid="account-vaults-access"]{display:none}
  }
  .check{list-style:none;padding:0;margin:4px 0 0}
  .check>li{border-top:1px solid var(--line)}
  .check>li:first-child{border-top:0}
  .door{display:flex;align-items:center;gap:12px;width:100%;min-height:52px;background:none;border:0;border-radius:0;padding:4px 0;font:500 var(--fs-body)/1.3 var(--font-sans);color:var(--ink);cursor:pointer;text-align:left}
  .door:hover{color:var(--accent)}
  .door .mark{width:1.3rem;height:1.3rem;border-radius:var(--pill);border:1.5px solid var(--mark-line);display:inline-flex;align-items:center;justify-content:center;font-size:var(--fs-label);flex:none;color:transparent}
  .check>li[data-done="1"] .door{color:var(--muted)}
  .check>li[data-done="1"] .door .mark{background:var(--accent);border-color:var(--accent);color:var(--card)}
  .door .go{margin-left:auto;color:var(--accent);flex:none}
  details.checkx{margin:0;border-top:0;padding:0}
  details.checkx>.doorbody{padding:0 4px 16px 34px}
  summary.door{font-size:var(--fs-body);font-weight:500;color:var(--ink)}
  details.checkx[open]>summary{margin-bottom:0}
  .check-foot{display:flex;justify-content:space-between;align-items:baseline;gap:16px;border-top:1px solid var(--line);padding-top:12px;margin-top:4px;font-size:var(--fs-small)}
  .check-foot .hide{margin-left:auto}
  ol.steps{margin:8px 0 12px;padding-left:1.35rem}
  ol.steps li{margin:4px 0}
  .copyrow{display:flex;gap:8px;align-items:flex-start}
  .copyrow pre{flex:1;margin:0;max-height:9rem;overflow-y:auto}
  .copybtn{flex:none;background:var(--card);border:1px solid var(--line);border-radius:var(--pill);padding:0 16px;font-size:var(--fs-small);font-weight:600;color:var(--ink)}
  .copybtn:hover{background:var(--fill-2)}
  ul.history,ul.conn{list-style:none;padding:0;margin:4px 0 0}
  ul.history li,ul.conn li{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-top:1px solid var(--line);padding:8px 0;min-height:52px;font-size:var(--fs-small)}
  ul.history li:first-child,ul.conn li:first-child{border-top:0}
  ul.history .when{font-family:var(--mono);font-size:var(--fs-small)}
  ul.history form,ul.conn form{margin-left:auto}
  .lead{margin:0 0 16px;color:var(--ink);font:400 var(--fs-lead)/1.5 var(--font-read)}
  .lead p{margin:0}
  .pricepill{display:inline-block;background:var(--accent-soft);border:1px solid var(--accent-soft-line);color:var(--accent-soft-ink);padding:4px 12px;border-radius:var(--pill);font-family:var(--font-sans);font-size:var(--fs-small);font-weight:600}
  .secnav{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}
  .secnav a{display:inline-flex;align-items:center;min-height:44px;padding:0 16px;border-radius:var(--pill);background:var(--card);border:1px solid var(--line);color:var(--ink);text-decoration:none;font-family:var(--font-sans);font-size:var(--fs-small);font-weight:600;white-space:nowrap}
  .secnav a:hover{background:var(--fill-2)}
  .interval-pricing{font-size:var(--fs-small);color:var(--muted);margin:4px 0 0}
  .connect-block{margin:12px 0 0;padding-top:12px;border-top:1px solid var(--line)}
  .copyrow + .connect-block{margin-top:8px;padding-top:0;border-top:0}
  .connect-block h4{margin:0 0 4px;font:600 var(--fs-body)/1.3 var(--font-sans)}
  .creating{display:flex;flex-direction:column;align-items:center;text-align:center;padding:20px 8px 16px}
  .creating-orb{width:2.7rem;height:2.7rem;border-radius:var(--pill);display:flex;align-items:center;justify-content:center;color:var(--on-primary);font-size:var(--fs-lead);background:var(--primary);margin:4px 0 16px;animation:orbpulse 1.5s ease-in-out infinite}
  .creating-title{font:600 var(--fs-lead)/1.25 var(--font-read);margin:0 0 4px;color:var(--ink)}
  .creating-sub{margin:0}
  .creating.ready .creating-orb{animation:none;background:var(--primary);box-shadow:0 0 0 .4rem color-mix(in srgb,var(--primary) 14%,transparent)}
  .creating.ready .creating-orb::after{content:"\\2713"}
  .creating.ready .creating-title,.creating.ready .creating-sub{animation:readyfade .5s ease}
  @keyframes orbpulse{0%,100%{transform:scale(.82);opacity:.55}50%{transform:scale(1);opacity:1}}
  @keyframes readyfade{from{opacity:0;transform:translateY(.18rem)}to{opacity:1;transform:none}}
  /* the account portal (T-751, /console): one column on a phone; on a wide screen, the sections' nav beside them */
  body.portal-page{max-width:34rem}
  .portal-nav{position:sticky;top:52px;z-index:1;margin:-16px -16px 16px;padding:8px 16px;background:var(--sky);border-bottom:1px solid var(--line);flex-wrap:nowrap;overflow-x:auto}
  .portal-main{min-width:0}
  .portal-main [id],.portal-main #download,.portal-main #connected,.portal-main #delete{scroll-margin-top:120px}
  .section-head{display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin:24px 0 8px}
  .section-head h2{margin:0}
  .overview{display:grid;gap:12px}
  .overview .open-app{display:flex;align-items:center;justify-content:center;margin-top:4px}
  .inline-field{display:flex;gap:8px;align-items:stretch}
  .inline-field input{flex:1;min-width:0}
  .inline-field button{flex:none;margin:0;width:auto}
  ul.keys{list-style:none;padding:0;margin:4px 0 0}
  ul.keys li{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-top:1px solid var(--line);padding:8px 0;min-height:52px;font-size:var(--fs-small)}
  ul.keys li:first-child{border-top:0}
  ul.keys form{margin-left:auto}
  .keystate{font-family:var(--font-sans);font-size:var(--fs-label);font-weight:600;border-radius:var(--pill);padding:0 8px;border:1px solid var(--line);color:var(--muted)}
  .keystate.on{color:var(--grass);border-color:color-mix(in srgb,var(--grass) 40%,var(--card))}
  .danger-zone{border:1px solid var(--warn-line);border-radius:var(--radius-card);background:var(--card);padding:4px 16px 16px;margin-top:24px}
  .danger-zone>h2{margin:12px 0 0;color:var(--danger)}
  .danger-zone details{margin-top:8px}
  .linkbtn.danger,.secondary.danger{color:var(--danger)}
  @media (min-width:60rem){
    body.portal-page{max-width:68rem}
    .portal{display:grid;grid-template-columns:13rem minmax(0,1fr);gap:32px;align-items:start}
    .portal-nav{flex-direction:column;flex-wrap:nowrap;top:68px;margin:0;padding:0;border:0;background:none;overflow:visible}
    .portal-nav a{justify-content:flex-start;border-color:transparent;background:none}
    .portal-nav a:hover{background:var(--fill-2)}
    .portal-main{max-width:44rem}
    .portal-main [id],.portal-main #download,.portal-main #connected,.portal-main #delete{scroll-margin-top:68px}
  }
  /* nothing moves for a person who asked for stillness */
  @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
`;

/**
 * The top bar of an account page, as the app's (T-476): the way back on the left ("‹ Parachute" to the app's
 * Settings › Account, "‹ Account" from Security), the page's name in the middle. With no way back (a newcomer naming
 * their first vault hasn't been in the app yet) the left holds the name Parachute instead.
 */
export function accountBar(opts: { title: string; back?: { href: string; label: string; testid?: string } | null; titleTag?: "h1" | "span" }): string {
  const tag = opts.titleTag ?? "span";
  const left = opts.back
    ? `<a class="bar-back" href="${esc(opts.back.href)}"${opts.back.testid ? ` data-testid="${esc(opts.back.testid)}"` : ""}><span class="chev" aria-hidden="true">&lsaquo;</span>${esc(opts.back.label)}</a>`
    : `<span class="brand">Parachute</span>`;
  return `<header class="topbar" data-testid="account-bar">${left}<${tag} class="bar-title">${esc(opts.title)}</${tag}></header>`;
}

// Exported for admin-ui.ts (the operator console reuses the exact page shell +
// brand styles, widening itself with its own style block). Every page opens with the app's top bar: an account page
// passes its own (`accountBar`), the rest carry the name Parachute.
export function page(
  title: string,
  inner: string,
  bar = `<header class="topbar"><span class="brand">Parachute</span></header>`,
  opts: { bodyClass?: string } = {},
): string {
  const bodyAttr = opts.bodyClass ? ` class="${esc(opts.bodyClass)}"` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title><style>${STYLE}</style></head><body${bodyAttr}>${bar}${inner}</body></html>`;
}

/**
 * The OAuth authorize login (session-less GET /oauth/authorize). Magic-link
 * FIRST — it's the signup default, so most accounts have no password; before
 * this form existed, a passwordless user re-connecting an AI after their
 * session lapsed hit a password-only dead end (launch-flow fix 2). The magic
 * form rides the pending authorize params as hidden fields (the same
 * round-trip the password form uses); /auth/magic stores the reconstructed
 * authorize URL server-side so the emailed link RESUMES this exact request.
 * `showPassword` mirrors renderConsoleLogin: which form the error belongs to.
 */
export function renderLogin(opts: {
  params: AuthorizeParams;
  csrfToken: string;
  error?: string;
  showPassword?: boolean;
  /** Opens the "have a code?" disclosure with `error` shown there instead. */
  showCode?: boolean;
  /** The connecting app's display name (untrusted DCR `client_name`), when known. */
  clientName?: string | null;
  /** The address to keep in the field (a failed send's "try again", T-476). */
  email?: string;
}): string {
  const { params, csrfToken, error, showPassword, showCode, clientName, email } = opts;
  const heading = clientName ? `Sign in to connect ${esc(clientName)}` : "Sign in to Parachute";
  return page(
    "Sign in — Parachute",
    `<h1>${heading}</h1>
     <div class="card">
       <form method="post" action="/auth/magic">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         ${hiddenParams(params)}
         <label for="email">Email</label>
         <input id="email" name="email" type="email" autocomplete="email" value="${esc(email ?? "")}" required autofocus>
         ${!showPassword && !showCode && error ? `<div class="err">${esc(error)}</div>` : ""}
         <button class="primary" type="submit">Email me a sign-in link</button>
       </form>
       <p class="muted" style="margin:.7rem 0 0">We'll email you a link that signs you in and continues connecting your app — or type the 6-digit code from that email below.</p>
       <p class="muted" data-testid="login-new-here" style="margin:.5rem 0 0">New to Parachute? The same link makes your account. No password.</p>
       <details${showCode ? " open" : ""}>
         <summary>Have a code?</summary>
         ${codeForm(csrfToken, undefined, showCode ? error : undefined, hiddenParams(params))}
       </details>
       <details${showPassword ? " open" : ""}>
         <summary>Use a password instead</summary>
         <form method="post" action="/oauth/authorize">
           <input type="hidden" name="__action" value="login">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           ${hiddenParams(params)}
           <label for="pw-email">Email</label>
           <input id="pw-email" name="email" type="email" autocomplete="username" required>
           <label for="password">Password</label>
           <input id="password" name="password" type="password" autocomplete="current-password" required>
           ${showPassword && error ? `<div class="err">${esc(error)}</div>` : ""}
           <button class="secondary" type="submit">Sign in with a password</button>
         </form>
       </details>
     </div>`,
  );
}

/**
 * What Allow does to the same app's earlier connection (T-307, a reconnect
 * replaces it; oauth-connections.ts). `exact`: the vaults are already named
 * and Allow replaces it. `if-chosen`: the vaults are chosen on the page, so
 * the page names the earlier connection's vaults and which choice replaces it.
 */
export type ReplacesNote =
  | { kind: "exact"; vaults: string[] }
  | { kind: "if-chosen"; vaults: string[]; accountWide: boolean; account: boolean };

export interface ConsentProps {
  params: AuthorizeParams;
  replaces?: ReplacesNote | null;
  csrfToken: string;
  clientName: string;
  scopeDescriptions: Array<{ scope: string; label: string }>;
  /** When set, the vault this consent is bound to (from resource/hint). */
  lockedVault: string | null;
  /** True when an unnamed vault verb needs a vault chosen at submit time. */
  needsVaultPick: boolean;
  /**
   * The signed-in owner's vault names — the options for the `needsVaultPick`
   * dropdown (replacing the old free-text input). Only read when `needsVaultPick`
   * is true; empty renders the "no vaults yet" guidance instead of a picker.
   * The submit path re-validates ownership server-side regardless, so this list
   * is a UX convenience, not the security boundary.
   */
  ownedVaults: string[];
  /**
   * The "issued by <host>" trust line so the user can verify WHERE they're
   * consenting (#42). Resolved by `consentIssuedByHost` (oauth-shared.ts) to the
   * DOOR the user came through — the bound request/resource origin (e.g.
   * my.parachute.computer for a my./mcp connect), else the issuer host. Always a
   * bound/trusted origin or the issuer — never an arbitrary request value; a
   * DISPLAY face only (the token `iss`/`aud` stay the issuer).
   */
  issuerHost: string;
  /** The authenticated account approving this grant — the "Signed in as" line. */
  email: string;
  /**
   * The app registered itself (RFC 7591) and Parachute can't vouch for it: not
   * a reserved Parachute client id, whatever its return addresses
   * (oauth-connections.ts `isVouchedClient`). Shows the "New connection from <host>" label.
   */
  unverified: boolean;
  /**
   * True when this exact `client_id` already has an active grant for this user (F6, T-592):
   * renders a plain one-line reconnect disclosure so re-authorizing isn't ambiguous.
   */
  alreadyConnected?: boolean;
  /**
   * The app asked for a vault's admin (T-476 claudereal: an AI connector asks for every scope it can). Admin is then an
   * unticked box in the form, marked powerful, and granted only when ticked (oauth-authorize.ts handleConsentSubmit).
   * Optional so a caller that never asks for admin needn't say so.
   */
  adminChoice?: boolean;
  /** "Not you?" logout target — THIS pending authorize URL (oauth-authorize.ts `authorizeResumePath`). */
  notYouNext: string;
  /**
   * hub#689 port — the owner-elected read/write/admin selector, or null. Set
   * only on the unnamed-verb (vault-picker) branch when the consenting user owns
   * at least one pickable vault AND the client requested an upgradeable unnamed
   * `vault:read`/`vault:write` verb. Because ownership === admin authority in the
   * cloud, every pickable vault is one the owner holds admin on — the hub's
   * "owner holds admin on every pickable vault" render precondition. Deliberately
   * DEFAULTS to the requested level (write), not admin (the hosted-door
   * least-privilege default; the hub pre-selects admin). `verb_select` is an
   * UNTRUSTED hint re-checked server-side (`handleConsentSubmit` re-derives
   * ownership of the picked vault before widening; the ownership gate + token
   * mint are the backstops).
   */
  verbSelector: OwnerVerbSelector | null;
  /**
   * The account-vaults COMPOSED consent block, or null. Non-null ONLY for an
   * account-vaults request (`account:vaults` / `account:<id>:vaults`) — the sole
   * requestable trigger; the composed forms it EMITS are non-requestable, so this
   * screen is their sole author (MCP Phase 2 PR3). Adapts to the owner's vault
   * count (see `renderAccountVaultsBlock`): zero vaults offers first-vault creation;
   * one vault shows that vault by name with `access_verb` (read | write DEFAULT,
   * NEVER admin), `vault_create` (CHECKED), and an optional `include_future_vaults`
   * checkbox (unchecked DEFAULT); two or more vaults show the mode radio (`vault_mode`
   * — wildcard DEFAULT vs specific per-vault `vault_level:<vault>` selects; CSS
   * with no script shows each mode's own controls, see `renderAccountVaultsBlock`).
   * Mutually exclusive with the vault-picker / verb-selector branch (a mixed
   * account+vault request is refused upstream). The submit RE-VALIDATES server-side
   * (verb ∈ {read,write}, every named vault against ownership, id forced to
   * `session.userId`) and emits the composed scopes via the door-contract builders —
   * so this render is UX, not the security boundary.
   */
  accountVaults: AccountVaultsConsent | null;
}

export interface AccountVaultsConsent {
  /** The signed-in owner's active vault names. */
  ownedVaults: string[];
  /**
   * Vaults others share with the person, here (by name) or on another door (`vault@host`), with what the person lets
   * their AI do there (`aiWrite`: read & write; else read only). Only "Any vault" reaches them (account-mcp.ts
   * sharedTarget, doorTarget), so with one vault of their own the full page stays, and the page names them.
   */
  sharedVaults?: SharedOnConsent[];
}

export interface SharedOnConsent {
  name: string;
  aiWrite: boolean;
}

export interface OwnerVerbSelector {
  /**
   * The upgradeable unnamed verbs the client requested (`read`/`write`). Words
   * the help text and sets the pre-selected level: `write` when it is present
   * (the common request), else `read`. An unnamed `vault:admin` request never
   * reaches here — it is already admin and needs no selector.
   */
  requestedVerbs: string[];
  /** The app asked for admin too (T-476): this selector is then the one admin control, and says so. */
  askedAdmin?: boolean;
}

/**
 * "Signed in as {email} · Not you?" (auth redesign §3, move 1) — every
 * authenticated ceremony surface names the account it's acting as, closing
 * the "approved a connector for the wrong account" gap. "Not you?" is a
 * small POST /logout carrying `next` (server-validated by `safeNext` —
 * console.ts never trusts this value directly): sign out, land back on
 * `next`, sign in as the right person, and the connector request resumes
 * because `next` re-enters the SAME pending flow. `next` omitted (the
 * console header — no pending connector to resume) keeps the bare-logout
 * landing on `/login` byte-identical to before this line existed.
 */
function signedInAsLine(email: string, csrfToken: string, next?: string, margin = "0 0 1rem"): string {
  // A <div>, not a <p>: the inline logout <form> would otherwise end the
  // paragraph and drop "Not you?" onto its own line.
  return `<div class="muted" data-testid="signed-in-as" style="margin:${margin}">Signed in as <strong>${esc(email)}</strong> &middot; <form class="inline" method="post" action="/logout"><input type="hidden" name="__csrf" value="${esc(csrfToken)}">${next ? `<input type="hidden" name="next" value="${esc(next)}">` : ""}<button class="linkbtn" type="submit">Not you?</button></form></div>`;
}

/** The account-vaults connection scope: the request form (`account:vaults`) or the consent-bound blanket (`account:<id>:vaults`). */
const isAccountVaultsScope = (scope: string): boolean => scope === "account:vaults" || /^account:[^:]+:vaults$/.test(scope);

function scopeLabel(scope: string): string {
  // A scope that names a vault says which one: the raw string sits in the
  // closed "Technical details", so the sentence is where a person reads it.
  const named = scope.match(/^vault:([^:]+):(read|write|admin)$/);
  const inVault = named ? ` in ${named[1]}` : "";
  // Connect says what it reads (0.9.1, the box's words): a read reaches the WHOLE vault, so the sentence never
  // claims less than the grant allows; a write starts with that read.
  const vaultName = named ? ` ${named[1]}` : "";
  if (scope === "vault:read" || named?.[2] === "read") return `Read the whole vault${vaultName}: every note, tag and attachment, and its settings`;
  if (scope === "vault:write" || named?.[2] === "write") return `Read the whole vault${vaultName}, and create, edit and delete its notes, tags and attachments`;
  if (scope === "vault:admin" || named?.[2] === "admin") return `Full administrative access to your vault${inVault}`;
  // Wave A account-vaults connection scope: the un-narrowed request form
  // (`account:vaults`) and the consent-bound blanket (`account:<id>:vaults`).
  if (isAccountVaultsScope(scope)) {
    return "List, create, and search across the vaults in your account";
  }
  return scope;
}

export function describeScopes(scopes: string[]): Array<{ scope: string; label: string }> {
  return scopes.map((scope) => ({ scope, label: scopeLabel(scope) }));
}

/**
 * The unnamed-verb vault chooser: a SELECT of the owner's vaults (replacing the
 * old free-text `vault_pick` input — no more typing a name from memory). A lone
 * vault is pre-selected; a single-select for now (multi-select is a later wave).
 * Zero vaults renders guidance instead of an empty dropdown — the person needs a
 * vault before a connector can bind to one. No inline script, so the strict
 * consent CSP is untouched. The submit path re-validates ownership server-side,
 * so this list is UX, not the security boundary.
 */
function renderVaultPicker(ownedVaults: string[], clientName: string): string {
  if (ownedVaults.length === 0) {
    return `<p data-testid="no-vaults" style="margin:.85rem 0 0">You don't have a vault yet. <a href="/console">Make your first vault</a>, then go back to ${esc(clientName)} and connect again.</p>`;
  }
  const options = ownedVaults
    .map((name, i) => `<option value="${esc(name)}"${i === 0 ? " selected" : ""}>${esc(name)}</option>`)
    .join("");
  return `<label for="vault_pick">Vault</label>
         <select id="vault_pick" name="vault_pick" class="field" required>${options}</select>`;
}

/**
 * hub#689 port — the owner-elected read/write/admin level selector on the
 * unnamed-verb consent. Three radios, DEFAULT-selected to the requested level
 * (write when the client asked for write, else read) — deliberately NOT admin:
 * the hosted door's least-privilege default keeps admin one click away rather
 * than pre-selected (the hub, a single-operator surface, pre-selects admin).
 * `verb_select` is an untrusted hint re-validated server-side; this template
 * only renders the choice. No inline script — the strict consent CSP is
 * untouched.
 */
function renderVerbSelector(selector: OwnerVerbSelector): string {
  const defaultVerb = selector.requestedVerbs.includes("write") ? "write" : "read";
  const asked = [...selector.requestedVerbs, ...(selector.askedAdmin ? ["admin"] : [])].map((v) => `<code>vault:${esc(v)}</code>`).join(" and ");
  const option = (verb: "read" | "write" | "admin", title: string, desc: string): string => {
    const checked = verb === defaultVerb ? " checked" : "";
    const badge = verb === "admin" ? ` <span class="verbbadge">admin</span>` : "";
    return `<label class="verbopt">
             <input type="radio" name="verb_select" value="${verb}"${checked}>
             <span class="verbopt-body"><span class="verbopt-title">${esc(title)}${badge}</span><span class="verbopt-desc">${esc(desc)}</span></span>
           </label>`;
  };
  return `<fieldset class="verbsel">
           <legend>Access level</legend>
           <p class="muted" style="margin:.3rem 0 0;font-size:var(--fs-small)">This app asked for ${asked} access. Because you own this vault, you can grant a different level.</p>
           ${option("read", "Read only", "Read the whole vault: every note, tag and attachment, and its settings.")}
           ${option("write", "Read & write", "Read the whole vault, and create, edit and delete its notes, tags and attachments.")}
           ${option("admin", "Full admin", "Powerful: everything above, and the app could change how the vault works and make keys of its own. Choose it only if you want this app to manage the vault.")}
         </fieldset>`;
}

/**
 * The account-vaults COMPOSED consent screen (MCP Phase 2 PR3, design spec §2;
 * simplified for single-vault and pure-CSS multi-vault in T-799). ONE screen
 * composes the whole grant; nothing here is requestable — consent is the sole
 * author of the composed scopes the submit emits:
 *
 *   - 0 vaults (`account-vaults-none`): Allow lets the app make their first vault
 *     and read/write vaults they create (`vault_mode=wildcard`, `access_verb=write`,
 *     `vault_create` checked by default).
 *   - 1 vault (`account-vaults-single` inside `account-vaults`): skips the
 *     wildcard-vs-specific radio split. Names their vault (`single_vault=<name>`),
 *     offers `access_verb` (`read` | `write` DEFAULT, NEVER admin), `vault_create`
 *     (CHECKED by default), and an optional `include_future_vaults` checkbox
 *     (unchecked by default → grants only that one vault; checked → wildcard).
 *   - 0 vaults, some shared with them (`account-vaults-shared-only`, T-592 B2): wildcard; `access_verb` and
 *     `vault_create` default to write and checked when their AI may write in a shared vault, else to read and
 *     unchecked (T-668 NEW-5).
 *   - 2+ vaults (`account-vaults`): always-on "See the vaults" line, `vault_create`
 *     (CHECKED), `vault_mode` radio ("Any vault — current and future" DEFAULT vs
 *     "Only the vaults you choose, each at its own level" with per-vault
 *     `vault_level:<vault>` selects posted with `account_vault_levels=1`), and
 *     `access_verb` (`read` | `write` DEFAULT, NEVER admin). CSS (`:has()`, no
 *     script) shows each mode's own controls: the selects under "Only the vaults
 *     you choose" (or under "Any vault" once one is changed, with a note that
 *     they don't apply), the Access level only under "Any vault" (a Read only picked
 *     there still caps every vault, and a note says so). Hidden controls still
 *     post, so the submit's guards are unchanged.
 *
 * NO billing / vault-delete / token-mint control ever appears here. The submit
 * RE-VALIDATES everything server-side (`handleConsentSubmit` — verb whitelist,
 * ownership, id=session.userId), so this render is UX, not the boundary.
 */
/** One vault of their own and none shared with them: the page names it and needs no "Any vault" choice. */
const isSingleVault = (c: AccountVaultsConsent): boolean => c.ownedVaults.length === 1 && !c.sharedVaults?.length;

/** The vaults shared with the person, by name, each at what their AI may do there; "" when none (T-799). */
function sharedVaultsLine(shared: SharedOnConsent[] | undefined, how: string): string {
  if (!shared?.length) return "";
  const list = shared.map((v) => `<strong>${esc(v.name)}</strong> (${v.aiWrite ? "up to read &amp; write" : "read only"})`).join(", ");
  return `<p class="muted" data-testid="account-vaults-shared" style="margin:.5rem 0 0">Shared with you: ${list}. ${how} Never above what you let your AI do in that vault: read only until you allow writing there.</p>`;
}

function renderAccountVaultsBlock(consent: AccountVaultsConsent, clientName: string): string {
  const opt = (type: "checkbox" | "radio", name: string, value: string, title: string, desc: string, checked: boolean): string =>
    `<label class="verbopt">
               <input type="${type}" name="${name}" value="${value}"${checked ? " checked" : ""}>
               <span class="verbopt-body"><span class="verbopt-title">${title}</span><span class="verbopt-desc">${esc(desc)}</span></span>
             </label>`;
  if (consent.ownedVaults.length === 0) {
    if (consent.sharedVaults?.length) {
      // No vault of their own, but vaults shared with them (T-592 B2): "You don't have a vault yet" would hide that
      // Allow reaches those vaults at once. Name them with what the AI may do in each, and let the person pick the
      // level, as the page does for a person with vaults (wildcard: only "Any vault" reaches shared vaults).
      // When the AI may write in none of them (T-668 NEW-5), the defaults are Read only and Create new vaults
      // unchecked: a read-only collaborator who just presses Allow grants no more than read.
      const hasWritable = consent.sharedVaults.some((v) => v.aiWrite);
      return `<input type="hidden" name="vault_mode" value="wildcard">
         <fieldset class="vaultinclude" data-testid="account-vaults-shared-only">
           <legend>What this connection can do</legend>
           <p style="margin:.35rem 0 .2rem">Allow, and ${esc(clientName)} can ${hasWritable ? "work in" : "read"} the ${consent.sharedVaults.length === 1 ? "vault" : "vaults"} shared with you, and ${hasWritable ? "in " : ""}any vault you make or join later.</p>
           ${sharedVaultsLine(consent.sharedVaults, "This connection reaches them.")}
           <fieldset class="verbsel" data-testid="account-vaults-access" style="margin-top:1rem">
             <legend>Access level</legend>
             ${opt("radio", "access_verb", "read", "Read only", "Read the whole vault: every note, tag and attachment, and its settings.", !hasWritable)}
             ${opt("radio", "access_verb", "write", "Read &amp; write", "Read the whole vault, and create, edit and delete its notes, tags and attachments.", hasWritable)}
           </fieldset>
           ${opt("checkbox", "vault_create", "1", "Create new vaults", hasWritable ? "Let this app make vaults in your account. Uncheck to withhold." : "Let this app make vaults in your account.", hasWritable)}
           <p class="muted" data-testid="account-vaults-reads" style="margin:.8rem 0 0">What this app reads from your vaults goes to the company that runs it.</p>
         </fieldset>`;
    }
    // A person with no vault yet (most often someone new, who signed up from the Parachute app a moment ago): Allow lets
    // the app make their first vault and then read and write the vaults they have, which is this page's own default
    // for a person with vaults ("Any vault", "Read & write", "Create new vaults" ticked). Before T-476 this said
    // "create one, then reconnect" with no way to Allow: the app's sign-in ended on an error page.
    return `<input type="hidden" name="vault_mode" value="wildcard"><input type="hidden" name="access_verb" value="write">
         <fieldset class="vaultinclude" data-testid="account-vaults-none">
           <legend>What this connection can do</legend>
           <p style="margin:.35rem 0 .2rem">You don't have a vault yet. Allow, and ${esc(clientName)} can make your first vault with you.</p>
           <label class="verbopt">
             <input type="checkbox" name="vault_create" value="1" checked>
             <span class="verbopt-body"><span class="verbopt-title">Create new vaults</span><span class="verbopt-desc">Let this app make vaults in your account. Uncheck to withhold.</span></span>
           </label>
           <p class="verbopt" style="margin:.35rem 0 0"><span class="verbopt-body"><span class="verbopt-title">Read and write your vaults</span><span class="verbopt-desc">Every vault you make, here or on Parachute's website, at read and write: its notes, tags and attachments. What this app reads from your vaults goes to the company that runs it.</span></span></p>
         </fieldset>`;
  }
  if (isSingleVault(consent)) {
    const vault = consent.ownedVaults[0]!;
    return `<input type="hidden" name="single_vault" value="${esc(vault)}">
         <fieldset class="vaultinclude" data-testid="account-vaults">
           <legend>What this connection can do</legend>
           <p class="verbopt" data-testid="account-vaults-single" style="margin:.35rem 0 0">
             <span class="verbopt-body"><span class="verbopt-title">Your vault: ${esc(vault)}</span><span class="verbopt-desc">This connection can see and work with ${esc(vault)}.</span></span>
           </p>
           <fieldset class="verbsel" data-testid="account-vaults-access" style="margin-top:1rem">
             <legend>Access level</legend>
             ${opt("radio", "access_verb", "read", "Read only", "Read the whole vault: every note, tag and attachment, and its settings.", false)}
             ${opt("radio", "access_verb", "write", "Read &amp; write", "Read the whole vault, and create, edit and delete its notes, tags and attachments.", true)}
           </fieldset>
           ${opt("checkbox", "vault_create", "1", "Create new vaults", "Let this app create new vaults in your account. It can use a vault it creates only if you also tick the box below.", false)}
           ${opt("checkbox", "include_future_vaults", "1", "Also include vaults I create later", `Left unticked, this app reaches only ${vault}, even a vault it creates. Tick it to include vaults you create or join later, at the access level above.`, false)}
           <p class="muted" data-testid="account-vaults-reads" style="margin:.8rem 0 0">Read means the whole vault: every note, tag and attachment, and its settings. Read &amp; write reads the whole vault too. What this app reads from ${esc(vault)} goes to the company that runs it.</p>
         </fieldset>`;
  }
  // One row per vault: none, read or write (0.9.1 "one multi-vault door"). Posted as `vault_level:<vault>`; the
  // submit re-checks every name against ownership and every level against none/read/write.
  const rows = consent.ownedVaults
    .map(
      (name) =>
        `<label class="vaultlevel"><span>${esc(name)}</span>` +
        `<select name="vault_level:${esc(name)}" class="field">` +
        `<option value="none">None</option><option value="read" selected>Read</option><option value="write">Read &amp; write</option>` +
        `</select></label>`,
    )
    .join("\n");
  return `<input type="hidden" name="account_vault_levels" value="1">
         <fieldset class="vaultinclude" data-testid="account-vaults">
           <legend>What this connection can do</legend>
           <p class="verbopt" data-testid="account-vaults-list" style="margin:.35rem 0 0">
             <span class="verbopt-body"><span class="verbopt-title">See the vaults in this connection</span><span class="verbopt-desc">Listing your vaults is part of connecting — always included.</span></span>
           </p>
           ${opt("checkbox", "vault_create", "1", "Create new vaults", "Let this app create new vaults in your account. Uncheck to withhold.", true)}
           <div data-testid="account-vaults-set" style="margin:1rem 0 0">
             <p class="verbopt-title" style="margin:0 0 .2rem">Which vaults</p>
             ${opt("radio", "vault_mode", "wildcard", "Any vault — current and future", consent.sharedVaults?.length ? "Every vault you own now, plus any you create later, at the access level below; and the vaults shared with you, each up to what you let your AI do there." : "Every vault you own now, plus any you create later, at the access level below.", true)}
             ${opt("radio", "vault_mode", "specific", "Only the vaults you choose, each at its own level", `None, read or read & write for each of your own vaults. A vault you create later won't be part of this connection until you reconnect.${consent.sharedVaults?.length ? " Vaults shared with you are not included." : ""}`, false)}
             <div data-testid="account-vaults-boxes">${rows}
               <p class="warn levelnote" data-testid="account-vaults-unused">With “Any vault” picked, these levels don't apply. Pick “Only the vaults you choose” to use them, or set them back to Read.</p>
               <p class="warn levelnote" data-testid="account-vaults-capped">With Read only picked under “Any vault”, no vault here goes above Read. Pick “Any vault” to change it.</p>
             </div>
             ${sharedVaultsLine(consent.sharedVaults, "Only “Any vault” reaches them.")}
           </div>
           <fieldset class="verbsel" data-testid="account-vaults-access" style="margin-top:1rem">
             <legend>Access level</legend>
             ${opt("radio", "access_verb", "read", "Read only", "Read the whole vault: every note, tag and attachment, and its settings.", false)}
             ${opt("radio", "access_verb", "write", "Read &amp; write", "Read the whole vault, and create, edit and delete its notes, tags and attachments.", true)}
           </fieldset>
           <p class="muted" data-testid="account-vaults-reads" style="margin:.8rem 0 0">Read means the whole vault: every note, tag and attachment, and its settings. Read &amp; write reads the whole vault too. What this app reads from your vaults goes to the company that runs it.</p>
         </fieldset>`;
}

export function renderConsent(props: ConsentProps): string {
  const { params, csrfToken, clientName, scopeDescriptions, lockedVault, needsVaultPick, ownedVaults, issuerHost, email, notYouNext, verbSelector, accountVaults, replaces, unverified, alreadyConnected, adminChoice } = props;
  // The plain sentence is the list (T-318 #15: raw `vault:<name>:read` under it
  // read as jargon). A scope with no sentence keeps its raw string here, so no
  // requested scope is ever only in the closed "Technical details" below.
  // An admin the app asked for is the box below, not a line here: it is granted only when ticked (T-476).
  // The same when the level selector is the admin control: it names admin among what was asked.
  const adminElsewhere = adminChoice || verbSelector?.askedAdmin === true;
  // One vault of their own (T-799): the page speaks of that vault, never "the vaults in your account".
  const singleVault = accountVaults && isSingleVault(accountVaults) ? accountVaults.ownedVaults[0]! : null;
  const described = singleVault === null
    ? scopeDescriptions
    : scopeDescriptions.map((d) => (isAccountVaultsScope(d.scope) ? { ...d, label: `Work with your vault ${singleVault}, as you choose below` } : d));
  const listed = adminElsewhere ? described.filter((s) => !isVaultAdminScope(s.scope)) : described;
  const scopeList = listed.map((s) => `<li><strong>${esc(s.label)}</strong></li>`).join("\n");
  const rawScopes = scopeDescriptions.map((s) => `<li><code>${esc(s.scope)}</code></li>`).join("");
  const vaultField = lockedVault
    ? `<input type="hidden" name="vault_pick" value="${esc(lockedVault)}">`
    : needsVaultPick
      ? renderVaultPicker(ownedVaults, clientName)
      : "";
  // Nothing to pick: an Allow here could only fail ("Vault required").
  const nothingToPick = !lockedVault && needsVaultPick && ownedVaults.length === 0;
  const verbSelectorField = verbSelector ? renderVerbSelector(verbSelector) : "";
  const accountVaultsField = accountVaults ? renderAccountVaultsBlock(accountVaults, clientName) : "";
  // Say what Allow gives as drawn: an admin the app asked for waits for the person's choice below (T-476).
  const ask = consentAsk({
    clientName,
    scopes: (listed.length > 0 ? listed : described).map((s) => s.scope),
    adminOnly: adminElsewhere && listed.length === 0,
    lockedVault,
    needsVaultPick,
    account: accountVaults !== null,
    singleVault,
  });
  return page(
    `Connect ${clientName} — Parachute`,
    `<h1>Connect ${esc(clientName)}</h1>
     ${signedInAsLine(email, csrfToken, notYouNext)}
     <div class="card">
       ${alreadyConnected ? reconnectNotice(clientName, unverified ? { host: returnHost(params.redirectUri) } : null) : unverified ? unverifiedLabel(params.redirectUri) : ""}
       <p class="lead" data-testid="consent-ask">${ask}</p>
       ${adminChoice && listed.length === 0 ? `<p class="muted" data-testid="consent-admin-only">It asks only to manage the vault: without the tick below, Allow connects nothing.</p>` : `<ul class="scopes">${scopeList}</ul>`}
       ${!accountVaults && scopeDescriptions.some((d) => /^vault:/.test(d.scope)) ? `<p class="muted" data-testid="consent-reads-go" style="margin:.4rem 0 0">What this app reads from your vault goes to the company that runs it.</p>` : ""}
       ${returnsToLine(params.redirectUri)}
       <form method="post" action="/oauth/authorize">
         <input type="hidden" name="__action" value="consent">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         ${hiddenParams(params)}
         ${vaultField}
         ${verbSelectorField}
         ${adminChoice ? adminChoiceBox() : ""}
         ${accountVaultsField}
         ${replacesBox(clientName, replaces ?? null, { noChoice: accountVaults?.ownedVaults.length === 0, singleVault })}
         <div class="row">
           <button class="deny" type="submit" name="decision" value="deny">Deny</button>
           ${nothingToPick ? "" : `<button class="primary" type="submit" name="decision" value="approve" style="margin-top:0">Allow</button>`}
         </div>
       </form>
       <p class="muted" style="margin:.9rem 0 0" data-testid="consent-disconnect">You can disconnect it anytime from your Parachute account page, under Connected apps.</p>
       <details data-testid="consent-scopes"><summary>Technical details</summary><p class="muted" style="margin:0">Scopes requested:</p><ul class="muted" style="margin:.3rem 0 0;padding-left:1.1rem">${rawScopes}</ul></details>
     </div>
     <p class="muted foot">issued by <strong>${esc(issuerHost)}</strong></p>`,
  );
}

/**
 * Where Allow sends the person, for EVERY client (T-419, audit L3-03 F2): the
 * name is the app's own choice, so the page shows the one thing a person can
 * check — the redirect's origin (scheme://host[:port], no path). For a native
 * app's private-use scheme (RFC 8252 §7.1) any app on the device can claim
 * it, so it says that instead (MCP 2026-07-28 security considerations).
 * The redirect was already exact-matched against the client's registration.
 */
function returnsToLine(redirectUri: string): string {
  let u: URL;
  try {
    u = new URL(redirectUri);
  } catch {
    return "";
  }
  if (isNativeAppRedirect(redirectUri)) {
    const where = u.host ? `${u.protocol}//${u.host}` : `${u.protocol}${u.pathname}`;
    return `<p class="muted" data-testid="consent-returns-to">After you allow, the connection goes back to an app on this device: <code>${esc(where)}</code>.</p>`;
  }
  return `<p class="muted" data-testid="consent-returns-to">After you allow, you go to <code>${esc(u.origin)}</code>.</p>`;
}

/** The host an app's return address names, for the consent page's plain labels; null when it doesn't parse. */
function returnHost(redirectUri: string): string | null {
  try {
    const u = new URL(redirectUri);
    if (isNativeAppRedirect(redirectUri)) return u.host ? `${u.protocol}//${u.host}` : `${u.protocol}${u.pathname}`;
    return u.host || null;
  } catch {
    return null;
  }
}

/**
 * The label for an app that registered itself (every AI connector does; T-476): plain words naming where it returns
 * (T-592 P3), no warning box and no "Self-registered".
 */
function unverifiedLabel(redirectUri: string): string {
  const host = returnHost(redirectUri);
  const from = host ? ` from <strong>${esc(host)}</strong>` : "";
  return `<p class="muted" data-testid="consent-unverified" style="margin:0 0 .8rem">New connection${from} &mdash; allow only if you just started this.</p>`;
}

/**
 * This client_id already holds a grant that reaches a vault (T-592 F6): one line in place of "New connection", so a
 * reconnect never reads as new. "Changes": what Allow does to the grant depends on the page (recordGrant replaces
 * the vault choices and keeps other scopes), so it promises neither replace nor add.
 */
function reconnectNotice(clientName: string, unverified: { host: string | null } | null): string {
  const from = unverified?.host ? ` (from <strong>${esc(unverified.host)}</strong>)` : "";
  // An app that registered itself keeps the caution: someone else can send a person its authorize link (T-476).
  const caution = unverified ? " &mdash; allow only if you just started this" : "";
  return `<p class="muted" data-testid="consent-reconnect" style="margin:0 0 .8rem">You already connected <strong>${esc(clientName)}</strong>${from}. Allowing changes what that connection may do${caution}.</p>`;
}

/** `vault:admin` or `vault:<name>:admin`. */
export function isVaultAdminScope(scope: string): boolean {
  const parts = scope.split(":");
  return parts[0] === "vault" && parts[parts.length - 1] === "admin" && (parts.length === 2 || parts.length === 3);
}

/**
 * Admin, when the app asked for it (T-476 claudereal): an unticked box inside the form, marked powerful, the same
 * choice as the box's consent page. `admin_choice_shown` says the box was drawn, so an unticked box withholds admin.
 */
function adminChoiceBox(): string {
  return `<input type="hidden" name="admin_choice_shown" value="1">
         <label class="verbopt" data-testid="consent-admin"><input type="checkbox" name="grant_admin" value="1"><span class="verbopt-body"><span class="verbopt-title">Also let it manage the vault <span class="verbbadge">admin</span></span><span class="verbopt-desc"><strong>Powerful.</strong> The app could change how the vault works and make keys of its own. Tick it only if you want this app to manage the vault.</span></span></label>`;
}

/**
 * The replace box (T-307, a reconnect replaces the earlier connection): what
 * Allow disconnects of the same app's earlier connection, as a box ticked by
 * default. "Same app" (same name + redirect) is also what a second install
 * looks like (another computer, another claude.ai account), so the person can
 * untick it and keep both; an unticked box, or a form without one, replaces
 * nothing (oauth-authorize.ts handleConsentSubmit).
 */
function replacesBox(
  clientName: string,
  note: ReplacesNote | null,
  opts: { noChoice?: boolean; singleVault?: string | null } = {},
): string {
  if (!note) return "";
  const noChoice = opts.noChoice ?? false;
  const singleVault = opts.singleVault ?? null;
  const app = esc(clientName);
  const list = (vaults: string[]) => vaults.map(esc).join(", ");
  let lead = "";
  let label: string;
  if (note.kind === "exact") {
    label = `Disconnect ${app}'s earlier connection to ${list(note.vaults)}: this replaces it, so ${app} shows once under Connected apps.`;
  } else {
    const leads: string[] = [];
    const ifs: string[] = [];
    if (note.vaults.length > 0) {
      leads.push(`${app} already has an earlier connection to ${list(note.vaults)}.`);
      const which = note.vaults.length === 1 ? "that vault" : "one of those vaults";
      if (noChoice) {
        ifs.push("allow here");
      } else if (singleVault !== null) {
        // Allow with the box unticked reaches only this vault; an account-wide earlier one needs the box (oauth-connections.ts findSupersededConnections).
        if (note.vaults.includes(singleVault)) ifs.push("allow here");
        if (note.vaults.some((v) => v !== singleVault) || (note.accountWide && note.account)) ifs.push("include vaults you create later");
      } else {
        ifs.push(note.account ? `include ${which} or choose “Any vault”` : `allow ${which} here`);
      }
    }
    if (note.accountWide && note.account) {
      leads.push(`${app} already has an earlier connection to every vault.`);
      if (note.vaults.length === 0) {
        ifs.push(noChoice ? "allow here" : singleVault !== null ? "include vaults you create later" : "choose “Any vault”");
      }
    }
    if (leads.length === 0) return "";
    lead = `<p class="muted" style="margin:.2rem 0 .4rem">${leads.join(" ")}</p>`;
    label = `If you ${ifs.join(", or ")}, disconnect the earlier connection: this replaces it.`;
  }
  return `<div data-testid="consent-replaces">${lead}<label class="muted" style="display:flex;gap:.5rem;align-items:flex-start;margin:.4rem 0 .9rem"><input type="checkbox" name="replace_earlier" value="1" checked> <span>${label} Untick to keep both (for example, ${app} on a second computer).</span></label></div>`;
}

/**
 * The plain one-line ask at the top of the consent card — names the app and
 * the vault: "Claude wants to read and write notes in my-notes." The verb comes
 * from the strongest vault verb requested (admin > write > read); the vault
 * from the `vault=` hint, else the single named vault in the (resource-
 * narrowed) scopes, else the picker below. Account-vaults requests (one
 * connection across vaults) say so instead. `clientName` is untrusted (a
 * self-registered DCR `client_name`) — escaped, like every name here.
 */
export function consentAsk(opts: {
  clientName: string;
  scopes: readonly string[];
  lockedVault: string | null;
  needsVaultPick: boolean;
  account: boolean;
  /** The app asked only for admin, which waits for the person's tick (T-476): the ask says "manage". */
  adminOnly?: boolean;
  /** The account page for a person with one vault of their own (T-799): the ask names it. */
  singleVault?: string | null;
}): string {
  const who = `<strong>${esc(opts.clientName)}</strong>`;
  if (opts.account && opts.singleVault) return `${who} wants to see and work with your vault <strong>${esc(opts.singleVault)}</strong>.`;
  if (opts.account) return `${who} wants to see and work with the vaults in your account.`;
  const verbs = new Set<string>();
  const named = new Set<string>();
  for (const s of opts.scopes) {
    const parts = s.split(":");
    if (parts[0] !== "vault") continue;
    if (parts.length === 2 && parts[1]) verbs.add(parts[1]);
    if (parts.length === 3 && parts[1] && parts[2]) {
      named.add(parts[1]);
      verbs.add(parts[2]);
    }
  }
  if (verbs.size === 0) return `${who} wants access to your Parachute account.`;
  const what = opts.adminOnly
    ? "manage"
    : verbs.has("admin")
    ? "read, write and manage notes in"
    : verbs.has("write")
      ? "read and write notes in"
      : "read notes in";
  const single = named.size === 1 ? [...named][0]! : null;
  const vault = opts.lockedVault ?? single;
  const where = vault
    ? `<strong>${esc(vault)}</strong>`
    : opts.needsVaultPick
      ? "the vault you choose below"
      : "your vaults";
  return `${who} wants to ${what} ${where}.`;
}

export function renderError(opts: { title: string; message: string; action?: { href: string; label: string } }): string {
  // A page that stops someone says what to do next and links to it (T-318
  // night: "Link expired" and "Vault required" were dead ends).
  const action = opts.action
    ? `<a class="primary" style="display:block;text-align:center;text-decoration:none;padding:.62rem 1rem;margin-top:.9rem" href="${esc(opts.action.href)}">${esc(opts.action.label)}</a>`
    : "";
  return page(
    opts.title,
    `<h1>${esc(opts.title)}</h1><div class="card"><p>${esc(opts.message)}</p>${action}</div>`,
  );
}

/**
 * Same-origin bridge page for a form-POST response that must end in a
 * CROSS-ORIGIN redirect — the OAuth consent approve/deny leg (a client's
 * `redirect_uri`), Stripe Checkout/Portal, and the app deep-links (create-
 * vault's no-JS path, the checklist doors). Chrome enforces `form-action
 * 'self'` (oauth-shared.ts) against the RESULT of a form submission, not
 * just the form's own action URL — a same-origin form whose response is a
 * cross-origin 30x gets silently `net::ERR_ABORTED` in Chrome (confirmed
 * live, 2026-07-16; Firefox does not enforce this). `form-action` only
 * governs form-submission NAVIGATIONS though: a script-initiated navigation
 * is unconstrained by it, so this renders an ordinary same-origin page
 * (passes CSP like any other ceremony response) whose nonce'd inline script
 * immediately continues the journey — plus a visible fallback link (a link
 * CLICK is a user-activation navigation, also unconstrained) for no-JS or a
 * slow/blocked script. Callers only reach for this when the target actually
 * IS cross-origin ({@link isCrossOrigin} in oauth-shared.ts) — a same-origin
 * redirect stays a direct 30x.
 *
 * `url` is always server-derived (a registered client redirect_uri with a
 * server-minted code/state appended, a freshly-minted Stripe session URL, or
 * a config-derived app deep link) — never raw user input — but rendering it
 * into a page is a NEW context the original Location-header-only design
 * never touched, so it's escaped for both places it appears: `esc()` for the
 * href attribute, and a JSON-encoded, `<`-escaped literal for the script (so
 * a redirect target can never smuggle a `</script>` breakout).
 *
 * `opts.clientName` (auth redesign §5, "the post-consent contract" — the
 * connector dead-end fix) turns this into the OAuth-specific post-consent
 * screen: named-client copy plus a ~3-second watchdog that swaps the body
 * text to explicit "you're connected, go back or close this tab" guidance if
 * the document is STILL showing that long after `location.replace` was
 * called — the exact bare-spinner dead end a connector client can leave a
 * disposable tab in. `clientName` is UNTRUSTED (an OAuth client's own
 * self-registered `client_name`, RFC 7591) so it is escaped everywhere it
 * lands, same discipline as `url`. Omitted (billing/Stripe redirects, the
 * app deep-link doors) → the ORIGINAL generic copy, byte-identical, no
 * watchdog — this bridge is shared infrastructure and only the OAuth
 * consent-approve leg (oauth-authorize.ts `bridgeIfCrossOrigin`) opts into
 * the enhanced screen.
 */
export function renderRedirectBridge(
  url: string,
  opts: { clientName?: string; outcome?: "connected" | "denied" | "failed" } = {},
): string {
  const scriptSafeUrl = JSON.stringify(url).replace(/</g, "\\u003c");
  const { clientName } = opts;
  if (!clientName) {
    return page(
      "Redirecting…",
      `<h1>Redirecting…</h1>
       <div class="card">
         <p class="muted">Taking you back to finish up. If this takes more than a moment, <a href="${esc(url)}">continue here</a>.</p>
       </div>
       <script ${NONCE_ATTR}>location.replace(${scriptSafeUrl});</script>`,
    );
  }
  // A Deny or a refused request goes back too (T-799), with words that never say it connected.
  const outcome = opts.outcome ?? "connected";
  const continueLabel = outcome === "connected" ? `Continue to ${clientName} →` : `Return to ${clientName} →`;
  const said =
    outcome === "denied"
      ? `You denied access. ${clientName} was not connected.`
      : outcome === "failed"
        ? `The request could not be completed. ${clientName} was not connected.`
        : null;
  const watchdogText = said
    ? `${said} If nothing happened, switch back to ${clientName}, or close this tab.`
    : `You're connected. If nothing happened, switch back to ${clientName} — or close this tab; your authorization is complete.`;
  const watchdogSafe = JSON.stringify(watchdogText).replace(/</g, "\\u003c");
  return page(
    "Redirecting…",
    `<h1>${said ? "Returning" : "Taking you back"} to ${esc(clientName)}…</h1>
     <div class="card">
       <p class="muted" id="pcb-p" data-testid="bridge-outcome" data-outcome="${outcome}">${said ? esc(said) : "Finishing up — you can close this tab once it says you're connected."}</p>
       <p style="margin-top:1.1rem"><a href="${esc(url)}">${esc(continueLabel)}</a></p>
     </div>
     <script ${NONCE_ATTR}>setTimeout(function(){var p=document.getElementById("pcb-p");if(p)p.textContent=${watchdogSafe};},3000);location.replace(${scriptSafeUrl});</script>`,
  );
}

// --- console (accounts + vaults) ------------------------------------------

/** The magic-link (passwordless) form — the primary sign-in / sign-up affordance. */
function magicForm(csrfToken: string, email: string | undefined, buttonLabel: string, error?: string, next?: string): string {
  return `<form method="post" action="/auth/magic">
       <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
       ${next ? `<input type="hidden" name="next" value="${esc(next)}">` : ""}
       <label for="email">Email</label>
       <input id="email" name="email" type="email" autocomplete="email" value="${esc(email ?? "")}" required autofocus>
       ${error ? `<div class="err">${esc(error)}</div>` : ""}
       <button class="primary" type="submit">${esc(buttonLabel)}</button>
     </form>`;
}

/**
 * The "have a code?" form — the 6-digit short-form spelling of the magic
 * link (auth redesign §2). Posts to /auth/code; NEVER re-populates the code
 * value on error (same convention as the password field below — a guessed
 * secret is never echoed back). `extraHidden` round-trips the pending OAuth
 * authorize params on the authorize login page, exactly like the magic and
 * password forms above it, so a wrong-code retry doesn't lose the request.
 */
function codeForm(csrfToken: string, email: string | undefined, error: string | undefined, extraHidden = ""): string {
  return `<form method="post" action="/auth/code">
       <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
       ${extraHidden}
       <label for="code-email">Email</label>
       <input id="code-email" name="email" type="email" autocomplete="email" value="${esc(email ?? "")}" required>
       <label for="code">6-digit code</label>
       <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="123 456" required>
       ${error ? `<div class="err">${esc(error)}</div>` : ""}
       <button class="secondary" type="submit">Verify code</button>
     </form>`;
}

/** Signup — create a cloud account. Magic-link default; password in the disclosure. */
export function renderSignup(opts: {
  csrfToken: string;
  error?: string;
  email?: string;
  showPassword?: boolean;
  billingMode?: BillingMode;
}): string {
  const { csrfToken, error, email, showPassword } = opts;
  const pricing =
    opts.billingMode === "paid"
      ? `From $1/mo · ${TRIAL_LENGTH_COPY} free · no card to start`
      : opts.billingMode === "off"
        ? ""
        : OPEN_BETA_SHORT;
  return page(
    "Create your account — Parachute",
    `<h1>Create your account</h1>
     <div class="lead" data-testid="signup-context">
       <p style="margin:.2rem 0 .5rem">A private vault your AI can read and write — your notes, and everything you want it to remember, in one place you own.</p>
       ${pricing ? `<p class="pricepill" data-testid="signup-pricing">${esc(pricing)}</p>` : ""}
     </div>
     <div class="card">
       ${magicForm(csrfToken, email, "Email me a sign-in link", showPassword ? undefined : error)}
       <p class="muted" style="margin:.7rem 0 0">We'll email you a link — no password to choose. It signs you in and creates your account.</p>
       <details${showPassword ? " open" : ""}>
         <summary>Use a password instead</summary>
         <form method="post" action="/signup">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           <label for="pw-email">Email</label>
           <input id="pw-email" name="email" type="email" autocomplete="username" value="${esc(email ?? "")}" required>
           <label for="password">Password</label>
           <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
           <p class="muted" style="margin:.35rem 0 0">At least 8 characters. We'll email you a link to confirm the address first.</p>
           ${showPassword && error ? `<div class="err">${esc(error)}</div>` : ""}
           <button class="secondary" type="submit">Create account with a password</button>
         </form>
       </details>
     </div>
     <div class="foot"><span class="muted">Already have an account?</span> <a href="/login">Sign in</a></div>`,
  );
}

/** Console login (standalone, distinct from the OAuth authorize login). Magic-link default. */
export function renderConsoleLogin(opts: {
  csrfToken: string;
  error?: string;
  email?: string;
  showPassword?: boolean;
  /** Opens the "have a code?" disclosure with `error` shown there instead. */
  showCode?: boolean;
  /** Safe post-login return path (e.g. `/console#delete` after step-up re-auth). */
  next?: string;
}): string {
  const { csrfToken, error, email, showPassword, showCode, next } = opts;
  return page(
    "Sign in — Parachute",
    `<h1>Sign in</h1>
     <p class="muted" style="margin:.15rem 0 1.1rem">Parachute Cloud — your notes, and everything you want your AI to remember, in a vault of your own. Open format, export anytime.</p>
     <div class="card">
       ${magicForm(csrfToken, email, "Email me a sign-in link", !showPassword && !showCode ? error : undefined, next)}
       <p class="muted" style="margin:.7rem 0 0">We'll email you a link that signs you in — or type the 6-digit code from that email below.</p>
       <details${showCode ? " open" : ""}>
         <summary>Have a code?</summary>
         ${codeForm(csrfToken, email, showCode ? error : undefined)}
       </details>
       <details${showPassword ? " open" : ""}>
         <summary>Use a password instead</summary>
         <form method="post" action="/login">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           ${next ? `<input type="hidden" name="next" value="${esc(next)}">` : ""}
           <label for="pw-email">Email</label>
           <input id="pw-email" name="email" type="email" autocomplete="username" value="${esc(email ?? "")}" required>
           <label for="password">Password</label>
           <input id="password" name="password" type="password" autocomplete="current-password" required>
           ${showPassword && error ? `<div class="err">${esc(error)}</div>` : ""}
           <button class="secondary" type="submit">Sign in with a password</button>
         </form>
         <p class="muted" style="margin:1rem 0 .3rem">New to Parachute?</p>
         <form method="post" action="/signup" data-testid="password-signup-form">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           <label for="su-email">Email</label>
           <input id="su-email" name="email" type="email" autocomplete="username" required>
           <label for="su-password">Password</label>
           <input id="su-password" name="password" type="password" autocomplete="new-password" minlength="8" required>
           <p class="muted" style="margin:.35rem 0 0">At least 8 characters. We'll email you a link to confirm the address first.</p>
           <button class="secondary" type="submit">Create account with a password</button>
         </form>
       </details>
     </div>
     <div class="foot" data-testid="login-signup-door">New to Parachute? <a href="/signup"><strong>Create your account</strong></a></div>`,
  );
}

/**
 * "Check your email" — the neutral response to a magic-link request (no
 * enumeration). `signup` is the password sign-up's variant (POST /signup): the
 * same page whether or not the address already has an account, so its copy
 * covers both and never says which.
 */
/**
 * What "send it again" posts back with the address (T-476): the pending authorize request's params, or the
 * caller's `next`, so the new link lands where the first one would have.
 */
export type ResendFields = { params?: AuthorizeParams; next?: string };

export function renderMagicSent(opts: { email: string; csrfToken: string; signup?: boolean; resend?: ResendFields }): string {
  const lead = opts.signup
    ? `<p>We sent a link to <strong>${esc(opts.email)}</strong>. Open it to confirm the address is yours. Your account is created only then. If the address already has an account, the link signs you in and nothing about it changes.</p>
       <p class="muted" data-testid="signup-same-browser">Open the link in this browser to keep the password you chose. Opened anywhere else, it still signs you in, and you can set a password later under Security. The link works once and expires in 10 minutes.</p>`
    : `<p>If <strong>${esc(opts.email)}</strong> has (or can have) a Parachute account, a sign-in link is on its way.</p>
       <p class="muted">The link works once and expires in 10 minutes. You can close this tab — open the link from your email to continue.</p>`;
  return page(
    "Check your email — Parachute",
    `<h1>Check your email</h1>
     <div class="card">
       ${lead}
       <details open>
         <summary>Have the code instead?</summary>
         <p class="muted" style="margin:.35rem 0 .5rem">Click the link in the email — or type the 6-digit code from it here.</p>
         ${codeForm(opts.csrfToken, opts.email, undefined)}
       </details>
       ${opts.signup ? signupAgainLine() : resendForm(opts.csrfToken, opts.email, opts.resend ?? {})}
     </div>
     <div class="foot"><a href="/login">← Back to sign in</a></div>`,
  );
}

/**
 * "Didn't get it? Check spam, send it again, or write hello@…" — "send it again" is a button in a form that posts the
 * same address back to /auth/magic, so the per-address limit applies to it like any send.
 */
function resendForm(csrfToken: string, email: string, resend: ResendFields): string {
  const carry = resend.params
    ? hiddenParams(resend.params)
    : resend.next
      ? `<input type="hidden" name="next" value="${esc(resend.next)}">`
      : "";
  return `<form method="post" action="/auth/magic" data-testid="magic-resend" class="muted" style="margin:.8rem 0 0">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         ${carry}
         <input type="hidden" name="email" value="${esc(email)}">
         Didn't get it? Check spam, <button class="linkbtn" type="submit">send it again</button>, or write <a href="mailto:hello@parachute.computer">hello@parachute.computer</a>.
       </form>`;
}

/**
 * The sign-up page's "didn't get it?" line. Its way to send again is the sign-up form itself: a one-click resend
 * through /auth/magic would mail a plain sign-in link, and a new account made from it would drop the password the
 * person just chose (the pending password rides only a /signup send). The link goes to /login, whose "Use a password
 * instead" holds the sign-up form (GET /signup redirects to the app's front door).
 */
function signupAgainLine(): string {
  return `<p class="muted" data-testid="signup-again" style="margin:.8rem 0 0">Didn't get it? Check spam, <a href="/login">sign up again</a>, or write <a href="mailto:hello@parachute.computer">hello@parachute.computer</a>.</p>`;
}

/** The TOTP second-factor prompt after primary auth, when 2FA is enabled. */
export function renderLogin2fa(opts: { csrfToken: string; email: string; notYouNext: string; error?: string }): string {
  const { csrfToken, email, notYouNext, error } = opts;
  return page(
    "Two-factor — Parachute",
    `<h1>Enter your code</h1>
     ${signedInAsLine(email, csrfToken, notYouNext)}
     <div class="card">
       <form method="post" action="/login/2fa">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         <label for="code">Authentication code</label>
         <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="123456" required autofocus>
         <p class="muted" style="margin:.35rem 0 0">From your authenticator app, or a backup code.</p>
         ${error ? `<div class="err">${esc(error)}</div>` : ""}
         <button class="primary" type="submit">Verify</button>
       </form>
     </div>`,
  );
}

// --- security (TOTP 2FA + password) ---------------------------------------

export type SecurityState =
  | { kind: "overview"; enrolled: boolean; enrolledAt: string | null; backupRemaining: number }
  | { kind: "enrolling"; qrSvg: string; secret: string }
  | { kind: "backup-codes"; codes: string[] };

/**
 * The "Your handle" block's state (migration 0022, the GitHub owner-model).
 * `claimed` non-null → the read-only display (rename is a later wave); null → the
 * claim form, prefilled with `value ?? suggested` and carrying an inline `error`
 * when a claim just failed. Only rendered in the overview state.
 */
export type SecurityHandle =
  | { claimed: string }
  | { claimed: null; suggested: string; value?: string; error?: string };

export interface SecurityProps {
  csrfToken: string;
  email: string;
  hasPassword: boolean;
  state: SecurityState;
  /** The handle block (overview only); omitted → don't render it. */
  handle?: SecurityHandle;
  error?: string;
  notice?: string;
}

function passwordSection(csrfToken: string, hasPassword: boolean): string {
  return `<div class="card">
     <h2>${hasPassword ? "Change your password" : "Add a password"}</h2>
     <p class="muted" style="margin:.1rem 0 .3rem">${
       hasPassword
         ? "Update the optional password you sign in with."
         : "Optional — a magic link already signs you in. Add a password if you'd like a second way in."
     }</p>
     <form method="post" action="/console/security">
       <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
       <input type="hidden" name="action" value="set-password">
       <label for="new-password">${hasPassword ? "New password" : "Password"}</label>
       <input id="new-password" name="password" type="password" autocomplete="new-password" minlength="8" required>
       <p class="muted" style="margin:.35rem 0 0">At least 8 characters.</p>
       <button class="secondary" type="submit">${hasPassword ? "Update password" : "Set password"}</button>
     </form>
   </div>`;
}

/**
 * The "Your handle" card. A claimed account shows its handle read-only (renaming
 * comes in a later wave); an unclaimed one shows a plain-form claim (no JS — the
 * console house style) prefilled with the email-derived suggestion, the policy
 * stated in full, and any just-failed claim's message inline. `esc()` on the
 * input `value` turns `"` into `&quot;`, so a crafted handle can't break out of
 * the attribute (the same CSP injection-safety posture as every other form).
 */
function handleSection(csrfToken: string, handle: SecurityHandle): string {
  if (handle.claimed !== null) {
    return `<div class="card">
       <h2>Your handle</h2>
       <div class="status"><span class="dot dot-on"></span>Your handle is <strong data-testid="handle-current">${esc(handle.claimed)}</strong>.</div>
       <p class="muted" style="margin:.5rem 0 0">One handle per account — renaming comes later.</p>
     </div>`;
  }
  const value = handle.value ?? handle.suggested;
  return `<div class="card">
     <h2>Your handle</h2>
     <p class="muted" style="margin:.1rem 0 .3rem">Claim a handle for your account. It's optional, and a suggestion from your email is filled in below.</p>
     ${handle.error ? `<div class="err" style="margin-bottom:.6rem" data-testid="handle-error">${esc(handle.error)}</div>` : ""}
     <form method="post" action="/console/handle">
       <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
       <label for="handle">Handle</label>
       <input id="handle" name="handle" type="text" value="${esc(value)}" placeholder="${esc(handle.suggested)}" autocapitalize="none" autocorrect="off" autocomplete="off" spellcheck="false" required>
       <p class="muted" style="margin:.35rem 0 0">Lowercase letters, numbers, and hyphens; 3–30 characters. One per account, and it's permanent for now.</p>
       <button class="secondary" type="submit">Claim handle</button>
     </form>
   </div>`;
}

export function renderSecurity(props: SecurityProps): string {
  const { csrfToken, email, hasPassword, state, handle, error, notice } = props;
  const banner = `${notice ? `<div class="notice">${esc(notice)}</div>` : ""}${error ? `<div class="err" style="margin-bottom:1rem">${esc(error)}</div>` : ""}`;
  // The app's top bar: back to the account page; the overview's name is the page's one heading.
  const bar = (titleTag: "h1" | "span") => accountBar({ title: "Security", back: { href: "/console", label: "Account" }, titleTag });

  if (state.kind === "enrolling") {
    return page(
      "Set up two-factor — Parachute",
      `<div class="h2row"><h1 style="margin:0">Set up two-factor</h1><a href="/console/security">Cancel</a></div>
       ${banner}
       <div class="card">
         <p>1. Scan this QR code with your authenticator app (Google Authenticator, 1Password, Authy, …):</p>
         <div class="qr" aria-label="TOTP QR code">${state.qrSvg}</div>
         <p class="muted">Can't scan? Enter this key manually:</p>
         <div class="secret" data-testid="totp-secret">${esc(state.secret)}</div>
         <form method="post" action="/console/security" style="margin-top:1.1rem">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           <input type="hidden" name="action" value="confirm">
           <input type="hidden" name="secret" value="${esc(state.secret)}">
           <label for="code">2. Enter the 6-digit code to confirm</label>
           <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="123456" required autofocus>
           <button class="primary" type="submit">Confirm and enable</button>
         </form>
       </div>`,
      bar("span"),
    );
  }

  if (state.kind === "backup-codes") {
    const list = state.codes.map((c) => `<li>${esc(c)}</li>`).join("");
    return page(
      "Backup codes — Parachute",
      `<h1>Two-factor is on</h1>
       ${banner}
       <div class="card">
         <div class="warn"><strong>Save these backup codes now.</strong> Each works once if you lose your authenticator. They're shown only this once.</div>
         <ul class="codegrid" data-testid="backup-codes">${list}</ul>
         <a class="primary" href="/console/security" style="display:block;text-align:center;text-decoration:none;padding:.62rem 1rem">I've saved my codes</a>
       </div>`,
      bar("span"),
    );
  }

  // overview
  const twoFactor = state.enrolled
    ? `<div class="card">
         <div class="status"><span class="dot dot-on"></span>Two-factor authentication is <strong>on</strong>${
           state.enrolledAt ? ` (since ${esc(state.enrolledAt.slice(0, 10))})` : ""
         }.</div>
         <p class="muted" style="margin:.5rem 0 0">You have <strong data-testid="backup-remaining">${state.backupRemaining}</strong> backup code${state.backupRemaining === 1 ? "" : "s"} left.</p>
         <form method="post" action="/console/security" style="margin-top:1rem">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           <input type="hidden" name="action" value="disable">
           <label for="code">Turn off — enter a current code to confirm</label>
           <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="123456 or a backup code" required>
           <button class="secondary" type="submit">Turn off two-factor</button>
         </form>
       </div>`
    : `<div class="card">
         <div class="status"><span class="dot dot-off"></span>Two-factor authentication is <strong>off</strong>.</div>
         <p class="muted" style="margin:.5rem 0 0">Require a 6-digit code from your authenticator app in addition to your sign-in link or password.</p>
         <form method="post" action="/console/security" style="margin-top:1rem">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           <input type="hidden" name="action" value="start">
           <button class="primary" type="submit">Set up two-factor</button>
         </form>
       </div>`;

  return page(
    "Security — Parachute",
    `<p class="muted" style="margin:0 0 16px">${esc(email)}</p>
     ${banner}
     ${handle ? handleSection(csrfToken, handle) : ""}
     ${twoFactor}
     ${passwordSection(csrfToken, hasPassword)}`,
    bar("h1"),
  );
}

/** One restore point in the History section (Wave 4e). */
export interface VaultHistoryEntry {
  /** The snapshot's R2 key — the restore form's `key` field. */
  key: string;
  /** ISO-8601 taken-at (rendered as "YYYY-MM-DD HH:MM UTC"). */
  takenAt: string;
  bytes: number;
  ranks: string[];
}

/**
 * The card's History section: paid plans get restore points + the
 * restore-to-a-new-vault doors; free plans get the teaser line (their
 * internal rolling weekly is never surfaced — it's ours, not theirs).
 */
export type VaultHistory =
  | { kind: "restore-points"; entries: VaultHistoryEntry[] }
  | { kind: "teaser" };

export interface ConsoleVaultCard {
  name: string;
  /** Notes-PWA connect deep link (`/?add=<vault URL>`) — the card's primary action. */
  notesUrl: string;
  /** Notes-PWA connect deep link that lands on the new-note editor (`/new`). */
  writeUrl: string;
  /** Notes-PWA connect deep link that lands on /import after connecting. */
  importUrl: string;
  /** The account's MCP address (`<front door>/mcp`, T-592 F1): one URL for every vault, the one an AI connects to. */
  mcpUrl: string;
  /** This vault's REST address (`<vault>/api`): where an API key minted for it is sent. */
  apiUrl: string;
  connectCmd: string;
  /**
   * Latest recorded storage usage (the daily rollup's `vault_usage` row), kept
   * SPLIT by meter — `notesBytes` is the SQLite graph (the row's db_bytes),
   * `attachmentBytes` the R2 blobs (r2_bytes). They are separate plan budgets
   * (PlanCaps) and must never be summed into one number for display (#107).
   * Set → the two-meter line; null → no row yet ("usage appears within a day");
   * undefined → caller didn't look it up (non-render paths).
   */
  usage?: { notesBytes: number; attachmentBytes: number; day: string } | null;
  /** Snapshot history (Wave 4e); undefined → caller didn't look it up. */
  history?: VaultHistory;
  /** The apps and AIs that reach this vault (oauth-connections.ts); undefined → caller didn't look it up. */
  connections?: ConsoleConnection[];
}

/** One connected app on a vault card, with its Disconnect button. */
export interface ConsoleConnection {
  clientId: string;
  /** The app's own registered name (untrusted, escaped), or null. */
  name: string | null;
  access: "read" | "write" | "admin";
  /** Connected to every vault in the account: disconnecting it here disconnects it from all of them. */
  everywhere: boolean;
  /** ISO-8601 time the person approved it. */
  connectedAt: string;
}

/** One API key in the account portal's keys list (account-keys.ts, read live). */
export interface ConsoleAppKey {
  name: string;
  /** What it opens, vault by vault: its one vault, or each of a several-vault key's with that vault's own level. */
  reach: { vault: string; can: "read" | "write" }[];
  status: "active" | "revoked" | "expired";
  createdAt: string;
  lastUsedAt: string | null;
}

/** State for the getting-started checklist card (null → don't render it). */
export interface ConsoleChecklistProps {
  /** Item keys already done (checklist.ts CHECKLIST_ITEMS). */
  done: ReadonlySet<string>;
  /** The vault the checklist doors open — the user's first vault. */
  vault: ConsoleVaultCard;
  /** Render the quiet "add 2FA" footer line (TOTP not enrolled). */
  showTwoFactorNudge: boolean;
}

/** First-run form values preserved across a validation-error re-render. */
export interface FirstRunValues {
  name?: string;
}

/** One active vault shared with this account (F2, T-592), shown in /console. */
export interface ConsoleSharedVault {
  name: string;
  /** Role the vault's owner granted this user ("read" | "write"). */
  role: "read" | "write";
  /** What the person's AI may do there (account door: aiLevelHere / aiLevel). */
  aiAccess: "read" | "write";
  /** Optional sharer label (`from_name`), when set. */
  from?: string | null;
  /** The person's email isn't verified, so the vault doesn't open for them yet: the row says how, with no links. */
  needsEmailVerified?: boolean;
  /** Deep link to open this vault in the Parachute app. */
  openUrl: string;
  /** Link to manage AI access / leave (`/account/shared-vault?vault=<name>`). */
  manageUrl: string;
}

export interface ConsoleProps {
  email: string;
  /** The name the person goes by (users.display_name, PUT /account/display-name), or null: the overview's name field. */
  displayName?: string | null;
  /** The account's vault limit (plans.ts vaultLimitFor): the vaults section's "2 of 5 vaults". */
  vaultLimit?: number;
  /** The account's API keys (account-keys.ts), with their live state: the keys list. */
  appKeys?: ConsoleAppKey[];
  /** A key minted on this page a moment ago: shown once, with its token (console.ts sends the page no-store). */
  mintedKey?: { name: string; vault: string; token: string } | null;
  /** A refused key mint: shown in the API keys card, where the form's #keys return lands (not at the top). */
  keyAlert?: string;
  vaults: ConsoleVaultCard[];
  /** Active vaults shared with this account (F2, T-592): rendered in a "Shared with you" section whenever non-empty. */
  sharedVaults?: ConsoleSharedVault[];
  /** Soft-deleted vaults (T-700 F3), shown apart from the live ones, each with its undo time and button. */
  deletedVaults?: { name: string; undoUntil: string; erasing?: boolean }[];
  csrfToken: string;
  error?: string;
  notice?: string;
  /** Non-null → render the checklist card above the vault cards. */
  checklist?: ConsoleChecklistProps | null;
  /** Checklist dismissed → render the quiet "Show setup guide" footer link. */
  showChecklistRestore?: boolean;
  /** Zero-vault re-render values (the first-run hero preserves answers). */
  firstRun?: FirstRunValues;
  /** The user's plan — the header line + the at-cap create card render from plans.ts. */
  plan: PlanId;
  /**
   * ISO timestamp when a scheduled downgrade to free lands (pending_plan =
   * 'free' + plan_downgrade_at — a promo comp's expiry, or a real
   * subscription's scheduled cancel). Non-null → the plan line shows
   * "until <date>" so the paid period's edge is never a silent cliff.
   */
  planUntil?: string | null;
  /**
   * Across-vaults total of the latest recorded usage rows (bytes). Null until
   * the first rollup lands — the plan line then omits the usage segment
   * rather than claiming a misleading zero.
   */
  totalUsedBytes?: number | null;
  /** At/over the account's vault limit (plans.ts vaultLimitFor) → the create form yields to the at-cap note. */
  atVaultCap: boolean;
  /** The stored pending plan, so the at-cap note names the real limit (a former Power subscriber keeps ten). */
  pendingPlan?: PlanId | null;
  /** The operator's vault limit for this account when it applies (plans.ts activeVaultLimitOverride), else null/absent. */
  vaultLimitOverride?: number | null;
  /** Cloud, or a personal door (oauth-shared.ts doorOf): only Cloud's beta lifts a plan's vault count (plans.ts vaultLimitFor). */
  door?: Door;
  /** Operator account → the quiet "Admin" header link (/admin). */
  isOperator?: boolean;
  /**
   * Where the Parachute app is (deps.appOrigin). The page then says what it is and
   * gives a way back, first thing: people arrive here from the app's Settings ›
   * Your account, and the page looks nothing like the app (T-476, Aaron 12-01:
   * "a cloud console that is disconnected in style and flow from the rest of the app").
   */
  appOrigin?: string;
  /** A refused portal action (T-751: a vault delete, a key, the name): shown at the top, under the overview. */
  alert?: string;
  /** A refused Delete my account (wrong email, or the request failed): shown in that section, opened. */
  deleteError?: string;
  /** A live subscription: the delete section says it stops renewing (account-delete.ts deferBilling). */
  hasSubscription?: boolean;
  /**
   * Stripe config present (billing-config.ts) → free users get the Upgrade
   * buttons, paid users the Manage-billing door. False (today's deploy,
   * pre-keys) → the teaser stays and no billing UI renders at all.
   */
  billingConfigured?: boolean;
  /**
   * Interim MOCK billing active (billing-config.ts `mockBillingEnabled`):
   * non-prod + no real Stripe (or MOCK_BILLING=1). Checkout-eligible users get
   * the tier buttons wired to the mock endpoint + a "test mode" label (the mock
   * applies any tier). Takes precedence over the teaser and, when set, over the
   * real Checkout action. ALWAYS false in production.
   */
  mockBillingEnabled?: boolean;
  /** The user has a Stripe customer (false for comped accounts). */
  hasBillingAccount?: boolean;
  /**
   * The money switch (billing-config.ts). Unset = open_beta. In open beta the
   * plan line reads the beta, the plan cards / tier picker / promo box are
   * replaced by the one money story, and no trial clock or Upgrade renders.
   * In "off" (a personal door: oauth-shared.ts billingModeOf folds its open
   * beta to "off"), billing stays hidden and Cloud's open-beta story is not shown.
   * console.ts also passes `plan` through livePlan, so `expired` never reaches
   * this view in open beta or off mode.
   */
  billingMode?: BillingMode;
  /**
   * Open beta only: an EXISTING paying subscriber (paid tier + live Stripe
   * subscription) keeps a "Manage billing" door so they can see or cancel what
   * they pay — the beta must never trap someone in a charge.
   */
  subscriberPortal?: boolean;
  /**
   * Whether the account may START a checkout / redeem a promo (plans.ts
   * canStartCheckout: a trial or expired account with no live subscription).
   * Gates the tier chooser, the mock/teaser affordances, and the "Have a code?"
   * box. A paid-tier account gets Manage-billing instead; a live-sub account
   * neither.
   */
  canCheckout?: boolean;
  /**
   * Trial-state display, non-null only for a `trial` user (console.ts derives it
   * from entitlementPlanFor + the plan_downgrade_at clock):
   *   - `tierLabel`   the tier the trial currently mirrors ("Plus"),
   *   - `isDefault`   pending='expired'/null (the signup default, Plus-mirror),
   *   - `daysLeft`    days until the trial floors to expired (null if no clock),
   *   - `currentTier` which plan card to badge as the one they're trying.
   * Drives the plan-line banner + the "you're trying this" card badge.
   */
  trial?: {
    tierLabel: string;
    isDefault: boolean;
    daysLeft: number | null;
    currentTier: PaidTier;
  } | null;
}

/**
 * The Connect-your-AI walkthrough — the account-level MCP URL up top (copy it
 * once, paste it into any AI), then a stepped path for Claude and one for
 * ChatGPT (`Plugins › Add › Add custom MCP server`, F1), the "any MCP client"
 * line, the CLI one-liner as the nerd footnote, and a link out to the fuller
 * guide. Shared between each vault card's disclosure and checklist item ③ so
 * the two can never drift.
 */
function connectAiContent(v: ConsoleVaultCard): string {
  return `<p class="muted" style="margin:.2rem 0 .3rem">Your Parachute connection URL — copy it, then paste it into any AI below:</p>
    <div class="copyrow"><pre>${esc(v.mcpUrl)}</pre><button type="button" class="copybtn" data-copy="${esc(v.mcpUrl)}">Copy</button></div>
    <div class="connect-block">
      <h4>Claude</h4>
      <ol class="steps">
        <li>Open <a href="https://claude.ai/customize/connectors" target="_blank" rel="noopener">Claude&#39;s connectors</a> (in claude.ai&#39;s sidebar: <strong>Plugins</strong>)</li>
        <li>Click <strong>Add</strong>, then <strong>Add custom connector</strong>, and name it Parachute</li>
        <li>Paste the URL above, click <strong>Continue</strong>, then <strong>Add</strong>, and allow access when Parachute asks</li>
      </ol>
      <p class="muted" style="margin:.2rem 0 0">On Claude&#39;s free plan you can add one custom connector.</p>
    </div>
    <div class="connect-block">
      <h4>ChatGPT</h4>
      <ol class="steps">
        <li>Open <strong>Plugins</strong> › <strong>Add</strong> › <strong>Add custom MCP server</strong></li>
        <li>Name it Parachute and paste the URL above</li>
        <li>Connect and allow access when Parachute asks</li>
      </ol>
    </div>
    <p class="muted" style="margin:.65rem 0 0">To disconnect an AI later, use Connected apps on this page.</p>
    <p class="muted" style="margin:.65rem 0 0"><strong>Other AIs:</strong> that same URL works in any MCP-compatible client — paste it wherever your AI asks for an MCP server.</p>
    <p class="muted" style="margin:.45rem 0 0">Command line: <code>${esc(v.connectCmd)}</code></p>
    <p class="muted" style="margin:.45rem 0 0">Need more detail? See the <a href="https://parachute.computer/guides/connect-your-ai/" target="_blank" rel="noopener">Connect your AI guide</a>.</p>`;
}

/** iOS/Android home-screen shortcut steps for the app in a phone's browser (checklist item ④). */
function addToPhoneContent(v: ConsoleVaultCard): string {
  // The visible label tracks the actual deep-link host (app origin, or the
  // legacy Notes PWA when APP_ORIGIN is unset) — never a hardcoded host that
  // could diverge from where the link goes.
  const appHost = (() => {
    try {
      return new URL(v.notesUrl).host;
    } catch {
      return "your Parachute app";
    }
  })();
  // The Parachute app's web build is a page, not an installed app: it has no
  // offline copy. What a phone keeps is a shortcut to it, said as that.
  return `<p class="muted" style="margin:.15rem 0 .45rem">Parachute works in your phone's browser: open it there and sign in. A shortcut keeps it one tap away.</p>
    <p style="margin:.3rem 0;font-size:var(--fs-small)"><strong>iPhone / iPad:</strong> open <a href="${esc(v.notesUrl)}" target="_blank" rel="noopener">${esc(appHost)}</a> in Safari → tap <strong>Share</strong> → <strong>Add to Home Screen</strong>.</p>
    <p style="margin:.3rem 0;font-size:var(--fs-small)"><strong>Android:</strong> open it in Chrome → menu <strong>⋮</strong> → <strong>Add to Home screen</strong>.</p>`;
}

/** "2026-07-03T04:00:12.345Z" → "2026-07-03 04:00 UTC" (deterministic, tz-free). */
function humanSnapshotDate(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** The highest GFS rank a snapshot carries — the one-word label on its row. */
function topRank(ranks: string[]): string {
  if (ranks.includes("monthly")) return "monthly";
  if (ranks.includes("weekly")) return "weekly";
  return "daily";
}

/**
 * The History disclosure (Wave 4e). Paid: restore points, newest first, each
 * with a "Restore to a new vault" door — plus the standing caveats (restore
 * never touches this vault; files come back unless erased, discarded after
 * transcription, or cleared to stay within the plan's storage, T-700 F2). Free:
 * the plan teaser — the internal DR snapshot is deliberately not mentioned.
 */
function historySection(v: ConsoleVaultCard, csrfToken: string): string {
  if (!v.history) return "";
  if (v.history.kind === "teaser") {
    return `<details data-testid="vault-history">
      <summary>History</summary>
      <p class="muted" style="margin:.2rem 0 0" data-testid="history-teaser">Nightly restore points — 14 daily, 8 weekly, and 12 monthly snapshots of this vault — come with the Parachute plan.</p>
    </details>`;
  }
  const { entries } = v.history;
  const body =
    entries.length === 0
      ? `<p class="muted" style="margin:.2rem 0 0">Nightly snapshots begin within a day — restore points will appear here.</p>`
      : `<p class="muted" style="margin:.2rem 0 .5rem">Restoring never touches this vault — it creates a new one from the snapshot, attachment files included. Files you erased, audio discarded after transcription, and files cleared out to stay within your plan's storage can't come back.</p>
    <ul class="history">
      ${entries
        .map(
          (e) => `<li data-testid="restore-point">
        <span class="when">${esc(humanSnapshotDate(e.takenAt))}</span>
        <span class="muted">${esc(formatUsageBytes(e.bytes))} &middot; ${esc(topRank(e.ranks))}</span>
        <form class="inline" method="post" action="/console/vaults/restore">
          <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
          <input type="hidden" name="vault" value="${esc(v.name)}">
          <input type="hidden" name="key" value="${esc(e.key)}">
          <button class="linkbtn" type="submit">Restore to a new vault</button>
        </form>
      </li>`,
        )
        .join("\n")}
    </ul>`;
  return `<details data-testid="vault-history">
      <summary>History</summary>
      ${body}
    </details>`;
}

const ACCESS_WORDS: Record<ConsoleConnection["access"], string> = {
  read: "can read",
  write: "can read and change",
  admin: "can read, change and manage",
};

/**
 * Connected apps (T-476): every app or AI that reaches this vault, each with a Disconnect button
 * (POST /console/vaults/disconnect). The promise the consent page makes ("disconnect it anytime") is kept here.
 * Since T-751 they are listed together in the portal's "Connected apps & API keys" section, one group per vault.
 */
function connectedSection(v: ConsoleVaultCard, csrfToken: string, anchor: boolean): string {
  if (!v.connections) return "";
  const body =
    v.connections.length === 0
      ? `<p class="muted" style="margin:.2rem 0 0">Nothing is connected to this vault.</p>`
      : `<ul class="conn">
      ${v.connections
        .map(
          (c) => `<li data-testid="connection">
        <strong>${esc(c.name ?? "An unnamed app")}</strong>
        <span class="muted">${ACCESS_WORDS[c.access]}${c.everywhere ? " all your vaults" : ""} &middot; since ${esc(c.connectedAt.slice(0, 10))}</span>
        <form class="inline" method="post" action="/console/vaults/disconnect">
          <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
          <input type="hidden" name="vault" value="${esc(v.name)}">
          <input type="hidden" name="client_id" value="${esc(c.clientId)}">
          <button class="linkbtn" type="submit">${c.everywhere ? "Disconnect from all vaults" : "Disconnect"}</button>
        </form>
      </li>`,
        )
        .join("\n")}
    </ul>`;
  return `<div${anchor ? ' id="connected"' : ""} data-testid="vault-connected" style="${anchor ? "margin-top:.4rem" : "margin-top:.9rem;border-top:1px solid var(--line);padding-top:.9rem"}">
      <p style="margin:0;font-size:var(--fs-small);font-weight:600">Connected to ${esc(v.name)}</p>
      ${body}
    </div>`;
}

/** Active vaults shared with this user (F2, T-592), shown in /console for both collaborators and vault owners. */
function sharedWithYouSection(sharedVaults: ConsoleSharedVault[]): string {
  if (sharedVaults.length === 0) return "";
  const rows = sharedVaults
    .map((s) => {
      const roleLabel = s.role === "write" ? "Read &amp; write" : "Read only";
      const aiLabel = s.needsEmailVerified ? "AI: not yet" : s.aiAccess === "write" ? "AI: read &amp; write" : "AI: read only";
      const from = s.from ? `shared by ${esc(s.from)} &middot; ` : "";
      return `<li data-testid="shared-vault-row">
        <strong>${esc(s.name)}</strong>
        <span class="muted">${from}${roleLabel} &middot; ${aiLabel}</span>
        ${s.needsEmailVerified
          ? `<span class="muted" style="display:block;margin-top:.2rem" data-testid="shared-vault-verify">It opens once your email is confirmed.</span>`
          : `<span style="display:flex;gap:.85rem;flex-wrap:wrap;margin-top:.2rem">
          <a href="${esc(s.openUrl)}" target="_blank" rel="noopener" data-testid="shared-vault-open">Open in Parachute &rarr;</a>
          <a href="${esc(s.manageUrl)}" data-testid="shared-vault-manage">Manage AI access</a>
        </span>`}
      </li>`;
    })
    .join("\n");
  return `<div class="card" id="shared-vaults" data-testid="shared-vaults">
    <h2>Shared with you</h2>
    <ul class="conn">${rows}</ul>
  </div>`;
}

/** The owner's deleted vaults inside their 24-hour window (T-700 F3): one line each, with Undo. Empty → nothing. */
function deletedVaultsSection(deleted: { name: string; undoUntil: string; erasing?: boolean }[], csrfToken: string): string {
  if (deleted.length === 0) return "";
  const rows = deleted
    .map((d) =>
      d.erasing
        ? `<li style="margin:.35rem 0"><strong>${esc(d.name)}</strong> <span class="muted" style="font-size:var(--fs-small)">Being erased.</span></li>`
        : `<li style="display:flex;justify-content:space-between;align-items:center;gap:.75rem;margin:.35rem 0">
        <span><strong>${esc(d.name)}</strong> <span class="muted" style="font-size:var(--fs-small)">Deleted. You can undo until ${esc(humanUtc(d.undoUntil))}.</span></span>
        <form class="inline" method="post" action="/console/vaults/undo-delete">
          <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
          <input type="hidden" name="vault" value="${esc(d.name)}">
          <button class="secondary" type="submit" data-testid="undo-vault-delete">Undo</button>
        </form>
      </li>`,
    )
    .join("");
  return `<div class="card" data-testid="deleted-vaults">
    <h2>Deleted</h2>
    <ul style="list-style:none;padding:0;margin:.35rem 0 0">${rows}</ul>
    <p class="muted" style="margin:.35rem 0 0;font-size:var(--fs-small)">Nothing is erased until then. After that, each vault and everything in it is gone for good.</p>
  </div>`;
}

/**
 * Delete my account (T-476 + T-751 Step 3) — two-way chooser: close now and erase in 24 hours (default, with undo
 * link by email) or erase immediately (no undo, requires typed email, recent sign-in within 10 minutes, and a plain
 * second confirmation page). Closed by default; opened on a refusal, or on arrival at #delete (the app's Settings
 * link; consoleScript reveal).
 */
function deleteSection(csrfToken: string, hasVaults: boolean, hasSubscription: boolean, error?: string): string {
  return `<details id="delete" data-testid="delete-account"${error ? " open" : ""} style="margin-top:1.6rem">
    <summary style="color:var(--danger)">Delete my account</summary>
    <p class="muted" style="margin:.2rem 0 .5rem">Your account closes at once: you are signed out everywhere and every connected app loses access. Choose whether to keep a 24-hour undo window or erase immediately.${hasSubscription ? " Your subscription stops renewing." : ""}</p>
    ${hasVaults ? `<p class="muted" style="margin:0 0 .5rem">Download everything first: each vault above has a <strong>Download everything</strong> button.</p>` : ""}
    <form method="post" action="/console/delete">
      <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
      <fieldset style="border:1px solid var(--line);border-radius:var(--radius-sm);padding:.65rem .8rem;margin:.6rem 0">
        <legend style="font-size:var(--fs-small);font-weight:600;padding:0 .25rem">When to erase</legend>
        <label style="display:flex;gap:.5rem;align-items:flex-start;margin:.2rem 0 .45rem;font-weight:400;cursor:pointer">
          <input type="radio" name="mode" value="delayed" checked style="width:auto;margin-top:.2rem">
          <span><strong>Close now, erase in 24 hours</strong> <span class="muted">&mdash; we email you an undo link in case you change your mind.</span></span>
        </label>
        <label style="display:flex;gap:.5rem;align-items:flex-start;margin:0;font-weight:400;cursor:pointer">
          <input type="radio" name="mode" value="immediate" style="width:auto;margin-top:.2rem">
          <span><strong>Erase immediately</strong> <span class="muted">&mdash; no undo; requires a sign-in from the last 10 minutes and one more confirmation step.</span></span>
        </label>
      </fieldset>
      <label for="delete-confirm">Type your email to confirm</label>
      <input id="delete-confirm" name="confirm" type="text" inputmode="email" autocomplete="off" autocapitalize="none" spellcheck="false" required>
      ${error ? `<div class="err" data-testid="delete-error">${esc(error)}</div>` : ""}
      <button class="secondary" type="submit" style="color:var(--danger)">Delete my account</button>
    </form>
  </details>`;
}

/** `anchors`: the first card carries #download, where the app's Settings link lands (consoleScript reveal). */
function vaultCard(v: ConsoleVaultCard, csrfToken: string, plan: PlanId, anchors: boolean): string {
  // Storage line: the latest rollup row as TWO meters, each against this
  // vault's own plan budget (vaultUsageLine — plans.ts owns the copy and the
  // denominators, so the card can never drift from the plan ladder). No row yet
  // (fresh vault, or the nightly rollup hasn't reached it) → the honest "within
  // a day" line, never a made-up zero.
  const usageLine = v.usage
    ? vaultUsageLine(plan, v.usage.notesBytes, v.usage.attachmentBytes)
    : "Usage appears within a day.";
  // Primary door: the Notes PWA connect deep-link. The Claude walkthrough +
  // MCP coordinates stay one disclosure below — demoted from the headline,
  // not removed.
  return `<div class="vault">
    <h3>${esc(v.name)}</h3>
    <p class="muted" data-testid="vault-usage" style="margin:.1rem 0 0;font-size:var(--fs-small)">${esc(usageLine)}</p>
    <a class="primary" href="${esc(v.notesUrl)}" target="_blank" rel="noopener" style="display:block;text-align:center;text-decoration:none;padding:.62rem 1rem;margin-top:.6rem">Open your notes &rarr;</a>
    <details>
      <summary>Connect your AI</summary>
      ${connectAiContent(v)}
    </details>
    ${historySection(v, csrfToken)}
    <form${anchors ? ' id="download"' : ""} method="post" action="/console/vaults/export" data-testid="vault-export" style="margin-top:1.1rem;border-top:1px solid var(--line);padding-top:.9rem">
      <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
      <input type="hidden" name="vault" value="${esc(v.name)}">
      <button class="linkbtn" type="submit">Download everything (.tar)</button>
      <span class="muted" style="font-size:var(--fs-label)">— portable Markdown, attachment files included</span>
    </form>
    ${vaultDeleteDetails(v.name, csrfToken)}
  </div>`;
}

/**
 * Delete this vault (T-751, console-portal.ts): the same 24-hour window `DELETE /account/vaults/<name>` opens
 * (vault-delete.ts). Folded shut; the retype is the vault's name.
 */
function vaultDeleteDetails(name: string, csrfToken: string): string {
  const id = `vault-delete-${name}`;
  return `<details data-testid="vault-delete">
      <summary style="color:var(--danger)">Delete this vault</summary>
      <p class="muted" style="margin:.2rem 0 .5rem">The vault closes at once: every app and key that reaches it stops. For 24 hours you can undo it on this page, under Deleted, or from the email we send you. After that, the vault and everything in it are erased for good.</p>
      <form method="post" action="/console/vaults/delete">
        <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
        <input type="hidden" name="vault" value="${esc(name)}">
        <label for="${esc(id)}">Type <strong>${esc(name)}</strong> to confirm</label>
        <input id="${esc(id)}" name="confirm" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" required>
        <button class="secondary danger" type="submit">Delete this vault</button>
      </form>
    </details>`;
}

/**
 * Browser-hint pattern for the vault-name input. Chrome compiles `pattern`
 * with the RegExp `v` flag, which REJECTS an unescaped hyphen inside a
 * character class — `[a-z0-9-]` throws at compile time and the attribute is
 * silently ignored (console error). The `\\` here emits a literal `\-` into
 * the HTML. Cosmetic only: vaults.ts server validation is the real gate.
 */
const VAULT_NAME_PATTERN = "[a-z0-9][a-z0-9\\-]{1,62}";

/**
 * The "Import a vault" disclosure — the other half of the export door: upload a
 * Parachute export (.tar) and get a NEW vault with those notes. Multipart form
 * (a file upload), so it needs `enctype="multipart/form-data"`. Rendered
 * alongside the create-vault form (first-run hero + the create card) and, like
 * that form, only when the account is under its vault-count cap — an import
 * creates a vault, so the POST is refused at the cap regardless.
 */
function importDetails(csrfToken: string): string {
  return `<details data-testid="vault-import" style="margin-top:.9rem">
    <summary>Import a vault</summary>
    <p class="muted" style="margin:.35rem 0 .5rem">Upload a Parachute export (.tar) — from self-host, another account, or another provider's export we can read.</p>
    <form method="post" action="/console/vaults/import" enctype="multipart/form-data">
      <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
      <label for="import-name">New vault name</label>
      <input id="import-name" name="vault_name" type="text" placeholder="e.g. imported-notes" pattern="${VAULT_NAME_PATTERN}" required>
      <label for="import-file" style="margin-top:.5rem">Export file (.tar)</label>
      <input id="import-file" name="tarball" type="file" accept=".tar,application/x-tar" required>
      <button class="secondary" type="submit" style="margin-top:.7rem">Import into a new vault</button>
    </form>
  </details>`;
}

// --- the getting-started checklist card -------------------------------------

/** A checklist door that navigates: POST marks it done, then 302s onward. */
function checklistDoor(item: string, label: string, done: boolean, csrfToken: string, extra = ""): string {
  return `<li data-item="${esc(item)}" data-done="${done ? "1" : "0"}">
    <form method="post" action="/console/checklist" target="_blank">
      <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
      <input type="hidden" name="item" value="${esc(item)}">
      <button class="door" type="submit"><span class="mark">&#10003;</span>${esc(label)}${extra}<span class="go">&rarr;</span></button>
    </form>
  </li>`;
}

/** A checklist item that expands in place (marked done on first open, via JS). */
function checklistExpand(item: string, label: string, done: boolean, body: string): string {
  return `<li data-item="${esc(item)}" data-done="${done ? "1" : "0"}">
    <details class="checkx" data-check="${esc(item)}">
      <summary class="door"><span class="mark">&#10003;</span>${esc(label)}<span class="go">+</span></summary>
      <div class="doorbody">${body}</div>
    </details>
  </li>`;
}

/**
 * The getting-started checklist: four Cloud doors, each one an action — never
 * just an instruction. Dismissible ("hide this", persisted), never a modal wall.
 * The 2FA nudge rides the footer so it dismisses with the card; 2FA remains a
 * surfaced option, not a gate. (P2, T-592: self-host-only Notion import omitted.)
 */
function checklistCard(c: ConsoleChecklistProps, csrfToken: string): string {
  const d = (item: string) => c.done.has(item);
  return `<div class="card" data-testid="checklist">
    <h2 style="margin-bottom:.1rem">Getting started</h2>
    <p class="muted" style="margin:0 0 .3rem">Four small steps and this place is yours.</p>
    <ul class="check">
      ${checklistDoor("open-notes", "Open your notes", d("open-notes"), csrfToken)}
      ${checklistDoor("write-note", "Write a note", d("write-note"), csrfToken)}
      ${checklistExpand("connect-ai", "Connect your AI", d("connect-ai"), connectAiContent(c.vault))}
      ${checklistExpand("add-phone", "Open it on your phone", d("add-phone"), addToPhoneContent(c.vault))}
    </ul>
    <div class="check-foot">
      ${c.showTwoFactorNudge ? `<span class="muted">Secure your account: <a href="/console/security">add 2FA &rarr;</a></span>` : ""}
      <form class="inline hide" method="post" action="/console/checklist">
        <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
        <input type="hidden" name="item" value="hidden">
        <button class="linkbtn" type="submit" style="color:var(--muted)">hide this</button>
      </form>
    </div>
  </div>`;
}

// --- first-run (zero vaults) -------------------------------------------------

/**
 * The first-run hero: one warm card — name your vault, then straight into your
 * notes. Creating a vault lands you in the Notes UI (the 2026-07-08 onboarding
 * decision), so the hero is a single field, no questions in the way.
 */
function firstRunHero(csrfToken: string, values: FirstRunValues, error?: string): string {
  return `<p style="margin:.4rem 0 1.1rem">Welcome. Your vault is where your notes — and everything you want your AI to remember — will live, under a name you choose. It's yours: open format, export anytime.</p>
    <div class="card">
      <form method="post" action="/console/vaults">
        <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
        <label for="name" style="font-size:var(--fs-body)">Vault name</label>
        <input class="biginput" id="name" name="name" type="text" placeholder="e.g. field-notes" pattern="${VAULT_NAME_PATTERN}" value="${esc(values.name ?? "")}" required autofocus>
        <p class="muted" style="margin:.35rem 0 0">Lowercase letters, numbers, and hyphens. 2–63 characters.</p>
        ${error ? `<div class="err">${esc(error)}</div>` : ""}
        <button class="primary" type="submit">Create my vault</button>
      </form>
      ${importDetails(csrfToken)}
    </div>`;
}

/**
 * Console page JS — deliberately tiny (this file is otherwise zero-JS):
 * clipboard for the MCP-URL copy buttons, marking an expandable checklist item
 * done on first open, and the vault-creation MOMENT (below). All three degrade
 * quietly without JS — the URL is selectable text, the disclosure still opens
 * (it just isn't recorded), and the create form POSTs to its usual 303.
 *
 * The creation moment (progressive enhancement over the create form): intercept
 * the submit, stage a warm "building → ready" beat, and let the server hand the
 * Notes URL back as JSON (`X-Requested-With: fetch`) — a fetch can't follow that
 * cross-origin 303 past CORS, so we navigate ourselves via window.location. The
 * ceremony is short (≤ ~2s added) and NEVER blocks on a timer when the request
 * errors: a server error drops cleanly back to the form with its message; any
 * unexpected response falls through to the native submit so the server's real
 * response (303 / re-rendered error / login redirect) takes over — never a user
 * stranded in the "building" state.
 */
function consoleScript(csrfToken: string): string {
  // The nonce marker is swapped for the response's real CSP nonce in
  // htmlResponse (oauth-shared.ts). Any future inline <script> MUST carry
  // ${NONCE_ATTR} or the CSP will block it — the csp.test.ts scan pins that.
  return `<script ${NONCE_ATTR}>(function(){
  var CSRF=${JSON.stringify(csrfToken)};
  document.addEventListener("click",function(e){
    var b=e.target&&e.target.closest?e.target.closest("[data-copy]"):null;
    if(!b)return;
    navigator.clipboard.writeText(b.getAttribute("data-copy")).then(function(){
      var t=b.textContent;b.textContent="Copied \\u2713";
      setTimeout(function(){b.textContent=t;},1600);
    });
  });
  var ds=document.querySelectorAll("details[data-check]");
  for(var i=0;i<ds.length;i++)(function(d){
    d.addEventListener("toggle",function(){
      if(!d.open||d.getAttribute("data-sent"))return;
      d.setAttribute("data-sent","1");
      fetch("/console/checklist",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({__csrf:CSRF,item:d.getAttribute("data-check")}).toString()});
    });
  })(ds[i]);
  // The app's Settings links land on their own control (#download, #connected, #delete). A fragment never reaches the
  // server, so it can't render the fold open: open every <details> that holds the target (Delete is folded shut at the
  // foot), then bring it into view. Opening shows the form; deleting still takes the typed email and the button.
  function reveal(){
    var id=location.hash.slice(1);
    if(["download","connected","delete"].indexOf(id)<0)return;
    var t=document.getElementById(id);
    for(var n=t;n;n=n.parentElement)if(n.tagName==="DETAILS")n.open=true;
    if(t)t.scrollIntoView({block:"start"});
  }
  reveal();
  window.addEventListener("hashchange",reveal);
  var forms=document.querySelectorAll('form[action="/console/vaults"]');
  for(var fi=0;fi<forms.length;fi++)wireCreate(forms[fi]);
  function wireCreate(form){
    form.addEventListener("submit",function(e){
      if(!window.fetch||!window.FormData||!form.closest)return;
      // In-flight guard: a create is already running for this form — swallow the
      // repeat so a second submit can't double-POST (the display:none below is
      // the visual block; this is the explicit one). Cleared on the error/
      // fallback paths (restore), never on success (we navigate away).
      if(form.getAttribute("data-inflight"))return e.preventDefault();
      e.preventDefault();
      form.setAttribute("data-inflight","1");
      var nameEl=form.querySelector('input[name="name"]');
      var name=nameEl?String(nameEl.value).trim():"";
      var card=form.closest(".card")||form.parentNode;
      var fd=new FormData(form);
      var stash=[];
      for(var i=0;i<card.children.length;i++){var el=card.children[i];stash.push([el,el.style.display]);el.style.display="none";}
      var danger=document.querySelector('[data-testid="section-danger"]');
      if(danger){stash.push([danger,danger.style.display]);danger.style.display="none";}
      var panel=buildPanel(name);
      card.appendChild(panel);
      var t0=Date.now();
      fetch(form.getAttribute("action"),{method:"POST",body:fd,credentials:"same-origin",headers:{"x-requested-with":"fetch"}}).then(function(res){
        if((res.headers.get("content-type")||"").indexOf("application/json")===-1)throw new Error("non-json");
        return res.json();
      }).then(function(data){
        if(data&&data.redirect){
          var wait=Math.max(0,650-(Date.now()-t0));
          setTimeout(function(){markReady(panel);setTimeout(function(){window.location.assign(data.redirect);},1150);},wait);
          return;
        }
        restore(form,card,panel,stash);
        showError(form,(data&&data.error)||"Something went wrong. Please try again.");
      }).catch(function(){
        restore(form,card,panel,stash);
        form.submit();
      });
    });
  }
  function buildPanel(name){
    var p=document.createElement("div");
    p.className="creating";p.setAttribute("role","status");p.setAttribute("aria-live","polite");
    var orb=document.createElement("div");orb.className="creating-orb";orb.setAttribute("aria-hidden","true");
    var h=document.createElement("p");h.className="creating-title";
    if(name){h.appendChild(document.createTextNode("Preparing "));var s=document.createElement("strong");s.textContent=name;h.appendChild(s);h.appendChild(document.createTextNode("\\u2026"));}
    else{h.textContent="Preparing your vault\\u2026";}
    var sub=document.createElement("p");sub.className="creating-sub muted";sub.textContent="Making a space that's yours.";
    p.appendChild(orb);p.appendChild(h);p.appendChild(sub);
    return p;
  }
  function markReady(panel){
    var h=panel.querySelector(".creating-title"),sub=panel.querySelector(".creating-sub");
    if(h)h.textContent="Your vault is ready";
    if(sub)sub.textContent="Opening your notes\\u2026";
    panel.className="creating ready";
  }
  function restore(form,card,panel,stash){
    if(panel&&panel.parentNode)panel.parentNode.removeChild(panel);
    for(var i=0;i<stash.length;i++)stash[i][0].style.display=stash[i][1];
    form.removeAttribute("data-inflight");
  }
  function showError(form,msg){
    var err=form.querySelector(".err");
    if(!err){err=document.createElement("div");err.className="err";err.setAttribute("role","alert");var btn=form.querySelector('button[type="submit"]')||form.querySelector("button");if(btn)form.insertBefore(err,btn);else form.appendChild(err);}
    err.textContent=msg;
    var nameEl=form.querySelector('input[name="name"]');if(nameEl)nameEl.focus();
  }
})();</script>`;
}

/**
 * The always-visible plan-cards section — the fix for "a trial/expired user on
 * a keyless prod deploy sees NO plans at all" (the old chooser was gated on
 * billingConfigured, so nothing rendered without Stripe). The pricing is now
 * DECOUPLED from Stripe:
 *   - "Choose this plan" (a TRIAL user only) POSTs /console/plan — no card; it
 *     sets the trial's mirrored tier (pending_plan) and re-pushes the caps
 *     immediately. Load-bearing: NO free /console/plan form is rendered for an
 *     expired user (they must pay to reactivate — never a free paid tier).
 *   - "Add a card / subscribe" POSTs the checkout action (hosted Checkout, or
 *     the mock endpoint in non-prod) — ONLY when billing is available; otherwise
 *     a calm no-card / reactivate line stands in (never a broken 500-ing button).
 *   - An EXPIRED user's only affordance is that checkout ("Choose this plan" =
 *     pay to reactivate).
 * Rendered only for checkout-eligible (trial/expired) users; a paid tier /
 * live-sub account uses Manage billing instead and never sees this.
 */
function renderPlanCards(opts: {
  csrfToken: string;
  plan: PlanId;
  billingConfigured: boolean;
  mockBillingEnabled: boolean;
  trial: ConsoleProps["trial"];
}): string {
  const { csrfToken, plan, billingConfigured, mockBillingEnabled, trial } = opts;
  const isTrial = plan === "trial";
  const checkoutAvailable = billingConfigured || mockBillingEnabled;
  const checkoutAction = mockBillingEnabled ? "/billing/mock-checkout" : "/billing/checkout";

  // The billing-interval select (monthly/quarterly/yearly; entry has NO monthly
  // — Stripe's flat fee eats a $1 charge, so it bills quarterly/yearly and the
  // server refuses entry×monthly regardless). The MOCK path ignores it.
  const intervalSelect = (tier: PaidTier): string => {
    const intervals: readonly BillingInterval[] =
      tier === "entry" ? ["quarterly", "yearly"] : ["monthly", "quarterly", "yearly"];
    const options = intervals
      .map((iv, i) => `<option value="${iv}"${i === 0 ? " selected" : ""}>${iv}</option>`)
      .join("");
    return `<select name="interval" aria-label="${esc(PLAN_SPECS[tier].label)} billing interval" style="font-size:.85em;padding:.15rem .2rem">${options}</select>`;
  };

  // The Stripe-gated checkout form for one tier — trial and expired both reuse
  // it with the same "Subscribe" label (same POST /billing checkout endpoint).
  const checkoutForm = (tier: PaidTier, label: string): string =>
    `<form class="inline" method="post" action="${checkoutAction}" data-testid="upgrade-${tier}" style="display:flex;gap:.3rem;align-items:center;margin-top:.5rem">
       <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
       <input type="hidden" name="plan" value="${tier}">
       <button class="linkbtn" type="submit">${esc(label)}</button>${intervalSelect(tier)}
     </form>`;

  const cards = PAID_TIERS.map((tier) => {
    const spec = PLAN_SPECS[tier];
    const isCurrent = isTrial && trial != null && trial.currentTier === tier;
    const badge =
      isCurrent && trial
        ? `<div data-testid="current-tier-${tier}" style="font-size:var(--fs-label);color:var(--sage-dark);font-weight:600;margin-top:.15rem">${trial.isDefault ? "Default while you decide" : "You're trying this"}</div>`
        : "";
    // The FREE "try this free" affordance — TRIAL ONLY. An expired user gets no
    // /console/plan form at all (their affordance is the checkout below). The
    // current tier renders a disabled "You're trying this"; every other tier a
    // live "Try this free" + a tiny "free during your trial" hint.
    const chooseFree = isTrial
      ? `<form class="inline" method="post" action="/console/plan" data-testid="choose-${tier}" style="margin-top:.5rem">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           <input type="hidden" name="plan" value="${tier}">
           ${
             isCurrent
               ? `<button class="linkbtn" type="submit" disabled style="opacity:.7;cursor:default">You're trying this</button>`
               : `<button class="linkbtn" type="submit">Try this free</button>
              <span class="muted" style="display:block;font-size:var(--fs-label);margin-top:.1rem">free during your trial</span>`
           }
         </form>`
      : "";
    // The Stripe affordance (only when billing is available): "Subscribe" in BOTH
    // the trial (convert / start paying now) and expired (pay to reactivate)
    // cases. Absent → the section-level calm line stands in.
    const paidAffordance = checkoutAvailable ? checkoutForm(tier, "Subscribe") : "";
    return `<div class="card" data-testid="plan-card-${tier}" style="flex:1 1 12rem;min-width:11rem;margin:0;padding:1rem">
         <div style="display:flex;justify-content:space-between;align-items:baseline;gap:.5rem">
           <strong>${esc(spec.label)}</strong><span class="muted">${esc(TIER_PRICE_LABEL[tier])}</span>
         </div>
         ${badge}
         <p class="muted" style="margin:.35rem 0 0">${esc(tierCapSummary(tier))}</p>
         <p class="interval-pricing" data-testid="interval-pricing-${tier}">${esc(tierIntervalPricing(tier))}</p>
         ${chooseFree}${paidAffordance}
       </div>`;
  }).join("");

  // The calm stand-in when billing isn't wired — never a broken checkout button.
  const noCardLine = checkoutAvailable
    ? ""
    : isTrial
      ? `<p class="muted" data-testid="no-card-line" style="margin:.6rem 0 0">You're on your free trial — ${TRIAL_LENGTH_COPY} free, no card needed. We'll ask before it ends.</p>`
      : `<p class="muted" data-testid="reactivate-line" style="margin:.6rem 0 0">Add a payment method to reactivate a plan — your notes stay readable and exportable anytime.</p>`;
  const mockNote = mockBillingEnabled
    ? ` <span class="muted" data-testid="mock-billing-note">test mode &mdash; no real charge</span>`
    : "";
  // `upgrade-billing` marks that the Stripe affordance is present (the smokes +
  // billing tests key off it); absent → the no-card/reactivate line stands in.
  const billingWrap = checkoutAvailable ? ` data-testid="upgrade-billing"` : "";
  return `<section id="plans" data-testid="plans"${billingWrap} style="margin:0 0 1.1rem">
       <h2 style="margin:0 0 .4rem;font-size:var(--fs-body)">Plans${mockNote}</h2>
       <p class="muted" data-testid="plans-storage-note" style="margin:0 0 .6rem;font-size:var(--fs-label)">Storage is per vault: each vault gets the plan's full notes and attachments space.</p>
       <div style="display:flex;flex-wrap:wrap;gap:.7rem">${cards}</div>
       ${noCardLine}
     </section>`;
}

/**
 * The portal's section nav (#97, T-751): anchor links to the page's sections, and Security, its own page. With exactly
 * one vault an "Open notes" link (#99) keeps the everyday destination one tap away. A wrapping row of pills on a phone
 * (sticky under the top bar); on a wide screen, a column beside the sections (`.portal-nav`).
 */
function sectionNav(vaults: ConsoleVaultCard[], hasPlans: boolean): string {
  const links: string[] = [`<a href="#overview">Overview</a>`, `<a href="#vaults">Vaults</a>`];
  if (vaults.length === 1) {
    links.push(
      `<a href="${esc(vaults[0]!.notesUrl)}" target="_blank" rel="noopener" data-testid="nav-open-notes">Open notes &nearr;</a>`,
    );
  }
  if (hasPlans) links.push(`<a href="#plans">Plan</a>`);
  links.push(`<a href="#apps">Apps &amp; keys</a>`);
  links.push(`<a href="/console/security">Security</a>`);
  links.push(`<a href="#sessions">Sign out everywhere</a>`);
  links.push(`<a href="#danger">Danger zone</a>`);
  return `<nav class="secnav portal-nav" data-testid="section-nav" aria-label="Account sections">${links.join("")}</nav>`;
}

/**
 * The overview (T-751): who is signed in, the plan, the name they go by (the same name PUT /account/display-name
 * sets, shown beside their writes in a vault they share), and the way into the app.
 */
function overviewSection(o: {
  email: string;
  displayName: string | null;
  csrfToken: string;
  planHtml: string;
  promoHtml: string;
  appOrigin?: string;
  isOperator?: boolean;
}): string {
  return `<section id="overview" class="card overview" data-testid="section-overview">
       <div class="h2row" style="margin:0">
         <h1 style="margin:0">Your account</h1>
         <span style="display:flex;gap:1rem;align-items:baseline">${o.isOperator ? `<a href="/admin" data-testid="admin-link">Admin</a>` : ""}<a href="/console/security">Security</a></span>
       </div>
       ${signedInAsLine(o.email, o.csrfToken, undefined, "0")}
       <p class="muted" data-testid="plan-line" style="margin:0;font-size:var(--fs-small)">${o.planHtml}</p>
       ${o.promoHtml}
       <form method="post" action="/console/display-name" data-testid="display-name-form">
         <input type="hidden" name="__csrf" value="${esc(o.csrfToken)}">
         <label for="display-name" style="margin-top:0">Your name</label>
         <div class="inline-field">
           <input id="display-name" name="display_name" type="text" autocomplete="name" value="${esc(o.displayName ?? "")}" placeholder="How people see you in a shared vault">
           <button class="secondary" type="submit">Save</button>
         </div>
         <p class="muted" style="margin:.35rem 0 0">Shown beside what you write in a vault you share. Leave it empty to clear it.</p>
       </form>
       ${o.appOrigin ? `<a class="primary open-app" href="${esc(o.appOrigin)}/" data-testid="open-parachute">Open Parachute &rarr;</a>` : ""}
     </section>`;
}

/** One API key's line: its name, what it opens, its state, and End while it still works ("revoke" in the API). */
function appKeyLine(k: ConsoleAppKey, csrfToken: string): string {
  const writes = k.reach.filter((r) => r.can === "write").map((r) => esc(r.vault));
  const reads = k.reach.filter((r) => r.can === "read").map((r) => esc(r.vault));
  const reach = [writes.length ? `reads and writes ${writes.join(", ")}` : "", reads.length ? `reads ${reads.join(", ")}` : ""]
    .filter(Boolean)
    .join("; ");
  const used = k.lastUsedAt ? `last used ${esc(k.lastUsedAt.slice(0, 10))}` : "not used yet";
  const state = k.status === "active" ? `<span class="keystate on">working</span>` : `<span class="keystate">${k.status === "revoked" ? "ended" : "expired"}</span>`;
  const revoke =
    k.status === "active"
      ? `<form class="inline" method="post" action="/console/keys/revoke">
          <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
          <input type="hidden" name="name" value="${esc(k.name)}">
          <button class="linkbtn danger" type="submit">End key</button>
        </form>`
      : "";
  return `<li data-testid="app-key">
        <strong>${esc(k.name)}</strong> ${state}
        <span class="muted">${reach} &middot; made ${esc(k.createdAt.slice(0, 10))} &middot; ${used}</span>
        ${revoke}
      </li>`;
}

/**
 * Connected apps & API keys (T-751). Connected apps: every app or AI the person allowed, one group per vault, each
 * with Disconnect. API keys: the account's named keys (POST /account/keys's), each with End, and a form that makes
 * a one-vault key. A key just made is shown once, here, with Copy; the page that holds it is never cached.
 */
function appsSection(o: {
  vaults: ConsoleVaultCard[];
  appKeys: ConsoleAppKey[];
  mintedKey: { name: string; vault: string; token: string } | null;
  keyAlert?: string;
  csrfToken: string;
}): string {
  const groups = o.vaults.map((v, i) => connectedSection(v, o.csrfToken, i === 0)).join("\n");
  // Where the key works: the vault's REST address, sent as a Bearer header.
  const apiUrl = o.mintedKey ? (o.vaults.find((v) => v.name === o.mintedKey!.vault)?.apiUrl ?? null) : null;
  const minted = o.mintedKey
    ? `<div class="notice" data-testid="minted-key" role="status">
         <p style="margin:0 0 .4rem"><strong>Your key “${esc(o.mintedKey.name)}” for ${esc(o.mintedKey.vault)} is ready.</strong> Copy it now: it is shown only this once.</p>
         <div class="copyrow"><pre>${esc(o.mintedKey.token)}</pre><button type="button" class="copybtn" data-copy="${esc(o.mintedKey.token)}">Copy</button></div>
         ${apiUrl ? `<p style="margin:.6rem 0 .3rem" data-testid="minted-key-use">Send it as <code>Authorization: Bearer &lt;key&gt;</code> to the vault's API:</p>
         <div class="copyrow"><pre>${esc(apiUrl)}</pre><button type="button" class="copybtn" data-copy="${esc(apiUrl)}">Copy</button></div>` : ""}
       </div>`
    : "";
  const list =
    o.appKeys.length === 0
      ? `<p class="muted" style="margin:.2rem 0 0" data-testid="no-app-keys">No API keys yet.</p>`
      : `<ul class="keys">${o.appKeys.map((k) => appKeyLine(k, o.csrfToken)).join("\n")}</ul>`;
  const vaultOptions = o.vaults.map((v) => `<option value="${esc(v.name)}">${esc(v.name)}</option>`).join("");
  return `<section id="apps" data-testid="section-apps">
       <div class="section-head"><h2>Connected apps &amp; API keys</h2></div>
       <div class="card" data-testid="connected-apps">
         <h3 style="margin:0;font:600 var(--fs-body)/1.3 var(--font-sans)">Connected apps</h3>
         <p class="muted" style="margin:.2rem 0 0">Apps and AIs you allowed into a vault. Disconnect one and it can no longer reach that vault.</p>
         ${groups}
       </div>
       <div class="card" id="keys" data-testid="api-keys">
         <h3 style="margin:0;font:600 var(--fs-body)/1.3 var(--font-sans)">API keys</h3>
         <p class="muted" style="margin:.2rem 0 .3rem">A key lets a script or a tool of your own read, or read and write, one vault. It is never an admin key. End it and it stops at once.</p>
         ${o.keyAlert ? `<div class="warn" role="alert" data-testid="key-alert">${esc(o.keyAlert)}</div>` : ""}
         ${minted}
         ${list}
         <details data-testid="mint-key">
           <summary>Make a key</summary>
           <form method="post" action="/console/keys#keys">
             <input type="hidden" name="__csrf" value="${esc(o.csrfToken)}">
             <label for="key-name">Name</label>
             <input id="key-name" name="name" type="text" maxlength="80" placeholder="e.g. notes-sync" autocapitalize="none" autocorrect="off" spellcheck="false" required>
             <p class="muted" style="margin:.35rem 0 0">Letters, digits, dots, dashes and underscores. A name is used once, for good.</p>
             <label for="key-vault">Vault</label>
             <select id="key-vault" name="vault" class="field" required>${vaultOptions}</select>
             <label for="key-can">It can</label>
             <select id="key-can" name="can" class="field"><option value="read" selected>Read</option><option value="write">Read and write</option></select>
             <button class="secondary" type="submit">Make key</button>
           </form>
         </details>
       </div>
     </section>`;
}

/** Sign out everywhere (T-751, console-portal.ts): every session of the account ends, in every browser. */
function sessionsSection(csrfToken: string): string {
  return `<section id="sessions" class="card" data-testid="section-sessions">
       <h2>Sign out everywhere</h2>
       <p class="muted" style="margin:0">Ends every sign-in to your account: every browser at once, and Parachute on every device within half an hour, this one too. Notifications stop on every device at once. Connected apps, API keys and a sign-in key linked under Security keep their own access until you disconnect, end or remove them.</p>
       <form method="post" action="/console/sign-out-everywhere">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         <button class="secondary" type="submit">Sign out everywhere</button>
       </form>
     </section>`;
}

/** The danger zone (T-751): Delete my account, as before (deleteSection), under a heading that says what it is. */
function dangerZone(csrfToken: string, hasVaults: boolean, hasSubscription: boolean, error?: string): string {
  return `<section id="danger" class="danger-zone" data-testid="section-danger">
       <h2>Danger zone</h2>
       <p class="muted" style="margin:.2rem 0 0">Deleting your account closes it at once and erases it after 24 hours. Deleting one vault is on that vault, above.</p>
       ${deleteSection(csrfToken, hasVaults, hasSubscription, error)}
     </section>`;
}

/** After Sign out everywhere: what happened, and the way back in. */
export function renderSignedOutEverywhere(o: { signInUrl: string }): string {
  return page(
    "Signed out everywhere — Parachute",
    `<h1>You're signed out everywhere</h1>
     <div class="card" data-testid="signed-out-everywhere">
       <p style="margin:0">Every sign-in to your account has ended: every browser now, and Parachute on every device within half an hour. Notifications have stopped on every device; one you sign in on again gets them again.</p>
       <p class="muted" style="margin:.5rem 0 0">Connected apps and API keys keep their own access until you disconnect them or end them on your account page.</p>
       <a class="primary" href="${esc(o.signInUrl)}">Sign in again</a>
     </div>`,
  );
}

/**
 * The console: first-run hero when no vault exists yet; otherwise the
 * getting-started checklist (until dismissed) + vault cards + create form.
 */
export function renderConsole(props: ConsoleProps): string {
  const {
    email,
    vaults,
    csrfToken,
    error,
    notice,
    checklist,
    showChecklistRestore,
    firstRun,
    plan,
    planUntil,
    totalUsedBytes,
    atVaultCap,
    isOperator,
    appOrigin,
    deleteError,
    billingConfigured,
    mockBillingEnabled,
    hasBillingAccount,
    canCheckout,
    trial,
    subscriberPortal,
  } = props;
  // console.ts passes billingModeOf(deps), which already folds a personal door's open beta to "off".
  const mode: BillingMode = props.billingMode ?? "open_beta";
  const openBeta = mode === "open_beta";
  const billingOff = mode === "off";
  // Plan display. The across-vaults usage total (latest rollup rows) rides the
  // plan line. The plan-line TEXT depends on state: a trial user gets the
  // "you're trying <Tier> — N days left" banner (trial.tierLabel from
  // entitlementPlanFor); expired reads its floor copy; a paid tier reads its
  // spec + any scheduled-cancel date + the Manage-billing door.
  //
  // The pricing itself now lives in an ALWAYS-VISIBLE plan-cards SECTION below
  // (renderPlanCards) — decoupled from Stripe: picking a tier during a trial
  // needs no card (POST /console/plan sets pending_plan; caps re-push). Only the
  // "Add a card / subscribe" affordance is Stripe-gated. The old
  // billingConfigured-gated compact chooser (which rendered NOTHING on a
  // keyless prod deploy — the bug this PR fixes) is gone.
  const usageHtml =
    totalUsedBytes != null
      ? ` <span data-testid="usage-total">&middot; Using ${esc(formatUsageBytes(totalUsedBytes))}</span>`
      : "";
  const manageBillingHtml =
    isPaidTier(plan) && hasBillingAccount && (openBeta ? subscriberPortal === true : !billingOff && billingConfigured)
      ? ` <form class="inline" method="post" action="/billing/portal" data-testid="manage-billing">
           <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
           <span style="opacity:.75">&middot;</span> <button class="linkbtn" type="submit">Manage billing</button>
         </form>`
      : "";
  // A scheduled downgrade's date (a promo comp expiry, or a real subscription's
  // scheduled cancel) rides the plan line for NON-trial users — quiet, honest,
  // never a silent cliff. A trial's clock is shown by its banner (days left)
  // instead, so it isn't double-rendered here.
  const planUntilHtml =
    planUntil && plan !== "trial"
      ? ` <span data-testid="plan-until">&middot; until ${esc(planUntil.slice(0, 10))}</span>`
      : "";
  // The plan-line lead text: the trial banner (with a "Change plan" jump to the
  // cards) when trialing, else the plan's spec line.
  const limitHolder = { plan, pendingPlan: props.pendingPlan ?? null, vaultLimitOverride: props.vaultLimitOverride ?? null };
  const planLead =
    !openBeta && !billingOff && plan === "trial" && trial
      ? `<span data-testid="trial-banner">${esc(trialBannerLine(trial.tierLabel, trial.isDefault, trial.daysLeft))}</span> <a href="#plans" data-testid="change-plan">Change plan</a>`
      : // the account's own limit (the create gates' number), so a pre-beta Entry plan reads the beta's 5, not 1 (T-629)
        esc(planLine(plan, mode, vaultLimitFor(limitHolder, mode, props.door), liftedByBeta(limitHolder, mode, props.door)));
  const planHtml = `${planLead}${planUntilHtml}${usageHtml}${manageBillingHtml}`;
  // The always-visible plan cards — for checkout-eligible (trial/expired) users
  // only; a paid tier / live-sub account uses Manage billing and never sees it.
  // OPEN BETA: no plan grid, no picker, no Subscribe — the one money story.
  const plansSectionHtml = openBeta
    ? `<section id="plans" data-testid="open-beta" style="margin:0 0 1.1rem">
       <h2 style="margin:0 0 .4rem;font-size:var(--fs-body)">Plan</h2>
       <p class="muted" data-testid="open-beta-story" style="margin:0">${esc(OPEN_BETA_LONG)}</p>
     </section>`
    : !billingOff && canCheckout === true
      ? renderPlanCards({
          csrfToken,
          plan,
          billingConfigured: billingConfigured === true,
          mockBillingEnabled: mockBillingEnabled === true,
          trial,
        })
      : "";
  // "Have a code?" — promo redemption (promo.ts), checkout-eligible accounts
  // only (a paid tier has nothing to redeem onto; the POST refuses regardless).
  // A quiet disclosure under the plan line: present for launch codes, invisible
  // noise otherwise. Inline styles undo the details/input defaults.
  const promoHtml =
    canCheckout && !openBeta && !billingOff
      ? `<details data-testid="promo-code" style="margin:-.9rem 0 1.2rem;border-top:0;padding-top:0;font-size:var(--fs-small)">
       <summary class="muted" style="font-weight:500">Have a code?</summary>
       <form method="post" action="/console/promo" style="display:flex;gap:.5rem;align-items:center;margin-top:.45rem;max-width:22rem">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         <input name="code" type="text" placeholder="Your code" required aria-label="Promo code" autocomplete="off" spellcheck="false" style="text-transform:uppercase;font-size:var(--fs-small);padding:.45rem .6rem">
         <button class="secondary" type="submit" style="width:auto;margin-top:0;font-size:var(--fs-small);padding:.45rem .9rem;white-space:nowrap">Redeem</button>
       </form>
     </details>`
      : "";
  // The Admin link renders ONLY for operators — everyone else never learns the
  // route exists (it answers 404 to them anyway; admin.ts).
  // The app's top bar: "‹ Parachute" back to the app's Settings › Account, where people come from (#482), and the
  // page's name. Not on the first-vault page: a newcomer hasn't been in the app yet, and the one step they need is here.
  const sharedVaults = props.sharedVaults ?? [];
  const bar = accountBar({
    title: "Account",
    back: appOrigin && (vaults.length > 0 || sharedVaults.length > 0) ? { href: `${appOrigin}/settings#account`, label: "Parachute", testid: "back-to-app" } : null,
  });
  const header = (title: string) => `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:1rem">
       <h1 style="margin:0">${esc(title)}</h1>
       <span style="display:flex;gap:1rem;align-items:baseline">${isOperator ? `<a href="/admin" data-testid="admin-link">Admin</a>` : ""}<a href="/console/security">Security</a></span>
     </div>
     ${signedInAsLine(email, csrfToken)}
     <p class="muted" data-testid="plan-line" style="margin:0 0 1.2rem;font-size:var(--fs-small)">${planHtml}</p>
     ${promoHtml}`;

  if (vaults.length === 0) {
    // The hero stays the primary top action for newcomers with no vaults at all;
    // when an invited collaborator has active shared vault(s) (F2, T-592), surface
    // "Shared with you" first so they are never trapped on an empty "Name your vault" screen.
    return page(
      "Your account — Parachute",
      `${header(sharedVaults.length > 0 ? "Your account" : "Name your vault")}
       ${notice ? `<div class="notice">${esc(notice)}</div>` : ""}
       ${props.alert ?? props.keyAlert ? `<div class="warn" role="alert" data-testid="portal-alert">${esc((props.alert ?? props.keyAlert)!)}</div>` : ""}
       ${sharedWithYouSection(sharedVaults)}
       ${firstRunHero(csrfToken, firstRun ?? {}, error)}
       ${deletedVaultsSection(props.deletedVaults ?? [], csrfToken)}
       ${plansSectionHtml}
       ${sessionsSection(csrfToken)}
       ${dangerZone(csrfToken, false, props.hasSubscription === true, deleteError)}
       ${consoleScript(csrfToken)}`,
      bar,
    );
  }

  const list = vaults.map((v, i) => vaultCard(v, csrfToken, plan, i === 0)).join("\n");
  // At the account's vault limit the create form yields to the friendly note (the
  // POST handler enforces regardless — this keeps the door honest). An error
  // still renders inside whichever card is shown.
  const createCard = atVaultCap
    ? `<div class="card" data-testid="vault-cap">
       <h2>Create a vault</h2>
       <p class="muted" style="margin:.35rem 0 0">${esc(vaultCapMessage(plan, mode, props.pendingPlan ?? null, props.vaultLimitOverride ?? null, props.door))}</p>
       ${error ? `<div class="err">${esc(error)}</div>` : ""}
     </div>`
    : `<div class="card">
       <h2>Create a vault</h2>
       <form method="post" action="/console/vaults">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         <label for="name">Vault name</label>
         <input id="name" name="name" type="text" placeholder="e.g. field-notes" pattern="${VAULT_NAME_PATTERN}" required>
         <p class="muted" style="margin:.35rem 0 0">Lowercase letters, numbers, and hyphens. 2–63 characters.</p>
         ${error ? `<div class="err">${esc(error)}</div>` : ""}
         <button class="primary" type="submit">Create vault</button>
       </form>
       ${importDetails(csrfToken)}
     </div>`;
  // The dismissed checklist's way back: a quiet footer link, never a banner —
  // guidance stays reachable without ever re-imposing itself.
  const restoreFoot = showChecklistRestore
    ? `<div class="foot"><form class="inline" method="post" action="/console/checklist/restore">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         <button class="linkbtn" type="submit" style="color:var(--muted)" data-testid="show-setup-guide">Show setup guide</button>
       </form></div>`
    : "";
  // The account portal (T-751): the overview first (who, the plan, the name they go by, the way into the app), then
  // getting-started and the vaults with the create/at-cap door, then the plan cards (product above the upsell, FIX 4),
  // connected apps & API keys, sign out everywhere, and the danger zone last. The section nav (#97) rides under the
  // top bar on a phone and beside the sections on a wide screen.
  const count = props.vaultLimit !== undefined && Number.isFinite(props.vaultLimit)
    ? `${vaults.length} of ${props.vaultLimit} ${props.vaultLimit === 1 ? "vault" : "vaults"}`
    : `${vaults.length} ${vaults.length === 1 ? "vault" : "vaults"}`;
  return page(
    "Your account \u2014 Parachute",
    `<div class="portal">
     ${sectionNav(vaults, plansSectionHtml !== "")}
     <div class="portal-main">
     ${overviewSection({ email, displayName: props.displayName ?? null, csrfToken, planHtml, promoHtml, appOrigin, isOperator })}
     ${notice ? `<div class="notice" role="status">${esc(notice)}</div>` : ""}
     ${props.alert ? `<div class="warn" role="alert" data-testid="portal-alert">${esc(props.alert)}</div>` : ""}
     ${checklist ? checklistCard(checklist, csrfToken) : ""}
     <section id="vaults" data-testid="section-vaults">
       <div class="section-head"><h2>Vaults</h2><span class="muted" data-testid="vault-count">${esc(count)}</span></div>
       ${list}
       ${sharedWithYouSection(sharedVaults)}
       ${createCard}
       ${deletedVaultsSection(props.deletedVaults ?? [], csrfToken)}
     </section>
     ${plansSectionHtml}
     ${appsSection({ vaults, appKeys: props.appKeys ?? [], mintedKey: props.mintedKey ?? null, keyAlert: props.keyAlert, csrfToken })}
     ${sessionsSection(csrfToken)}
     ${restoreFoot}
     ${dangerZone(csrfToken, true, props.hasSubscription === true, deleteError)}
     </div>
     </div>
     ${consoleScript(csrfToken)}`,
    bar,
    { bodyClass: "portal-page" },
  );
}
