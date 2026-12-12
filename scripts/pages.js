import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The landing page, the privacy policy and the terms as HTML with their text
// in it, written into the website's export, so that a search engine or a
// browser without JavaScript can read them. Each is the export's own
// index.html with the page's text inside the app's root element: the app
// starts over it as on any other page. The text comes from the same files in
// client/src/content that the app's screens show (src/components/document.tsx
// and landing.tsx), and the server serves these pages at /, /privacy and
// /terms (PAGES in server/app.js).

// The landing page's text is hidden from someone signed in on this device,
// whom the app shows their week's plan instead once it starts. The key is
// TOKEN_KEY in client/src/lib/api.ts.
const SIGNED_IN = `// Someone signed in on this device is shown their plan once the app starts.
if (localStorage.getItem("plannedplates.session")) document.documentElement.classList.add("signed-in");
`;

// The app's colors (client/src/constants/theme.ts) and its column. The app
// resets the body's margin once it runs; these pages are read before that.
const STYLE = `
body{margin:0}
.page{flex:1;overflow-y:auto;background:#faf6ef;color:#1e2a23;font:17px/24px "Spline Sans",Inter,ui-sans-serif,system-ui,sans-serif}
.page main,.page footer{max-width:560px;margin:0 auto;padding:16px;box-sizing:border-box}
.page h1,.page h2{font-family:Georgia,"Times New Roman",serif;font-weight:600}
.page h1{font-size:40px;line-height:46px;margin:48px 0 8px}
.page h2{font-size:22px;line-height:28px;margin:24px 0 8px}
.page h3{font-size:17px;margin:16px 0 4px}
.page p,.page ul{margin:0 0 12px}
.page a{color:#2f6b4f}
.page .muted{color:#6b7469}
.page .card{background:#fff;border:1px solid #e7dfd2;border-radius:16px;padding:16px;margin:16px 0}
.page .card h2{margin-top:0}
.page .pictures{display:flex;flex-wrap:wrap;justify-content:center;gap:12px}
.page .pictures img{width:240px;height:auto;border:1px solid #e7dfd2;border-radius:16px}
.page .actions{display:flex;flex-direction:column;gap:8px;margin:16px 0}
.page .button{display:block;min-height:48px;line-height:48px;border-radius:12px;text-align:center;font-weight:600;text-decoration:none;background:#e3efe7}
.page .button.primary{background:#2f6b4f;color:#fff}
.page footer{text-align:center;color:#6b7469;font-size:15px}
@media (prefers-color-scheme:dark){
.page{background:#141815;color:#f1eee6}
.page a{color:#7fc8a0}
.page .muted,.page footer{color:#9aa39a}
.page .card{background:#1e2420;border-color:#2e3630}
.page .pictures img{border-color:#2e3630}
.page .button{background:#22342b}
.page .button.primary{background:#7fc8a0;color:#10231a}
}
.signed-in .page{display:none}
`.trim();

const escape = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The pages, by their path in the export.
export function renderPages({ shell, site, landing, privacy, terms }) {
  // "{contact}" and the like stand for the values in site.json, as in the app.
  const fill = (text) => text.replace(/\{(\w+)\}/g, (whole, key) => site[key] ?? whole);
  const rich = (value) =>
    (typeof value === "string" ? [value] : value)
      .map((part) => (typeof part === "string" ? escape(fill(part)) : `<a href="${escape(fill(part.href))}">${escape(fill(part.text))}</a>`))
      .join("");
  const blocks = (list) =>
    list
      .map((block) =>
        "h" in block
          ? `<h2>${escape(block.h)}</h2>`
          : "p" in block
            ? `<p>${rich(block.p)}</p>`
            : `<ul>${block.list.map((item) => `<li>${rich(item)}</li>`).join("")}</ul>`,
      )
      .join("\n");
  const footer = `<footer><a href="/">PlannedPlates</a> · <a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of use</a> · <a href="${escape(site.repository)}">Source code</a></footer>`;
  const wayIn = `<p class="actions"><a class="button primary" href="/sign-in?create=1">Sign up</a><a class="button" href="/sign-in">Sign in</a></p>`;

  const page = ({ path, title, description, head = "", body }) => {
    for (const part of ["<title>", "</head>", '<div id="root"></div>']) {
      if (!shell.includes(part)) throw new Error(`The export's index.html has no ${part}, so the pages cannot be written into it.`);
    }
    const meta = [
      `<meta name="description" content="${escape(description)}" />`,
      `<link rel="canonical" href="${escape(site.url + path)}" />`,
      `<style>${STYLE}</style>`,
      head,
    ].join("\n");
    // Replaced by functions, so that a "$" in the text is not read as a pattern.
    // The app page's note that it needs JavaScript is left out: these pages do not.
    return shell
      .replace(/<noscript>[\s\S]*?<\/noscript>/, "")
      .replace(/<title>[^<]*<\/title>/, () => `<title>${escape(title)}</title>`)
      .replace("</head>", () => `${meta}\n</head>`)
      .replace('<div id="root"></div>', () => `<div id="root"><div class="page">${body}${footer}</div></div>`);
  };

  // Titled as pageTitle in document.tsx titles them once the app runs.
  const document = (path, doc) =>
    page({
      path,
      title: `${doc.title} · PlannedPlates`,
      description: doc.description,
      body: `<main><h1>${escape(doc.title)}</h1><p class="muted">Last updated: ${escape(fill(doc.updated))}</p>\n${blocks(doc.blocks)}</main>`,
    });

  const features = landing.features
    .map(
      (feature) =>
        `<section class="card"><h2>${escape(feature.heading)}</h2>${feature.text.map((text) => `<p>${escape(text)}</p>`).join("")}` +
        `<div class="pictures">${feature.images
          .map((image) => `<img src="${escape(image.src)}" alt="${escape(image.alt)}" width="390" height="844" loading="lazy" />`)
          .join("")}</div></section>`,
    )
    .join("\n");
  const questions = landing.faq.map(({ q, a }) => `<h3>${escape(q)}</h3><p class="muted">${rich(a)}</p>`).join("\n");

  return {
    "pages/home.html": page({
      path: "/",
      title: landing.title,
      description: landing.description,
      head: '<script src="/signed-in.js"></script>',
      body: `<main><h1>PlannedPlates</h1><p class="muted">${escape(landing.tagline)}</p>${wayIn}\n${features}\n<section><h2>Questions</h2>\n${questions}</section>${wayIn}</main>`,
    }),
    "pages/privacy.html": document("/privacy", privacy),
    "pages/terms.html": document("/terms", terms),
    "signed-in.js": SIGNED_IN,
  };
}

// Writes the pages into the export in `distDir`, from the content in `contentDir`.
export function prerender({ contentDir, distDir }) {
  const read = (name) => JSON.parse(readFileSync(join(contentDir, `${name}.json`), "utf8"));
  const pages = renderPages({
    shell: readFileSync(join(distDir, "index.html"), "utf8"),
    site: read("site"),
    landing: read("landing"),
    privacy: read("privacy"),
    terms: read("terms"),
  });
  for (const [path, text] of Object.entries(pages)) {
    mkdirSync(dirname(join(distDir, path)), { recursive: true });
    writeFileSync(join(distDir, path), text);
  }
  return Object.keys(pages);
}
