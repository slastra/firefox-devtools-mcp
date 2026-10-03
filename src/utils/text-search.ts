/**
 * Section-aware chunking and keyword ranking of page text, so a caller can
 * read the part of a long page that answers a question instead of all of it.
 */

export interface Heading {
  level: number;
  text: string;
}

export interface TextChunk {
  /** Position in the page, from 0 */
  index: number;
  /** Titles of the sections the chunk sits in, outermost first */
  path: string[];
  text: string;
}

export interface RankedChunk {
  chunk: TextChunk;
  score: number;
}

const TARGET_CHUNK = 900;
const MAX_LINE = 1800;
const MAX_HEADING_LINE = 200;

const normalize = (s: string): string =>
  s
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function splitLongLine(line: string): string[] {
  const sentences = line.match(/[^.!?]+(?:[.!?]+(?:\s+|$)|$)/g) ?? [line];
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && cur.length + s.length > TARGET_CHUNK) {
      out.push(cur.trim());
      cur = '';
    }
    cur += s;
    while (cur.length > MAX_LINE) {
      out.push(cur.slice(0, TARGET_CHUNK));
      cur = cur.slice(TARGET_CHUNK);
    }
  }
  if (cur.trim()) {
    out.push(cur.trim());
  }
  return out;
}

/**
 * Split rendered text into chunks of about TARGET_CHUNK characters at line
 * boundaries. A line that is one of the page's headings closes the current
 * chunk and opens a section, so a chunk never spans two sections and knows
 * which section it is in.
 */
export function chunkText(text: string, headings: Heading[] = []): TextChunk[] {
  const levels = new Map<string, number>();
  for (const h of headings) {
    const key = normalize(h.text);
    if (key && !levels.has(key)) {
      levels.set(key, h.level);
    }
  }

  const chunks: TextChunk[] = [];
  const stack: Heading[] = [];
  let lines: string[] = [];
  let size = 0;
  const flush = (): void => {
    if (lines.length > 0) {
      chunks.push({ index: chunks.length, path: stack.map((h) => h.text), text: lines.join('\n') });
    }
    lines = [];
    size = 0;
  };

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const level = line.length <= MAX_HEADING_LINE ? levels.get(normalize(line)) : undefined;
    if (level !== undefined) {
      flush();
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
        stack.pop();
      }
      stack.push({ level, text: normalize(line) });
      continue;
    }
    for (const piece of line.length > MAX_LINE ? splitLongLine(line) : [line]) {
      if (size > 0 && size + piece.length > TARGET_CHUNK) {
        flush();
      }
      lines.push(piece);
      size += piece.length + 1;
    }
  }
  flush();
  return chunks;
}

const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have how i if in ' +
    'into is it its me my of on or our so than that the their them then there these they this ' +
    'those to too was we were what when where which while who whom why will with would you your'
  ).split(' ')
);

function stem(word: string): string {
  if (word.length <= 3 || /^\d/.test(word)) {
    return word;
  }
  if (word.endsWith('ies') && word.length > 4) {
    return word.slice(0, -3) + 'y';
  }
  if (word.endsWith('sses')) {
    return word.slice(0, -2);
  }
  if (word.endsWith('ing') && word.length > 5) {
    return word.slice(0, -3);
  }
  if (word.endsWith('ed') && word.length > 4) {
    return word.slice(0, -2);
  }
  if (word.endsWith('es') && word.length > 4 && /(?:s|x|z|ch|sh)es$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) {
    return word.slice(0, -1);
  }
  return word;
}

export function tokenize(text: string): string[] {
  const words = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .match(/[\p{L}\p{N}]+/gu);
  return (words ?? []).filter((w) => !STOPWORDS.has(w)).map(stem);
}

/**
 * Rank chunks against a query with BM25. A chunk's section titles count as
 * part of its text, so a query naming a section finds the section.
 */
export function rankChunks(chunks: TextChunk[], query: string): RankedChunk[] {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || chunks.length === 0) {
    return [];
  }
  const docs = chunks.map((c) => tokenize(c.path.join(' ') + ' ' + c.text));
  const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const d of docs) {
    for (const t of new Set(d)) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }
  const k1 = 1.2;
  const b = 0.75;
  const ranked: RankedChunk[] = [];
  docs.forEach((d, i) => {
    const tf = new Map<string, number>();
    for (const t of d) {
      tf.set(t, (tf.get(t) ?? 0) + 1);
    }
    let score = 0;
    for (const t of terms) {
      const f = tf.get(t);
      if (!f) {
        continue;
      }
      const n = df.get(t)!;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg));
    }
    if (score > 0) {
      ranked.push({ chunk: chunks[i]!, score });
    }
  });
  return ranked.sort((x, y) => y.score - x.score);
}

/**
 * Parse "12", "12-14" or "12-" against a page of total chunks into an
 * inclusive range, clamped to the page.
 */
export function parseChunkRange(spec: string, total: number): [number, number] {
  const m = /^\s*(\d+)\s*(?:(-)\s*(\d*))?\s*$/.exec(spec);
  if (!m) {
    throw new Error(`chunks: expected a number or a range such as "12-14", got "${spec}"`);
  }
  const from = Number(m[1]);
  const to = m[2] ? (m[3] ? Number(m[3]) : total - 1) : from;
  if (from >= total) {
    throw new Error(
      `chunks: the text has ${total} chunks (0-${total - 1}); ${from} is past the end`
    );
  }
  return [from, Math.min(Math.max(from, to), total - 1)];
}
