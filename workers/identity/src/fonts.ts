/**
 * The Parachute app's three faces, served by this worker for its own pages (sign-in, consent, the account page), so
 * those pages look like the app they belong to (T-476, call 4: "one skin"). The same files as the app
 * (parachute `src/theme/fonts/`): Fraunces for a page's name, Literata for reading, Instrument Sans for the rest, each
 * Latin-1 with common punctuation. SIL Open Font License 1.1; the licences sit beside the files (src/fonts/*-OFL.txt).
 *
 * They are served from `/console/fonts/<file>` (a `/console` path, so already worker-first, route-manifest.ts) and
 * fetched same-origin, which the pages' policy allows with `font-src 'self'` (oauth-shared.ts contentSecurityPolicy).
 * The files are bundled as Data modules (wrangler.toml `[[rules]]`), so nothing else has to be deployed beside them.
 */
import fraunces from "./fonts/fraunces.woff2";
import instrumentSans from "./fonts/instrument-sans.woff2";
import literata from "./fonts/literata-opsz.woff2";

/** The path the faces are served under. */
export const FONTS_PATH = "/console/fonts";

const FILES: Record<string, ArrayBuffer> = {
  "fraunces.woff2": fraunces,
  "instrument-sans.woff2": instrumentSans,
  "literata-opsz.woff2": literata,
};

/** GET /console/fonts/:file — one of the three faces, or 404. Public: the sign-in page needs them before anyone is signed in. */
export function serveFont(file: string): Response {
  const body = Object.hasOwn(FILES, file) ? FILES[file] : undefined;
  if (!body) return new Response("Not found", { status: 404 });
  return new Response(body, {
    headers: {
      "content-type": "font/woff2",
      // the files change only with a new name
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  });
}

/** The letters the files hold (the app's fonts.ts LATIN): any other letter is drawn by the next font in the stack. */
const LATIN =
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
const face = (family: string, file: string, weight: string) =>
  `@font-face{font-family:"${family}";src:url(${FONTS_PATH}/${file}) format("woff2");font-weight:${weight};font-style:normal;font-display:swap;unicode-range:${LATIN}}`;

/**
 * The faces as CSS, plus a local font sized to each for the moment before it arrives (the app's numbers), so nothing
 * moves when it does.
 */
export const FONTS_CSS =
  face("Fraunces", "fraunces.woff2", "100 900") +
  face("Literata", "literata-opsz.woff2", "200 900") +
  face("Instrument Sans", "instrument-sans.woff2", "400 700") +
  `@font-face{font-family:"Literata fallback";src:local("Georgia"),local("Noto Serif"),local("Liberation Serif"),local("DejaVu Serif");size-adjust:103%;ascent-override:92%;descent-override:25%;unicode-range:${LATIN}}` +
  `@font-face{font-family:"Fraunces fallback";src:local("Georgia"),local("Noto Serif"),local("Liberation Serif"),local("DejaVu Serif");size-adjust:104%;ascent-override:94%;descent-override:25%;unicode-range:${LATIN}}` +
  `@font-face{font-family:"Instrument Sans fallback";src:local("Arial"),local("Helvetica"),local("Liberation Sans");size-adjust:97%;ascent-override:96%;descent-override:25%;unicode-range:${LATIN}}`;
