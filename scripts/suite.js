// The book suite: try a book's binding, size, colours, finish and special finishes, drawn by the site's
// own renderer (books.js), then copy the settings for content/projects.json or save a still.
//
// The state is kept in this browser (localStorage), with any images dropped in (IndexedDB), so a reload
// carries on where you were. Changes to the book rebuild it; changes to the camera, the book's turn on
// the table and the table's colour only redraw it, so they follow the mouse.
import { supported, drawBook, adjustBook, pointOn, bookOn, stillOf, extentOf, spreadOf, turnTo, openState, grabLeaf, dragLeaf, dropLeaf, sideOn, providePages, pagePicture } from '/scripts/books.js';
import { shapeOf, pageOf, trimmed } from '/scripts/interior.js';

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const root = $('#suite'), stageEl = $('#stage'), bar = $('#progress');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const KEY = 'book-suite';
const ART = ['coverSrc', 'spineSrc', 'backSrc', 'wrapSrc'];
const DEF = { endpaper: '#f1ede4', headband: '#ebe4d4', elevation: 28, azimuth: 38, fill: { top: 0.72, angle: 0.8 }, span: 60 };
const BLANK = { title: 'The Title of the Book', publisher: 'Publisher', cover: '#2e3b52', ink: '#efe7d6', tint: '#dcd6ca', format: 'hardback', size: [156, 234, 32] };
const TRIMS = [['A format', 111, 178], ['B format', 129, 198], ['Demy', 138, 216], ['Royal', 156, 234],
  ['Pinched crown quarto', 171, 246], ['Crown quarto', 189, 246], ['', 210, 270], ['', 230, 290], ['', 240, 300]];
const FOILS = ['gold', 'silver', 'copper', 'bronze', 'rose'];
const FX_NAMES = { foil: 'Foil', emboss: 'Emboss', deboss: 'Deboss', varnish: 'Spot varnish' };
const HINTS = {
  top: 'Drag to turn the book. Click it to look closer. Scroll to zoom.',
  angle: 'Drag to move round the book. Click it to look closer. Scroll to zoom.',
  close: 'Drag to move round. Click to look somewhere else. Scroll to zoom.',
  open: 'Drag a page, or click it, to turn it. Drag elsewhere to move round. ← → turn too.',
};
const ALT = { top: 'Cover', angle: 'The spine and cover', close: 'Detail' };
// How the book is posed: the one chosen on its own (lying, standing, floating) or all of them together.
// Each has its usual camera, and a set the view it's best seen from first.
const POSES = {
  lie: { elevation: 28, azimuth: 38 }, stand: { elevation: 12, azimuth: 38 }, float: { elevation: 8, azimuth: 32 },
  row: { elevation: 12, azimuth: -30, set: 'The spines, in a row', mode: 'top' },
  pile: { elevation: 16, azimuth: 25, set: 'The books, in a pile', mode: 'angle' },
  grid: { elevation: 40, azimuth: 20, set: 'The covers, side by side', mode: 'top' },
};
const FLOATS = { // starting points for a floating book's tilt
  drift: { azimuth: 32, pitch: 10, roll: 9, turn: 0 }, back: { azimuth: 18, pitch: -28, roll: 14, turn: 0 },
  front: { azimuth: 0, pitch: 0, roll: -9, turn: 0 }, spine: { azimuth: 66, pitch: 12, roll: 12, turn: 0 },
};
const GAP_MOST = { row: 40, grid: 80 };
const MOST_BOOKS = 60;

let projects = [], state, files = {}; // files: slot → { name, url } for images dropped in

// ---------- State ----------

// A book's settings as the panel holds them: every option filled in, effects given ids. A jacket
// (true, or { flaps, case }) and a paperback's flaps (true or a width) become on/off, a flap width
// and the colour beneath the jacket.
function bookFrom(src) {
  const jk = src.jacket && typeof src.jacket === 'object' ? src.jacket : {};
  const b = {
    spine: 'round', board: 2500, finish: 'matt', endpaper: DEF.endpaper, headband: DEF.headband, table: 'plain', lettering: true, signature: 16, pages: null, paper: '', binding: 'sewn', card: 'white', scored: true, filler: true,
    ...structuredClone(src),
    effects: [].concat(src.effects ?? []).map(fxIn),
    layouts: [].concat(src.layouts ?? []).map(l => ({ ...l })),
    jacket: !!src.jacket, flaps: !!src.flaps,
    flapWidth: jk.flaps ?? (typeof src.flaps === 'number' ? src.flaps : src.flapWidth ?? 90),
    under: jk.case ?? src.under ?? src.cover,
  };
  // A book given only its bulk gets the extent a typical paper would give it, and 80 gsm paper of
  // the volume that makes the two agree. (One saved with an extent that makes no sense with its bulk,
  // before there was a paper, gets the extent the bulk gives instead.)
  const fromBulk = () => extentOf({ size: b.size, signature: b.signature });
  b.pages ||= fromBulk();
  if (b.vol == null) {
    b.gsm ??= 80;
    const um = () => b.caliper ?? b.size[2] * 1000 / leavesOf(b);
    if (b.caliper == null && (um() < 35 || um() > 250)) b.pages = fromBulk();
    b.vol = Math.round(um() * 100 / b.gsm) / 10;
    // Near enough a usual paper's volume, it's taken to be that paper, and the bulk follows it.
    const near = STOCKS.find(v => Math.abs(v - b.vol) <= 0.25);
    if (near) { b.vol = near; b.size[2] = bulkOf(b); }
  }
  delete b.caliper;
  return b;
}
// The bulk is the text block's leaves (extent ÷ 2, in whole signatures) × a leaf's thickness, which
// is the paper's weight × its volume ÷ 10 (µm). Volume is how bulky a paper is for its weight.
const STOCKS = [8, 9.5, 11, 13, 15, 17.5]; // the volumes of the paper types offered (suite/index.html)
const leavesOf = b => extentOf({ size: b.size, signature: b.signature, pages: b.pages }) / 2;
const caliperOf = b => b.gsm * b.vol / 10; // µm
const bulkOf = b => Math.round(leavesOf(b) * caliperOf(b) / 100) / 10; // mm, to 0.1
function setBulk() {
  const b = state.book;
  b.size[2] = bulkOf(b);
  setVal('d', b.size[2]);
  syncPages();
}
// The pages' colour: as chosen, or left to the renderer; but art paper is white.
const paperOf = b => b.paper || (b.vol < 10 ? 'white' : '');
// The paper type whose volume this is, or "Other" with the volume a bulk typed in gave.
function syncStock() {
  const b = state.book, sel = field('stock')[0], known = [...sel.options].find(o => o.value !== 'other' && Math.abs(+o.value - b.vol) < 0.05);
  $('#stock-other').textContent = known ? 'Other' : `Other, vol ${b.vol}`;
  sel.value = known ? known.value : 'other';
}
// From projects.json, or as the panel saved it last time (with an id, and "custom" for a colour of its own).
function fxIn(e) {
  const named = !e.colour || e.colour === 'custom' || FOILS.includes(e.colour);
  return {
    id: e.id ?? Math.random().toString(36).slice(2, 9), type: e.type,
    on: e.src || e.on === 'mask' ? 'mask' : Array.isArray(e.on) ? 'lettering' : e.on ?? 'title', panel: e.panel ?? '', src: e.src,
    colour: named ? e.colour ?? 'gold' : 'custom', custom: e.custom ?? (named ? '#c9a45c' : e.colour),
    matt: !!e.matt, depth: e.depth ?? 0.4, blind: !!e.blind, raised: !!e.raised,
  };
}
const project = slug => projects.find(p => p.slug === slug);
const presetBook = slug => {
  const p = project(slug);
  return p ? bookFrom({ title: p.title, publisher: p.publisher, cover: p.cover, ink: p.ink, tint: p.tint, ...p.book }) : bookFrom(BLANK);
};
// The books, the one being edited (sel), the view and the size to save at. `book` is the one being edited.
const makeState = (books, sel, view, out) => ({
  books, sel: clamp(sel || 0, 0, books.length - 1), view, out,
  get book() { return this.books[this.sel]; }, set book(b) { this.books[this.sel] = b; },
  get from() { return this.book.from ?? ''; }, set from(slug) { this.book.from = slug; },
});
const isSet = () => !!POSES[state.view.pose].set;
const freshArrange = () => ({ loose: { row: 0, pile: 0.35, grid: 0 }, gap: { row: 0.3, grid: 25 }, cols: 0 });
const freshView = () => ({ mode: 'top', elevation: DEF.elevation, azimuth: DEF.azimuth, turn: 0, fill: { ...DEF.fill }, span: DEF.span, focus: null, frame: '4/3', pose: 'lie', float: { lift: 40, pitch: 10, roll: 9 }, arrange: freshArrange(), open: 0, render: 'quick' });


// An image dropped in is kept as "file:<slot>"; anything else is a URL on the site.
const url = src => src?.startsWith('file:') ? files[src.slice(5)]?.url : src;
const fxById = id => state.book.effects.find(e => e.id === id);

// The renderer's settings for a book.
function bookSettings(b) {
  const hard = b.format === 'hardback', [w, h, d] = b.size;
  const p = {
    title: b.title, publisher: b.publisher, cover: b.cover, ink: b.ink, tint: b.tint, format: b.format,
    size: [clamp(w, 40, 500), clamp(h, 60, 600), clamp(d, 2, 120)],
  };
  if (b.finish !== 'matt') p.finish = b.finish;
  if (hard) Object.assign(p, { spine: b.spine, board: b.board, endpaper: b.endpaper, headband: b.headband });
  else if (b.binding === 'perfect') p.binding = 'perfect';
  if (!hard) { if (b.card === 'dyed') p.card = 'dyed'; if (!b.scored) p.scored = false; }
  if (b.jacket) p.jacket = { flaps: b.flapWidth, case: b.under };
  else if (!hard && b.flaps) p.flaps = b.flapWidth;
  if (b.table === 'paper') p.table = 'paper';
  if (!b.lettering) p.lettering = false;
  if (b.signature && b.signature !== 16) p.signature = b.signature;
  if (b.pages) p.pages = b.pages;
  if (paperOf(b)) p.paper = paperOf(b);
  for (const k of ART) if (url(b[k])) p[k] = url(b[k]);
  const fx = b.effects.map(e => fxOut(e, url)).filter(Boolean);
  if (fx.length) p.effects = fx;
  const pages = layoutsOf(b);
  if (pages.length) p.layouts = pages;
  if (!b.filler) p.filler = false;
  return p;
}
// Where a book's real pages fall: { page, src, spread } for each. The PDF's follow on from its first, each
// a page or (twice as wide) a spread, which starts on a left-hand page; images laid on a page go over it.
function layoutsOf(b) {
  const out = [], it = b.interior, file = files[it?.src.slice(5)], most = 2 * leavesOf(b);
  if (file && it.shape) {
    let page = it.first;
    for (let i = 1; i <= it.shape.n && page <= most; i++) {
      const spread = isSpread(b, i === 1 ? it.shape.first : i === it.shape.n ? it.shape.last : it.shape.mid);
      if (spread && page % 2) page++;
      out.push({ page, src: `pdf:${it.src.slice(5)}#${i}`, ...(spread && { spread }) });
      page += spread ? 2 : 1;
    }
  }
  for (const { page, src, spread } of b.layouts) if (url(src)) out.push({ page, src: url(src), ...(spread && { spread }) });
  return out;
}
const isSpread = (b, [w, h]) => w / h > 1.5 * b.size[0] / b.size[1];
providePages((src, want) => {
  const [, key, i] = /^pdf:(.+)#(\d+)$/.exec(src) ?? [];
  return key ? files[key] ? pageOf(key, files[key].blob, +i, want) : Promise.reject(new Error('the PDF is gone')) : null;
});
// A book's settings but for what it's set down on, which a set of books shares.
const inSet = ({ tint, table, ...p }) => p;
// How a set is laid out, as the renderer takes it.
function arrangement() {
  const { pose, arrange: a } = state.view, o = { as: pose, loose: a.loose[pose] };
  if (pose in a.gap) o.gap = a.gap[pose];
  if (pose === 'grid' && a.cols) o.cols = a.cols;
  return o;
}

// The renderer's settings: everything the picture is drawn from.
function settings() {
  const b = state.book, v = state.view, set = isSet();
  const p = set ? { books: state.books.map(b => inSet(bookSettings(b))), arrange: arrangement(), tint: b.tint } : bookSettings(b);
  if (set && b.table === 'paper') p.table = 'paper';
  if (v.pose === 'stand') p.stand = true;
  if (v.pose === 'float') p.float = { ...v.float };
  if (!set && v.open > 0) p.open = v.open;
  if (v.render === 'path') p.render = 'path';
  if (v.mode !== 'top') Object.assign(p, { view: 'angle', elevation: v.elevation, azimuth: v.azimuth });
  if (v.mode === 'close') {
    p.span = v.span;
    if (v.focus) p.focus = v.focus;
    if (set) p.focusOn = state.sel;
  } else p.fill = v.fill[v.mode];
  if (v.turn) p.angle = v.turn * Math.PI / 180;
  return p;
}

// One special finish as the renderer (or projects.json) takes it; src(token) turns a mask into a URL or path.
function fxOut(e, src) {
  const o = { type: e.type };
  if (e.on === 'mask') {
    const s = e.src && src(e.src);
    if (!s) return null;
    o.src = s;
    o.panel = e.panel || (state.book.wrapSrc ? 'wrap' : 'front');
  } else {
    o.on = e.on;
    if (e.panel) o.panel = e.panel;
  }
  if (e.type === 'foil') { o.colour = e.colour === 'custom' ? e.custom : e.colour; if (e.matt) o.matt = true; }
  if (e.type === 'emboss' || e.type === 'deboss') { if (e.depth !== 0.4) o.depth = e.depth; if (e.blind) o.blind = true; }
  if (e.type === 'varnish' && e.raised) o.raised = true;
  return o;
}

// What can change without rebuilding the book, and a key for everything else.
const adjustables = p => ({ elevation: p.elevation ?? DEF.elevation, azimuth: p.azimuth ?? DEF.azimuth, fill: p.fill, span: p.span, angle: p.angle ?? 0, tint: p.tint, render: p.render ?? null, float: p.float, arrange: p.arrange });
// An open book turns its pages without being rebuilt: only opening and closing it rebuilds.
const shapeKey = p => JSON.stringify({ ...p, elevation: 0, azimuth: 0, fill: 0, angle: 0, tint: 0, open: p.open > 0, render: 0, float: !!p.float, arrange: p.arrange?.as });

const persist = (() => {
  let t;
  return () => { clearTimeout(t); t = setTimeout(() => localStorage.setItem(KEY, JSON.stringify(state)), 250); };
})();

// ---------- Images dropped in, kept in IndexedDB ----------
let dbp;
const db = () => dbp ??= new Promise((res, rej) => {
  const r = indexedDB.open(KEY, 1);
  r.onupgradeneeded = () => r.result.createObjectStore('files');
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function idb(mode, fn) {
  const t = (await db()).transaction('files', mode), q = fn(t.objectStore('files'));
  return new Promise((res, rej) => { t.oncomplete = () => res(q.result); t.onerror = () => rej(t.error); });
}
const store = { put: (k, v) => idb('readwrite', s => s.put(v, k)), get: k => idb('readonly', s => s.get(k)), del: k => idb('readwrite', s => s.delete(k)), keys: () => idb('readonly', s => s.getAllKeys()) };

// Which images the books use. Each is kept under a key of its own, so that books can share one.
function slotsInUse() {
  const used = new Set();
  for (const b of state.books) for (const src of [...ART.map(k => b[k]), ...b.effects.map(e => e.src), ...b.layouts.map(l => l.src), b.interior?.src]) if (src?.startsWith('file:')) used.add(src.slice(5));
  return used;
}
function forgetUnused() {
  const used = slotsInUse();
  for (const k of Object.keys(files)) if (!used.has(k)) { URL.revokeObjectURL(files[k].url); delete files[k]; store.del(k).catch(() => {}); }
}

// Keep a file dropped in, under a new key.
function keep(name, file) {
  const key = `${name}-${Math.random().toString(36).slice(2, 9)}`;
  files[key] = { name: file.name, url: URL.createObjectURL(file), blob: file };
  store.put(key, { name: file.name, blob: file }).catch(() => status(`${file.name} won’t be kept after a reload: the browser’s storage is full or off.`));
  return `file:${key}`;
}
async function setFile(slot, file) {
  if (!file?.type.startsWith('image/')) return status('That isn’t an image.');
  const src = keep(slot, file);
  if (slot.startsWith('mask-')) { const e = fxById(slot.slice(5)); if (e) e.src = src; } else state.book[slot] = src;
  forgetUnused();
  syncSlots();
  update(true);
}
function clearSlot(slot) {
  if (slot.startsWith('mask-')) { const e = fxById(slot.slice(5)); if (e) delete e.src; } else delete state.book[slot];
  forgetUnused();
  syncSlots();
  update(true);
}

// ---------- Drawing ----------
let lastKey = null, lastAdj = null, timer = 0, building = false, again = false;

// After any change: redraw at once what can be redrawn, and rebuild the book (soon, or after a pause
// while a slider or colour is still moving) if it has to be.
function update(soon = false) {
  persist();
  writeOut();
  const b = state.book;
  $('#whole').textContent = wholeBook(b);
  stageEl.style.setProperty('--tint', state.book.tint);
  if (!canDraw) return;
  const p = settings(), adj = JSON.stringify(adjustables(p));
  if (adj !== lastAdj) { lastAdj = adj; adjustBook(stageEl, adjustables(p)); }
  if (shapeKey(p) !== lastKey) { clearTimeout(timer); timer = setTimeout(rebuild, soon ? 0 : 160); }
}

async function rebuild() {
  if (building) { again = true; return; }
  building = true;
  try {
    do {
      again = false;
      const p = settings(), built = JSON.stringify(adjustables(p));
      lastKey = shapeKey(p);
      await drawBook(stageEl, p, progress);
      // The camera may have moved while it was building: bring the new book up to date.
      const now = adjustables(settings());
      if (JSON.stringify(now) !== built) adjustBook(stageEl, now);
      lastAdj = JSON.stringify(now);
    } while (again || shapeKey(settings()) !== lastKey);
    status(startedSet ? 'Added four books to start a series.' : '');
    startedSet = false;
  } catch (err) {
    console.error(err);
    lastKey = null;
    status(`The book couldn’t be drawn: ${err.message}`);
  }
  building = false;
}

function progress(k, of) {
  bar.style.transform = `scaleX(${k / of})`;
  bar.classList.toggle('done', k >= of);
}

const status = text => { $('#status').textContent = text; };

// ---------- The panel ----------
const field = name => $$(`[name="${name}"]`, root);
function setVal(name, v) {
  for (const el of field(name)) {
    if (el.type === 'radio') el.checked = el.value === String(v);
    else if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v;
  }
}

function syncForm() {
  const b = state.book, v = state.view;
  syncBooks();
  root.dataset.format = b.format;
  root.dataset.jacket = b.jacket ? 'on' : 'off';
  root.dataset.flaps = b.flaps ? 'on' : 'off';
  setVal('jacket', root.dataset.jacket);
  setVal('flaps', root.dataset.flaps);
  setVal('flapWidth', b.flapWidth);
  setVal('scored', b.scored ? 'on' : 'off');
  setVal('under', b.under);
  setVal('board', String(b.board));
  setVal('from', state.from);
  for (const k of ['title', 'publisher', 'format', 'spine', 'binding', 'card', 'finish', 'cover', 'ink', 'endpaper', 'tint']) setVal(k, b[k]);
  setVal('lettering', b.lettering);
  setVal('paper', b.table === 'paper');
  // With no headband, the colours it had are kept (hbKept) for when it's put back.
  const none = b.headband === false, hb = [].concat(none ? b.hbKept ?? DEF.headband : b.headband);
  setVal('nohb', none);
  for (const n of ['hb1', 'hb2', 'striped']) field(n)[0].disabled = none;
  setVal('hb1', hb[0]);
  setVal('hb2', hb[1] ?? hb[0]);
  setVal('striped', hb.length > 1);
  b.size.forEach((x, i) => setVal('whd'[i], x));
  syncTrim();
  setVal('frame', v.frame);
  setVal('render', v.render ?? 'quick');
  setVal('outsize', state.out);
  setVal('signature', String(b.signature ?? 16));
  setVal('pages', b.pages);
  setVal('gsm', b.gsm);
  setVal('shade', b.paper);
  syncStock();
  syncPages();
  syncCamera();
  renderEffects();
  syncSlots();
}

function syncTrim() {
  const [w, h] = state.book.size, i = TRIMS.findIndex(t => t[1] === w && t[2] === h);
  setVal('trim', i < 0 ? 'custom' : i);
}

function syncCamera() {
  const v = state.view;
  root.dataset.mode = v.mode;
  root.dataset.pose = v.pose;
  root.dataset.set = isSet() ? 'yes' : 'no';
  setVal('pose', v.pose);
  $('#from').textContent = v.pose === 'lie' || v.pose === 'grid' ? 'From above' : 'Front on';
  for (const k of ['pitch', 'roll', 'lift']) setVal(k, v.float[k]);
  setVal('loose', Math.round((v.arrange.loose[v.pose] ?? 0) * 100));
  if (v.pose in GAP_MOST) { field('gap')[0].max = GAP_MOST[v.pose]; setVal('gap', v.arrange.gap[v.pose]); }
  setVal('cols', v.arrange.cols);
  setVal('mode', v.mode);
  setVal('elevation', v.elevation);
  setVal('azimuth', v.azimuth);
  setVal('turn', v.turn);
  setVal('zoom', zoomValue());
  $('#hint').textContent = hint();
  const [a, b] = v.frame.split('/').map(Number);
  stageEl.style.setProperty('--ratio', v.frame);
  stageEl.style.setProperty('--r', a / b);
  syncOutputs(root);
}

function hint() {
  const { mode, open, pose } = state.view;
  if (isSet()) return mode === 'close' ? HINTS.close : 'Drag to move round. Click a book to choose it. Scroll to zoom.';
  if (open > 0) return HINTS.open;
  return pose === 'float' && mode !== 'close' ? 'Drag to turn and tilt the book. Click it to look closer. Scroll to zoom.' : HINTS[mode];
}

// The values beside the sliders.
function syncOutputs(scope) {
  const v = state.view, say = {
    elevation: `${v.elevation}°`, azimuth: `${v.azimuth}°`, turn: `${v.turn}°`,
    pitch: `${v.float.pitch}°`, roll: `${v.float.roll}°`, lift: `${v.float.lift} mm`,
    loose: `${Math.round((v.arrange.loose[v.pose] ?? 0) * 100)}%`, gap: `${v.arrange.gap[v.pose] ?? 0} mm`,
    zoom: v.mode === 'close' ? `${v.span} mm` : `${Math.round(v.fill[v.mode] * 100)}%`,
  };
  for (const o of $$('output[data-for]', scope)) o.textContent = say[o.dataset.for];
  for (const card of scope.matches('.fx') ? [scope] : $$('.fx', scope)) $('output', card).textContent = `${(+$('[data-k="depth"]', card).value).toFixed(2)} mm`;
}

// Zoom: how much of the frame the book fills, or for a close-up how many mm the frame shows (12 to 200).
const zoomValue = () => {
  const v = state.view;
  return v.mode === 'close' ? Math.round(100 * Math.log(200 / v.span) / Math.log(200 / 12)) : Math.round((v.fill[v.mode] - 0.3) / 0.68 * 100);
};
function zoomTo(z) {
  const v = state.view;
  if (v.mode === 'close') v.span = Math.round(200 * (12 / 200) ** (z / 100));
  else v.fill[v.mode] = +(0.3 + 0.68 * z / 100).toFixed(3);
}

// A close-up starts on the title, on the front cover.
function defaultFocus() {
  const [w, h, d] = state.book.size;
  return [Math.round(-0.14 * w), Math.round(h / 2 - 0.17 * w), Math.round(d / 2)];
}
function setMode(mode) {
  state.view.mode = mode;
  if (mode === 'close' && !state.view.focus && !isSet()) state.view.focus = defaultFocus();
  syncCamera();
}

function chooseBook(slug) {
  const { tint, table } = state.book;
  state.book = presetBook(slug);
  state.from = slug;
  if (state.books.length > 1) Object.assign(state.book, { tint, table }); // they share a table
  lookAway();
  forgetUnused();
  syncForm();
  update(true);
}
// The picture is of something else now: a close-up of where the last book was makes no sense.
function lookAway() {
  const v = state.view;
  v.focus = null;
  if (v.mode === 'close' && !isSet()) v.mode = 'angle';
}

// ---------- Several books, and how they're posed ----------
function syncBooks() {
  $('#books').replaceChildren(...state.books.map((b, i) => {
    const li = document.createElement('li'), btn = Object.assign(document.createElement('button'), { type: 'button', className: 'book-chip', title: b.title });
    btn.dataset.pick = i;
    btn.setAttribute('aria-pressed', i === state.sel);
    const sw = Object.assign(document.createElement('span'), { className: 'book-swatch' }), art = url(b.coverSrc) ?? url(b.wrapSrc);
    sw.style.background = b.cover;
    if (art) sw.style.backgroundImage = `url("${art}")`;
    btn.append(sw, Object.assign(document.createElement('span'), { textContent: b.title || 'Untitled' }));
    li.append(btn);
    return li;
  }));
  const n = state.books.length;
  $('#book-add').disabled = n >= MOST_BOOKS;
  $('#book-remove').disabled = n < 2;
  $('#book-back').disabled = state.sel === 0;
  $('#book-on').disabled = state.sel === n - 1;
  $('#book-match').hidden = n < 2;
}
function pickBook(i) {
  if (i === state.sel || !state.books[i]) return;
  state.sel = i;
  state.view.open = 0;
  lookAway();
  syncForm();
  update(true);
}
function addBook() { // another like this one, after it
  state.books.splice(state.sel + 1, 0, structuredClone(state.book));
  pickBook(state.sel + 1);
}
function removeBook() {
  state.books.splice(state.sel, 1);
  state.sel = Math.min(state.sel, state.books.length - 1);
  state.view.open = 0;
  lookAway();
  forgetUnused();
  syncForm();
  update(true);
}
function moveBook(by) {
  const { books, sel } = state;
  [books[sel], books[sel + by]] = [books[sel + by], books[sel]];
  state.sel += by;
  state.view.focus = null;
  syncBooks();
  update(true);
}
// Make every other book the same size and make as this one; its words, colours and art stay its own.
const MAKE = ['format', 'size', 'spine', 'binding', 'board', 'card', 'scored', 'finish', 'signature', 'pages', 'gsm', 'vol', 'paper', 'jacket', 'flaps', 'flapWidth', 'endpaper', 'headband', 'lettering'];
function matchBooks() {
  const b = state.book, fx = b.effects.filter(e => e.on !== 'mask');
  for (const o of state.books) {
    if (o === b) continue;
    for (const k of MAKE) o[k] = structuredClone(b[k]);
    o.effects = [...o.effects.filter(e => e.on === 'mask'), ...structuredClone(fx)];
  }
  update(true);
  status('The other books are now made like this one.');
}
// A colour, its hue moved round.
function hueBy(hex, deg) {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255), hi = Math.max(...c), lo = Math.min(...c), d = hi - lo, l = (hi + lo) / 2;
  const sat = Math.max(0.4, d ? d / (1 - Math.abs(2 * l - 1)) : 0), h = d ? (hi === c[0] ? (c[1] - c[2]) / d + 6 : hi === c[1] ? (c[2] - c[0]) / d + 2 : (c[0] - c[1]) / d + 4) * 60 : 0;
  const at = n => { const k = (n + (h + deg + 360) / 30) % 12; return Math.round(255 * (l - sat * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
  return '#' + [0, 8, 4].map(n => at(n).toString(16).padStart(2, '0')).join('');
}
function setPose(pose) {
  const v = state.view, was = POSES[v.pose], now = POSES[pose];
  v.pose = pose;
  // A set starts from where it's best seen. Between a book's own poses, only a camera left as it usually
  // is goes to where it usually is for the new one.
  for (const k of ['elevation', 'azimuth']) if (now.set || was.set || v[k] === was[k]) v[k] = now[k];
  if (now.set || was.set) v.turn = 0;
  v.focus = null;
  if (now.set) {
    if (!was.set && v.mode !== 'close') v.mode = now.mode;
    if (state.books.length === 1) { // something to start a series from
      const b = state.book;
      for (const deg of [150, 40, 200, 95]) {
        const c = structuredClone(b);
        c.cover = hueBy(b.cover, deg);
        if (b.under === b.cover) c.under = c.cover;
        state.books.push(c);
      }
      startedSet = true;
    }
  } else if (v.mode === 'close') v.focus = defaultFocus();
  syncForm();
  update(true);
}
let startedSet = false; // say so, once they're drawn

function onInput(e) {
  const el = e.target;
  if (el.type === 'file' || el.dataset.layout || el.closest('#fx-tpl')) return;
  if (el.closest('.fx')) return onFx(el);
  if (el.name === 'title' || el.name === 'cover') queueMicrotask(syncBooks); // once it's changed
  const b = state.book, v = state.view, val = el.type === 'checkbox' ? el.checked : el.value;
  switch (el.name) {
    case 'from': return chooseBook(val);
    case 'title': case 'publisher': case 'cover': case 'ink': case 'endpaper': case 'spine': case 'binding': case 'card': case 'finish': b[el.name] = val; break;
    case 'scored': b.scored = val === 'on'; break;
    case 'lettering': b.lettering = val; break;
    case 'filler': b.filler = !val; break;
    case 'first': if (b.interior && +val >= 1) b.interior.first = Math.round(+val); break;
    case 'format': b.format = val; root.dataset.format = val; renderEffects(); break; // renderEffects also relabels the slots
    case 'jacket': case 'flaps': b[el.name] = val === 'on'; root.dataset[el.name] = val; renderEffects(); break;
    case 'flapWidth': if (+val >= 20) b.flapWidth = +val; break;
    case 'under': b.under = val; break;
    case 'board': b.board = +val; break;
    case 'trim': { const t = TRIMS[val]; if (t) { b.size = [t[1], t[2], b.size[2]]; setVal('w', t[1]); setVal('h', t[2]); } break; }
    case 'w': case 'h': if (+val > 0) { b.size['wh'.indexOf(el.name)] = +val; syncTrim(); } break;
    // A bulk typed in (as a printer quotes it) sets the paper thickness; extent or paper sets the bulk.
    case 'd': if (+val > 0) { b.size[2] = +val; b.vol = Math.round(+val * 1e5 / (leavesOf(b) * b.gsm)) / 10; syncStock(); syncPages(); } break;
    case 'pages': if (+val >= 8) { b.pages = +val; setBulk(); } break;
    case 'gsm': if (+val > 0) { b.gsm = +val; setBulk(); } break;
    case 'stock': if (val !== 'other') { b.vol = +val; syncStock(); setBulk(); } break;
    case 'shade': b.paper = val; break;
    case 'signature': b.signature = +val; setBulk(); break;
    case 'hb1': case 'hb2': case 'striped': case 'nohb': {
      const [one, two, striped, none] = ['hb1', 'hb2', 'striped', 'nohb'].map(n => field(n)[0]);
      const colours = striped.checked ? [one.value, two.value] : one.value;
      b.headband = none.checked ? false : colours;
      if (none.checked) b.hbKept = colours;
      for (const el of [one, two, striped]) el.disabled = none.checked;
      break;
    }
    case 'tint': for (const o of state.books) o.tint = val; break;
    case 'paper': for (const o of state.books) o.table = val ? 'paper' : 'plain'; break;
    case 'pose': return setPose(val);
    case 'pitch': case 'roll': case 'lift': v.float[el.name] = +val; break;
    case 'loose': v.arrange.loose[v.pose] = +val / 100; break;
    case 'gap': v.arrange.gap[v.pose] = +val; break;
    case 'cols': v.arrange.cols = +val; break;
    case 'mode': setMode(val); break;
    case 'frame': v.frame = val; syncCamera(); break;
    case 'render': v.render = val; break;
    case 'elevation': case 'azimuth': case 'turn': v[el.name] = +val; break;
    case 'zoom': zoomTo(+val); break;
    case 'outsize': state.out = +val; break;
    default: return;
  }
  syncOutputs(root);
  update(['select-one', 'radio', 'checkbox'].includes(el.type));
}

// ---------- Special finishes ----------
function renderEffects() {
  $('#effects').replaceChildren(...state.book.effects.map(fxCard));
  syncFxNotes();
  syncSlots();
}

function fxCard(e) {
  const card = $('#fx-tpl').content.firstElementChild.cloneNode(true);
  Object.assign(card.dataset, { id: e.id, type: e.type, on: e.on, colour: e.colour });
  $('.fx-name', card).textContent = FX_NAMES[e.type];
  card.setAttribute('aria-label', FX_NAMES[e.type]);
  $('.slot', card).dataset.slot = `mask-${e.id}`;
  panelOptions(card, e);
  for (const el of $$('[data-k]', card)) {
    const v = e[el.dataset.k];
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v ?? '';
  }
  syncOutputs(card);
  return card;
}

// Lettering can be finished on any panel or all of them; a mask covers one panel, or the whole cover (as a
// case always can be; a paperback, when it has whole-cover art to match).
function panelOptions(card, e) {
  const b = state.book, wrap = b.wrapSrc, sheet = b.format === 'hardback' || b.jacket || b.flaps;
  const opts = e.on === 'mask'
    ? [['front', 'Front'], ['spine', 'Spine'], ['back', 'Back'], ...(sheet || wrap ? [['wrap', wholeName()]] : [])]
    : [['', 'Every panel'], ['front', 'Front'], ['spine', 'Spine']];
  const sel = $('[data-k="panel"]', card);
  sel.replaceChildren(...opts.map(([value, text]) => new Option(text, value)));
  if (!opts.some(([value]) => value === e.panel)) e.panel = e.on === 'mask' ? (wrap ? 'wrap' : 'front') : '';
  sel.value = e.panel;
}

// Lettering is only drawn where a panel has no art, so say so when a finish has nothing to go on.
function syncFxNotes() {
  const art = { front: url(state.book.coverSrc), spine: url(state.book.spineSrc) };
  for (const card of $$('.fx', $('#effects'))) {
    const e = fxById(card.dataset.id);
    if (!e) continue;
    const panels = e.panel ? [e.panel] : ['front', 'spine'];
    $('.fx-art', card).hidden = e.on === 'mask' || !(panels.every(p => art[p]) || state.book.lettering === false);
    $('.fx-art', card).textContent = state.book.lettering === false
      ? 'Placeholder lettering is off, so there’s nothing to finish: use a mask image, or turn the lettering on.'
      : 'There’s art on this panel, so no lettering to finish: use a mask image instead.';
  }
}

function onFx(el) {
  const card = el.closest('.fx'), e = fxById(card.dataset.id), k = el.dataset.k;
  if (!e || !k) return;
  e[k] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? +el.value : el.value;
  if (k === 'on') { card.dataset.on = e.on; panelOptions(card, e); }
  if (k === 'custom') { e.colour = 'custom'; $('[data-k="colour"]', card).value = 'custom'; }
  card.dataset.colour = e.colour; // the swatch for a colour of its own shows only when it's chosen
  syncOutputs(card);
  syncFxNotes();
  update(['select-one', 'checkbox'].includes(el.type));
}

function addEffect(type) {
  // On the title, unless the front has art (and so no lettering): then on a mask.
  state.book.effects.push(fxIn({ type, on: url(state.book.coverSrc) || !state.book.lettering ? 'mask' : 'title' }));
  renderEffects();
  update(true);
  $('#effects').lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function removeEffect(id) {
  state.book.effects = state.book.effects.filter(e => e.id !== id);
  forgetUnused();
  renderEffects();
  update(true);
}

// ---------- Artwork slots ----------
// What art for the whole of the outside goes on.
const wholeName = () => state.book.jacket ? 'Whole jacket' : state.book.format === 'hardback' ? 'Whole case' : 'Whole cover';

function syncSlots() {
  for (const slot of $$('.slot[data-slot]', root)) {
    const key = slot.dataset.slot, src = key.startsWith('mask-') ? fxById(key.slice(5))?.src : state.book[key], u = url(src);
    $('.slot-thumb', slot).style.backgroundImage = u ? `url("${u}")` : '';
    slot.classList.toggle('has', !!u);
    const name = $('.slot-name', slot), label = key === 'wrapSrc' ? wholeName() : name.dataset.label;
    name.textContent = !u ? label : src.startsWith('file:') ? files[src.slice(5)].name : decodeURIComponent(src.split('/').pop());
  }
  syncFxNotes();
  $('#files-note').hidden = !slotsInUse().size;
  syncLayouts();
}

// ---------- Page layouts ----------
// Files dropped in: a PDF is the interior, from its first page on; images are pages or spreads, laid on
// the page they were dropped on, or the one their name ends with the number of, or else one after another.
const pagesIn = b => 2 * leavesOf(b);
async function addLayouts(list, onPage = null) {
  const b = state.book, all = [...list], pdf = all.find(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name)), images = all.filter(f => f.type.startsWith('image/'));
  let show = null;
  const first = !b.interior && !b.layouts.length;
  if (!pdf && !images.length) return status('Page layouts can be a PDF, or images.');
  if (pdf) {
    status(`Reading ${pdf.name}…`);
    try {
      const shape = await shapeOf(pdf);
      b.interior = { src: keep('interior', pdf), first: 1, shape };
      show = shape.n > 3 ? 2 : 1;
    } catch (err) {
      console.error(err);
      return status(err?.name === 'PasswordException' ? 'That PDF is locked with a password.' : `That PDF couldn’t be read: ${err?.message ?? err}`);
    }
  }
  let next = onPage ?? null;
  for (const f of images.sort((x, y) => x.name.localeCompare(y.name, 'en', { numeric: true }))) {
    const size = await createImageBitmap(f).then(m => { const s = [m.width, m.height]; m.close(); return s; }).catch(() => null);
    if (!size) { status(`${f.name} couldn’t be read.`); continue; }
    const spread = isSpread(b, size), named = +(/(\d+)\D*$/.exec(f.name)?.[1] ?? 0);
    let page = next ?? (named >= 1 && named <= pagesIn(b) ? named : Math.max(0, ...b.layouts.map(l => l.page + (l.spread ? 1 : 0))) + 1);
    if (spread) page = Math.max(2, page - page % 2);
    page = clamp(page, 1, pagesIn(b));
    b.layouts = b.layouts.filter(l => l.page !== page);
    b.layouts.push({ page, src: keep('page', f), ...(spread && { spread }) });
    show ??= page;
    next = next == null ? null : page + (spread ? 2 : 1);
  }
  b.layouts.sort((x, y) => x.page - y.page);
  if (first && show != null) b.filler = false; // real pages among dummy text look odd: the rest go blank
  forgetUnused();
  if (b !== state.book) return;
  syncLayouts();
  update(true);
  if (show != null && !isSet()) goToPage(String(show));
}
function syncLayouts() {
  const b = state.book, it = b.interior, file = files[it?.src.slice(5)];
  $('#interior').hidden = !file;
  if (file) {
    const { n, first, mid } = it.shape, wide = isSpread(b, mid), [w, h] = b.size, one = wide ? [mid[0] / 2, mid[1]] : mid;
    const count = layoutsOf({ ...b, layouts: [], pages: 4000 }).reduce((t, l) => Math.max(t, l.page + (l.spread ? 1 : 0)), 0);
    $('#interior-name').textContent = file.name;
    $('#interior-about').textContent = `${n} ${wide ? 'spreads' : 'pages'}, ${mid.map(x => Math.round(x)).join(' × ')} mm`;
    setVal('first', it.first);
    // Offer to make the book as the PDF is, if it's another extent, or a trim the bleed doesn't account for.
    const [tw, th] = trimmed(mid[0], mid[1], w * (wide ? 2 : 1), h), same = Math.abs(tw / (wide ? 2 : 1) - w) < 1 && Math.abs(th - h) < 1;
    const fit = $('#interior-fit'), want = Math.ceil(count / (b.signature ?? 16)) * (b.signature ?? 16);
    fit.hidden = same && want === pagesIn(b);
    fit.textContent = `Make the book ${[...(same ? [] : [one.map(Math.round).join(' × ') + ' mm']), ...(want === pagesIn(b) ? [] : [`${want} pages`])].join(', ')}, as the PDF is`;
    Object.assign(fit.dataset, { w: same ? w : Math.round(one[0]), h: same ? h : Math.round(one[1]), pages: want });
  }
  $('#layouts').replaceChildren(...b.layouts.map((l, i) => {
    const li = document.createElement('li'), th = Object.assign(document.createElement('span'), { className: 'layout-thumb' }), name = l.src.startsWith('file:') ? files[l.src.slice(5)]?.name ?? '' : decodeURIComponent(l.src.split('/').pop());
    th.style.backgroundImage = `url("${url(l.src)}")`;
    if (l.spread) th.classList.add('wide');
    const n = Object.assign(document.createElement('input'), { type: 'text', inputMode: 'numeric', value: l.spread ? `${l.page}–${l.page + 1}` : l.page });
    n.dataset.layout = i;
    n.setAttribute('aria-label', `Page ${name} is on`);
    const x = Object.assign(document.createElement('button'), { type: 'button', className: 'link', textContent: 'Remove' });
    x.dataset.unlay = i;
    li.append(th, Object.assign(document.createElement('span'), { className: 'layout-name', textContent: name, title: name }), n, x);
    return li;
  }));
  const some = !!file || b.layouts.length > 0;
  $('#filler-row').hidden = !some;
  $('#pages-save').hidden = !some;
  setVal('filler', !b.filler);
  $('#files-note').hidden = !slotsInUse().size;
}
// An image moved to another page.
function moveLayout(i, text) {
  const b = state.book, l = b.layouts[i], n = +(/\d+/.exec(text)?.[0] ?? 0);
  if (l && n) {
    let page = clamp(n, 1, pagesIn(b));
    if (l.spread) page = Math.max(2, page - page % 2);
    l.page = page;
    b.layouts.sort((x, y) => x.page - y.page);
    update(true);
    if (!isSet() && canDraw) goToPage(String(page));
  }
  syncLayouts();
}
// Save the two pages open as images, trimmed, named as the settings to copy expect to find them.
const pageFile = page => `page-${String(page).padStart(3, '0')}.jpg`;
const openPages = () => { const { left, right } = spreadOf(bookSettings(state.book), state.view.open); return [left, right].filter(x => /^\d+$/.test(x ?? '')).map(Number); };
async function savePages(btn) {
  btn.disabled = true;
  try {
    let saved = 0;
    for (const page of openPages()) {
      const c = await pagePicture(bookSettings(state.book), page, 2000);
      if (!c) continue;
      const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9)), link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: pageFile(page) });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      saved++;
    }
    status(saved ? `Saved ${saved === 1 ? 'the page' : 'both pages'}.` : 'Open the book at a page with a layout first.');
  } catch (err) { console.error(err); status(`The pages couldn’t be saved: ${err.message}`); }
  btn.disabled = false;
}

// ---------- Settings to copy ----------
const inline = v => Array.isArray(v) ? `[${v.map(inline).join(', ')}]`
  : v && typeof v === 'object' ? `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`).join(', ')}}`
  : JSON.stringify(v);
const block = o => `{\n${Object.entries(o).map(([k, v]) => `  ${JSON.stringify(k)}: ${inline(v)}`).join(',\n')}\n}`;

// Where an image dropped in would live on the site.
const sitePath = src => src.startsWith('file:') ? `/images/${state.from || 'new-book'}/${files[src.slice(5)]?.name ?? 'image.jpg'}` : src;

// The project's "book" settings, and any of its colours that changed. A colour the project already sets
// in "book" (for the 3D book only) stays there; any other goes beside it, where the page uses it too.
function bookSnippet() {
  const { o, beside } = bookOut(state.book, project(state.from));
  return [...beside, `"book": ${block(o)}`].join('\n');
}
function bookOut(b, proj) {
  const hard = b.format === 'hardback', lines = [], o = {};
  o.format = b.format;
  o.size = b.size;
  if (hard && b.spine === 'square') o.spine = 'square';
  if (!hard && b.binding === 'perfect') o.binding = 'perfect';
  if (!hard && b.card === 'dyed') o.card = 'dyed';
  if (!hard && !b.scored) o.scored = false;
  if (hard && b.board !== 2500) o.board = b.board;
  if (b.jacket) o.jacket = { flaps: b.flapWidth, case: b.under };
  else if (!hard && b.flaps) o.flaps = b.flapWidth;
  if (b.finish !== 'matt') o.finish = b.finish;
  const fx = b.effects.map(e => fxOut(e, sitePath)).filter(Boolean);
  if (fx.length) o.effects = fx;
  for (const k of ['cover', 'ink', 'tint']) {
    if (proj && b[k] === proj[k]) continue;
    if (proj?.book && k in proj.book) o[k] = b[k];
    else lines.push(`"${k}": ${JSON.stringify(b[k])},`);
  }
  if (hard && b.endpaper !== DEF.endpaper) o.endpaper = b.endpaper;
  if (hard && JSON.stringify(b.headband) !== JSON.stringify(DEF.headband)) o.headband = b.headband;
  for (const k of ART) if (b[k]) o[k] = sitePath(b[k]);
  if (b.table === 'paper') o.table = 'paper';
  if (!b.lettering) o.lettering = false;
  if (b.layouts.length) o.layouts = b.layouts.map(l => ({ ...l, src: sitePath(l.src) }));
  if (!b.filler) o.filler = false;
  if (b.signature && b.signature !== 16) o.signature = b.signature;
  if (paperOf(b)) o.paper = paperOf(b);
  Object.assign(o, { pages: b.pages, gsm: b.gsm, vol: b.vol });
  return { o, beside: lines };
}
// A book as one of a set's: its project's slug, if it's just as it is there, or its settings in full.
function setOut(b) {
  if (project(b.from) && JSON.stringify(inSet(bookSettings(presetBook(b.from)))) === JSON.stringify(inSet(bookSettings(b)))) return b.from;
  const { tint, table, ...o } = bookOut(b).o;
  return { title: b.title, publisher: b.publisher, cover: b.cover, ink: b.ink, ...o };
}

// One entry for the project's "images", showing the book as it is now.
function imageSnippet() {
  const v = state.view, o = {};
  if (v.mode !== 'top') {
    o.view = 'angle';
    if (v.elevation !== DEF.elevation) o.elevation = v.elevation;
    if (v.azimuth !== DEF.azimuth) o.azimuth = v.azimuth;
  }
  if (v.mode === 'close') {
    if (v.focus) o.focus = v.focus;
    if (isSet()) o.focusOn = state.sel;
    o.span = v.span;
  } else if (Math.abs(v.fill[v.mode] - DEF.fill[v.mode]) > 0.004) o.fill = v.fill[v.mode];
  if (v.pose === 'stand') o.stand = true;
  if (v.pose === 'float') o.float = v.float;
  if (isSet()) Object.assign(o, { arrange: arrangement(), books: state.books.map(setOut), ...(state.book.tint !== project(state.from)?.tint && { tint: state.book.tint }), ...(state.book.table === 'paper' && { table: 'paper' }) });
  if (v.turn) o.angle = +(v.turn * Math.PI / 180).toFixed(4);
  if (v.open && !isSet()) {
    o.open = v.open;
    // Pages from a PDF go on the site as pictures: the two that show (see savePages).
    const all = layoutsOf(state.book), on = openPages().filter(n => all.some(l => l.src.startsWith('pdf:') && (l.page === n || l.spread && l.page + 1 === n)) && !state.book.layouts.some(l => l.page === n || l.spread && l.page + 1 === n));
    if (on.length) o.layouts = [...on.map(page => ({ page, src: `/images/${state.from || 'new-book'}/${pageFile(page)}` })), ...state.book.layouts.map(l => ({ ...l, src: sitePath(l.src) }))];
  }
  return inline({ kind: 'cover', ratio: v.frame, alt: v.mode !== 'close' && POSES[v.pose].set || ALT[v.mode], ...(Object.keys(o).length ? { book: o } : {}) });
}

function writeOut() {
  $('#out-book').textContent = bookSnippet();
  $('#out-image').textContent = imageSnippet();
}

async function copy(id, btn) {
  const text = $(`#${id}`).textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied';
  } catch {
    getSelection().selectAllChildren($(`#${id}`));
    btn.textContent = 'Selected: press ⌘C';
  }
  setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
}

// ---------- Saving a still ----------
async function save(btn) {
  const [a, b] = state.view.frame.split('/').map(Number), long = state.out;
  const W = a >= b ? long : Math.round(long * a / b), H = a >= b ? Math.round(long * b / a) : long;
  btn.disabled = true;
  status('Making the image…');
  try {
    const canvas = await stillOf(settings(), W, H, (k, of) => status(`Making the image: ${Math.round(100 * k / of)}%`));
    if (canvas) {
      const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
      const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${state.from || 'book'}-${state.view.mode}-${W}x${H}.png` });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      status(`Saved a ${W} × ${H} px image.`);
    } else status('');
  } catch (err) {
    console.error(err);
    status(`The image couldn’t be made: ${err.message}`);
  }
  btn.disabled = false;
}

// ---------- Opening the book and turning its pages ----------
// state.view.open: how many turns lie open (0: closed; the front cover is the first).
const units = () => spreadOf(bookSettings(state.book), 0).units;

// How thick the whole book is: the bulk, with the boards (or cover) either side.
function wholeBook(b) {
  const hard = b.format === 'hardback', thick = b.size[2] + (hard ? 2 * (b.board ?? 2500) / 1000 + 0.3 : 0.6);
  return `The book comes out about ${Math.round(thick * 10) / 10} mm thick.`;
}

// What the extent comes to in signatures and how thick a leaf is, a word on an
// unlikely paper; and the pages open now.
function syncPages() {
  const b = state.book, sig = b.signature ?? 16, leaves = leavesOf(b), pages = 2 * leaves, n = pages / sig;
  const sigs = `${n} signature${n === 1 ? '' : 's'} of ${sig}`;
  $('#extent').textContent = (pages !== b.pages ? `Rounded to whole signatures: ${pages} pages, ${sigs}.` : `${sigs[0].toUpperCase()}${sigs.slice(1)}.`)
    + ` ${b.gsm} gsm at vol ${b.vol} is ${Math.round(caliperOf(b))} µm a leaf.`
    + (b.vol > 22 ? ' No paper is that bulky for its weight: check the bulk and the gsm.' : b.vol < 6 ? ' No paper is that thin for its weight: check the bulk and the gsm.' : '');
  syncOpen();
}
function syncOpen() {
  const v = state.view, n = Math.min(v.open, units());
  const { left, right, pages } = spreadOf(bookSettings(state.book), n);
  const num = x => /^\d+$/.test(x ?? '');
  const here = n === 0 ? '' : [left, right].filter(num).join('–');
  if (document.activeElement !== pageEl) pageEl.value = here;
  pageEl.disabled = !canDraw;
  $('#spread').textContent = `of ${pages}` + (n === 0 ? ' · Closed' : here ? '' : ` · ${[...new Set([left, right])].filter(Boolean).join(', ')}`);
  $('#open').textContent = n > 0 ? 'Close' : 'Open';
  $('#prev').disabled = n === 0;
  $('#next').disabled = n >= units();
  root.dataset.open = n > 0 ? 'yes' : 'no';
  $('#hint').textContent = hint();
}

// Go to a page, by its number as typed in the page box: the opening it's on. Past the end, the last page.
const pageEl = $('#page');
function goToPage(text) {
  const typed = /\d+/.exec(text);
  if (typed) {
    const page = clamp(+typed[0], 1, spreadOf(bookSettings(state.book), 0).pages);
    // Turned past: the leaves before it, the front cover and, in a hardback, the free endpaper.
    goTo(Math.floor(page / 2) + (state.book.format === 'paperback' ? 1 : 2));
  }
  syncOpen(); // tidies up what was typed
}

// Go to n turns: in an open book the pages turn where they are; opening or closing it rebuilds it.
function goTo(n) {
  const v = state.view;
  n = clamp(Math.round(n), 0, units());
  if (n === v.open || !canDraw || isSet()) return;
  const was = v.open;
  if (was > 0 && openState(stageEl)) {
    v.open = n > 0 ? n : was;
    const go = turnTo(stageEl, n);
    go.then(at => { if (n === 0 && at === 0) { v.open = 0; syncOpen(); update(true); } });
    syncOpen();
    update();
    return;
  }
  v.open = n;
  syncOpen();
  update(true);
}

// ---------- The stage: drag to move round, click to look closer, scroll or pinch to zoom, drop a cover ----------
let drag = null;
// Two fingers on the stage pinch to zoom, as the wheel does.
const touches = new Map();
let pinch = null;
const spread = () => { const [a, b] = [...touches.values()]; return Math.hypot(a.x - b.x, a.y - b.y) || 1; };
stageEl.addEventListener('pointerdown', e => {
  if (e.button !== 0 || !canDraw) return;
  const v = state.view;
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size === 2) {
    if (drag?.leaf) settle(dropLeaf(stageEl)); // a second finger: not a page turn after all
    drag = null;
    stageEl.classList.remove('dragging');
    stageEl.setPointerCapture(e.pointerId);
    pinch = { d: spread(), span: v.span, fill: v.fill[v.mode] };
    return;
  }
  if (touches.size > 1) return;
  if (v.open > 0 && !isSet()) { // a page to turn?
    const got = grabLeaf(stageEl, e.clientX, e.clientY);
    if (got) {
      drag = { leaf: got.dir, x: e.clientX, y: e.clientY, moved: false };
      stageEl.setPointerCapture(e.pointerId);
      return;
    }
  }
  drag = { x: e.clientX, y: e.clientY, moved: false, el: v.elevation, az: v.azimuth, turn: v.turn, pitch: v.float.pitch };
  stageEl.setPointerCapture(e.pointerId);
});
stageEl.addEventListener('pointermove', e => {
  if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch) {
    if (touches.size < 2) return;
    const v = state.view, f = spread() / pinch.d;
    if (v.mode === 'close') v.span = clamp(Math.round(pinch.span / f), 12, 200);
    else v.fill[v.mode] = +clamp(pinch.fill * f, 0.3, 0.98).toFixed(3);
    syncCamera();
    update();
    return;
  }
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y, v = state.view;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = true;
  if (drag.leaf) { dragLeaf(stageEl, e.clientX); return; }
  stageEl.classList.add('dragging');
  if (v.mode === 'top') v.turn = clamp(Math.round((drag.turn + dx * (v.pose === 'lie' || v.pose === 'grid' ? -0.15 : 0.3)) * 2) / 2, -180, 180);
  else {
    v.azimuth = ((Math.round(drag.az + dx * 0.3) + 540) % 360) - 180;
    if (v.pose !== 'float') v.elevation = clamp(Math.round(drag.el + dy * 0.25), 5, 85);
  }
  if (v.pose === 'float') v.float.pitch = clamp(Math.round(drag.pitch + dy * 0.35), -90, 90);
  syncCamera();
  update();
});
// Once a page let go has come to rest: the opening it rests at.
const settle = settled => settled.then(n => {
  if (n == null) return;
  if (n === 0) { state.view.open = 0; syncOpen(); update(true); return; }
  state.view.open = n; syncOpen(); update();
});
const endDrag = e => {
  touches.delete(e.pointerId);
  if (pinch) { if (!touches.size) pinch = null; return; } // a pinch ends with no click and no drag
  if (drag?.leaf) { // let the page go: it carries on over, or falls back; a click turns it
    const d = drag;
    drag = null;
    const settled = dropLeaf(stageEl);
    if (!d.moved) goTo(state.view.open + d.leaf);
    else settle(settled);
    return;
  }
  if (drag && !drag.moved && e.type === 'pointerup') lookAt(e.clientX, e.clientY);
  drag = null;
  stageEl.classList.remove('dragging');
};
stageEl.addEventListener('pointerup', endDrag);
stageEl.addEventListener('pointercancel', endDrag);

function lookAt(x, y) {
  if (isSet()) { // choose the book; close up, look there too
    const i = bookOn(stageEl, x, y);
    if (i == null) return;
    const at = state.view.mode === 'close' ? pointOn(stageEl, x, y) : null;
    pickBook(i);
    if (at) { state.view.focus = at; update(true); }
    return;
  }
  const at = pointOn(stageEl, x, y);
  if (!at) return;
  state.view.focus = at;
  setMode('close');
  update(true);
}

stageEl.addEventListener('wheel', e => {
  if (!canDraw) return;
  e.preventDefault();
  const v = state.view, f = Math.exp(-e.deltaY * 0.0015);
  if (v.mode === 'close') v.span = clamp(Math.round(v.span / f), 12, 200);
  else v.fill[v.mode] = +clamp(v.fill[v.mode] * f, 0.3, 0.98).toFixed(3);
  syncCamera();
  update();
}, { passive: false });

// ---------- On a phone, the panel is a drawer: drag its handle up or down, or tap it ----------
// It stays where it's let go; let go near the foot, or flicked down, it drops out of the way, leaving
// the handle; flicked up, it opens further. The stage is only resized once it's let go.
const drawer = $('#drawer'), handle = $('#handle'), DRAWER_KEY = 'book-suite-drawer', TOP = 0.88, HALF = 0.5;
let drawn = 0.25, lastDrawn = HALF, pull = null; // drawn: how much of the screen it takes (0: down)
function setDrawer(to, settled = true) {
  drawn = to;
  drawer.style.setProperty('--drawer', `${to * 100}%`);
  if (!settled) { delete drawer.dataset.down; return; }
  if (to > 0) lastDrawn = to;
  drawer.toggleAttribute('data-down', to === 0);
  handle.setAttribute('aria-expanded', to > 0);
  root.style.setProperty('--rest', `${Math.min(to, 0.6) * 100}%`); // some stage is always left to see
  try { localStorage.setItem(DRAWER_KEY, to); } catch { /* it opens as usual next time */ }
}
handle.addEventListener('pointerdown', e => {
  if (e.button !== 0 || pull) return;
  handle.setPointerCapture(e.pointerId);
  pull = { id: e.pointerId, y: e.clientY, t: e.timeStamp, from: drawer.offsetHeight, was: drawn, speed: 0, moved: false, y0: e.clientY };
});
handle.addEventListener('pointermove', e => {
  if (pull?.id !== e.pointerId) return;
  if (!pull.moved && Math.abs(e.clientY - pull.y0) < 5) return;
  pull.moved = true;
  drawer.classList.add('dragging');
  const dt = e.timeStamp - pull.t;
  if (dt > 0) { pull.speed = 0.6 * (pull.y - e.clientY) / dt + 0.4 * pull.speed; pull.y = e.clientY; pull.t = e.timeStamp; } // px a ms, up
  setDrawer(clamp((pull.from + pull.y0 - e.clientY) / root.clientHeight, 0.001, TOP), false);
});
const letGo = e => {
  if (pull?.id !== e.pointerId) return;
  const { moved, speed, t, was } = pull;
  pull = null;
  drawer.classList.remove('dragging');
  if (!moved) { if (e.type === 'pointercancel') setDrawer(was); return; } // a tap: click sees to it
  handle.dataset.dragged = '';
  setTimeout(() => delete handle.dataset.dragged); // the click that ends a drag isn't a tap
  const flick = e.timeStamp - t < 80 ? speed : 0;
  if (flick > 0.5) setDrawer(drawn < HALF ? HALF : TOP);
  else if (flick < -0.5) setDrawer(drawn > HALF + 0.1 ? HALF : 0);
  else setDrawer(drawn < 0.14 ? 0 : drawn);
};
handle.addEventListener('pointerup', letGo);
handle.addEventListener('pointercancel', letGo);
handle.addEventListener('click', () => { if (!('dragged' in handle.dataset)) setDrawer(drawn > 0 ? 0 : lastDrawn); });
try { const was = localStorage.getItem(DRAWER_KEY); if (was !== null && +was >= 0 && +was <= TOP) setDrawer(+was); } catch { /* as it comes */ }

// Dropped files: on a slot, into it; on the book, as its front cover; anywhere else, ignored.
document.addEventListener('dragover', e => {
  e.preventDefault();
  for (const el of $$('.drop-over')) el.classList.remove('drop-over');
  e.target.closest?.('.slot, .stage')?.classList.add('drop-over');
});
document.addEventListener('dragleave', e => { if (!e.relatedTarget) for (const el of $$('.drop-over')) el.classList.remove('drop-over'); });
document.addEventListener('drop', e => {
  e.preventDefault();
  for (const el of $$('.drop-over')) el.classList.remove('drop-over');
  const all = [...e.dataTransfer?.files ?? []], file = all[0], slot = e.target.closest?.('.slot');
  if (!file) return;
  // Pages: anything on their own box, a PDF anywhere, or images on the open book, on the page they land on.
  const onBook = e.target.closest?.('.stage') && state.view.open > 0 && !isSet();
  if (slot?.id === 'layout-drop' || onBook || all.some(f => f.type === 'application/pdf')) {
    const side = onBook && sideOn(stageEl, e.clientX, e.clientY), at = side && spreadOf(bookSettings(state.book), state.view.open)[side];
    addLayouts(all, /^\d+$/.test(at || '') ? +at : null);
    return;
  }
  if (slot) setFile(slot.dataset.slot, file);
  else if (e.target.closest?.('.stage')) {
    const i = isSet() ? bookOn(stageEl, e.clientX, e.clientY) : null;
    if (i != null) pickBook(i);
    setFile('coverSrc', file);
  }
});

// ---------- Start ----------
let canDraw = false;

async function start() {
  canDraw = supported();
  if (!canDraw) stageEl.insertAdjacentHTML('beforeend', '<p class="stage-message">This browser can’t draw the book in 3D.</p>');

  try { projects = (await (await fetch('/content/projects.json')).json()).projects; } catch { projects = []; }
  const count = {};
  for (const p of projects) count[p.title] = (count[p.title] ?? 0) + 1;
  field('from')[0].replaceChildren(
    new Option('A blank book', ''),
    ...projects.map(p => new Option(count[p.title] > 1 ? `${p.title} (${p.slug})` : p.title, p.slug)),
  );
  field('trim')[0].replaceChildren(...TRIMS.map(([name, w, h], i) => new Option(name ? `${name}, ${w} × ${h}` : `${w} × ${h}`, i)), new Option('Custom', 'custom'));

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(KEY)); } catch { /* start afresh */ }
  if (saved?.book && saved.view) {
    const fresh = freshView(), was = saved.view, arr = was.arrange ?? {};
    const books = (saved.books?.length ? saved.books : [{ ...saved.book, from: saved.from ?? '' }]).map(bookFrom);
    const view = {
      ...fresh, ...was, fill: { ...fresh.fill, ...was.fill }, float: { ...fresh.float, ...was.float },
      arrange: { ...fresh.arrange, ...arr, loose: { ...fresh.arrange.loose, ...arr.loose }, gap: { ...fresh.arrange.gap, ...arr.gap } },
      pose: POSES[was.pose] ? was.pose : was.stand ? 'stand' : 'lie',
    };
    delete view.stand;
    state = makeState(books, saved.sel, view, saved.out ?? 3200);
  } else state = makeState([{ ...presetBook(projects[0]?.slug), from: projects[0]?.slug ?? '' }], 0, freshView(), 3200);

  // Bring back the images dropped in last time, and forget any no longer used.
  try {
    const used = slotsInUse();
    for (const k of await store.keys()) {
      if (!used.has(k)) { store.del(k).catch(() => {}); continue; }
      const rec = await store.get(k);
      if (rec?.blob) files[k] = { name: rec.name, url: URL.createObjectURL(rec.blob), blob: rec.blob };
    }
  } catch { /* no storage: images last until the page is closed */ }
  const gone = src => src?.startsWith('file:') && !files[src.slice(5)];
  for (const b of state.books) {
    for (const k of ART) if (gone(b[k])) delete b[k];
    for (const e of b.effects) if (gone(e.src)) delete e.src;
    b.layouts = b.layouts.filter(l => !gone(l.src));
    if (gone(b.interior?.src)) delete b.interior;
  }

  root.addEventListener('input', onInput);
  root.addEventListener('change', e => {
    const el = e.target;
    if (el.dataset.layout) return moveLayout(+el.dataset.layout, el.value);
    if (el.id === 'layout-files' && el.files.length) { addLayouts([...el.files]); el.value = ''; return; }
    if (el.name === 'first') syncLayouts();
  });
  root.addEventListener('change', e => { if (e.target.id !== 'layout-files' && e.target.type === 'file' && e.target.files[0]) { setFile(e.target.closest('.slot').dataset.slot, e.target.files[0]); e.target.value = ''; } });
  pageEl.addEventListener('focus', () => pageEl.select());
  pageEl.addEventListener('keydown', e => {
    if (e.key === 'Enter') pageEl.blur(); // which goes there, if it was changed
    else if (e.key === 'Escape') { pageEl.value = ''; pageEl.blur(); }
  });
  pageEl.addEventListener('blur', () => goToPage(pageEl.value));
  root.addEventListener('click', e => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.matches('.slot-clear')) clearSlot(t.closest('.slot').dataset.slot);
    else if (t.matches('.fx-remove')) removeEffect(t.closest('.fx').dataset.id);
    else if (t.dataset.add) addEffect(t.dataset.add);
    else if (t.dataset.copy) copy(t.dataset.copy, t);
    else if (t.id === 'reset') chooseBook(state.from);
    else if (t.id === 'reset-camera') { Object.assign(state.view, { elevation: POSES[state.view.pose].elevation, azimuth: POSES[state.view.pose].azimuth, turn: 0, fill: { ...DEF.fill }, span: DEF.span }); syncCamera(); update(); }
    else if (t.dataset.unlay) { state.book.layouts.splice(+t.dataset.unlay, 1); forgetUnused(); syncLayouts(); update(true); }
    else if (t.id === 'interior-remove') { delete state.book.interior; forgetUnused(); syncLayouts(); update(true); }
    else if (t.id === 'interior-fit') {
      const b = state.book, { w, h, pages } = t.dataset;
      Object.assign(b, { size: [+w, +h, b.size[2]], pages: +pages });
      setBulk();
      syncForm();
      update(true);
    }
    else if (t.id === 'pages-save') savePages(t);
    else if (t.dataset.pick) pickBook(+t.dataset.pick);
    else if (t.id === 'book-add') addBook();
    else if (t.id === 'book-remove') removeBook();
    else if (t.id === 'book-back') moveBook(-1);
    else if (t.id === 'book-on') moveBook(1);
    else if (t.id === 'book-match') matchBooks();
    else if (t.dataset.tilt) {
      const { pitch, roll, ...cam } = FLOATS[t.dataset.tilt], v = state.view;
      Object.assign(v, cam, { mode: 'angle', elevation: POSES.float.elevation });
      Object.assign(v.float, { pitch, roll });
      syncCamera();
      update(true);
    }
    else if (t.id === 'save') save(t);
    else if (t.id === 'open') goTo(state.view.open > 0 ? 0 : 1);
    else if (t.id === 'prev') goTo(state.view.open - 1);
    else if (t.id === 'next') goTo(state.view.open + 1);
  });
  $('#panel').addEventListener('submit', e => e.preventDefault());
  document.addEventListener('keydown', e => {
    if (e.target.closest?.('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); goTo(state.view.open + 1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(state.view.open - 1); }
  });

  syncForm();
  update(true);
}

start();
