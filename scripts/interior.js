// A book's interior from its PDF, for the book suite: how its pages are laid out, and any one of them as
// a picture, trimmed. The PDF is read where it lies on this computer, a part at a time as it's needed
// (an art book's can run to gigabytes), and goes nowhere. The reader, pdf.js, is loaded when first wanted.
const CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/';
const PT = 25.4 / 72; // mm in a point
let lib = null;
const reader = () => lib ??= import(`${CDN}legacy/build/pdf.min.mjs`).then(m => {
  m.GlobalWorkerOptions.workerSrc = `${CDN}legacy/build/pdf.worker.min.mjs`;
  return m;
}).catch(err => { lib = null; throw err; });

const docs = new WeakMap(); // the file → its document
function open(blob) {
  if (!docs.has(blob)) {
    const doc = reader().then(pdf => {
      class Parts extends pdf.PDFDataRangeTransport {
        requestDataRange(from, to) { blob.slice(from, to).arrayBuffer().then(b => this.onDataRange(from, new Uint8Array(b))); }
      }
      return pdf.getDocument({
        range: new Parts(blob.size, null), disableAutoFetch: true, disableStream: true, rangeChunkSize: 1 << 18,
        cMapUrl: `${CDN}cmaps/`, cMapPacked: true, standardFontDataUrl: `${CDN}standard_fonts/`,
      }).promise;
    });
    docs.set(blob, doc);
    doc.catch(() => docs.delete(blob));
  }
  return docs.get(blob);
}

// How many pages the PDF has, and how big (mm): its first, its last and those between (as its second).
export async function shapeOf(blob) {
  const doc = await open(blob), n = doc.numPages;
  const size = async i => { const v = (await doc.getPage(i)).getViewport({ scale: PT }); return [v.width, v.height].map(x => Math.round(x * 10) / 10); };
  return { n, first: await size(1), mid: await size(Math.min(2, n)), last: await size(n) };
}

// Bleed and printer's marks lie outside the trim, as much one side as the other: the part of a sheet
// pw × ph that shows, for a page (or spread) w × h trimmed. A sheet of another shape is cropped to it.
export function trimmed(pw, ph, w, h) {
  const over = pw - w, up = ph - h;
  if (over > 1 && up > 1 && over < 70 && up < 70 && Math.abs(over - up) < 4) return [w, h];
  const k = Math.min(pw / w, ph / h);
  return [w * k, h * k];
}

// Page i of the PDF (from 1), trimmed to w × h mm, as a canvas px pixels high. The last few are kept.
const KEEP = 8, drawn = new Map();
export function pageOf(key, blob, i, { w, h, px }) {
  const id = [key, i, w, h, px].join();
  if (!drawn.has(id)) {
    const made = open(blob).then(async doc => {
      const page = await doc.getPage(i), one = page.getViewport({ scale: PT });
      const [rw, rh] = trimmed(one.width, one.height, w, h), k = px / rh; // px a mm
      const c = Object.assign(document.createElement('canvas'), { width: Math.round(rw * k), height: px });
      const viewport = page.getViewport({ scale: PT * k, offsetX: -(one.width - rw) / 2 * k, offsetY: -(one.height - rh) / 2 * k });
      await page.render({ canvasContext: c.getContext('2d'), viewport }).promise;
      return c;
    });
    drawn.set(id, made);
    made.catch(() => drawn.delete(id));
    for (const old of drawn.keys()) { if (drawn.size <= KEEP) break; drawn.delete(old); }
  } else { const was = drawn.get(id); drawn.delete(id); drawn.set(id, was); } // the most recent last
  return drawn.get(id);
}
