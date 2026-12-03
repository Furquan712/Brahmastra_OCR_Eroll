/**
 * Local (Tesseract) OCR of eRoll pages. Produces cards with per-field confidences and a list
 * of reasons a card should be escalated to the vision model. Pure parsing helpers are exported
 * for unit tests.
 */
import sharp from "sharp";
import type { Band, Dims } from "./image.js";
import { detectColumnBands, effectiveDensity, pageSharp, type PageSource } from "./image.js";
import { asciiDigits, DELETION_REASONS, epicMatches, mapGender, mapRelation, normalizeEpic, parseIntLoose, parseSerialBox, tidyName } from "./normalize.js";
import { labelAlternation, labelRegex, scriptLetters, type Template } from "./templates.js";
import { tesseractBatch, type TessResult, type TessWord } from "./tesseract.js";
import type { PageType } from "./types.js";
import { editDistance } from "./util.js";

export interface Rect { left: number; top: number; width: number; height: number }

export interface LocalCard {
  rect: Rect;
  /** DELETED-stamp features (see stampFromPixels); `deleted` is set when both pass their thresholds. */
  stampBand?: number;
  stampResidBand?: number;
  stampInkBand?: number;
  /** Index of `rect` in the rectangles given to localReadCards (cells that were not cards are skipped). */
  index: number;
  serial: number | null;
  serialConf: number;
  /** Marker printed before the serial: deletion reason letter (E S R M Q) or "#" (modified). */
  marker: string;
  /** Supplement digit glued to the marker ("S2 144" -> "2"). */
  markerSupplementNo: string;
  /** Section number from the small box next to the serial; "" when the card has none (main roll). */
  sectionNo: string;
  epicNo: string;
  epicRaw: string;
  epicConf: number;
  nameHi: string;
  nameConf: number;
  relationTypeHi: string;
  relationNameHi: string;
  relationConf: number;
  houseNo: string;
  houseConf: number;
  age: number | null;
  genderHi: string;
  ageGenderConf: number;
  deleted: boolean;
  /** Empty when the local read is trusted; otherwise why the card needs the vision model. */
  escalate: string[];
  /** Lowest confidence among the key fields, 0..1. */
  confidence: number;
}

const EPIC_RE = /[A-Z]{2,3}[0-9]{6,8}|[A-Z]{2}\/[0-9]{1,3}\/[0-9]{1,3}\/[0-9]{4,8}/;

/* ---------- pure parsing ---------- */

export function parseEpicText(text: string): string {
  const t = asciiDigits(text).toUpperCase().replace(/\s+/g, "");
  const m = EPIC_RE.exec(t);
  return m ? m[0] : t;
}

export interface Box { x: number; y: number; w: number; h: number }

export interface BodyFields {
  nameHi: string; nameConf: number;
  relationTypeHi: string; relationNameHi: string; relationConf: number;
  houseNo: string; houseConf: number;
  age: number | null; genderHi: string; ageGenderConf: number;
  deleted: boolean;
  /** Bounding box (in the body-crop's pixels) of the age/gender line, for the digit re-read. */
  ageLine?: Box;
}

function bbox(words: TessWord[]): Box | undefined {
  if (!words.length) return undefined;
  const x = Math.min(...words.map((w) => w.x)), y = Math.min(...words.map((w) => w.y));
  const r = Math.max(...words.map((w) => w.x + w.w)), b = Math.max(...words.map((w) => w.y + w.h));
  return { x, y, w: r - x, h: b - y };
}

/** Finds a gender word in a line, tolerating one OCR'd character (पुरूष, महीला / Femle). */
export function fuzzyGender(words: string[], genderWords: string[], script: Template["script"] = "devanagari"): string {
  const letters = script === "latin" ? /[^A-Za-z]/g : script === "gurmukhi" ? /[^\u0A00-\u0A7F]/g : /[^ऀ-ॿ]/g;
  const norm = (x: string) => (script === "latin" ? x.toLowerCase() : x);
  for (const w of words) for (const g of genderWords) if (norm(w) === norm(g)) return g;
  for (const w of words) {
    const clean = norm(w.replace(letters, ""));
    if (clean.length < 3) continue;
    for (const g of genderWords) if (g.length >= 3 && editDistance(clean, norm(g).replace(letters, "")) <= 1) return g;
  }
  return "";
}

const LABEL_SPLIT = /\s*[:：]\s*/;

/** Whole-word test for a Latin label, substring test for Devanagari (OCR often glues marks). */
function hasLabel(line: string, label: string, script: Template["script"]): boolean {
  if (script === "latin") return new RegExp(`\\b${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`, "i").test(line);
  return line.includes(label);
}

/**
 * Parses the Tesseract read of a card body (name / relation / house / age-gender lines).
 * Labels come from the template (Hindi: नाम / पिता का नाम / मकान संख्या / आयु, लिंग; English:
 * Name / Fathers Name / House Number / Age, Gender); matching is tolerant of OCR damage and line
 * position is the fallback.
 */
/**
 * Sparse-text reads (psm 11, used for Gurmukhi) come back as loose word groups: a name's last word
 * can land in a "line" of its own. Rebuild the printed lines from the word boxes: words whose
 * vertical centres lie within half a line height of each other, left to right.
 */
/** "<word(s)> ਨਾਮ:" - text before the name label, i.e. a relation line (Punjabi rolls). */
const PA_RELATION_LINE = /[\u0A00-\u0A7FA-Za-z]\S*\s+(?:\S+\s+)?ਨਾ?ਮ\s*[:：ਃ]/;

export function regroupLines(res: TessResult): TessResult {
  // Start from tesseract's own word groups (a label stays with its value) and join groups that sit
  // side by side on one printed line: no horizontal overlap, centres within ~half a line height.
  const groups = res.lines
    .map((l) => l.words.filter((w) => w.text.trim()))
    .filter((ws) => ws.length)
    .map((ws) => [...ws].sort((a, b) => a.x - b.x));
  if (!groups.length) return res;
  const hs = groups.flat().map((w) => w.h).sort((a, b) => a - b);
  const tol = hs[Math.floor(hs.length / 2)] * 0.5;
  const left = (g: TessWord[]) => g[0].x, right = (g: TessWord[]) => Math.max(...g.map((w) => w.x + w.w));
  const mid = (g: TessWord[]) => g.reduce((t, w) => t + w.y + w.h / 2, 0) / g.length;
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < groups.length; i++) {
      for (let j = 0; j < groups.length; j++) {
        if (i === j) continue;
        const [a, b] = [groups[i], groups[j]];
        if (right(a) <= left(b) + 4 && Math.abs(mid(a) - mid(b)) <= tol) {
          groups[i] = [...a, ...b];
          groups.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  groups.sort((a, b) => mid(a) - mid(b));
  const lines = groups.map((ws) => ({ text: ws.map((w) => w.text).join(" "), conf: Math.min(...ws.map((w) => w.conf)), words: ws }));
  return { text: lines.map((l) => l.text).join("\n"), words: groups.flat(), lines };
}

/**
 * Splits a card body (greyscale PNG) into its printed text lines by the ink in each pixel row.
 * Marks above or below a line (vowel signs, dots) join the nearest line; two lines whose marks touch
 * come out as one tall band and are cut at the row with the least ink.
 */
export async function splitTextLines(bodyPng: Buffer): Promise<{ top: number; height: number }[]> {
  const { data, info } = await sharp(bodyPng).greyscale().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  // The crop can hold the card's own border: a column or row that is dark nearly end to end is a rule, not text.
  const rule = new Array<boolean>(width).fill(false);
  for (let x = 0; x < width; x++) {
    let n = 0;
    for (let y = 0; y < height; y++) if (data[y * width + x] < 140) n++;
    rule[x] = n > height * 0.5;
  }
  const rows = new Array<number>(height).fill(0);
  for (let y = 0; y < height; y++) {
    let n = 0;
    for (let x = 0; x < width; x++) if (!rule[x] && data[y * width + x] < 140) n++;
    rows[y] = n > width * 0.6 ? 0 : n;
  }
  const min = Math.max(2, Math.round(width * 0.003));
  let bands: { top: number; height: number }[] = [];
  for (let y = 0, start = -1; y <= height; y++) {
    const ink = y < height && rows[y] >= min;
    if (ink && start < 0) start = y;
    if (!ink && start >= 0) { bands.push({ top: start, height: y - start }); start = -1; }
  }
  if (!bands.length) return [];
  const big = bands.map((b) => b.height).sort((a, b) => a - b);
  const typical = big[Math.floor(big.length * 0.6)];
  // small bands (a detached vowel sign or dot row) join the nearest line
  for (let k = 0; k < bands.length; k++) {
    const b = bands[k];
    if (b.height >= typical * 0.45 || bands.length === 1) continue;
    const up = k > 0 ? b.top - (bands[k - 1].top + bands[k - 1].height) : Infinity;
    const down = k < bands.length - 1 ? bands[k + 1].top - (b.top + b.height) : Infinity;
    if (Math.min(up, down) > typical * 0.5) continue;
    const j = up <= down ? k - 1 : k + 1;
    const top = Math.min(b.top, bands[j].top), end = Math.max(b.top + b.height, bands[j].top + bands[j].height);
    bands[j] = { top, height: end - top };
    bands.splice(k, 1);
    k = -1;
  }
  bands = bands.filter((b) => b.height >= typical * 0.45);
  const lineH = [...bands.map((b) => b.height)].sort((a, b) => a - b)[Math.floor((bands.length - 1) / 2)];
  const out: { top: number; height: number }[] = [];
  const cut = (b: { top: number; height: number }) => {
    const n = Math.round(b.height / lineH);
    if (n < 2) { out.push(b); return; }
    const at = b.top + Math.round(b.height / n);
    let best = at;
    for (let y = at - Math.round(lineH * 0.3); y <= at + Math.round(lineH * 0.3); y++) if (y > b.top && y < b.top + b.height && rows[y] < rows[best]) best = y;
    out.push({ top: b.top, height: best - b.top });
    cut({ top: best, height: b.top + b.height - best });
  };
  bands.forEach(cut);
  return out;
}

/**
 * Reads each printed line of a card body on its own, top to bottom. Gurmukhi marks of one
 * line reach into the rows of the next, so a straight cut leaves scraps of the neighbour in the crop
 * and tesseract returns nothing. Each connected piece of ink goes whole to the line its centre lies
 * in; only a piece that spans two lines (their strokes touch) is cut at the boundary row.
 */
export async function readBodyLines(bodyPng: Buffer, langs: string, workDir: string): Promise<TessResult> {
  const bands = await splitTextLines(bodyPng);
  if (!bands.length) return { text: "", words: [], lines: [] };
  const { data, info } = await sharp(bodyPng).greyscale().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  const lineH = [...bands.map((b) => b.height)].sort((x, y) => x - y)[Math.floor((bands.length - 1) / 2)];
  // boundary row between line k and line k + 1
  const bounds = bands.slice(1).map((b, k) => Math.round((bands[k].top + bands[k].height + b.top) / 2));
  const lineOf = (y: number) => bounds.filter((c) => y >= c).length;
  const owner = new Int16Array(W * H).fill(-1); // line index of each ink pixel
  const seen = new Uint8Array(W * H);
  const stack: number[] = [];
  const marks: { pix: number[]; x0: number; x1: number; y0: number; y1: number }[] = [];
  for (let start = 0; start < W * H; start++) {
    if (seen[start] || data[start] >= 140) continue;
    const pix: number[] = [];
    let x0 = W, x1 = 0, y0 = H, y1 = 0, sy = 0;
    stack.push(start); seen[start] = 1;
    while (stack.length) {
      const p = stack.pop()!, x = p % W, y = (p - x) / W;
      pix.push(p); sy += y;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const q = ny * W + nx;
        if (!seen[q] && data[q] < 140) { seen[q] = 1; stack.push(q); }
      }
    }
    const h = y1 - y0 + 1, w = x1 - x0 + 1;
    if (h > H * 0.5 || w > W * 0.6) continue; // the card's border
    const spans = h > lineH * 1.4 && lineOf(y0) !== lineOf(y1);
    const k = lineOf(sy / pix.length);
    for (const p of pix) owner[p] = spans ? lineOf((p - (p % W)) / W) : k;
    if (h < lineH * 0.45) marks.push({ pix, x0, x1, y0, y1 });
  }
  // A detached mark between two lines (the ੁ ੂ under a letter of the upper line, the tippi or bindi
  // over a letter of the lower one) belongs to the letter it sits closest to, not to the side of the
  // boundary row its centre happens to fall on.
  const markPix = new Uint8Array(W * H);
  for (const m of marks) for (const p of m.pix) markPix[p] = 1;
  for (const m of marks) {
    const gap = (step: -1 | 1): { d: number; k: number } => {
      // only a mark that all but touches a letter: a colon's dots sit further from any other line
      for (let d = 1; d <= Math.max(3, lineH * 0.12); d++) {
        const y = step < 0 ? m.y0 - d : m.y1 + d;
        if (y < 0 || y >= H) break;
        for (let x = m.x0; x <= m.x1; x++) { const p = y * W + x; if (owner[p] >= 0 && !markPix[p]) return { d, k: owner[p] }; }
      }
      return { d: Infinity, k: -1 };
    };
    const up = gap(-1), down = gap(1);
    if (up.d === Infinity && down.d === Infinity) continue;
    const k = up.d <= down.d ? up.k : down.k;
    for (const p of m.pix) owner[p] = k;
  }
  const crops: Buffer[] = [];
  const tops: number[] = [];
  for (let k = 0; k < bands.length; k++) {
    let y0 = H, y1 = -1;
    for (let p = 0; p < W * H; p++) if (owner[p] === k) { const y = (p - (p % W)) / W; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (y1 < 0) continue;
    const top = Math.max(0, y0 - 2), h = Math.min(H, y1 + 3) - top;
    const px = Buffer.alloc(W * h, 255);
    for (let y = top; y < top + h; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (owner[p] === k) { px[(y - top) * W + x] = data[p]; continue; }
      if (owner[p] >= 0 || data[p] < 140) continue;
      // the grey fringe around this line's own strokes keeps the letters smooth
      const near = (x > 0 && owner[p - 1] === k) || (x < W - 1 && owner[p + 1] === k) || (y > 0 && owner[p - W] === k) || (y < H - 1 && owner[p + W] === k);
      if (near) px[(y - top) * W + x] = data[p];
    }
    tops.push(top);
    crops.push(await sharp(px, { raw: { width: W, height: h, channels: 1 } }).resize({ width: W * 2, kernel: "lanczos3" }).normalise()
      .extend({ top: 16, bottom: 16, left: 16, right: 16, background: "#fff" }).png().toBuffer());
  }
  // psm 11, not 7: tesseract's single-line mode returns nothing at all for many short lines ("ਨਾਮ : ਮੀਨੂ").
  const res = crops.length ? await tesseractBatch(crops, { langs, psm: 11 }, workDir) : [];
  // A line that still comes back empty is read raw (psm 13: no layout analysis at all), which needs
  // the Latin model alongside to keep the word spaces.
  const blank = res.map((r, k) => (r.words.some((w) => w.text.trim()) ? -1 : k)).filter((k) => k >= 0);
  if (blank.length) {
    const raw = await tesseractBatch(blank.map((k) => crops[k]), { langs: langs.includes("eng") ? langs : `eng+${langs}`, psm: 13 }, workDir);
    blank.forEach((k, j) => { if (raw[j]) res[k] = raw[j]; });
  }
  const lines = res.map((r, k) => {
    const words = r.words.filter((w) => w.text.trim()).sort((a, b) => a.x - b.x).map((w) => ({ ...w, y: tops[k] * 2, h: lineH * 2 }));
    return { text: words.map((w) => w.text).join(" "), conf: words.length ? Math.min(...words.map((w) => w.conf)) : 0, words };
  }).filter((l) => l.words.length);
  return { text: lines.map((l) => l.text).join("\n"), words: lines.flatMap((l) => l.words), lines };
}

/**
 * Parses a line-by-line read (readBodyLines). Each line stands alone there, so a damaged label is
 * safe to accept: "ਨਮ:", "ਨਾਸ:", "ਨਾਗ:" at the start of a line is the name label, and the same word
 * after one or two others ("ਪਤੀ ਦਾ ਨਾਂਮ:") is the relation label.
 */
export function parseBodyLines(res: TessResult, tpl: Template): BodyFields {
  const out = parseCardBody(res, tpl);
  if (tpl.script !== "gurmukhi") return out;
  const G = "\u0A00-\u0A7F";
  const nameLab = new RegExp(`^[^${G}]{0,2}ਨ[${G}]{1,3}\\s*[:：ਃ]\\s*(.+)$`, "u");
  const relLab = new RegExp(`^[^${G}]{0,2}([${G}]+)\\s+(?:[${G}]+\\s+)?ਨ[${G}]{1,3}\\s*[:：ਃ]?\\s*(.+)$`, "u");
  const relLabels = Object.keys(tpl.relationMap).filter((k) => !/ /.test(k));
  const letters = new RegExp(`[${G}]{2}`, "u");
  // junk after the value ("ਮੀਨੂ <<") is the photo box's edge
  const clean = (v: string) => tidyName(v.replace(new RegExp(`[^${G}.\\s]+\\s*$`, "u"), ""));
  out.nameHi = clean(out.nameHi);
  out.relationNameHi = clean(out.relationNameHi);
  for (const l of res.lines) {
    const t = l.text.trim();
    if (/ਮਕਾਨ|ਉਮਰ|ਲਿੰਗ/.test(t)) continue;
    const n = nameLab.exec(t), r = n ? null : relLab.exec(t);
    if (n && !out.nameHi && letters.test(n[1])) { out.nameHi = clean(n[1]); out.nameConf = l.conf * 0.8; }
    if (r && !out.relationNameHi && letters.test(r[2])) {
      out.relationNameHi = clean(r[2]);
      out.relationConf = l.conf * 0.8;
      out.relationTypeHi ||= relLabels.find((k) => t.includes(k)) ?? "";
    }
  }
  return out;
}

export function parseCardBody(res: TessResult, tpl: Template): BodyFields {
  if (tpl.script === "gurmukhi") res = regroupLines(res);
  const out: BodyFields = {
    nameHi: "", nameConf: 0, relationTypeHi: "", relationNameHi: "", relationConf: 0,
    houseNo: "", houseConf: 0, age: null, genderHi: "", ageGenderConf: 0, deleted: false,
  };
  // Apostrophes vary between prints ("Father's Name" / "Fathers Name") and OCR; labels never need them.
  const lines = res.lines.filter((l) => l.text.trim()).map((l) => ({ ...l, text: l.text.replace(/['’]/g, "") }));
  const used = new Set<number>();
  const joined = res.text;
  if (/DELET|विलोपित|ਹਟਾਇਆ/i.test(joined)) out.deleted = true;
  const script = tpl.script;
  const L = tpl.labels ?? {};
  const nameLabels = L.name?.length ? L.name : ["नाम"];
  const nameStartRe = new RegExp(`^\\W{0,2}(?:${labelAlternation(nameLabels)})\\s*[:：ः]`, "iu");
  const nameRe = labelRegex(nameLabels)!;
  // Latin labels must be whole words: "Age" is inside NAGESWARA, SAGAR, BHAGESH ...
  const wholeWord = (re: RegExp): RegExp => (script === "latin" ? new RegExp(`\\b(?:${re.source})\\b`, re.flags) : re);
  const ageRe = wholeWord(labelRegex(L.age?.length ? L.age : ["आयु", "उम्र"])!);
  const genderRe = wholeWord(labelRegex(L.gender?.length ? L.gender : ["लिंग"])!);
  const houseRe = labelRegex(L.house?.length ? L.house : ["मकान संख्या", "गृह संख्या"])!;
  const houseLooseRe = labelRegex(L.houseLoose);
  const nameWord = script === "latin" ? /\bName\b/i : script === "gurmukhi" ? /ਨਾਮ/ : /नाम/;

  const valueOf = (line: { text: string; words: { text: string; conf: number }[] }): { value: string; conf: number } => {
    const idx = line.text.search(LABEL_SPLIT);
    if (idx < 0) return { value: "", conf: 0 };
    const value = tidyName(line.text.slice(idx).replace(LABEL_SPLIT, ""));
    // confidence = min conf of the words that form the value (last N words)
    const nValueWords = value ? value.split(/\s+/).length : 0;
    const ws = line.words.slice(Math.max(0, line.words.length - nValueWords));
    const conf = ws.length ? Math.min(...ws.map((w) => w.conf)) : 0;
    return { value, conf };
  };

  const ofScript = (k: string) => (script === "latin" ? /^[A-Za-z ]+$/.test(k) : script === "gurmukhi" ? /[\u0A00-\u0A7F]/.test(k) : /[ऀ-ॿ]/.test(k));
  const relationLabels = Object.keys(tpl.relationMap).filter((k) => ofScript(k) && !/ /.test(k)).sort((a, b) => a.length - b.length);
  const genderWords = Object.keys(tpl.genderMap).filter(ofScript).sort((a, b) => b.length - a.length);
  const findGender = (t: string): string => genderWords.find((gw) => hasLabel(t, gw, script)) ?? "";

  // 1. age/gender line: most distinctive (digits + gender word). A line carrying the age/gender label
  // wins over one that only contains a gender word ("Others: Veera ..." is a relation line).
  // A label word can sit inside a person's name: आयुष holds आयु ("age"), लिंगवाल holds लिंग ("gender"),
  // महिला / पुरुषोत्तम are gender words. Taking such a name line as the age line lost the age and the
  // gender and left the real age line to be read as the name ("लिंग पुरुष"). So a line that carries
  // the name label (the name line and the relation line both do) is never the age / gender line.
  const nameLine = (t: string) => nameStartRe.test(t) || nameWord.test(t);
  const hasAge = (t: string) => ageRe.test(asciiDigits(t)), hasGender = (t: string) => genderRe.test(asciiDigits(t));
  const candidates = lines.map((l, i) => ({ l, i })).filter(({ l }) => !nameLine(l.text));
  const labelled = (candidates.find(({ l }) => hasAge(l.text) && hasGender(l.text)) ?? candidates.find(({ l }) => hasAge(l.text) || hasGender(l.text)))?.i ?? -1;
  for (const [i, l] of lines.entries()) {
    if (labelled >= 0 ? i !== labelled : nameLine(l.text)) continue;
    const t = asciiDigits(l.text);
    const g = findGender(t) || fuzzyGender(l.words.map((w) => w.text), genderWords, script);
    const ageM = /(?:^|[^\d])(\d{1,3})(?!\d)/.exec(t.replace(new RegExp(`^.*?${ageRe.source}`, "iu"), (m) => m.replace(/\d/g, " ")));
    if (g || ageRe.test(t) || genderRe.test(t)) {
      used.add(i);
      const ageWord = l.words.find((w) => /^\d{1,3}$/.test(asciiDigits(w.text)));
      out.age = ageWord ? parseIntLoose(ageWord.text) : ageM ? Number(ageM[1]) : null;
      out.genderHi = g;
      const gWord = l.words.find((w) => g && (hasLabel(w.text, g, script) || editDistance(w.text.replace(scriptLetters(tpl), "").toLowerCase(), g.replace(scriptLetters(tpl), "").toLowerCase()) <= 1));
      out.ageGenderConf = Math.min(ageWord?.conf ?? 0, gWord?.conf ?? 0);
      out.ageLine = bbox(l.words);
      break;
    }
  }
  // 2. relation line: "<पिता|पति|माता> का नाम: X" / "Fathers Name: X"
  for (const [i, l] of lines.entries()) {
    if (used.has(i)) continue;
    let lab = relationLabels.find((r) => hasLabel(l.text, r, script));
    // Punjabi: a line with words before "ਨਾਮ:" is the relation line ("<ਪਿਤਾ|ਪਤੀ|...> ਦਾ ਨਾਮ:"), even when
    // those words are misread ("ਤਾਂ ਦਾਂ ਨਾਮ: ...").
    if (!lab && script === "gurmukhi" && PA_RELATION_LINE.test(l.text)) lab = "";
    // Usually "Fathers Name: X" / "पिता का नाम: X"; a relation other than father, husband or mother is
    // printed as the bare label: "Others: X", "अन्य: X", "ਹੋਰ: X".
    const bareLabel = !!lab && new RegExp(`^[^\\p{L}\\p{M}]{0,2}${lab}${script === "latin" ? "s?" : ""}\\s*[:：ः]`, "iu").test(l.text);
    if (lab !== undefined && (nameWord.test(l.text) || bareLabel) && !nameStartRe.test(l.text)) {
      used.add(i);
      out.relationTypeHi = lab;
      const v = valueOf(l);
      out.relationNameHi = v.value;
      out.relationConf = v.conf;
      break;
    }
  }
  // 3. house line: "मकान संख्या : X" / "House Number : X" (label often damaged -> accept the loose label alone)
  for (const [i, l] of lines.entries()) {
    if (used.has(i)) continue;
    if ((houseRe.test(l.text) || houseLooseRe?.test(l.text)) && !ageRe.test(l.text) && !genderRe.test(l.text)) {
      used.add(i);
      const v = valueOf(l);
      out.houseNo = v.value;
      out.houseConf = v.value ? v.conf : 100; // an empty house number is legitimately common
      break;
    }
  }
  // 4. name line: "नाम : X" / "Name : X" - first remaining line that starts with the name label.
  for (const [i, l] of lines.entries()) {
    if (used.has(i)) continue;
    // Punjabi: a line with words before "ਨਾਮ:" is a relation line whose label was lost; taking it would
    // name the wrong person.
    if ((nameStartRe.test(l.text) || nameRe.test(l.text)) && !(script === "gurmukhi" && PA_RELATION_LINE.test(l.text))) {
      used.add(i);
      const v = valueOf(l);
      out.nameHi = v.value;
      out.nameConf = v.conf;
      break;
    }
  }
  // Punjabi: the colon-dot of "ਮਕਾਨ ਨੰ. : 1" often leaves a stray "." or "," after the number.
  if (script === "gurmukhi") out.houseNo = out.houseNo.replace(/[\s.,;:|]+$/, "");
  // English rolls wrap a long name onto a second, unlabelled line ("Fathers Name: NARAYANA MURTY" /
  // "GUNTURU"): append such a line to the field whose line it follows.
  if (script === "latin") {
    const fieldAt = new Map<number, "name" | "relation" | "house">();
    lines.forEach((l, i) => {
      if (!used.has(i)) return;
      const v = valueOf(l).value;
      if (v && v === out.relationNameHi) fieldAt.set(i, "relation");
      else if (v && v === out.houseNo) fieldAt.set(i, "house");
      else if (v && v === out.nameHi) fieldAt.set(i, "name");
    });
    for (const [i, l] of lines.entries()) {
      const field = fieldAt.get(i - 1);
      if (used.has(i) || !field || field === "house" || LABEL_SPLIT.test(l.text)) continue;
      const extra = tidyName(l.text);
      if (!/^[A-Za-z][A-Za-z .]*$/.test(extra)) continue;
      used.add(i);
      fieldAt.set(i, field);
      if (field === "name") out.nameHi = `${out.nameHi} ${extra}`;
      else out.relationNameHi = `${out.relationNameHi} ${extra}`;
    }
  }
  // Positional fallback: if the name is still missing, take the first unused line's value.
  // (Punjabi: a guessed line is too often the relation's name; an empty name is flagged instead.)
  if (!out.nameHi && script !== "gurmukhi") {
    const first = lines.findIndex((_, i) => !used.has(i));
    if (first >= 0) {
      used.add(first);
      const v = valueOf(lines[first]);
      out.nameHi = v.value || tidyName(lines[first].text);
      out.nameConf = v.value ? v.conf : Math.min(...lines[first].words.map((w) => w.conf)) * 0.5;
    }
  }
  return out;
}

export interface HeaderInfo {
  pageType: PageType | null;
  partNo: string;
  sectionHeader: string;
  /** Main-roll pages: "अनुभाग संख्या और नाम : 1-कामबक्शपुर" / "Section No and Name 1-Near ..." */
  sectionNo: string;
  sectionName: string;
  /** "परिवर्धन की सूची 1", "List of Additions 1 (...)", or a "Supplement 2" line. */
  supplementNo: string;
}

const LIST_KINDS: { kind: PageType; hint: string; re: RegExp }[] = [
  { kind: "deletion_grid", hint: "deletion", re: /विलोपन(?:ों)?\s*की\s*सूची|List\s+of\s+Deletions?\b/i },
  { kind: "modification_grid", hint: "modification", re: /संशोधन(?:ों)?\s*की\s*सूची|List\s+of\s+Modifications?\b/i },
  { kind: "supplement_grid", hint: "supplement", re: /परिवर्धन(?:ों)?\s*की\s*सूची|पूरक\s*सूची|List\s+of\s+Additions?\b/i },
  { kind: "voter_grid", hint: "main", re: /अनुभाग\s*संख्या|ਸੈਕਸ਼ਨ\s*ਨੰ|Section\s*No\.?\s*(?:and|&)\s*Name/i },
];

/** A section name as printed on a header line, without the OCR debris of the other script. */
export function cleanSectionName(name: string, script: Template["script"]): string {
  const junk = script === "latin" ? /[ऀ-ॿ\u0A00-\u0A7F]/ : script === "gurmukhi" ? /[A-Za-zऀ-ॿ]/ : /[A-Za-z\u0A00-\u0A7F]/;
  return name
    .replace(/[^ऀ-ॿ\u0A00-\u0A7FA-Za-z0-9\s.,()'/-]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !junk.test(t))
    .join(" ")
    .replace(/^[\s.,/-]+|[\s.,/-]+$/g, "")
    .trim();
}

/**
 * Recognises the page kind from the header strip text + whether a card grid was found, and reads
 * the part / section / list numbers printed there. Works for Hindi and English rolls. When several
 * list headings appear (a supplement's description line names all three kinds, then "2- List of
 * Deletions" names the one on the page), the last one wins.
 */
export function classifyHeader(headerText: string, hasBands: boolean, pageNo: number, tpl: Template): HeaderInfo {
  const rawLines = asciiDigits(headerText).split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const t = rawLines.join(" ");
  const m = /(?:भाग\s*संख्या|ਭਾਗ\s*ਨੰਬਰ|Part\s*No\.?)\s*[:：\s]*(\d{1,4})/i.exec(t) || /(\d{1,4})\s*$/.exec(rawLines[0] ?? "");
  const partNo = m ? m[1] : "";
  const hintsOf = (h: string) => tpl.sectionHints[h] ?? [];
  let best: { kind: PageType; line: string } | null = null;
  for (const line of rawLines) {
    for (const k of LIST_KINDS) {
      if (hintsOf(k.hint).some((h) => line.includes(h)) || k.re.test(line)) {
        best = { kind: k.kind, line };
        break;
      }
    }
  }
  let pageType: PageType | null = null;
  // The summary page's bordered table looks like a card grid to the row detector, so its heading
  // decides regardless; a page whose header names a list is that list even when the grid detector
  // saw nothing (a last page with a single card has no full-width border).
  if (/ਵੋਟਰਾਂ\s*ਦੀ\s*ਸਾਰਣੀ|निर्वाचकों\s*का\s*सार|निर्वाचकों\s*की\s*संख्या|नामावली\s*का\s*प्रकार|SUMMARY\s+OF\s+ELECTORS|NUMBER\s+OF\s+ELECTORS/i.test(t)) pageType = "summary";
  else if (best) pageType = best.kind;
  else if (!hasBands) pageType = pageNo === 1 ? "cover" : "other";
  // hasBands but no recognisable header -> null (caller decides)

  let sectionNo = "", sectionName = "", supplementNo = "";
  if (best?.kind === "voter_grid") {
    const sm = /(?:अनुभाग\s*संख्या\s*(?:और|व|एवं)?\s*नाम|ਸੈਕਸ਼ਨ\s*ਨੰ\.?\s*ਅਤੇ\s*ਨਾਮ|Section\s*No\.?\s*(?:and|&)?\s*Name)\s*[:：]?\s*(\d{1,3})\s*[-–.]\s*(.*)$/i.exec(best.line);
    if (sm) {
      sectionNo = String(Number(sm[1]));
      sectionName = cleanSectionName(sm[2], tpl.script);
    }
  } else if (best) {
    const lm = /(?:सूची|Additions?|Deletions?|Modifications?)\s*[-–]?\s*(\d{1,2})\s*(?:\(|$)/i.exec(best.line);
    if (lm) supplementNo = String(Number(lm[1]));
  }
  if (!supplementNo) {
    const sp = /(?:Supplement|अनुपूरक|परिशिष्ट|पूरक\s*सूची)\s*(?:No\.?|संख्या)?\s*[:：-]?\s*(\d{1,2})\b/i.exec(t);
    if (sp) supplementNo = String(Number(sp[1]));
  }
  const second = rawLines.slice(1).join(" ").trim();
  return { pageType, partNo, sectionHeader: best?.line ?? second, sectionNo, sectionName, supplementNo };
}

/* ---------- image-level ---------- */

// DELETED stamp: a diagonal grey "DELETED" watermark printed across the card of an elector removed
// after the draft (the serial box then carries the reason letter: E expired, S shifted, R duplicate...).
// Tesseract rarely reads the rotated word, and the overprint garbles the name and gender instead, so
// the stamp is detected from the pixels: the grey ink is sheared so that a line rising at 30 degrees
// becomes a row, and the densest window of rows is measured. Printed text lies horizontally and
// spreads out under the shear; the stamp collapses into one dense band. The same measure on the grey
// ink that is not next to black ink (text edges removed) separates stamped cards from clean cards
// with long text. Calibrated at 200 dpi on 35 hand-checked Jewar cards; crops are rescaled to that.
const STAMP_DPI = 200;
const STAMP_TAN = 0.5774;       // tan 30°
const STAMP_WINDOW = 0.12;      // band window as a fraction of the card height
const STAMP_BLACK = 100;        // v < 100: black (text core)
const STAMP_GREY_MAX = 235;     // 100 <= v < 235: grey ink
const STAMP_DILATE = 2;         // text edges: within 2 px of black at 200 dpi
export const STAMP_BAND_MIN = 0.15;       // all grey ink: stamped >= 0.168, clean <= 0.172 (overlap on text-heavy cards)
export const STAMP_RESID_BAND_MIN = 0.04; // grey ink away from text: stamped >= 0.045, clean <= 0.035

// Outline stamp: since November 2026 the rolls of Goa and Uttarakhand (and newer Uttar Pradesh files) print
// DELETED as a dark outlined word, not a grey watermark, so it leaves almost no grey ink away from text
// and the residual measure above never fires. The same 30° band is therefore also measured on all dark
// ink (v < 200) of the text area (left 62% of the card, below the serial row). Measured on 53,500 cards
// (Goa AC 12, Uttarakhand AC 70, Noida): stamped >= 0.138, clean <= 0.132 but for one card in 10,000.
// With the reason letter in the serial box as a second witness the lower threshold is safe; without a
// letter only a clear band counts.
const STAMP_INK_MAX = 200;
const STAMP_INK_LEFT = 0.62;
const STAMP_INK_TOP = 0.2;
export const STAMP_INK_BAND_MIN = 0.15;        // no reason letter read
export const STAMP_INK_BAND_MIN_MARKED = 0.12; // reason letter (E, S, R, Q, M, D) in the serial box

export interface StampScore { band: number; residBand: number; inkBand: number; stamped: boolean }

/** A card is printed as deleted: grey watermark (both grey measures), or a dark band, clear on its own or with the reason letter. */
export function isStamped(s: StampScore, marker = ""): boolean {
  if (s.stamped || s.inkBand >= STAMP_INK_BAND_MIN) return true;
  return marker.toUpperCase() in DELETION_REASONS && s.inkBand >= STAMP_INK_BAND_MIN_MARKED;
}

/** Densest 30° band of a binary mask (row-major, h × w), as a fraction of the card width. */
export function shearBand(mask: Uint8Array, w: number, h: number): number {
  const maxShift = Math.floor((w - 1) * STAMP_TAN);
  const acc = new Float64Array(h + maxShift + 1);
  for (let x = 0; x < w; x++) {
    const shift = Math.floor(x * STAMP_TAN);
    for (let y = 0; y < h; y++) if (mask[y * w + x]) acc[y + shift] += 1;
  }
  const win = Math.max(3, Math.floor(STAMP_WINDOW * h));
  let sum = 0, best = 0;
  for (let i = 0; i < acc.length; i++) {
    sum += acc[i];
    if (i >= win) sum -= acc[i - win];
    if (i >= win - 1 && sum > best) best = sum;
  }
  return best / (win * w);
}

/** Stamp features of one greyscale card image (one byte per pixel) already at STAMP_DPI. */
export function stampFromPixels(px: Uint8Array, w: number, h: number): StampScore {
  const n = w * h;
  const black = new Uint8Array(n), grey = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = px[i];
    if (v < STAMP_BLACK) black[i] = 1;
    else if (v < STAMP_GREY_MAX) grey[i] = 1;
  }
  // dilate black by STAMP_DILATE (separable max filter), then grey minus the dilated black
  const d = STAMP_DILATE, tmp = new Uint8Array(n), near = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let k = -d; k <= d && !v; k++) { const xx = x + k; if (xx >= 0 && xx < w && black[y * w + xx]) v = 1; }
    tmp[y * w + x] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let k = -d; k <= d && !v; k++) { const yy = y + k; if (yy >= 0 && yy < h && tmp[yy * w + x]) v = 1; }
    near[y * w + x] = v;
  }
  const resid = new Uint8Array(n);
  for (let i = 0; i < n; i++) resid[i] = grey[i] && !near[i] ? 1 : 0;
  const band = shearBand(grey, w, h), residBand = shearBand(resid, w, h);
  const ink = new Uint8Array(n), x1 = Math.floor(w * STAMP_INK_LEFT);
  for (let y = Math.floor(h * STAMP_INK_TOP); y < h; y++) for (let x = 0; x < x1; x++) if (px[y * w + x] < STAMP_INK_MAX) ink[y * w + x] = 1;
  return { band, residBand, inkBand: shearBand(ink, w, h), stamped: band >= STAMP_BAND_MIN && residBand >= STAMP_RESID_BAND_MIN };
}

/** Stamp score of the card at `r` on the page; the crop is rescaled from `density` dpi to STAMP_DPI. */
export async function stampScore(page: PageSource, r: Rect, density: number): Promise<StampScore> {
  const scale = STAMP_DPI / (density || 300);
  const w = Math.max(8, Math.round(r.width * scale));
  const { data, info } = await pageSharp(page).extract(r).greyscale().resize({ width: w, kernel: "lanczos3" }).raw().toBuffer({ resolveWithObject: true });
  return stampFromPixels(new Uint8Array(data.buffer, data.byteOffset, data.length), info.width, info.height);
}

function sub(r: Rect, box: { left: number; top: number; width: number; height: number }): Rect {
  return {
    left: Math.round(r.left + r.width * box.left),
    top: Math.round(r.top + r.height * box.top),
    width: Math.max(1, Math.round(r.width * box.width)),
    height: Math.max(1, Math.round(r.height * box.height)),
  };
}

export async function readHeaderText(pngPath: PageSource, dims: Dims, tpl: Template, workDir: string, bands?: Band[] | null): Promise<string> {
  // Everything above the first card row is header (a separately published supplement has a
  // four-line header); without a grid, the template's fixed fraction.
  let h = Math.round(dims.height * tpl.local.headerFraction);
  if (bands && bands.length) h = Math.max(Math.round(dims.height * 0.02), Math.min(bands[0].top - 4, Math.round(dims.height * 0.2)));
  const png = await pageSharp(pngPath).extract({ left: 0, top: 0, width: dims.width, height: h }).greyscale().png().toBuffer();
  const [r] = await tesseractBatch([png], { langs: tpl.local.langs, psm: 6 }, workDir);
  return r?.text ?? "";
}

export interface FooterRead { page: number | null; total: number | null; text: string }

/** "कुल पृष्ठ 42 - पृष्ठ 40" (or "Page 40 of 42") -> { total: 42, page: 40 }. */
export function parseFooterText(text: string): FooterRead {
  const t = asciiDigits(text).replace(/\s+/g, " ").trim();
  const out: FooterRead = { page: null, total: null, text: t };
  let m = /(?:कुल\s*)?पृष्ठ\s*(\d{1,4})\s*[-–—]+\s*पृष्ठ\s*(\d{1,4})/.exec(t) ?? /(?:ਕੁੱ?ਲ\s*)?ਪੰਨੇ\s*(\d{1,4})\s*[-–—]+\s*ਪੰਨਾ\s*(\d{1,4})/.exec(t);
  if (m) { out.total = Number(m[1]); out.page = Number(m[2]); return out; }
  m = /Total\s*Pages?\s*(\d{1,4})\s*[-–—]+\s*Page\s*(\d{1,4})/i.exec(t);
  if (m) { out.total = Number(m[1]); out.page = Number(m[2]); return out; }
  m = /page\s*(\d{1,4})\s*(?:of|\/)\s*(\d{1,4})/i.exec(t);
  if (m) { out.page = Number(m[1]); out.total = Number(m[2]); return out; }
  const tot = /(?:कुल\s*पृष्ठ|ਪੰਨੇ)\s*(\d{1,4})/.exec(t);
  if (tot) out.total = Number(tot[1]);
  const pg = /[-–—]\s*(?:पृष्ठ|ਪੰਨਾ)\s*(\d{1,4})\s*$/.exec(t) ?? /(?:पृष्ठ|ਪੰਨਾ)\s*(\d{1,4})\s*$/.exec(t);
  if (pg) out.page = Number(pg[1]);
  return out;
}

/** Reads the page number printed in the footer (bottom-right corner), upscaled for the small type. */
export async function readPrintedPage(pngPath: PageSource, dims: Dims, tpl: Template, workDir: string): Promise<FooterRead> {
  const frac = tpl.local.footerFraction ?? 0.045;
  const top = Math.round(dims.height * (1 - frac));
  const left = Math.round(dims.width * 0.5);
  const box = { left, top, width: dims.width - left, height: dims.height - top };
  const png = await pageSharp(pngPath).extract(box).resize({ width: box.width * 2, kernel: "lanczos3" }).greyscale().normalise()
    .extend({ top: 16, bottom: 16, left: 16, right: 16, background: "#fff" }).png().toBuffer();
  const [r] = await tesseractBatch([png], { langs: tpl.local.langs, psm: 7 }, workDir);
  return parseFooterText(r?.text ?? "");
}

export interface TopBoxes { serial: Rect | null; section: Rect | null }

/**
 * The small boxes printed along the top-left of a card (serial, and on supplement / deletion /
 * modification cards the section number), found from their own borders so the crops hold the
 * digits alone whatever the print size (A4 roll, oversized supplement). Null = not found.
 */
export async function detectTopBoxes(pngPath: PageSource, r: Rect): Promise<TopBoxes> {
  const w = Math.max(10, Math.round(r.width * 0.68));
  const h = Math.max(10, Math.round(r.height * 0.24));
  const { data } = await pageSharp(pngPath).extract({ left: r.left, top: r.top, width: w, height: h }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const dark = 150;
  // Vertical rules: columns dark over at least half the strip (a box is 12-15% of the card, the
  // strip 24%, so a box border covers 50-65% of it; a digit stroke reaches ~35%).
  const colDark = new Int32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[y * w + x] < dark) colDark[x]++;
  const rules: { x0: number; x1: number; full: boolean }[] = [];
  for (let x = 0; x < w; x++) {
    if (colDark[x] < h * 0.5) continue;
    const last = rules[rules.length - 1];
    if (last && x - last.x1 <= 2) { last.x1 = x; last.full = last.full || colDark[x] >= h * 0.95; }
    else rules.push({ x0: x, x1: x, full: colDark[x] >= h * 0.95 });
  }
  // Drop the card's own left border (dark over the whole strip) and anything too thick to be a rule.
  const xs = rules.filter((q) => !q.full && q.x0 > 2 && q.x1 - q.x0 < Math.max(6, r.width * 0.01));
  const boxes: Rect[] = [];
  for (let i = 0; i + 1 < xs.length && boxes.length < 2; i += 2) {
    const left = xs[i].x1 + 1, right = xs[i + 1].x0 - 1;
    if (right - left < r.width * 0.05 || right - left > r.width * 0.45) break;
    // Horizontal borders of this box: rows dark across most of its width but not across the whole
    // strip (that is the card's own top border).
    const rows: number[] = [];
    for (let y = 0; y < h; y++) {
      let d = 0, all = 0;
      for (let x = 0; x < w; x++) if (data[y * w + x] < dark) { all++; if (x >= left && x <= right) d++; }
      if (d >= (right - left) * 0.7 && all < w * 0.9) rows.push(y);
    }
    if (rows.length < 2) break;
    const top = rows[0] + 1, bottom = rows[rows.length - 1] - 1;
    if (bottom - top < r.height * 0.04) break;
    boxes.push({ left: r.left + left + 1, top: r.top + top + 1, width: Math.max(1, right - left - 2), height: Math.max(1, bottom - top - 2) });
  }
  return { serial: boxes[0] ?? null, section: boxes[1] ?? null };
}

/** Card rectangles for all detected bands (left-to-right, top-to-bottom). */
export async function cardRects(pngPath: PageSource, dims: Dims, bands: Band[], tpl: Template): Promise<Rect[]> {
  const rects: Rect[] = [];
  for (const b of bands) {
    const cols = await detectColumnBands(pngPath, dims, b, tpl);
    for (const c of cols) rects.push({ left: c.left, top: b.top, width: c.right - c.left, height: b.bottom - b.top });
  }
  return rects;
}

const latinInName = (s: string): boolean => /[A-Za-z]/.test(s);
/** Characters of the other script inside a name are OCR garbage. */
export const foreignInName = (s: string, script: Template["script"]): boolean => (script === "latin" ? /[ऀ-ॿ]/.test(s) : latinInName(s));

interface Read { v: string; conf: number }

/** Two reads of a name field: drop reads with garbage from the other script, prefer the confident one, reward agreement. */
export function voteName(a: Read, b: Read, script: Template["script"] = "devanagari"): Read {
  const ok = (r: Read): boolean => !!r.v && !foreignInName(r.v, script);
  const A = ok(a) ? a : null;
  const B = ok(b) ? b : null;
  if (A && B) {
    if (A.v === B.v) return { v: A.v, conf: Math.min(100, Math.max(A.conf, B.conf) + 5) };
    // Punjabi: the sparse read often loses a name's last word ("ਜਤਿੰਦਰਪਾਲ" for "ਜਤਿੰਦਰਪਾਲ ਸਿੰਘ"); when one read
    // is the other's words plus more, the longer one is the name.
    if (script === "gurmukhi") {
      const wa = A.v.split(/\s+/), wb = B.v.split(/\s+/);
      const head = (x: string[], y: string[]) => x.length < y.length && x.every((w, i) => w === y[i]);
      if (head(wa, wb)) return B;
      if (head(wb, wa)) return A;
    }
    return A.conf >= B.conf ? A : B;
  }
  return A ?? B ?? (a.v ? a : b); // keep a garbled read so the flags fire, rather than silently empty
}

/** Majority vote over EPIC reads; a lone pattern-matching read is accepted but never fully trusted. */
export function voteEpic(reads: Read[], tpl: Template): Read {
  const valid = reads.filter((r) => r.v && epicMatches(r.v, tpl));
  const counts = new Map<string, Read[]>();
  for (const r of valid) (counts.get(r.v) ?? counts.set(r.v, []).get(r.v)!).push(r);
  let best: Read[] | null = null;
  for (const group of counts.values()) if (!best || group.length > best.length || (group.length === best.length && Math.max(...group.map((r) => r.conf)) > Math.max(...best.map((r) => r.conf)))) best = group;
  if (best && best.length >= 2) return { v: best[0].v, conf: Math.max(...best.map((r) => r.conf)) };
  if (best) return { v: best[0].v, conf: Math.min(best[0].conf, 75) };
  const any = reads.filter((r) => r.v).sort((x, y) => y.conf - x.conf)[0];
  return any ? { v: any.v, conf: Math.min(any.conf, 50) } : { v: "", conf: 0 };
}

/** Merges the eng+hin body read (A: labels, digits) with the Hindi-only read (B: names). */
export function mergeBodies(A: BodyFields, B: BodyFields, script: Template["script"] = "devanagari"): BodyFields {
  const name = voteName({ v: A.nameHi, conf: A.nameConf }, { v: B.nameHi, conf: B.nameConf }, script);
  const rel = voteName({ v: A.relationNameHi, conf: A.relationConf }, { v: B.relationNameHi, conf: B.relationConf }, script);
  const ageFromA = A.age !== null;
  return {
    nameHi: name.v, nameConf: name.conf,
    relationTypeHi: A.relationTypeHi || B.relationTypeHi,
    relationNameHi: rel.v, relationConf: rel.conf,
    houseNo: A.houseNo || B.houseNo, houseConf: A.houseNo ? A.houseConf : B.houseConf,
    age: ageFromA ? A.age : B.age,
    genderHi: A.genderHi || B.genderHi,
    ageGenderConf: ageFromA ? (A.age === B.age && A.genderHi === B.genderHi ? Math.min(100, Math.max(A.ageGenderConf, B.ageGenderConf) + 5) : A.ageGenderConf) : B.ageGenderConf,
    deleted: A.deleted || B.deleted,
    ageLine: A.ageLine ?? B.ageLine,
  };
}

/**
 * Tesseract passes over every card on a page, all batched:
 *   EPIC 1x / 2x / 3x-binarised (eng, whitelist) -> majority vote
 *   serial box (digits) -> cross-checked with grid order by the caller
 *   body eng+hin (labels, digits) + body Hindi-only 2x (names) -> per-field vote
 *   age line re-read at 3x with a digit whitelist when the body read is unsure
 */
export async function localReadCards(pngPath: PageSource, rects: Rect[], tpl: Template, workDir: string, minConf: number): Promise<LocalCard[]> {
  if (rects.length === 0) return [];
  const L = tpl.local;
  const img = { clone: () => pageSharp(pngPath) }; // a fresh instance per crop (see pageSharp)
  const epicCrops: Buffer[] = [];
  const epicCrops2x: Buffer[] = [];
  const epicCrops3x: Buffer[] = [];
  const serialCrops: Buffer[] = [];
  const serialCrops3x: Buffer[] = [];
  const sectionCrops: Buffer[] = [];
  const sectionCrops4x: Buffer[] = [];
  const serialBoxFound: boolean[] = [];
  const bodyCrops: Buffer[] = [];
  const bodyCropsHi: Buffer[] = [];
  const stampScores: StampScore[] = [];
  const density = typeof pngPath === "string" ? await (async () => { const m = await sharp(pngPath).metadata(); return effectiveDensity(m.density, m.width ?? 0) ?? 300; })() : pngPath.density ?? 300;
  // Names are read a second time in the roll's own script only (eng+hin -> hin, eng+pan -> pan).
  const hindiOnly = L.langs.split("+").find((l) => l !== "eng") ?? L.langs;
  // Gurmukhi vowel signs above the headline (ਿ ੀ ੋ, tippi) touch the line above: as one block (psm 6)
  // tesseract merges the name and relation lines and drops both. Sparse text (psm 11) finds each line on its own.
  const bodyPsm = tpl.script === "gurmukhi" ? 11 : 6;
  for (const r of rects) {
    stampScores.push(await stampScore(pngPath, r, density));
    const e = sub(r, L.epicBox);
    epicCrops.push(await img.clone().extract(e).greyscale().png().toBuffer());
    epicCrops2x.push(await img.clone().extract(e).resize({ width: e.width * 2, kernel: "lanczos3" }).greyscale().normalise().png().toBuffer());
    epicCrops3x.push(await img.clone().extract(e).resize({ width: e.width * 3, kernel: "lanczos3" }).greyscale().normalise().threshold(165).png().toBuffer());
    // Serial / section box interiors only (the box borders confuse tesseract), found from the
    // borders themselves, else from the template; padded with white and upscaled.
    const found = await detectTopBoxes(pngPath, r);
    serialBoxFound.push(!!found.serial);
    // Box interiors with a margin off the borders (a border row left in the crop turns a "2" into a "1").
    const inner = (b: Rect): Rect => {
      const mx = Math.max(3, Math.round(b.height * 0.06)), my = Math.max(3, Math.round(b.height * 0.07));
      return { left: b.left + mx, top: b.top + my, width: Math.max(4, b.width - 2 * mx), height: Math.max(4, b.height - 2 * my) };
    };
    const sb = found.serial ? inner(found.serial) : sub(r, L.serialBox);
    const pad = { top: 16, bottom: 16, left: 24, right: 24, background: "#fff" };
    // Digits read best at 60-100 px tall: the A4 boxes (~45 px) are doubled, the oversized
    // supplement print (~100 px) is read as is (doubling it loses the leading digit).
    const scaleOf = (b: Rect): number => (b.height >= 70 ? 1 : b.height >= 40 ? 2 : 3);
    const up = (b: Rect, k: number) => (k > 1 ? img.clone().extract(b).resize({ width: b.width * k, kernel: "lanczos3" }) : img.clone().extract(b));
    serialCrops.push(await up(sb, scaleOf(sb)).greyscale().extend(pad).png().toBuffer());
    serialCrops3x.push(await up(sb, 2).greyscale().extend(pad).png().toBuffer());
    // A main-roll card has no section box: only a box found by its borders is read (twice: plain
    // and binarised at double scale, the small digit is faint on the oversized supplement print).
    const xb = found.section ? inner(found.section) : null;
    const blank = async () => sharp({ create: { width: 40, height: 20, channels: 3, background: "#fff" } }).png().toBuffer();
    sectionCrops.push(xb ? await up(xb, scaleOf(xb)).greyscale().extend(pad).png().toBuffer() : await blank());
    sectionCrops4x.push(xb ? await up(xb, scaleOf(xb) * 2).greyscale().normalise().threshold(160).extend(pad).png().toBuffer() : await blank());
    const bb = sub(r, L.bodyBox);
    bodyCrops.push(await img.clone().extract(bb).greyscale().png().toBuffer());
    bodyCropsHi.push(await img.clone().extract(bb).resize({ width: bb.width * 2, kernel: "lanczos3" }).greyscale().normalise().png().toBuffer());
  }
  const WL = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/";
  // The serial box is read twice: digits only (the serial itself) and with letters, for the marker a
  // deletion / modification card prints before the serial ("S2 144", "#2 93", "R 1084").
  const SWL = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ# ";
  const [epicRes, epic2xRes, epic3xRes, serialRes, serialAlnumRes, serialWordRes, sectionRes, section4xRes, bodyRes, bodyHiRes] = await Promise.all([
    tesseractBatch(epicCrops, { langs: "eng", psm: 7, whitelist: WL }, workDir),
    tesseractBatch(epicCrops2x, { langs: "eng", psm: 7, whitelist: WL }, workDir),
    tesseractBatch(epicCrops3x, { langs: "eng", psm: 7, whitelist: WL }, workDir),
    tesseractBatch(serialCrops, { langs: "eng", psm: 7, whitelist: "0123456789" }, workDir),
    tesseractBatch(serialCrops, { langs: "eng", psm: 7, whitelist: SWL }, workDir),
    tesseractBatch(serialCrops3x, { langs: "eng", psm: 8, whitelist: SWL.trim() }, workDir),
    tesseractBatch(sectionCrops, { langs: "eng", psm: 7, whitelist: "0123456789" }, workDir),
    tesseractBatch(sectionCrops4x, { langs: "eng", psm: 7, whitelist: "0123456789" }, workDir),
    tesseractBatch(bodyCrops, { langs: L.langs, psm: bodyPsm }, workDir),
    tesseractBatch(bodyCropsHi, { langs: hindiOnly, psm: bodyPsm }, workDir),
  ]);

  const empty: TessResult = { text: "", words: [], lines: [] };
  const bodies: BodyFields[] = rects.map((_, i) => {
    // The Hindi-only read ran on the 2x crop: bring its age-line box back to the 1x crop's pixels.
    const hi = parseCardBody(bodyHiRes[i] ?? empty, tpl);
    if (hi.ageLine) {
      const b = hi.ageLine;
      hi.ageLine = { x: Math.floor(b.x / 2), y: Math.floor(b.y / 2), w: Math.ceil(b.w / 2), h: Math.ceil(b.h / 2) };
    }
    return mergeBodies(parseCardBody(bodyRes[i] ?? empty, tpl), hi, tpl.script);
  });

  // Punjabi: cards still missing the name or the relation get a third read laid out as a column of
  // lines (psm 4), which finds some lines the sparse read lost; only missing fields are filled.
  if (tpl.script === "gurmukhi") {
    const redo = bodies.map((b, i) => (!b.nameHi || !b.relationNameHi ? i : -1)).filter((i) => i >= 0);
    const extra = await tesseractBatch(redo.map((i) => bodyCropsHi[i]), { langs: hindiOnly, psm: 4 }, workDir);
    redo.forEach((i, k) => {
      const x = parseCardBody(extra[k] ?? empty, tpl), b = bodies[i];
      if (!b.nameHi && x.nameHi) { b.nameHi = x.nameHi; b.nameConf = x.nameConf; }
      if (!b.relationNameHi && x.relationNameHi) { b.relationNameHi = x.relationNameHi; b.relationConf = x.relationConf; }
      if (!b.relationTypeHi && x.relationTypeHi) b.relationTypeHi = x.relationTypeHi;
    });
  }

  // Punjabi, last resort: cut the body into its printed lines and read each line alone, so the
  // layout step has no neighbouring line to merge it with.
  if (tpl.script === "gurmukhi") {
    const redo = bodies.map((b, i) => (!b.nameHi || !b.relationNameHi ? i : -1)).filter((i) => i >= 0);
    for (const i of redo) {
      const x = parseBodyLines(await readBodyLines(bodyCrops[i], hindiOnly, workDir), tpl), b = bodies[i];
      if (!b.nameHi && x.nameHi) { b.nameHi = x.nameHi; b.nameConf = x.nameConf; }
      if (!b.relationNameHi && x.relationNameHi) { b.relationNameHi = x.relationNameHi; b.relationConf = x.relationConf; }
      if (!b.relationTypeHi && x.relationTypeHi) b.relationTypeHi = x.relationTypeHi;
    }
  }

  // Second round: digits-only re-read of the age line where the body read is missing or unsure.
  const ageCandidates = bodies.map((b, i) => (b.ageLine && (b.age === null || b.ageGenderConf < 90) ? i : -1)).filter((i) => i >= 0);
  const ageJobs = (await Promise.all(
    ageCandidates.map(async (i) => {
      const box = bodies[i].ageLine!;
      const meta = await sharp(bodyCrops[i]).metadata();
      const left = Math.max(0, box.x - 4), top = Math.max(0, box.y - 4);
      const width = Math.min((meta.width ?? box.w) - left, box.w + 8), height = Math.min((meta.height ?? box.h) - top, box.h + 8);
      // A box that lies outside the crop would make sharp throw and fail the whole PDF: skip the re-read.
      if (width < 1 || height < 1) return null;
      const png = await sharp(bodyCrops[i]).extract({ left, top, width, height }).resize({ width: width * 3, kernel: "lanczos3" }).normalise()
        .extend({ top: 12, bottom: 12, left: 12, right: 12, background: "#fff" }).png().toBuffer();
      return { i, png };
    }),
  )).filter((j) => j !== null);
  const ageIdx = ageJobs.map((j) => j.i);
  const ageRes = await tesseractBatch(ageJobs.map((j) => j.png), { langs: "eng", psm: 7, whitelist: "0123456789 " }, workDir);
  ageIdx.forEach((i, k) => {
    const r = ageRes[k];
    const nums = (r?.text ?? "").split(/\s+/).map((s) => s.replace(/\D/g, "")).filter((s) => s.length >= 1 && s.length <= 3).map(Number).filter((n) => n >= 0 && n <= 120);
    if (!nums.length) return;
    const conf = r.words.length ? Math.min(...r.words.map((w) => w.conf)) : 0;
    const b = bodies[i];
    if (b.age === null) { b.age = nums[0]; b.ageGenderConf = Math.min(b.ageGenderConf || conf, conf); }
    else if (nums.includes(b.age)) b.ageGenderConf = Math.min(100, Math.max(b.ageGenderConf, conf));
    else if (conf > b.ageGenderConf + 10) { b.age = nums[0]; b.ageGenderConf = Math.min(conf, 80); }
  });

  const cards: LocalCard[] = [];
  for (let i = 0; i < rects.length; i++) {
    // A bordered cell that is not a card: no serial box along its top and no EPIC (the totals table
    // under a supplement list, a summary table row), or nothing voter-like at all.
    const probe = bodies[i];
    const epicText = parseEpicText(epicRes[i]?.text ?? "");
    const hasEpic = EPIC_RE.test(epicText);
    if (!hasEpic && !serialBoxFound[i]) continue;
    if (!hasEpic && !probe.nameHi.trim() && !probe.relationNameHi && probe.age === null && !probe.genderHi) continue;
    const epic = (() => {
      const reads = (process.env.OCR_EPIC_VOTE === "false" ? [epicRes[i]] : [epicRes[i], epic2xRes[i], epic3xRes[i]]).map((r) => ({ // OCR_EPIC_VOTE=false: single 1x read (ablation)
        v: normalizeEpic(parseEpicText(r?.text ?? "")).epic,
        conf: r?.words.length ? Math.min(...r.words.map((w) => w.conf)) : 0,
      }));
      const v = voteEpic(reads, tpl);
      return { epic: v.v, conf: v.conf };
    })();

    // Two words far apart in the box = marker and serial; a small gap is kerning inside one number.
    const sw = serialAlnumRes[i]?.words ?? [];
    const wideGap = sw.length >= 2 ? sw[sw.length - 1].x - (sw[sw.length - 2].x + sw[sw.length - 2].w) > Math.max(...sw.map((w) => w.h)) * 1.2 : true;
    const { serial, marker, supplementNo: markerSupplementNo } = parseSerialBox(serialAlnumRes[i]?.text ?? "", serialRes[i]?.text ?? "", serialWordRes[i]?.text ?? "", wideGap);
    const serialConf = serialRes[i]?.words.length ? Math.min(...serialRes[i].words.map((w) => w.conf)) : 0;
    const secReads = [sectionRes[i], section4xRes[i]].map((x) => ({ v: asciiDigits(x?.text ?? "").replace(/\D/g, ""), conf: x?.words.length ? Math.min(...x.words.map((w) => w.conf)) : 0 })).filter((x) => x.v.length >= 1 && x.v.length <= 3);
    const secBest = secReads.length === 2 && secReads[0].v === secReads[1].v ? secReads[0] : secReads.sort((x, y) => y.conf - x.conf)[0];
    const sectionNo = secBest ? String(Number(secBest.v)) : "";

    const body = bodies[i];

    const escalate: string[] = [];
    // Letters of the other script inside a name are OCR garbage ("ok सिंह", "fast"), always escalate.
    if (!epic.epic || !epicMatches(epic.epic, tpl)) escalate.push("epic_unreadable");
    else if (epic.conf < minConf * 100) escalate.push("epic_low_conf");
    if (!body.nameHi) escalate.push("name_unreadable");
    else if (foreignInName(body.nameHi, tpl.script)) escalate.push("name_garbled");
    else if (body.nameConf < minConf * 100) escalate.push("name_low_conf");
    if (body.relationNameHi && foreignInName(body.relationNameHi, tpl.script)) escalate.push("relation_name_garbled");
    if (body.relationTypeHi && !mapRelation(body.relationTypeHi, tpl)) escalate.push("relation_unknown");
    if (!body.relationTypeHi) escalate.push("relation_unreadable");
    else if (body.relationConf < minConf * 100 || !body.relationNameHi) escalate.push("relation_name_low_conf");
    if (body.age === null || body.age < 0 || body.age > 120) escalate.push("age_unreadable");
    if (!body.genderHi || !mapGender(body.genderHi, tpl)) escalate.push("gender_unreadable");
    else if (body.ageGenderConf < minConf * 100) escalate.push("age_gender_low_conf");
    // An unreadable serial box alone is not worth a model call: serials come from grid order.

    const key = [epic.conf, body.nameConf, body.relationConf, body.ageGenderConf].map((c) => c / 100);
    cards.push({
      rect: rects[i],
      index: i,
      serial, serialConf, marker, markerSupplementNo, sectionNo,
      epicNo: epic.epic, epicRaw: epicRes[i]?.text ?? "", epicConf: epic.conf,
      nameHi: body.nameHi, nameConf: body.nameConf,
      relationTypeHi: body.relationTypeHi, relationNameHi: body.relationNameHi, relationConf: body.relationConf,
      houseNo: body.houseNo, houseConf: body.houseConf,
      age: body.age, genderHi: body.genderHi, ageGenderConf: body.ageGenderConf,
      deleted: body.deleted || isStamped(stampScores[i], marker),
      stampBand: stampScores[i].band, stampResidBand: stampScores[i].residBand, stampInkBand: stampScores[i].inkBand,
      escalate,
      confidence: Math.max(0, Math.min(...key)),
    });
  }
  return cards;
}
