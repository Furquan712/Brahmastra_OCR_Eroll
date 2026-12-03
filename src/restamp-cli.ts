#!/usr/bin/env node
/**
 * node dist/restamp-cli.js <folder> [--write] [--all-pages] [--concurrency n]
 *
 * Re-checks the DELETED stamp on rolls that are already in the result cache, without OCR. The first
 * detector saw only the grey watermark; Goa, Uttarakhand and newer Uttar Pradesh files print an
 * outlined stamp it missed, so their deleted electors were cached (and pushed) as live ones with a
 * garbled name and no gender. For every cached PDF of the folder, each page that holds a candidate
 * card (a reason letter in the serial box, or no gender) is rendered again, the card rectangles are
 * found as the pipeline finds them, and the stamp is measured on the pixels (isStamped). A page whose
 * rectangles do not match the cached cards one for one falls back to the reason letter alone.
 * A card is only ever moved to deleted, never back. Without --write nothing is stored.
 * Afterwards `node dist/cli.js run <folder> --push` re-sends the parts whose rows changed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ResultCache } from "./cache.js";
import { buildConfig } from "./config.js";
import { cropRect, detectRowBands, effectiveDensity, imageDims, isBlank, loadPage } from "./image.js";
import { cardRects, isStamped, stampScore } from "./local.js";
import { DELETION_REASONS } from "./normalize.js";
import { removeQuiet, renderPage } from "./pdf.js";
import { loadTemplates, selectTemplate } from "./templates.js";
import type { PdfResult, VoterCard } from "./types.js";
import { naturalCompare, sha256File } from "./util.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const reasonLetter = (c: VoterCard): boolean => (c.marker ?? "").trim().toUpperCase() in DELETION_REASONS;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const write = args.includes("--write"), allPages = args.includes("--all-pages");
  const ci = args.indexOf("--concurrency");
  const conc = ci >= 0 ? Math.max(1, Number(args[ci + 1])) : Math.max(1, os.cpus().length - 1);
  const folder = path.resolve(args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--concurrency") ?? "");
  if (!args.length || !fs.statSync(folder).isDirectory()) throw new Error("usage: node dist/restamp-cli.js <folder> [--write] [--all-pages] [--concurrency n]");
  const cfg = buildConfig({ engine: "local" }, ROOT);
  const tpl = selectTemplate(loadTemplates(cfg.templatesDir), path.basename(path.dirname(folder)), cfg.templateOverride);
  const cache = new ResultCache(cfg.cacheDir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "restamp-"));
  const files = fs.readdirSync(folder).filter((f) => f.toLowerCase().endsWith(".pdf")).sort(naturalCompare).map((f) => path.join(folder, f));
  const t = { pdfs: 0, notCached: 0, changedPdfs: 0, cards: 0, already: 0, byPixels: 0, byLetter: 0, letterNoStamp: 0, pages: 0, pagesScanned: 0, pagesUnaligned: 0 };

  type Job = { file: string; res: PdfResult; pageIdx: number };
  const jobs: Job[] = [];
  const results = new Map<string, { res: PdfResult; changed: number }>();
  for (const file of files) {
    const res = cache.getPdf(await sha256File(file));
    if (!res) { t.notCached++; continue; }
    t.pdfs++;
    results.set(file, { res, changed: 0 });
    res.pages.forEach((p, pageIdx) => {
      if (!p.cards.length) return;
      t.pages++;
      t.cards += p.cards.length;
      t.already += p.cards.filter((c) => c.deleted).length;
      if (allPages || p.cards.some((c) => !c.deleted && (reasonLetter(c) || !c.genderEn))) jobs.push({ file, res, pageIdx });
    });
  }

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const job = jobs[next++];
      if (!job) return;
      const p = job.res.pages[job.pageIdx];
      const mark = (c: VoterCard, how: "byPixels" | "byLetter"): void => {
        if (c.deleted) return;
        c.deleted = true;
        t[how]++;
        results.get(job.file)!.changed++;
      };
      let png = "";
      try {
        png = await renderPage(job.file, p.page, cfg.dpi, tmp);
        const page = await loadPage(png);
        const dims = await imageDims(page);
        const bands = await detectRowBands(page, dims, tpl);
        let rects = bands ? await cardRects(page, dims, bands, tpl) : [];
        const kept = [];
        for (const r of rects) if (!(await isBlank(await cropRect(page, r)))) kept.push(r);
        rects = kept;
        t.pagesScanned++;
        if (rects.length !== p.cards.length) throw new Error("unaligned");
        const density = page.density ?? effectiveDensity(undefined, dims.width) ?? 300;
        for (let i = 0; i < rects.length; i++) {
          const c = p.cards[i];
          if (c.deleted) continue;
          if (isStamped(await stampScore(page, rects[i], density), c.marker ?? "")) mark(c, "byPixels");
          else if (reasonLetter(c)) t.letterNoStamp++;
        }
      } catch {
        // No picture of the cards in the cached order: the reason letter alone decides.
        t.pagesUnaligned++;
        for (const c of p.cards) if (reasonLetter(c)) mark(c, "byLetter");
      } finally {
        if (png) removeQuiet(png);
      }
      if ((t.pagesScanned + t.pagesUnaligned) % 500 === 0) console.error(`  ${t.pagesScanned + t.pagesUnaligned}/${jobs.length} pages, ${t.byPixels + t.byLetter} cards newly deleted`);
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  for (const { res, changed } of results.values()) {
    if (!changed) continue;
    t.changedPdfs++;
    if (write) cache.putPdf(res);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${path.basename(folder)}: ${t.pdfs} PDFs (${t.notCached} not in cache), ${t.cards} cards on ${t.pages} pages; ${jobs.length} pages checked, ${t.pagesUnaligned} by letter only; ` +
    `deleted before ${t.already}, newly deleted ${t.byPixels} by stamp + ${t.byLetter} by letter; ${t.letterNoStamp} cards with a letter and no stamp left as they were; ` +
    `${t.changedPdfs} PDFs changed${write ? ", cache updated" : ", nothing written"}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
