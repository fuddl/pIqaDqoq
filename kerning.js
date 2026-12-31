// Optical kerning: measures the outlines of every glyph pair (ligatures
// included) and writes the result into the font as a GPOS `kern` feature.
const opentype = require('opentype.js');

const DEFAULTS = {
  minGap: 80,       // closest two outlines may ever get, in font units
  meanGap: 115,     // desired average white space between two glyphs
  gapCap: 200,      // white space deeper than this doesn't count towards the average
  maxOverlap: 0.45, // how far a glyph may tuck into its neighbour (share of the narrower one)
};
const STEP = 10; // sampling resolution, in font units

// Evenly spaced points along the outline of a glyph
function sampleOutline(glyph) {
  const points = [];
  let start, pen;
  const lineTo = (x, y) => {
    const n = Math.max(1, Math.ceil(Math.hypot(x - pen.x, y - pen.y) / STEP));
    for (let i = 1; i <= n; i++) {
      points.push({ x: pen.x + (x - pen.x) * i / n, y: pen.y + (y - pen.y) * i / n });
    }
    pen = { x, y };
  };
  glyph.path.commands.forEach(c => {
    if (c.type === 'M') start = pen = { x: c.x, y: c.y };
    else if (c.type === 'L') lineTo(c.x, c.y);
    else if (c.type === 'Z') lineTo(start.x, start.y);
    else if (c.type === 'Q') {
      const from = pen;
      for (let i = 1; i <= 8; i++) {
        const t = i / 8, u = 1 - t;
        lineTo(u * u * from.x + 2 * u * t * c.x1 + t * t * c.x,
          u * u * from.y + 2 * u * t * c.y1 + t * t * c.y);
      }
    } else throw new Error(`Unsupported path command ${c.type}`);
  });
  return points;
}

// Leftmost and rightmost ink per horizontal band, plus overall extent
function measure(glyph) {
  const left = new Map(), right = new Map();
  let xMin = Infinity, xMax = -Infinity;
  sampleOutline(glyph).forEach(({ x, y }) => {
    const row = Math.round(y / STEP);
    left.set(row, Math.min(x, left.has(row) ? left.get(row) : Infinity));
    right.set(row, Math.max(x, right.has(row) ? right.get(row) : -Infinity));
    xMin = Math.min(xMin, x);
    xMax = Math.max(xMax, x);
  });
  return { left, right, xMin, xMax };
}

// Smallest distance between origins that keeps the outlines `gap` apart
function clearance(a, b, gap) {
  const reach = Math.floor(gap / STEP);
  let offset = -Infinity;
  a.right.forEach((x, row) => {
    for (let d = -reach; d <= reach; d++) {
      if (!b.left.has(row + d)) continue;
      const dx = Math.sqrt(gap * gap - d * d * STEP * STEP);
      offset = Math.max(offset, x + dx - b.left.get(row + d));
    }
  });
  return offset;
}

// Distance between origins at which the average white space equals `meanGap`
function opticalOffset(a, b, { meanGap, gapCap }) {
  const rows = [...a.right.keys()].filter(row => b.left.has(row));
  if (!rows.length) return -Infinity;
  const gaps = rows.map(row => b.left.get(row) - a.right.get(row));
  let low = -3000, high = 3000;
  while (high - low > 0.5) {
    const mid = (low + high) / 2;
    const mean = gaps.reduce((sum, g) => sum + Math.min(gapCap, g + mid), 0) / gaps.length;
    if (mean < meanGap) low = mid; else high = mid;
  }
  return high;
}

// matrix[a][b] = adjustment of a's advance width when followed by b
function computeKerning(glyphs, options) {
  const o = Object.assign({}, DEFAULTS, options);
  const shapes = glyphs.map(measure);
  const n = shapes.length;
  const table = fn => shapes.map(a => shapes.map(b => fn(a, b)));

  const clear = table((a, b) => clearance(a, b, o.minGap));
  const offsets = table((a, b) => {
    const narrower = Math.min(a.xMax - a.xMin, b.xMax - b.xMin);
    const tucked = a.xMax - b.xMin - o.maxOverlap * narrower;
    return Math.ceil(Math.max(clearance(a, b, o.minGap), opticalOffset(a, b, o), tucked));
  });

  // Glyphs that aren't adjacent may still collide across a small one between
  // them. Loosen pairs until the tightest possible text, of any length, is clear.
  for (let pass = 0; ; pass++) {
    if (pass > 100) throw new Error('Kerning did not converge');
    const dist = offsets.map(row => row.slice());
    const last = offsets.map((row, a) => row.map(() => a)); // glyph before b on the shortest path
    for (let k = 0; k < n; k++) for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) {
      if (dist[a][k] + dist[k][b] < dist[a][b]) {
        dist[a][b] = dist[a][k] + dist[k][b];
        last[a][b] = last[k][b];
      }
    }
    const extra = offsets.map(row => row.map(() => 0));
    let clean = true;
    for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) {
      const deficit = clear[a][b] - dist[a][b];
      if (deficit <= 0) continue;
      clean = false;
      const m = last[a][b];
      extra[m][b] = Math.max(extra[m][b], Math.ceil(deficit / 2));
      const before = last[a][m];
      extra[before][m] = Math.max(extra[before][m], Math.ceil(deficit / 2));
    }
    if (clean) break;
    for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) offsets[a][b] += extra[a][b];
  }

  return offsets.map((row, a) => row.map(offset => Math.round(offset - glyphs[a].advanceWidth)));
}

const u16 = (...values) => {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => buffer.writeUInt16BE(v & 0xFFFF, i * 2));
  return buffer;
};
const tag = s => Buffer.from(s, 'latin1');

// GPOS table with one class-based pair adjustment; every glyph is its own class
function buildGpos(indices, matrix) {
  const n = indices.length;
  const first = indices[0];
  const classDef = u16(1, first, n, ...indices.map((_, i) => i + 1));
  const coverage = u16(1, n, ...indices);
  const values = u16(...new Array(n + 1).fill(0), ...[].concat(...matrix.map(row => [0, ...row])));
  const coverageAt = 16 + values.length;
  const classAt = coverageAt + coverage.length;
  const pairPos = Buffer.concat([
    u16(2, coverageAt, 4 /* XAdvance */, 0, classAt, classAt, n + 1, n + 1),
    values, coverage, classDef,
  ]);
  if (classAt > 0xFFFF) throw new Error('Too many glyphs for a single kerning table');

  const langSys = u16(4, 0, 0, 0xFFFF, 1, 0); // Script table with a default LangSys
  const scripts = Buffer.concat([u16(2), tag('DFLT'), u16(14), tag('latn'), u16(14), langSys]);
  const features = Buffer.concat([u16(1), tag('kern'), u16(8), u16(0, 1, 0)]);
  const lookups = Buffer.concat([u16(1, 4), u16(2, 0, 1, 8), pairPos]);
  const featuresAt = 10 + scripts.length;
  return Buffer.concat([
    u16(1, 0, 10, featuresAt, featuresAt + features.length), scripts, features, lookups,
  ]);
}

function checksum(buffer) {
  let sum = 0;
  for (let i = 0; i < buffer.length; i += 4) sum = (sum + buffer.readUInt32BE(i)) >>> 0;
  return sum;
}

const pad = buffer => Buffer.concat([buffer, Buffer.alloc((4 - buffer.length % 4) % 4)]);

// Returns a copy of a TrueType font with one table added or replaced
function setTable(font, name, data) {
  const tables = [];
  for (let i = 0; i < font.readUInt16BE(4); i++) {
    const at = 12 + i * 16;
    const offset = font.readUInt32BE(at + 8);
    tables.push({
      name: font.toString('latin1', at, at + 4),
      data: Buffer.from(font.slice(offset, offset + font.readUInt32BE(at + 12))),
    });
  }
  const all = tables.filter(t => t.name !== name).concat({ name, data })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const head = all.find(t => t.name === 'head').data;
  head.writeUInt32BE(0, 8);

  const log = Math.floor(Math.log2(all.length));
  const range = 16 * 2 ** log;
  const header = Buffer.concat([font.slice(0, 4), u16(all.length, range, log, all.length * 16 - range)]);
  const directory = Buffer.alloc(all.length * 16);
  let offset = header.length + directory.length;
  const bodies = all.map((t, i) => {
    const body = pad(t.data);
    directory.write(t.name, i * 16, 'latin1');
    directory.writeUInt32BE(checksum(body), i * 16 + 4);
    directory.writeUInt32BE(offset, i * 16 + 8);
    directory.writeUInt32BE(t.data.length, i * 16 + 12);
    const at = offset;
    offset += body.length;
    return { at, body, name: t.name };
  });
  const result = Buffer.concat([header, directory, ...bodies.map(b => b.body)]);
  const headAt = bodies.find(b => b.name === 'head').at;
  result.writeUInt32BE((0xB1B0AFBA - checksum(result)) >>> 0, headAt + 8);
  return result;
}

// Takes and returns the contents of a .ttf file
function addKerning(ttf, options) {
  const font = opentype.parse(ttf.buffer.slice(ttf.byteOffset, ttf.byteOffset + ttf.length));
  const glyphs = [];
  for (let i = 0; i < font.glyphs.length; i++) {
    const glyph = font.glyphs.get(i);
    if (glyph.path.commands.length) glyphs.push(glyph);
  }
  const indices = glyphs.map(g => g.index);
  if (indices.some((index, i) => index !== indices[0] + i)) {
    throw new Error('Expected all glyphs with an outline to be consecutive');
  }
  return setTable(ttf, 'GPOS', buildGpos(indices, computeKerning(glyphs, options)));
}

module.exports = { addKerning };
