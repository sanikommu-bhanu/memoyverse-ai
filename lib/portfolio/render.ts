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
:root{
  --bg:#070d1a; --surface:rgba(255,255,255,.03); --border:rgba(255,255,255,.09);
  --fg:#f1f5f9; --muted:#94a3b8; --dim:#64748b;
  --sky:#38bdf8; --violet:#a78bfa; --emerald:#34d399;
  --radius:16px; --maxw:1080px;
}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{
  margin:0;background:var(--bg);color:var(--fg);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  font-size:16px;line-height:1.65;overflow-x:hidden;
  -webkit-font-smoothing:antialiased;
}
img{max-width:100%;height:auto;display:block}
a{color:var(--sky);text-decoration:none}
a:hover{text-decoration:underline}
a:focus-visible,button:focus-visible{outline:2px solid var(--sky);outline-offset:3px;border-radius:4px}
h1,h2,h3,h4{line-height:1.2;margin:0;letter-spacing:-.02em}
p{margin:0}
ul{margin:0;padding:0;list-style:none}
.wrap{max-width:var(--maxw);margin:0 auto;padding:0 24px}
.skip{position:absolute;left:-9999px}
.skip:focus{left:16px;top:16px;z-index:100;background:var(--fg);color:var(--bg);padding:10px 16px;border-radius:8px}

.orb{position:fixed;inset:0;pointer-events:none;z-index:-1;overflow:hidden}
.orb span{position:absolute;border-radius:50%;filter:blur(120px);opacity:.5}
.orb .a{top:-180px;left:-160px;width:520px;height:520px;background:rgba(56,189,248,.18)}
.orb .b{bottom:-200px;right:-160px;width:460px;height:460px;background:rgba(167,139,250,.16)}

header{position:sticky;top:0;z-index:50;backdrop-filter:blur(12px);
  background:rgba(7,13,26,.72);border-bottom:1px solid var(--border)}
header .wrap{display:flex;align-items:center;justify-content:space-between;height:60px;gap:16px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;color:var(--fg)}
.brand .mark{width:32px;height:32px;border-radius:9px;display:grid;place-items:center;
  background:linear-gradient(135deg,var(--sky),var(--violet));color:#04121f;font-size:12px;font-weight:800}
nav{display:flex;gap:20px;font-size:14px}
nav a{color:var(--muted)}
nav a:hover{color:var(--fg);text-decoration:none}
@media (max-width:760px){nav{display:none}}

.hero{padding:88px 0 64px;text-align:center}
.hero .avatar{width:104px;height:104px;border-radius:22px;margin:0 auto 28px;
  display:grid;place-items:center;font-size:38px;font-weight:800;color:#04121f;
  background:linear-gradient(135deg,var(--sky),var(--violet));
  box-shadow:0 20px 50px rgba(56,189,248,.22)}
.hero .avatar img{width:100%;height:100%;border-radius:22px;object-fit:cover}
.hero h1{font-size:clamp(2.1rem,6vw,3.4rem);font-weight:800;margin-bottom:14px}
.grad{background:linear-gradient(90deg,var(--sky),var(--violet));
  -webkit-background-clip:text;background-clip:text;color:transparent}
.hero .headline{font-size:clamp(1.05rem,2.6vw,1.3rem);color:var(--muted);max-width:640px;margin:0 auto}
.hero .tagline{margin-top:14px;font-size:1rem;color:var(--dim);max-width:620px;margin-inline:auto}
.meta{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin-top:26px}
.pill{display:inline-flex;align-items:center;gap:7px;padding:7px 15px;border-radius:999px;
  background:var(--surface);border:1px solid var(--border);font-size:13px;color:var(--muted)}
.pill a{color:var(--muted)}
.pill:hover{border-color:rgba(255,255,255,.22)}

section{padding:56px 0;scroll-margin-top:72px}
.eyebrow{font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--sky);margin-bottom:8px}
section h2{font-size:clamp(1.4rem,3.4vw,1.95rem);font-weight:750;margin-bottom:28px}

.about p{color:var(--muted);max-width:760px;font-size:1.05rem}

.tags{display:flex;flex-wrap:wrap;gap:9px}
.tag{padding:8px 15px;border-radius:999px;background:var(--surface);
  border:1px solid var(--border);font-size:14px;color:var(--fg)}
.subhead{font-size:13px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;
  color:var(--dim);margin:26px 0 12px}

.grid{display:grid;gap:18px;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr))}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:24px;display:flex;flex-direction:column;gap:12px;transition:border-color .18s,transform .18s}
.card:hover{border-color:rgba(255,255,255,.2);transform:translateY(-2px)}
.card h3{font-size:1.15rem;font-weight:700}
.card .org{color:var(--sky);font-size:.92rem;font-weight:600}
.card .when{font-size:.8rem;color:var(--dim);font-variant-numeric:tabular-nums}
.card p{color:var(--muted);font-size:.95rem}
.card ul{display:flex;flex-direction:column;gap:7px}
.card li{color:var(--muted);font-size:.93rem;padding-left:16px;position:relative}
.card li::before{content:"";position:absolute;left:0;top:.62em;width:5px;height:5px;
  border-radius:50%;background:var(--sky)}
.card .stack{display:flex;flex-wrap:wrap;gap:6px;margin-top:auto;padding-top:6px}
.card .stack span{font-size:11px;letter-spacing:.04em;text-transform:uppercase;font-weight:600;
  padding:4px 9px;border-radius:6px;background:rgba(255,255,255,.05);color:var(--muted)}
.narrative{display:flex;flex-direction:column;gap:8px}
.narrative div{font-size:.93rem;color:var(--muted)}
.narrative b{color:var(--fg);font-weight:650}
.sourced{font-size:11px;color:var(--dim);margin-top:4px}

.rows{display:flex;flex-direction:column;gap:14px}
.row{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:22px 24px}
.row header{position:static;background:none;border:none;backdrop-filter:none;
  display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;height:auto;margin-bottom:10px}
.row h3{font-size:1.08rem;font-weight:700}

.timeline{position:relative;padding-left:26px}
.timeline::before{content:"";position:absolute;left:6px;top:6px;bottom:6px;width:2px;
  background:linear-gradient(180deg,var(--sky),var(--violet));opacity:.35}
.timeline li{position:relative;padding-bottom:22px}
.timeline li::before{content:"";position:absolute;left:-26px;top:7px;width:11px;height:11px;
  border-radius:50%;background:var(--sky);box-shadow:0 0 0 4px rgba(56,189,248,.15)}
.timeline .when{font-size:.78rem;color:var(--dim);text-transform:uppercase;letter-spacing:.08em}
.timeline .what{font-weight:650;margin-top:2px}
.timeline .where{color:var(--muted);font-size:.9rem}

.contact{text-align:center}
.contact .actions{display:flex;flex-wrap:wrap;gap:12px;justify-content:center;margin-top:22px}
.btn{padding:12px 24px;border-radius:12px;font-weight:650;font-size:.95rem;
  border:1px solid var(--border);background:var(--surface);color:var(--fg)}
.btn:hover{text-decoration:none;border-color:rgba(255,255,255,.24)}
.btn.primary{background:linear-gradient(135deg,var(--sky),var(--violet));color:#04121f;border-color:transparent}

footer{border-top:1px solid var(--border);padding:28px 0;text-align:center;color:var(--dim);font-size:13px}

@media (prefers-reduced-motion:reduce){
  html{scroll-behavior:auto}
  *{transition:none!important;animation:none!important}
}
@media print{
  body{background:#fff;color:#000}
  header,.orb,.contact .actions{display:none}
  .card,.row{border-color:#ccc;background:#fff}
  a{color:#000}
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
  const name = content.name || "Portfolio";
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
<meta name="color-scheme" content="dark">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='8' fill='%2338bdf8'/></svg>">
<style>${STYLES}</style>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="orb" aria-hidden="true"><span class="a"></span><span class="b"></span></div>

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

  ${section("skills", "Expertise", "Skills &amp; Technologies", skillsBody)}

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
<div class="orb" aria-hidden="true"><span class="a"></span><span class="b"></span></div>
<main class="empty">
  <div>
    <h1 style="font-size:1.7rem">Nothing to show yet</h1>
    <p>${esc(name ? `${name}'s portfolio` : "This portfolio")} has no verified information behind it. Upload a resume, certificate or project report — or connect GitHub — and MemoryVerse will build this page from what it extracts.</p>
  </div>
</main>
</body>
</html>`;
}
