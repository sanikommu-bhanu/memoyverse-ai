/**
 * Portfolio HTML rendering.
 *
 * Produces one self-contained, deployable HTML file: no build step, no external
 * scripts, no CDN. The previous version pulled Tailwind from a CDN at runtime,
 * which made the page depend on a third party being reachable, blocked first
 * paint on a ~400 KB download, and printed a console warning that the CDN build
 * is not for production. Hand-written CSS in a single <style> block renders
 * immediately and works offline, which is what "deployable" has to mean for a
 * file the user downloads and hosts themselves.
 *
 * The visual language — dark ground, glass cards, the sky-to-violet accent —
 * is kept from the existing design so the generated portfolio still looks like
 * part of the product.
 */
import type { PortfolioContent, PortfolioItem } from "./content";

// ─── Escaping ────────────────────────────────────────────────────────────────

/**
 * Escapes text for HTML. Everything in the portfolio originates in user
 * documents, and a resume containing `<script>` must render as characters on
 * the page rather than execute in whoever opens the file.
 */
export function esc(value: string | undefined): string {
  if (!value) return "";
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Escapes a URL for an href, rejecting schemes that can execute script. */
function escUrl(value: string | undefined): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (!/^(https?:|mailto:|tel:|#|\/)/i.test(trimmed)) {
    // A scheme-less value is treated as an https host rather than trusted.
    if (/^[\w.-]+\.[a-z]{2,}/i.test(trimmed)) return esc(`https://${trimmed}`);
    return "";
  }
  return esc(trimmed);
}

/**
 * Restores normal casing to a name that was extracted in capitals.
 *
 * Resume headers are set in caps far more often than not — "PRIYA NARAYANAN"
 * is what the document says and what the extractor faithfully stores. Printing
 * that verbatim gave a portfolio whose hero read "Hi, I'm PRIYA NARAYANAN",
 * which is shouting, and a browser tab titled the same.
 *
 * Only fully-uppercase input is touched. A name the person wrote themselves in
 * mixed case is already how they spell it, and "McDonald" or "van Rijn" must
 * survive untouched — so anything containing a lowercase letter is returned
 * exactly as given. Particles are lowercased and the letter after an internal
 * apostrophe or hyphen is capitalised, which is what turns "MARIA DE LA CRUZ"
 * and "SEAN O'BRIEN-SMITH" into the forms their owners use.
 */
export function humanizeName(raw: string): string {
  const name = raw.trim();
  if (!name || /[a-z]/.test(name)) return name;

  const particles = new Set(["de", "del", "da", "di", "van", "von", "der", "den", "la", "le", "bin", "al"]);

  return name
    .toLowerCase()
    .split(/\s+/)
    .map((word, index) => {
      if (index > 0 && particles.has(word)) return word;
      return word.replace(/(^|['’-])([a-z])/g, (_m, sep, ch) => sep + ch.toUpperCase());
    })
    .join(" ");
}

function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w[0])
      .slice(0, 2)
      .join("")
      .toUpperCase() || "MV"
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const STYLES = `
*,*::before,*::after{box-sizing:border-box}

/* ── Tokens ──────────────────────────────────────────────────────────────
   Dark is the designed default and the light palette is a full override
   rather than a few inverted values, because a portfolio is opened on
   whatever the reader's laptop is set to and a half-converted theme reads
   as broken. Both are declared here so no colour is ever defined only
   inside a media query. */
:root{
  color-scheme:dark;
  --bg:#070b16; --bg-2:#0b1120;
  --surface:rgba(255,255,255,.035); --surface-2:rgba(255,255,255,.06);
  --border:rgba(255,255,255,.09); --border-strong:rgba(255,255,255,.18);
  --fg:#f8fafc; --muted:#94a3b8; --dim:#64748b;
  --sky:#38bdf8; --violet:#a78bfa; --emerald:#34d399;
  --glow:rgba(56,189,248,.18);
  --shadow:0 24px 60px -20px rgba(0,0,0,.7);
  --radius:18px; --maxw:1120px;
  --step--1:clamp(.79rem,.77rem + .1vw,.85rem);
  --step-0:clamp(1rem,.96rem + .18vw,1.08rem);
  --step-1:clamp(1.2rem,1.1rem + .5vw,1.5rem);
  --step-2:clamp(1.5rem,1.3rem + 1vw,2.1rem);
  --step-3:clamp(2.1rem,1.6rem + 2.4vw,3.6rem);
}
@media (prefers-color-scheme:light){
  :root{
    color-scheme:light;
    --bg:#fbfcfe; --bg-2:#f1f5f9;
    --surface:rgba(15,23,42,.025); --surface-2:rgba(15,23,42,.05);
    --border:rgba(15,23,42,.1); --border-strong:rgba(15,23,42,.22);
    --fg:#0f172a; --muted:#475569; --dim:#64748b;
    --sky:#0284c7; --violet:#7c3aed; --emerald:#059669;
    --glow:rgba(2,132,199,.12);
    --shadow:0 24px 60px -28px rgba(15,23,42,.25);
  }
}

html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{
  margin:0;background:var(--bg);color:var(--fg);
  font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  font-size:var(--step-0);line-height:1.65;overflow-x:hidden;
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
}
img{max-width:100%;height:auto;display:block}
a{color:var(--sky);text-decoration:none}
a:hover{text-decoration:underline}
a:focus-visible,button:focus-visible{outline:2px solid var(--sky);outline-offset:3px;border-radius:6px}
h1,h2,h3,h4{line-height:1.15;margin:0;letter-spacing:-.025em;font-weight:750}
p{margin:0}
ul{margin:0;padding:0;list-style:none}
.wrap{max-width:var(--maxw);margin:0 auto;padding:0 24px}
.skip{position:absolute;left:-9999px}
.skip:focus{left:16px;top:16px;z-index:100;background:var(--fg);color:var(--bg);padding:10px 16px;border-radius:8px}

/* ── Ambient background ─────────────────────────────────────────────────
   Fixed and behind everything, so scrolling moves the content across a
   still field rather than dragging the gradient with it. */
.orb{position:fixed;inset:0;pointer-events:none;z-index:-1;overflow:hidden;
  background:radial-gradient(120% 80% at 50% -10%,var(--bg-2),var(--bg) 60%)}
.orb span{position:absolute;border-radius:50%;filter:blur(130px);opacity:.55}
.orb .a{top:-200px;left:-180px;width:560px;height:560px;background:var(--glow)}
.orb .b{bottom:-220px;right:-180px;width:500px;height:500px;background:rgba(167,139,250,.15)}
.orb .c{top:38%;left:52%;width:420px;height:420px;background:rgba(52,211,153,.09)}

/* ── Header ─────────────────────────────────────────────────────────────── */
header{position:sticky;top:0;z-index:50;backdrop-filter:blur(14px) saturate(1.6);
  background:color-mix(in srgb,var(--bg) 78%,transparent);border-bottom:1px solid var(--border)}
header .wrap{display:flex;align-items:center;justify-content:space-between;height:64px;gap:16px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;color:var(--fg);letter-spacing:-.01em}
.brand:hover{text-decoration:none}
.brand .mark{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;
  background:linear-gradient(135deg,var(--sky),var(--violet));color:#04121f;font-size:12px;font-weight:800;
  box-shadow:0 6px 18px -6px var(--glow)}
nav{display:flex;gap:22px;font-size:var(--step--1)}
nav a{color:var(--muted);position:relative;padding:4px 0}
nav a::after{content:"";position:absolute;left:0;right:0;bottom:0;height:1.5px;
  background:linear-gradient(90deg,var(--sky),var(--violet));transform:scaleX(0);
  transform-origin:left;transition:transform .25s ease}
nav a:hover{color:var(--fg);text-decoration:none}
nav a:hover::after{transform:scaleX(1)}
@media (max-width:820px){nav{display:none}}

/* ── Hero ───────────────────────────────────────────────────────────────── */
.hero{padding:104px 0 76px;text-align:center;position:relative}
.hero .avatar{width:112px;height:112px;border-radius:26px;margin:0 auto 30px;
  display:grid;place-items:center;font-size:40px;font-weight:800;color:#04121f;
  background:linear-gradient(135deg,var(--sky),var(--violet));
  box-shadow:0 28px 60px -18px var(--glow),0 0 0 1px var(--border-strong)}
.hero .avatar img{width:100%;height:100%;border-radius:26px;object-fit:cover}
.hero h1{font-size:var(--step-3);font-weight:800;margin-bottom:18px;letter-spacing:-.04em}
.grad{background:linear-gradient(100deg,var(--sky),var(--violet) 55%,var(--emerald));
  -webkit-background-clip:text;background-clip:text;color:transparent}
.hero .headline{font-size:var(--step-1);color:var(--fg);opacity:.85;max-width:680px;margin:0 auto;font-weight:500;letter-spacing:-.015em}
.hero .tagline{margin-top:16px;color:var(--muted);max-width:640px;margin-inline:auto}
.meta{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin-top:30px}
.pill{display:inline-flex;align-items:center;gap:7px;padding:8px 16px;border-radius:999px;
  background:var(--surface);border:1px solid var(--border);font-size:var(--step--1);color:var(--muted);
  transition:border-color .2s,transform .2s,background .2s}
.pill a{color:var(--muted)}
.pill:hover{border-color:var(--border-strong);transform:translateY(-1px);background:var(--surface-2)}

/* ── Sections ───────────────────────────────────────────────────────────── */
section{padding:72px 0;scroll-margin-top:80px}
.eyebrow{display:inline-flex;align-items:center;gap:8px;font-size:11px;font-weight:700;
  letter-spacing:.16em;text-transform:uppercase;color:var(--sky);margin-bottom:10px}
.eyebrow::before{content:"";width:22px;height:1.5px;background:linear-gradient(90deg,var(--sky),transparent)}
section h2{font-size:var(--step-2);margin-bottom:34px}

.about p{color:var(--muted);max-width:74ch;font-size:var(--step-1);line-height:1.6;font-weight:400}

.tags{display:flex;flex-wrap:wrap;gap:9px}
.tag{padding:8px 15px;border-radius:10px;background:var(--surface);
  border:1px solid var(--border);font-size:var(--step--1);color:var(--fg);
  transition:border-color .2s,background .2s}
.tag:hover{border-color:var(--border-strong);background:var(--surface-2)}
.subhead{font-size:11px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;
  color:var(--dim);margin:30px 0 12px}

/* ── Cards ──────────────────────────────────────────────────────────────── */
/* align-items:start so each card is as tall as its own content. Grid stretches
   row items to match by default, which is right when the contents are similar
   and wrong here: a project documented with a full problem/solution narrative
   sits beside one mentioned in a single resume line, and stretching gave the
   second one six hundred pixels of empty card. */
.grid{display:grid;gap:20px;align-items:start;
  grid-template-columns:repeat(auto-fill,minmax(min(100%,330px),1fr))}
.card{position:relative;background:var(--surface);border:1px solid var(--border);
  border-radius:var(--radius);padding:26px;display:flex;flex-direction:column;gap:13px;
  transition:border-color .22s,transform .22s,box-shadow .22s,background .22s}
/* A gradient hairline that only appears on hover — the accent reads as a
   response to the reader rather than as permanent decoration. */
.card::before{content:"";position:absolute;inset:-1px;border-radius:inherit;padding:1px;
  background:linear-gradient(135deg,var(--sky),var(--violet));opacity:0;transition:opacity .22s;
  -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);
  -webkit-mask-composite:xor;mask-composite:exclude;pointer-events:none}
.card:hover{transform:translateY(-3px);box-shadow:var(--shadow);background:var(--surface-2)}
.card:hover::before{opacity:.55}
.card h3{font-size:var(--step-1);font-weight:700}
.card .org{color:var(--sky);font-size:var(--step--1);font-weight:600}
.card .when{font-size:12px;color:var(--dim);font-variant-numeric:tabular-nums;letter-spacing:.02em}
.card p{color:var(--muted);font-size:.96rem}
.card ul{display:flex;flex-direction:column;gap:8px}
.card li{color:var(--muted);font-size:.94rem;padding-left:18px;position:relative}
.card li::before{content:"";position:absolute;left:0;top:.6em;width:6px;height:6px;
  border-radius:2px;background:linear-gradient(135deg,var(--sky),var(--violet))}
.card .stack{display:flex;flex-wrap:wrap;gap:6px;margin-top:auto;padding-top:8px}
.card .stack span{font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;font-weight:700;
  padding:5px 10px;border-radius:6px;background:var(--surface-2);color:var(--muted)}
.narrative{display:flex;flex-direction:column;gap:9px}
.narrative div{font-size:.94rem;color:var(--muted)}
.narrative b{color:var(--fg);font-weight:650}
.sourced{font-size:11px;color:var(--dim);margin-top:4px}

.rows{display:flex;flex-direction:column;gap:16px}
.row{position:relative;background:var(--surface);border:1px solid var(--border);
  border-radius:var(--radius);padding:24px 26px;transition:border-color .22s,background .22s}
.row:hover{border-color:var(--border-strong);background:var(--surface-2)}
.row header{position:static;background:none;border:none;backdrop-filter:none;
  display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;height:auto;margin-bottom:12px}
.row h3{font-size:var(--step-1);font-weight:700}

/* ── Timeline ───────────────────────────────────────────────────────────── */
.timeline{position:relative;padding-left:30px}
.timeline::before{content:"";position:absolute;left:6px;top:8px;bottom:8px;width:2px;
  background:linear-gradient(180deg,var(--sky),var(--violet),transparent);opacity:.4}
.timeline li{position:relative;padding-bottom:26px}
.timeline li::before{content:"";position:absolute;left:-30px;top:7px;width:12px;height:12px;
  border-radius:50%;background:var(--sky);box-shadow:0 0 0 4px var(--glow)}
.timeline .when{font-size:11.5px;color:var(--dim);text-transform:uppercase;letter-spacing:.1em}
.timeline .what{font-weight:650;margin-top:3px;font-size:var(--step-0)}
.timeline .where{color:var(--muted);font-size:.92rem}

/* ── Contact & footer ───────────────────────────────────────────────────── */
.contact{text-align:center}
.contact .actions{display:flex;flex-wrap:wrap;gap:12px;justify-content:center;margin-top:24px}
.btn{padding:13px 26px;border-radius:12px;font-weight:650;font-size:.95rem;
  border:1px solid var(--border);background:var(--surface);color:var(--fg);
  transition:border-color .2s,transform .2s,background .2s}
.btn:hover{text-decoration:none;border-color:var(--border-strong);transform:translateY(-1px);background:var(--surface-2)}
.btn.primary{background:linear-gradient(135deg,var(--sky),var(--violet));color:#04121f;border-color:transparent}
.btn.primary:hover{box-shadow:0 14px 32px -12px var(--glow)}

footer{border-top:1px solid var(--border);padding:34px 0;text-align:center;color:var(--dim);font-size:var(--step--1)}

/* ── Scroll reveal ──────────────────────────────────────────────────────
   Transform only. Never opacity.

   The first version of this faded sections in from zero opacity over
   "entry 0% cover 22%", behind an @supports guard. The guard was useless,
   because the browsers that hid the page are precisely the ones that DO
   support view timelines: a section taller than the viewport reaches
   "cover 22%" before "entry 0%", the range collapses, and the animation
   pins at its first keyframe — opacity zero. Every section below the hero
   rendered blank, and the page looked like a loading failure.

   So the rule now is that the animation's start state must be a state the
   page is willing to be stuck in forever. A fourteen-pixel offset is; an
   invisible document is not. That constraint costs almost nothing here —
   the movement is what registers as motion, and the fade was never the
   part anyone noticed. */
@supports (animation-timeline:view()){
  @media (prefers-reduced-motion:no-preference){
    @keyframes rise{from{transform:translateY(14px)}to{transform:none}}
    main > section{animation:rise linear both;animation-timeline:view();animation-range:entry 0% entry 100%}
  }
}

@media (prefers-reduced-motion:reduce){
  html{scroll-behavior:auto}
  *{transition:none!important;animation:none!important}
}

/* ── Print ──────────────────────────────────────────────────────────────
   A portfolio does get printed, and a dark page wastes a cartridge. */
@media print{
  :root{--fg:#000;--muted:#333;--dim:#555;--border:#ccc;--surface:transparent;--surface-2:transparent}
  body{background:#fff;color:#000}
  header,.orb,.contact .actions,nav{display:none}
  section{padding:18px 0;break-inside:avoid}
  .card,.row{border-color:#ccc;background:#fff;break-inside:avoid;box-shadow:none}
  .card::before{display:none}
  a{color:#000}
  .grad{-webkit-text-fill-color:#000;color:#000}
}
`.trim();

// ─── Fragments ───────────────────────────────────────────────────────────────

function techStack(item: PortfolioItem): string {
  if (!item.technologies.length) return "";
  return `<div class="stack">${item.technologies
    .map((t) => `<span>${esc(t)}</span>`)
    .join("")}</div>`;
}

/**
 * Renders a project's narrative. Each part is only emitted when the source
 * document actually supplied it, so a project the user documented thoroughly
 * reads as problem → solution → contribution → outcome, while one mentioned in
 * a single resume line simply shows that line.
 */
function narrative(item: PortfolioItem): string {
  const parts: string[] = [];
  const add = (label: string, value?: string) => {
    if (value) parts.push(`<div><b>${label}:</b> ${esc(value)}</div>`);
  };
  add("Problem", item.problem);
  add("Solution", item.solution);
  add("Contribution", item.contribution);
  add("Outcome", item.outcome);
  if (!parts.length) return "";
  return `<div class="narrative">${parts.join("")}</div>`;
}

function highlights(item: PortfolioItem): string {
  if (!item.highlights.length) return "";
  return `<ul>${item.highlights.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>`;
}

function projectCard(item: PortfolioItem): string {
  return `<article class="card">
  <h3>${esc(item.title)}</h3>
  ${item.subtitle ? `<div class="org">${esc(item.subtitle)}</div>` : ""}
  ${item.dateLabel ? `<div class="when">${esc(item.dateLabel)}</div>` : ""}
  ${item.description ? `<p>${esc(item.description)}</p>` : ""}
  ${narrative(item)}
  ${highlights(item)}
  ${techStack(item)}
  ${item.url ? `<div><a href="${escUrl(item.url)}" rel="noopener noreferrer" target="_blank">View project</a></div>` : ""}
</article>`;
}

function experienceRow(item: PortfolioItem): string {
  return `<article class="row">
  <header>
    <div>
      <h3>${esc(item.title)}</h3>
      ${item.subtitle ? `<div class="org">${esc(item.subtitle)}</div>` : ""}
    </div>
    ${item.dateLabel ? `<div class="when">${esc(item.dateLabel)}</div>` : ""}
  </header>
  ${item.description ? `<p>${esc(item.description)}</p>` : ""}
  ${highlights(item)}
  ${techStack(item)}
</article>`;
}

function simpleCard(item: PortfolioItem): string {
  return `<article class="card">
  <h3>${esc(item.title)}</h3>
  ${item.subtitle ? `<div class="org">${esc(item.subtitle)}</div>` : ""}
  ${item.dateLabel ? `<div class="when">${esc(item.dateLabel)}</div>` : ""}
  ${item.description ? `<p>${esc(item.description)}</p>` : ""}
  ${item.url ? `<div><a href="${escUrl(item.url)}" rel="noopener noreferrer" target="_blank">Verify credential</a></div>` : ""}
</article>`;
}

/** Emits a section only when it has content — never an empty heading. */
function section(
  id: string,
  eyebrow: string,
  heading: string,
  body: string,
  extraClass = "",
): string {
  if (!body.trim()) return "";
  return `<section id="${id}"${extraClass ? ` class="${extraClass}"` : ""}>
  <div class="wrap">
    <div class="eyebrow">${esc(eyebrow)}</div>
    <h2>${esc(heading)}</h2>
    ${body}
  </div>
</section>`;
}

// ─── Document ────────────────────────────────────────────────────────────────

/**
 * Renders the complete portfolio page.
 *
 * The `<head>` carries real metadata — description, Open Graph, JSON-LD Person
 * — built from the user's verified knowledge, so the page is meaningful when
 * shared or indexed rather than being a title and a blank preview.
 */
export function renderPortfolioHTML(content: PortfolioContent): string {
  // Cased once, here, so the hero, the header, the tab title, the Open Graph
  // card and the JSON-LD all agree on how this person's name is spelled.
  const name = humanizeName(content.name || "") || "Portfolio";
  const description =
    content.tagline ||
    content.headline ||
    (content.technicalSkills.length
      ? `${name} — ${content.technicalSkills.slice(0, 6).join(", ")}`
      : `Professional portfolio for ${name}`);

  const navItems: { id: string; label: string }[] = [];
  if (content.about) navItems.push({ id: "about", label: "About" });
  if (content.technicalSkills.length || content.softSkills.length)
    navItems.push({ id: "skills", label: "Skills" });
  if (content.projects.length) navItems.push({ id: "projects", label: "Projects" });
  if (content.experience.length || content.internships.length)
    navItems.push({ id: "experience", label: "Experience" });
  if (content.certifications.length) navItems.push({ id: "certifications", label: "Certifications" });

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Person",
    name,
    ...(content.headline ? { jobTitle: content.headline } : {}),
    ...(content.email ? { email: content.email } : {}),
    ...(content.location ? { address: content.location } : {}),
    ...(content.links.length ? { sameAs: content.links.map((l) => l.url) } : {}),
    ...(content.technicalSkills.length ? { knowsAbout: content.technicalSkills.slice(0, 20) } : {}),
  };

  const skillsBody = [
    content.technicalSkills.length
      ? `<div class="subhead">Technical</div><div class="tags">${content.technicalSkills
          .map((s) => `<span class="tag">${esc(s)}</span>`)
          .join("")}</div>`
      : "",
    content.technologies.length
      ? `<div class="subhead">Tools &amp; Platforms</div><div class="tags">${content.technologies
          .map((s) => `<span class="tag">${esc(s)}</span>`)
          .join("")}</div>`
      : "",
    content.softSkills.length
      ? `<div class="subhead">Professional</div><div class="tags">${content.softSkills
          .map((s) => `<span class="tag">${esc(s)}</span>`)
          .join("")}</div>`
      : "",
  ].join("");

  const contactBody = (() => {
    const actions: string[] = [];
    if (content.email)
      actions.push(`<a class="btn primary" href="mailto:${esc(content.email)}">Email ${esc(name.split(" ")[0])}</a>`);
    for (const l of content.links) {
      actions.push(
        `<a class="btn" href="${escUrl(l.url)}" rel="noopener noreferrer" target="_blank">${esc(l.label)}</a>`,
      );
    }
    if (!actions.length) return "";
    return `<div class="contact"><p style="color:var(--muted)">Open to opportunities and collaboration.</p>
    <div class="actions">${actions.join("")}</div></div>`;
  })();

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(name)}${content.headline ? ` — ${esc(content.headline)}` : " — Portfolio"}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="index,follow">
<meta property="og:type" content="profile">
<meta property="og:title" content="${esc(name)}">
<meta property="og:description" content="${esc(description)}">
<meta name="twitter:card" content="summary">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="#070b16" media="(prefers-color-scheme:dark)">
<meta name="theme-color" content="#fbfcfe" media="(prefers-color-scheme:light)">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='8' fill='%2338bdf8'/></svg>">
<style>${STYLES}</style>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="orb" aria-hidden="true"><span class="a"></span><span class="b"></span><span class="c"></span></div>

<header>
  <div class="wrap">
    <a class="brand" href="#main"><span class="mark" aria-hidden="true">${esc(initials(name))}</span>${esc(name.split(" ")[0] || "Portfolio")}</a>
    ${navItems.length ? `<nav aria-label="Sections">${navItems.map((n) => `<a href="#${n.id}">${esc(n.label)}</a>`).join("")}</nav>` : ""}
    ${content.email ? `<a class="btn" href="mailto:${esc(content.email)}">Contact</a>` : ""}
  </div>
</header>

<main id="main">
  <div class="hero wrap">
    <div class="avatar" aria-hidden="true">${esc(initials(name))}</div>
    <h1>${esc(name.split(" ")[0] ? `Hi, I'm ` : "")}<span class="grad">${esc(name || "this portfolio")}</span></h1>
    ${content.headline ? `<p class="headline">${esc(content.headline)}</p>` : ""}
    ${content.tagline ? `<p class="tagline">${esc(content.tagline)}</p>` : ""}
    <div class="meta">
      ${content.location ? `<span class="pill">${esc(content.location)}</span>` : ""}
      ${content.links
        .map((l) => `<span class="pill"><a href="${escUrl(l.url)}" rel="noopener noreferrer" target="_blank">${esc(l.label)}</a></span>`)
        .join("")}
    </div>
  </div>

  ${content.about ? section("about", "About", "Background", `<div class="about"><p>${esc(content.about)}</p></div>`) : ""}

  ${section("skills", "Expertise", "Skills & Technologies", skillsBody)}

  ${section("projects", "Work", "Projects", content.projects.length ? `<div class="grid">${content.projects.map(projectCard).join("")}</div>` : "")}

  ${section(
    "experience",
    "Career",
    "Experience",
    [
      content.experience.length ? `<div class="rows">${content.experience.map(experienceRow).join("")}</div>` : "",
      content.internships.length
        ? `<div class="subhead">Internships</div><div class="rows">${content.internships.map(experienceRow).join("")}</div>`
        : "",
    ].join(""),
  )}

  ${section("education", "Academics", "Education", content.education.length ? `<div class="grid">${content.education.map(simpleCard).join("")}</div>` : "")}

  ${section("certifications", "Credentials", "Certifications", content.certifications.length ? `<div class="grid">${content.certifications.map(simpleCard).join("")}</div>` : "")}

  ${section("achievements", "Recognition", "Achievements", content.achievements.length ? `<div class="grid">${content.achievements.map(simpleCard).join("")}</div>` : "")}

  ${section(
    "timeline",
    "Journey",
    "Timeline",
    content.timeline.length
      ? `<ul class="timeline">${content.timeline
          .map(
            (t) => `<li>
      <div class="when">${esc(t.dateLabel)}</div>
      <div class="what">${esc(t.title)}</div>
      ${t.subtitle ? `<div class="where">${esc(t.subtitle)}</div>` : ""}
    </li>`,
          )
          .join("")}</ul>`
      : "",
  )}

  ${section("contact", "Get in touch", "Contact", contactBody)}
</main>

<footer>
  <div class="wrap">
    <p>&copy; ${new Date().getFullYear()} ${esc(name)}. Generated by MemoryVerse AI from ${content.sourceDocumentCount} verified source document${content.sourceDocumentCount === 1 ? "" : "s"}.</p>
  </div>
</footer>
</body>
</html>`;
}

/**
 * The page shown when a user opens their portfolio before uploading anything.
 *
 * Rendering an empty shell full of placeholder sections would misrepresent the
 * user; this states plainly that there is nothing to show yet and why.
 */
export function renderEmptyPortfolio(name: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Portfolio not ready</title>
<meta name="robots" content="noindex">
<style>${STYLES}
.empty{min-height:100vh;display:grid;place-items:center;text-align:center;padding:32px}
.empty p{color:var(--muted);max-width:440px;margin:14px auto 0}
</style>
</head>
<body>
<div class="orb" aria-hidden="true"><span class="a"></span><span class="b"></span><span class="c"></span></div>
<main class="empty">
  <div>
    <h1 style="font-size:1.7rem">Nothing to show yet</h1>
    <p>${esc(name ? `${name}'s portfolio` : "This portfolio")} has no verified information behind it. Upload a resume, certificate or project report — or connect GitHub — and MemoryVerse will build this page from what it extracts.</p>
  </div>
</main>
</body>
</html>`;
}
