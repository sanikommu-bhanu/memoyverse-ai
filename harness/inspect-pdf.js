/**
 * Reads a generated PDF back the way a human or an ATS would.
 *
 * Rendering a PDF proves nothing on its own — a file can be structurally valid
 * and still contain overlapping glyphs, clipped lines or no extractable text at
 * all. Parsing it back out is the check that matters: if pdf-parse can recover
 * the resume's words in order, so can an applicant tracking system.
 *
 *   node harness/inspect-pdf.js harness/out/resume_ATS.pdf
 */
const fs = require("fs");
const path = require("path");

async function main() {
  const target = process.argv[2];
  const files = target
    ? [target]
    : fs
        .readdirSync(path.join(__dirname, "out"))
        .filter((f) => f.endsWith(".pdf"))
        .map((f) => path.join(__dirname, "out", f));

  const pdfParse = require("pdf-parse");

  for (const file of files) {
    const buf = fs.readFileSync(file);
    const data = await pdfParse(buf);
    const text = data.text.replace(/\n{3,}/g, "\n\n").trim();
    const lines = text.split("\n").filter((l) => l.trim());

    console.log(`\n${"═".repeat(70)}`);
    console.log(`${path.basename(file)}`);
    console.log(`${"═".repeat(70)}`);
    console.log(
      `pages=${data.numpages}  bytes=${buf.length}  chars=${text.length}  lines=${lines.length}`,
    );

    // The failure modes that matter, checked rather than eyeballed.
    const problems = [];
    if (data.numpages === 0) problems.push("no pages");
    if (text.length < 200) problems.push(`suspiciously little text (${text.length} chars)`);
    if (/undefined|NaN|\[object Object\]/.test(text)) problems.push("placeholder leaked into output");
    if (/�/.test(text)) problems.push("replacement characters (broken encoding)");
    const blank = data.numpages > 1 && lines.length / data.numpages < 5;
    if (blank) problems.push("a page appears nearly empty");
    console.log(problems.length ? `PROBLEMS: ${problems.join("; ")}` : "PROBLEMS: none");

    console.log(`${"─".repeat(70)}`);
    console.log(text);
  }
}

main().catch((e) => {
  console.error("inspection failed:", e.message);
  process.exit(1);
});
