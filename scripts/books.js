// Real-time 3D books, lit like a studio product photograph.
//
// Why it looks less "CGI" than a floating WebGL book:
//  - the book lies on a table, seen from directly above, and casts a real shadow onto it
//  - the key light is an area light: each still is the average of many renders with the
//    light moved around a small disc, so shadows have a true soft penumbra (and edges are antialiased)
//  - matte paper / cloth materials with fine surface tooth, rounded board edges, a visible
//    page block with uneven page edges, a rounded spine, and boards that flare very slightly
//  - a long lens (20° field of view) like a product photographer would use, and neutral tone mapping
//
// One WebGL context renders every book; each figure gets a plain 2D canvas with the finished still.
// The books don't move, so every frame on screen is a finished, fully averaged still.
// The book suite (/suite/) drives the same renderer through the exports below "The book suite".

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const MM = 0.01; // scene units: 1 = 100 mm
const figures = [...document.querySelectorAll('figure[data-book]')];
const SMALL = matchMedia('(max-width: 700px)').matches;
const STILL_PASSES = SMALL ? 24 : 40;
const DOF_PASSES = SMALL ? 36 : 64;  // depth of field needs more passes for smooth blur
const AREA = 1.8; // radius of the key light's disc: bigger = softer shadows
const SKY = 1.15; // the room's soft light, from all over the sky (see accumulate)
const FRONT_ELEV = 4; // a standing book seen front on: from just above the middle of it
const ELEV = 28, AZIM = 38; // the angled view's camera: degrees above the table, and round from the front

let renderer, envMap, shared, ready, maxAniso = 8;

const halton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
const frame = () => new Promise(r => requestAnimationFrame(r));

if (figures.length) start().catch(err => console.warn('3D books unavailable:', err));

// (A function declaration, so start() can use it before this line runs.)
export function supported() { return !!document.createElement('canvas').getContext('webgl2'); }

// The renderer, the room it lights with and the textures every book shares: made once, when first needed.
function init() {
  return ready ??= (async () => {
    // Cover lettering is drawn with the site's fonts, so wait for them (but not for ever).
    await Promise.race([
      Promise.all(['420 64px Newsreader', '500 24px "Inter Tight"'].map(f => document.fonts.load(f))),
      new Promise(r => setTimeout(r, 2500)),
    ]);

    renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    maxAniso = renderer.capabilities.getMaxAnisotropy();

    const pmrem = new THREE.PMREMGenerator(renderer);
    envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    shared = makeSharedTextures();
  })();
}

async function start() {
  if (!supported()) return;
  await init();

  const io = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      setup(e.target).then(enqueue).catch(err => console.warn('3D book failed:', err));
    }
  }, { rootMargin: '600px 0px' });
  figures.forEach(f => io.observe(f));
}

// ---------- Render queue: one soft still at a time ----------
// Asking for a stage again stops any render of it under way (at its next batch of passes) and starts
// it afresh. The promise says whether the still was finished (true) or overtaken (false).
const queue = [];
let busy = false;
function enqueue(s) {
  const v = ++s.version;
  return new Promise(done => { queue.push({ s, v, done }); pump(); });
}
async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const { s, v, done } = queue.shift();
    done(s.version === v && await renderStill(s, v));
  }
  busy = false;
}

async function renderStill(s, v) {
  let k = 0;
  while (k < s.passes) {
    if (s.version !== v) return false;
    if (accumOwner !== s) k = 0; // another book used the accumulator meanwhile: start again
    const { W, H } = prepare(s);
    for (let i = 0; i < 4 && k < s.passes; i++, k++) accumulate(s, s.seq++, k, W, H);
    // First render: show a quick preview after 4 passes. On a re-render (after a resize), keep
    // the old still on screen until the new one is ready, rather than flashing a noisier preview.
    // In the suite (progressive) every batch is shown, so a change shows at once and then refines.
    const first = s.fig && !s.fig.classList.contains('is-3d');
    if (s.progressive || (first && k === 4) || k === s.passes) { present(s, W, H); s.fig?.classList.add('is-3d'); }
    s.onProgress?.(k, s.passes);
    await frame();
  }
  s.rig?.warm();
  if (s.p.render === 'path') return traceStill(s, v);
  return true;
}

// The accumulator lives on the GPU: each pass is blended in as a running average,
// and only the finished image is copied to the figure's canvas.
let accum, frameRT, quad, quadScene, quadCam, blendMat, outMat, accumOwner = null;
function ensureTargets(W, H) {
  if (!quad) {
    quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    blendMat = new THREE.MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
    outMat = new THREE.MeshBasicMaterial({ depthTest: false, depthWrite: false });
    quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blendMat);
    quadScene = new THREE.Scene();
    quadScene.add(quad);
  }
  if (!accum || accum.width !== W || accum.height !== H) {
    accum?.dispose(); frameRT?.dispose();
    accum = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, depthBuffer: false });
    frameRT = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType });
    accumOwner = null;
  }
}

function prepare(s) {
  let W, H;
  if (s.size) ({ W, H } = s.size); // a still made off screen
  else {
    const rect = s.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.max(2, Math.round(rect.width * dpr));
    H = Math.max(2, Math.round(rect.height * dpr));
  }
  if (s.canvas.width !== W || s.canvas.height !== H) { s.canvas.width = W; s.canvas.height = H; }
  const c = renderer.domElement;
  if (c.width !== W || c.height !== H) renderer.setSize(W, H, false); // resizing reallocates the buffer: only when needed
  ensureTargets(W, H);
  fitCamera(s, W / H);
  return { W, H };
}

const lensX = new THREE.Vector3(), lensY = new THREE.Vector3(), camAt = new THREE.Vector3(), skyDir = new THREE.Vector3();
function accumulate(s, seq, k, W, H) {
  const n = (seq % (s.cycle ?? 64)) + 1, cam = s.camera;
  let ox = halton(n, 2) - 0.5, oy = halton(n, 3) - 0.5; // subpixel jitter: antialiasing
  camAt.copy(cam.position);
  if (s.aperture > 0) {
    // Depth of field: each pass looks through a different point of the lens (spread evenly over it),
    // with the image shifted to hold the plane of focus still, so only what's nearer or further blurs.
    const a = k * 2.399963, r = Math.sqrt((k + 0.5) / s.passes) * s.aperture * MM;
    cam.updateMatrixWorld();
    lensX.setFromMatrixColumn(cam.matrixWorld, 0);
    lensY.setFromMatrixColumn(cam.matrixWorld, 1);
    const dx = Math.cos(a) * r, dy = Math.sin(a) * r;
    cam.position.addScaledVector(lensX, dx).addScaledVector(lensY, dy);
    const f = (H / 2) / Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)) / s.focusDist; // px per unit at the focus
    ox -= dx * f;
    oy += dy * f;
  }
  cam.setViewOffset(W, H, ox, oy, W, H);
  // Key: an area light, so a different point on its disc each pass.
  const a = halton(n, 5) * Math.PI * 2, r = Math.sqrt(halton(n, 7)) * AREA * s.k;
  s.key.position.set(s.keyBase.x + Math.cos(a) * r, s.keyBase.y, s.keyBase.z + Math.sin(a) * r);
  // Sky: a different direction over the hemisphere each pass (cosine-weighted). Averaged, its shadows are
  // the soft occlusion a room's light gives: darker in the hollow, the joints, the squares, under the book.
  const u = halton(n, 11), ph = halton(n, 13) * Math.PI * 2, sr = Math.sqrt(u);
  skyDir.set(sr * Math.cos(ph), Math.sqrt(1 - u), sr * Math.sin(ph));
  s.sky.position.copy(s.aim.position).addScaledVector(skyDir, 10 * s.k);
  renderer.setRenderTarget(frameRT);
  renderer.render(s.scene, cam);
  cam.clearViewOffset();
  cam.position.copy(camAt);
  quad.material = blendMat;
  blendMat.map = frameRT.texture;
  blendMat.opacity = 1 / (k + 1);
  renderer.setRenderTarget(accum);
  renderer.autoClear = false;
  renderer.render(quadScene, quadCam);
  renderer.autoClear = true;
  renderer.setRenderTarget(null);
  accumOwner = s;
}

function present(s, W, H) {
  quad.material = outMat;
  outMat.map = accum.texture;
  renderer.render(quadScene, quadCam); // tone mapping + sRGB happen here
  s.ctx.drawImage(renderer.domElement, 0, 0, W, H);
}

// Three-quarter view from above the spine-and-tail corner, as in a catalogue shot: shows off the
// spine, the tail edge of the text block and the bands. Fits the book's bounds to the frame.
function fitAngled(s, aspect) {
  const cam = s.camera;
  cam.aspect = aspect;
  cam.up.set(0, 1, 0);
  const el = THREE.MathUtils.degToRad(s.elev), az = THREE.MathUtils.degToRad(s.azim);
  const dir = new THREE.Vector3(-Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
  s.scene.updateMatrixWorld(true);
  if (s.focus) { // a detail shot: aim at a point on the book (mm, in its own axes), `span` mm tall
    const target = s.group.localToWorld(new THREE.Vector3(...s.focus).multiplyScalar(MM));
    s.focusDist = (s.span ?? 60) * MM / 2 / Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
    cam.position.copy(target).addScaledVector(dir, s.focusDist);
    cam.lookAt(target);
    cam.updateProjectionMatrix();
    return;
  }
  // An open book is framed by where it lies, not by a leaf in the air as it turns.
  const fb = s.rig?.frameBox() ?? s.box, box = fb ? null : new THREE.Box3().setFromObject(s.group);
  const corners = [];
  if (fb) for (const x of [fb.min.x, fb.max.x]) for (const y of [fb.min.y, fb.max.y]) for (const z of [fb.min.z, fb.max.z]) corners.push(s.group.localToWorld(new THREE.Vector3(x, y, z)));
  else for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) corners.push(new THREE.Vector3(x, y, z));
  const target = fb ? corners.reduce((a, c) => a.add(c), new THREE.Vector3()).divideScalar(8) : box.getCenter(new THREE.Vector3());
  const size = fb ? new THREE.Box3().setFromPoints(corners).getSize(new THREE.Vector3()) : box.getSize(new THREE.Vector3());
  if (s.floater) corners.push(new THREE.Vector3(s.floater.position.x, 0, s.floater.position.z)); // and its shadow, below
  const t = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
  let dist = size.length() / t;
  const right = new THREE.Vector3(), up = new THREE.Vector3(), v = new THREE.Vector3();
  for (let i = 0; i < 6; i++) {
    cam.position.copy(target).addScaledVector(dir, dist);
    cam.lookAt(target);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const c of corners) { v.copy(c).project(cam); x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y); }
    right.setFromMatrixColumn(cam.matrixWorld, 0); up.setFromMatrixColumn(cam.matrixWorld, 1);
    // Re-centre (a touch high, leaving room for the shadow), then scale the distance to fit.
    target.addScaledVector(right, (x0 + x1) / 2 * dist * t * aspect).addScaledVector(up, ((y0 + y1) / 2 + 0.04) * dist * t);
    dist *= Math.max((x1 - x0) / 2 / s.fill, (y1 - y0) / 2 / s.fill);
  }
  cam.position.copy(target).addScaledVector(dir, dist);
  cam.lookAt(target);
  cam.updateProjectionMatrix();
  s.focusDist = dist;
}

// Straight down from above, top of the book towards the top of the frame.
function fitCamera(s, aspect) {
  if (s.view === 'angle' || onSet(s.p)) return fitAngled(s, aspect);
  let { w, h, d } = s.dims, cx = 0, cz = 0;
  if (s.rig) { // an open book: framed by where it lies
    const fb = s.rig.frameBox();
    w = fb.max.x - fb.min.x; h = fb.max.y - fb.min.y;
    s.scene.updateMatrixWorld(true);
    const c = s.group.localToWorld(fb.getCenter(new THREE.Vector3()));
    cx = c.x; cz = c.z;
  }
  const cam = s.camera;
  cam.aspect = aspect;
  const t = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
  const c = Math.abs(Math.cos(s.angle)), n = Math.abs(Math.sin(s.angle));
  const footW = w * c + h * n, footH = h * c + w * n;
  const dist = Math.max((footH / s.fill) / 2 / t, (footW / s.fill) / 2 / (t * aspect));
  // Frame the book a touch up and to the left, leaving room for the shadow falling down and right.
  const off = Math.min(footW, footH) * 0.05 / (s.books ? 2 * s.k : 1); // several books' shadows are no longer than one's
  cam.up.set(0, 0, -1);
  cam.position.set(cx + off, d + dist, cz + off);
  cam.lookAt(cx + off, 0, cz + off);
  cam.updateProjectionMatrix();
  s.focusDist = dist;
}

// ---------- Scene per figure ----------
async function setup(fig) {
  const canvas = document.createElement('canvas');
  canvas.className = 'book-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  fig.prepend(canvas);
  const s = await stage(fig, canvas, JSON.parse(fig.dataset.book));
  let first = true;
  new ResizeObserver(() => { if (first) { first = false; return; } enqueue(s); }).observe(fig);
  return s;
}

// A book from settings p, on its table and lit, to be drawn into canvas: at the size the canvas shows
// on screen, or at size ({ W, H } px) for a still made off screen.
async function stage(fig, canvas, p, size = null) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(p.tint);
  scene.environment = envMap;
  scene.environmentIntensity = 0.3;
  const table = makeTable(p);
  scene.add(table);
  // How finely the case's print needs drawing: pixels per mm on screen.
  const rect = size ? { width: size.W, height: size.H } : canvas.getBoundingClientRect();
  const tall = size ? size.H : rect.height * Math.min(window.devicePixelRatio || 1, 2);
  if (p.books) p.arrange = arrangeOf(p);
  p._ppmm = tall / (p.focus ? (p.span ?? 60) : Math.max(...(p.size || [156, 234])) / (p.fill ?? 0.75));

  // Built standing up, front cover facing +z; tip it onto its back so the cover faces the camera.
  // (Or, with p.stand, leave it standing, on its tail; or, with p.float, hang it in the air: see face.)
  const { group, dims, rig, books } = p.books ? await makeSet(p, tall, rect.width / rect.height) : await makeBook(p);
  const pivot = new THREE.Group(), angle = p.angle ?? 0;
  let floater = null, box = null;
  pivot.rotation.y = angle;
  if (books) { for (const b of books) pivot.add(b.shadow); }
  else if (p.float) { // it turns about its middle
    floater = new THREE.Group();
    box = rig ? rig.openBox : new THREE.Box3().setFromObject(group);
    box.getCenter(group.position).negate();
    floater.add(pivot);
  } else if (p.stand) {
    group.position.y = dims.h / 2;
    if (!rig) pivot.add(contactShadow({ w: dims.w, h: dims.d }));
  } else {
    group.rotation.x = -Math.PI / 2; group.position.y = dims.d / 2;
    pivot.add(contactShadow(dims, rig?.openBox));
  }
  pivot.add(group);
  scene.add(floater ?? pivot);

  // Where the lights aim: see aimLights.
  const aim = new THREE.Object3D();
  scene.add(aim);

  // Warm key light overhead and to the upper left, like a big window; faint cool fill from the right.
  // A spot rather than a sun, so light falls off across the cover and table as it does in a studio.
  // A standing book faces the camera, not the ceiling, so its light comes round to the camera's side, and
  // goes round with it (see face).
  const keyFrom = onSet(p) ? STAND_KEY : p.view === 'angle' ? new THREE.Vector3(-5.5, 6.5, 2.5) : new THREE.Vector3(-6.2, 4.2, -4.2);
  const key = new THREE.SpotLight(0xfff4e6, 330, 0, 0.7, 1, 2);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.bias = -0.0002;
  key.shadow.camera.near = 2;
  key.target = aim;
  scene.add(key);
  // The rest of the room: soft light from the whole sky, moved round it pass by pass (see accumulate).
  const sky = new THREE.DirectionalLight(0xf2f0ea, SKY);
  sky.castShadow = true;
  sky.shadow.mapSize.set(2048, 2048);
  sky.shadow.bias = -0.0002;
  sky.target = aim;
  scene.add(sky);
  const rim = new THREE.DirectionalLight(0xe9eefb, 0.25);
  rim.position.set(6, 5, 2);
  scene.add(rim);

  const s = {
    fig, canvas, ctx: canvas.getContext('2d'), size, p, scene, table, pivot, floater, box: floater && box, key, rim, dims, angle, rig, books,
    camera: new THREE.PerspectiveCamera(20, 1, 0.1, 100),
    // Top-down: low and raking, so shadows run long and paper tooth shows. Angled: higher, from
    // the left and a little in front, so both the spine and the tail are lit.
    keyFrom, keyBase: keyFrom.clone(), k: 1, sky, aim,
    group, view: p.view, elev: frontOn(p) ? FRONT_ELEV : p.elevation ?? ELEV, azim: frontOn(p) ? 0 : p.azimuth ?? AZIM, focus: p.focus, span: p.span,
    // Lens radius in mm: none for a whole book, which is all in focus. For a close-up, a lens stopped
    // well down: the detail stays sharp, and only a really close look softens the table beyond it, and
    // a little of the book far from the detail.
    aperture: p.aperture ?? (p.focus || p.focusOn != null ? Math.min(0.5, (p.span ?? 60) * 0.025) : 0),
    fill: p.fill ?? (p.view === 'angle' ? 0.8 : 0.72),
    seq: 0, version: 0,
  };
  s.passes = s.aperture > 0 ? DOF_PASSES : STILL_PASSES;
  if (books) placeSet(s);
  face(s);
  aimLights(s);
  if (rig) {
    await rig.ready(); // a book opens on finished pages
    rig.onArt = () => { if (!s.raf && !s.drag) enqueue(s); };
  }
  return s;
}

// Aim the lights, and fit the patch their shadow maps cover (so shadows stay crisp): the whole book and
// the table round it, or just the detail a close-up shows. Several books together are lit by a studio
// bigger by as much as they are (s.k), so that the light falls across them all as it does across one.
function aimLights(s) {
  const { p, aim, dims, group, rig, key, sky } = s, focus = s.focus;
  s.scene.updateMatrixWorld(true);
  if (focus) group.localToWorld(aim.position.set(...focus).multiplyScalar(MM));
  else if (rig) group.localToWorld(rig.openBox.getCenter(aim.position));
  else if (s.floater) aim.position.copy(s.floater.position);
  else aim.position.set(0, (p.stand ? dims.h : dims.d) / 2, 0);
  const whole = Math.hypot(dims.w, dims.h, s.books ? dims.d : 0) / 2 + 0.1;
  const k = s.k = s.books ? Math.max(1, whole / 1.9) : 1;
  const reach = focus ? (p.span ?? 60) * MM : whole, texel = 2 * reach / 2048;
  face(s);
  key.intensity = 330 * k * k;
  key.shadow.focus = Math.min(1, Math.atan(reach / s.keyBase.distanceTo(aim.position)) / 0.7);
  key.shadow.normalBias = texel * 3;
  key.shadow.camera.far = 30 * k;
  Object.assign(sky.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.5, far: 25 * k });
  sky.shadow.camera.updateProjectionMatrix();
  sky.shadow.normalBias = texel * 2;
  s.camera.far = 100 * k;
  s.table.scale.setScalar(k);
  s.table.material.normalMap?.repeat.setScalar(60 * k / (14 * MM));
}

// A book that stands or floats, a row or a pile is shot on a set, facing the camera: the sweep behind it
// and the light beside the camera stay put with the camera, as if the book were turned in front of them.
const STAND_KEY = new THREE.Vector3(-4.6, 5.4, 5.6), STAND_RIM = new THREE.Vector3(6, 3.5, 5), UP = new THREE.Vector3(0, 1, 0);
function onSet(p) { return !!(p.stand || p.float || (p.books && arrangeOf(p).as !== 'grid')); }
function frontOn(p) { return onSet(p) && p.view !== 'angle'; }
function face(s) {
  if (!onSet(s.p)) { s.keyBase.copy(s.keyFrom).multiplyScalar(s.k); return; }
  const az = -THREE.MathUtils.degToRad(s.azim);
  s.table.rotation.y = az;
  s.keyBase.copy(STAND_KEY).multiplyScalar(s.k).applyAxisAngle(UP, az);
  s.rim.position.copy(STAND_RIM).applyAxisAngle(UP, az);
  if (!s.floater) return;
  // Hung so that its lowest corner is `lift` mm off the ground.
  const q = floatTilt(s.p.float, s.azim), half = s.box.getSize(new THREE.Vector3()).multiplyScalar(0.5);
  s.floater.quaternion.copy(q);
  const m = new THREE.Matrix4().makeRotationFromQuaternion(q.multiply(s.pivot.quaternion)).elements;
  s.floater.position.y = (s.p.float.lift ?? 40) * MM + Math.abs(m[1]) * half.x + Math.abs(m[5]) * half.y + Math.abs(m[9]) * half.z;
}
// A floating book's tilt, as the camera sees it, whichever way round the book is turned: pitch, its head
// towards the camera (or away); roll, over to the left (or right). Degrees.
function floatTilt({ pitch = 0, roll = 0 }, azim) {
  const rad = THREE.MathUtils.degToRad, q = (axis, a) => new THREE.Quaternion().setFromAxisAngle(axis, rad(a));
  return q(UP, -azim).multiply(q(new THREE.Vector3(0, 0, 1), roll)).multiply(q(new THREE.Vector3(1, 0, 0), pitch)).multiply(q(UP, azim));
}

// ---------- Several books together ----------
// p.books: a list of books, each with settings of its own, and p.arrange how they're set out:
//   as: "row" (standing, spines to the front, first on the left), "pile" (lying one on another, spines to
//       the front, first on top) or "grid" (lying side by side, in rows)
//   loose: 0 to 1, how casually they're placed; gap: mm between them; cols: how many to a row of the grid
function arrangeOf(p) {
  const a = typeof p.arrange === 'string' ? { as: p.arrange } : p.arrange ?? {};
  return { as: 'row', loose: a.as === 'pile' ? 0.35 : 0, ...a };
}
async function makeSet(p, tall, aspect) {
  const { as, cols, gap = 25 } = p.arrange, n = p.books.length, size = b => b.size || [156, 234, 32], most = i => Math.max(...p.books.map(b => size(b)[i]));
  // Roughly how big the whole will be, for how finely to draw the print.
  const sum = p.books.reduce((t, b) => t + size(b)[2] + 6, 0), c = Math.min(n, cols || autoCols(n));
  const [W, H] = as === 'row' ? [sum, most(1)] : as === 'pile' ? [most(1), sum] : [c * (most(0) + gap), Math.ceil(n / c) * (most(1) + gap)];
  const ppmm = tall * (p.fill ?? 0.75) / Math.max(H, W / aspect);
  p._studio = studioFor(p);
  const group = new THREE.Group(), books = [];
  for (const [i, q] of p.books.entries()) {
    const near = (p.focus || p.focusOn != null) && i === (p.focusOn ?? 0), [w, h, d] = size(q);
    const px = near ? tall / (p.span ?? 60) : ppmm, room = p._most ?? (near ? 6144 : SMALL ? 2048 : 4096);
    const b = { ...q, tint: p.tint, open: 0, stand: false, float: null, focus: null, _studio: p._studio, _ppmm: px };
    b._most = Math.round(Math.min(room, Math.max(n > 12 ? 640 : 1536, 1.2 * px * Math.max(h, 2 * w + d))));
    const { group: g } = await makeBook(b), box = new THREE.Box3().setFromObject(g), holder = new THREE.Group();
    box.getCenter(g.position).negate();
    holder.add(g);
    holder.userData.nth = i;
    group.add(holder);
    const { x, y, z } = box.getSize(new THREE.Vector3());
    books.push({ holder, x, y, z, shadow: contactShadow(as === 'row' ? { w: x, h: z } : { w: x, h: y }) });
  }
  return { group, dims: { w: W * MM, h: H * MM, d: 0.5 }, rig: null, books };
}
const autoCols = n => n <= 4 ? n : Math.ceil(Math.sqrt(n * 1.2));

// Set the books of s out, and find the room they take up: s.dims, as for a book lying down (w across, h
// from back to front, d high).
function placeSet(s) {
  const { books, p } = s, { as, loose, cols, gap } = p.arrange, n = books.length, turn = Math.PI / 2;
  const any = (i, b) => (halton(i + 1, b) * 2 - 1) * loose; // the same every time
  const lay = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -turn), spin = a => new THREE.Quaternion().setFromAxisAngle(UP, a);
  const put = (b, x, y, z, yaw, flat) => {
    b.holder.position.set(x, y, z);
    b.holder.quaternion.copy(spin(yaw));
    if (flat) b.holder.quaternion.multiply(lay);
    b.yaw = yaw;
  };
  if (as === 'row') {
    let x = 0;
    books.forEach((b, i) => { put(b, x + b.z / 2, b.y / 2, -b.x / 2 + any(i, 3) * 8 * MM, turn); x += b.z + (gap ?? 0.3) * MM; });
  } else if (as === 'pile') {
    let y = 0;
    for (let i = n - 1; i >= 0; i--) {
      const b = books[i];
      put(b, any(i, 2) * 14 * MM, y + b.z / 2, -b.x / 2 + any(i, 3) * 10 * MM, turn + any(i, 5) * 0.2, true);
      y += b.z + 0.1 * MM;
    }
  } else {
    const c = Math.min(n, cols || autoCols(n)), g = (gap ?? 25) * MM, W = Math.max(...books.map(b => b.x)) + g, H = Math.max(...books.map(b => b.y)) + g;
    const most = Math.min(0.12, g / H);
    books.forEach((b, i) => { // level at the tail; a short last row in the middle
      const row = Math.floor(i / c), inRow = Math.min(c, n - row * c);
      put(b, (i % c - (inRow - 1) / 2) * W + any(i, 2) * g * 0.2, b.z / 2, row * H + (H - g - b.y) / 2 + any(i, 3) * g * 0.2, any(i, 5) * most, true);
    });
  }
  const box = new THREE.Box3(), v = new THREE.Vector3();
  for (const b of books) {
    b.holder.updateMatrix();
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) box.expandByPoint(v.set(x * b.x / 2, y * b.y / 2, z * b.z / 2).applyMatrix4(b.holder.matrix));
  }
  const mid = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
  books.forEach((b, i) => {
    b.holder.position.x -= mid.x; b.holder.position.z -= mid.z;
    b.shadow.position.set(b.holder.position.x, 0.002, b.holder.position.z);
    b.shadow.quaternion.copy(spin(b.yaw)).multiply(lay);
    b.shadow.visible = as !== 'pile' || i === n - 1;
  });
  Object.assign(s.dims, { w: size.x, h: size.z, d: size.y });
  // A close-up of one of them that isn't told where to look: its title, on the spine or the front.
  if (p.focusOn != null && !p.focus) {
    const b = books[Math.min(n - 1, p.focusOn)];
    v.set(...(as === 'grid' ? [-0.14 * b.x, b.y / 2 - 0.17 * b.x, b.z / 2] : [-b.x / 2, 0.28 * b.y, 0]));
    b.holder.updateMatrix();
    s.focus = v.applyMatrix4(b.holder.matrix).divideScalar(MM).toArray();
  }
}

// Free a stage's GPU memory: its meshes, materials, textures (all but those every book shares) and
// shadow maps. Any render of it under way stops.
function dispose(s) {
  s.version++;
  s.ptUndo?.();
  if (s.raf) cancelAnimationFrame(s.raf);
  s.rig?.dispose();
  const keep = new Set(Object.values(shared)), done = new Set();
  s.scene.traverse(o => {
    o.geometry?.dispose();
    o.shadow?.dispose();
    for (const m of [].concat(o.material ?? [])) {
      if (done.has(m)) continue;
      done.add(m);
      for (const t of [...Object.values(m), m.userData.finishMap]) if (t?.isTexture && !keep.has(t)) t.dispose();
      m.dispose();
    }
  });
}

// ---------- The book suite (/suite/) ----------
// One book per figure, built afresh whenever its look changes, and redrawn without rebuilding when only
// the camera, the book's turn on the table or the table's colour changes. It refines on screen pass by pass.
const live = new WeakMap(); // figure → { canvas, s: the book on show, n: builds asked for }

// Build book p in figure fig, in place of the one there, and start drawing it. Resolves once it's built,
// with { rendered }, a promise of whether its still was finished; or with null if newer settings
// overtook it. onProgress(k, of) hears of each batch of passes.
export async function drawBook(fig, p, onProgress) {
  await init();
  let st = live.get(fig);
  if (!st) {
    const canvas = Object.assign(document.createElement('canvas'), { className: 'book-canvas' });
    fig.prepend(canvas);
    live.set(fig, st = { canvas, s: null, n: 0 });
    new ResizeObserver(() => { if (st.s) enqueue(st.s); }).observe(fig);
  }
  const n = ++st.n, s = await stage(fig, st.canvas, structuredClone(p));
  if (n !== st.n) { dispose(s); return null; }
  const old = st.s;
  st.s = Object.assign(s, { progressive: true, onProgress });
  if (old) { old.version++; if (old.raf) cancelAnimationFrame(old.raf); } // stop drawing it, but keep it (and the shaders it shares) until the new one is drawn
  // A book just opened: show the cover going over.
  if (s.rig && old && !old.rig && s.p.open >= 1) {
    const to = s.rig.at;
    s.rig.set(0);
    const rendered = animate(s, 0, to);
    rendered.then(() => dispose(old));
    return { rendered };
  }
  const rendered = enqueue(s);
  if (old) rendered.then(() => dispose(old));
  return { rendered };
}

// ---------- Opening the book and turning its pages ----------
// While anything moves, each frame is drawn in a single pass; once it stops, it refines as usual.
function liveDraw(s) {
  s.version++;
  s.ptUndo?.();
  const { W, H } = prepare(s);
  accumulate(s, s.seq++, 0, W, H);
  present(s, W, H);
  s.fig?.classList.add('is-3d');
}

// Move s's open book from `from` turns to `to`, a leaf at a time (several go over quickly, one by one).
// A long way, it's a riffle: RIFFLE leaves are seen to turn, while the rest go over with them.
// Resolves with where it ends up, or with where it was stopped if something else moved it first.
const RIFFLE = 8;
function animate(s, from, to, ms) {
  if (s.raf) { cancelAnimationFrame(s.raf); s.settle?.(s.rig.at); }
  const rig = s.rig, long = Math.abs(to - from) > RIFFLE + 1;
  if (long) from = Math.round(from);
  const span = Math.abs(to - from), way = Math.sign(to - from);
  ms ??= span <= 1 ? 750 * Math.max(0.35, span) : Math.min(1800, 650 + 90 * span);
  // How far along a riffle is, k of the way through its time. The first leaf and the last turn as
  // themselves; between them, the leaves going over are counted off evenly.
  const riffle = k => {
    const u = Math.min(RIFFLE - 1e-6, k * RIFFLE), i = Math.floor(u);
    const gone = i === 0 ? 0 : i === RIFFLE - 1 ? span - 1 : 1 + Math.floor((span - 2) * (u - 1) / (RIFFLE - 2));
    rig.skim = i > 0 && i < RIFFLE - 1 ? to : null;
    return k >= 1 ? span : gone + u - i;
  };
  rig.skim = null;
  rig.dir = to >= from ? 1 : -1;
  return new Promise(done => {
    const t0 = performance.now();
    s.settle = done;
    const step = now => {
      const k = Math.min(1, (now - t0) / ms);
      rig.set(long ? from + way * riffle(k) : from + (to - from) * k);
      liveDraw(s);
      if (k < 1) { s.raf = requestAnimationFrame(step); return; }
      s.raf = 0; s.settle = null;
      enqueue(s);
      done(to);
    };
    s.raf = requestAnimationFrame(step);
  });
}

const stageOf = fig => { const s = live.get(fig)?.s; return s?.rig ? s : null; };

// Turn fig's open book to n turns (0: closed; the front cover is the first). Resolves when it's there.
export function turnTo(fig, n) {
  const s = stageOf(fig);
  if (!s) return Promise.resolve(null);
  n = Math.max(0, Math.min(s.rig.units, Math.round(n)));
  return animate(s, s.rig.at, n);
}

// The open book's turns: where it lies and how many there are; or null for a closed book.
export function openState(fig) {
  const s = stageOf(fig);
  return s ? { at: s.rig.at, units: s.rig.units } : null;
}

// Take hold of the page under a point, to turn it by dragging: the top leaf on the right turns over to
// the left, the one on the left back again (or the front cover, shut). Returns { dir } or null.
const ray = new THREE.Raycaster();
export function grabLeaf(fig, clientX, clientY) {
  const s = stageOf(fig);
  if (!s || s.raf) return null;
  const r = s.canvas.getBoundingClientRect();
  s.camera.updateMatrixWorld();
  ray.setFromCamera(new THREE.Vector2((clientX - r.left) / r.width * 2 - 1, 1 - (clientY - r.top) / r.height * 2), s.camera);
  const hit = ray.intersectObject(s.group, true).find(h => h.object.visible && h.object.userData.role);
  if (!hit) return null;
  const role = hit.object.userData.role, at = Math.round(s.rig.at);
  const dir = role === 'right' && at < s.rig.units ? 1 : (role === 'left' || role === 'cover') && at >= 1 ? -1 : 0;
  if (!dir) return null;
  const y = s.group.worldToLocal(hit.point.clone()).y;
  s.rig.lead = y > 0 ? 1 : -1;
  // Where the fore-edges fall on screen at that height: dragging from one to the other turns the leaf.
  const toScreen = v => { const q = s.group.localToWorld(v).project(s.camera); return r.left + (q.x + 1) / 2 * r.width; };
  s.drag = { base: at, dir, xR: toScreen(s.rig.foreEdge(1, y)), xL: toScreen(s.rig.foreEdge(-1, y)) };
  if (dir < 0 && at === 1 && !onSet(s.p)) s.drag.xL = toScreen(s.rig.openBox.min.clone().setY(y).setZ(-s.dims.d / 2));
  return { dir };
}

// Which page of fig's open book is under a point on screen: 'left', 'right' or null.
export function sideOn(fig, clientX, clientY) {
  const s = stageOf(fig);
  if (!s) return null;
  const r = s.canvas.getBoundingClientRect();
  s.camera.updateMatrixWorld();
  ray.setFromCamera(new THREE.Vector2((clientX - r.left) / r.width * 2 - 1, 1 - (clientY - r.top) / r.height * 2), s.camera);
  const role = ray.intersectObject(s.group, true).find(h => h.object.visible && h.object.userData.role)?.object.userData.role;
  return role === 'left' || role === 'right' ? role : null;
}

export function dragLeaf(fig, clientX) {
  const s = stageOf(fig), g = s?.drag;
  if (!g) return;
  const k = Math.max(0, Math.min(1, (g.xR - clientX) / ((g.xR - g.xL) || 1)));
  s.rig.dir = g.dir;
  s.rig.set(g.dir > 0 ? g.base + k : g.base - 1 + k);
  liveDraw(s);
}

// Let go: the leaf carries on over if it's more than a third of the way, or falls back. Resolves with
// the turns it settles at.
export function dropLeaf(fig) {
  const s = stageOf(fig), g = s?.drag;
  if (!g) return Promise.resolve(null);
  s.drag = null;
  const at = s.rig.at, gone = g.dir > 0 ? at - g.base : g.base - at;
  const to = gone > 0.33 ? g.base + g.dir : g.base;
  const rig = s.rig, dir = g.dir;
  const p = animate(s, at, to, 700 * Math.max(0.3, Math.abs(to - at)));
  rig.dir = dir; // the leaf keeps the shape it was dragged with, whichever way it goes now
  return p;
}

// Redraw fig's book without rebuilding it, with any of: elevation and azimuth (the angled view's camera,
// degrees), fill (how much of the frame the book fills), span (how many mm a close-up shows: the print
// and shadows stay as fine as they were built for until the book is rebuilt), angle (its turn on the
// table, radians), tint.
export function adjustBook(fig, q) {
  const s = live.get(fig)?.s;
  if (!s) return null;
  if (q.elevation != null && !frontOn(s.p)) s.elev = s.p.elevation = q.elevation;
  if (q.azimuth != null && !frontOn(s.p)) s.azim = s.p.azimuth = q.azimuth;
  if (q.fill != null) s.fill = q.fill;
  if (q.span != null) s.span = q.span;
  if (q.angle != null) s.pivot.rotation.y = s.angle = s.p.angle = q.angle;
  if (q.float && s.floater) s.p.float = q.float;
  if (q.arrange && s.books) { s.p.arrange = arrangeOf({ arrange: { ...q.arrange, as: s.p.arrange.as } }); placeSet(s); }
  if (s.books || s.floater) aimLights(s); else face(s);
  if (q.tint != null) { s.scene.background.set(q.tint); s.table.material.color.set(q.tint); }
  if (q.render !== undefined) s.p.render = q.render;
  s.p._studio?.copy(studioFor(s.p)); // the gloss reflector follows the camera
  return enqueue(s);
}

// Where a point on screen falls on fig's book: [x, y, z] in mm from the middle of the book (x towards the
// fore-edge, y the head, z the front cover), as a close-up's focus takes it; or null, off the book.
export function pointOn(fig, clientX, clientY) {
  const s = live.get(fig)?.s;
  if (!s) return null;
  const r = s.canvas.getBoundingClientRect(), ray = new THREE.Raycaster();
  s.camera.updateMatrixWorld();
  ray.setFromCamera(new THREE.Vector2((clientX - r.left) / r.width * 2 - 1, 1 - (clientY - r.top) / r.height * 2), s.camera);
  const hit = ray.intersectObject(s.group, true)[0];
  return hit ? s.group.worldToLocal(hit.point.clone()).divideScalar(MM).toArray().map(Math.round) : null;
}

// Which of fig's several books is under a point on screen: its place in the list, or null.
export function bookOn(fig, clientX, clientY) {
  const s = live.get(fig)?.s;
  if (!s?.books) return null;
  const r = s.canvas.getBoundingClientRect(), ray = new THREE.Raycaster();
  s.camera.updateMatrixWorld();
  ray.setFromCamera(new THREE.Vector2((clientX - r.left) / r.width * 2 - 1, 1 - (clientY - r.top) / r.height * 2), s.camera);
  let o = ray.intersectObject(s.group, true)[0]?.object;
  while (o && o.userData.nth == null) o = o.parent;
  return o ? o.userData.nth : null;
}

// A finished still of book p, W × H px, made off screen for saving: with more passes than on screen,
// and its print drawn finer. Resolves with the canvas, or null if it was overtaken.
export async function stillOf(p, W, H, onProgress) {
  await init();
  const canvas = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const s = await stage(null, canvas, { ...structuredClone(p), _most: 6144 }, { W, H });
  Object.assign(s, { passes: 256, cycle: 256, onProgress });
  if (p.render === 'path') Object.assign(s, { passes: 0, samples: SAVE_SAMPLES }); // straight to the path tracer
  const finished = await enqueue(s);
  dispose(s);
  return finished ? canvas : null;
}

// ---------- Path tracing: photographic stills ----------
// With render: 'path', a still goes on from the quick render above to a path-traced one: light followed
// as it bounces round the scene, as a renderer like Blender's Cycles does it, so it falls softly into the
// gutter, picks up the colour of what it bounces off, and shows in gloss and foil as a real studio would.
// Moving or turning a page draws quickly as before; once still, the path tracer takes over again.
// The tracer (three-gpu-pathtracer) is loaded only when first wanted.
const TRACE_SAMPLES = 640, SAVE_SAMPLES = 1024;
let PT = null, tracer = null;

let traceLost = false;
async function pathTracer() {
  PT ??= await import('three-gpu-pathtracer');
  if (!tracer) {
    // If the GPU is ever lost under it, stop path tracing for the rest of the visit rather than risk the
    // browser turning WebGL off altogether; the quick render carries on once the context comes back.
    renderer.domElement.addEventListener('webglcontextlost', e => { e.preventDefault(); traceLost = true; tracer = null; });
    tracer = new PT.WebGLPathTracer(renderer);
    Object.assign(tracer, {
      renderDelay: 0, minSamples: 1, fadeDuration: 0, rasterizeScene: false, renderToCanvas: false,
      dynamicLowRes: false, synchronizeRenderSize: true, renderScale: 1,
    });
    // Keep bounces + transmissiveBounces at 12 or more: the tracer sizes its table of random numbers
    // from them (that sum + 5 slots) but its shader reads slots up to 16 whatever they are, and any slot
    // past the table's end gives the same number every sample, which leaves a grain that never clears.
    tracer.bounces = 8;
    tracer.transmissiveBounces = 4;
    tracer.filterGlossyFactor = 0.15; // tames the odd firefly off gloss without dulling it
  }
  return tracer;
}

async function traceStill(s, v) {
  if (traceLost) return true;
  let pt;
  try { pt = await pathTracer(); } catch (err) { console.warn('Path tracing unavailable:', err); return true; }
  if (s.version !== v) return false;
  const { W, H } = prepare(s);
  const undo = ptStage(s);
  const cam = ptCamera(s, PT);
  const ts = ptTextureSize(s);
  pt.textureSize.setScalar(ts);
  // Small tiles, so no one draw keeps the GPU long enough for the browser to give up on it.
  pt.tiles.set(Math.ceil(W / 192), Math.ceil(H / 192));
  pt.setScene(s.scene, cam);
  const want = s.samples ?? TRACE_SAMPLES;
  try {
    let shown = 0, fence = null, batch = 1, waited = 0;
    const gl = renderer.getContext(), perSample = pt.tiles.x * pt.tiles.y;
    while (pt.samples < want) {
      if (s.version !== v) return false;
      if (traceLost) return true; // the GPU gave up on it once: leave the quick still
      // Only give the GPU more once it has finished what it was given: queued faster than it can trace,
      // work piles up until the browser decides the GPU has hung and takes WebGL away. Done by the next
      // frame, it can take more at a time; kept waiting, less.
      if (fence) {
        if (gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) { waited++; await frame(); continue; }
        gl.deleteSync(fence); fence = null;
        batch = waited ? Math.max(1, batch >> 1) : Math.min(16, batch * 2);
        waited = 0;
      }
      for (let i = 0; i < batch * perSample && pt.samples < want; i++) pt.renderSample(); // whole samples
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      // Keep the clean quick still on screen until the trace has settled enough to beat it.
      if (pt.samples >= 12 && Math.floor(pt.samples) !== shown) { shown = Math.floor(pt.samples); presentTexture(s, pt.target.texture, W, H); }
      s.onProgress?.(Math.min(want, pt.samples), want);
      await frame();
    }
    if (fence) gl.deleteSync(fence);
    presentTexture(s, pt.target.texture, W, H);
    return true;
  } finally { undo(); }
}

function presentTexture(s, tex, W, H) {
  ensureTargets(W, H);
  quad.material = outMat;
  outMat.map = tex;
  renderer.setRenderTarget(null);
  renderer.render(quadScene, quadCam); // tone mapping + sRGB happen here
  s.ctx.drawImage(renderer.domElement, 0, 0, W, H);
}

// Light the scene as a studio for the tracer: a big softbox where the key light is, and the room's light
// from a sky all round, in place of the quick render's lights; the contact shadow (a stand-in) goes, and
// every material swaps for one the tracer can read. Returns a function that puts it all back.
const PT_LEAF = 0.08 * MM; // how far behind its recto a leaf's verso lies while tracing
function ptStage(s) {
  const undo = [];
  s.scene.traverse(o => {
    if (!o.isMesh) return;
    if (o.userData.fake && o.visible) { o.visible = false; undo.push(() => { o.visible = true; }); return; }
    const was = o.material;
    o.material = Array.isArray(was) ? was.map(ptMaterial) : ptMaterial(was);
    undo.push(() => { o.material = was; });
    // A leaf is drawn as two faces in one place, its recto (front side) and verso (back side). A tracer
    // passes through a face it meets from behind, and with the other face in the same place it slips
    // straight through the leaf; so give the leaf its thickness, with the verso a hair behind.
    const g = o.geometry, nrm = g.attributes.normal;
    if (was.side === THREE.BackSide && nrm) {
      const g2 = g.clone(), pos = g2.attributes.position;
      for (let i = 0; i < pos.count; i++) pos.setXYZ(i, pos.getX(i) - nrm.getX(i) * PT_LEAF, pos.getY(i) - nrm.getY(i) * PT_LEAF, pos.getZ(i) - nrm.getZ(i) * PT_LEAF);
      g2.computeBoundingSphere();
      o.geometry = g2;
      undo.push(() => { o.geometry = g; g2.dispose(); });
    }
  });
  for (const l of [s.key, s.sky, s.rim]) if (l?.visible) { l.visible = false; undo.push(() => { l.visible = true; }); }
  // The softbox: as big as the quick render's light disc, as bright as its spot.
  const size = 2 * AREA, box = new THREE.RectAreaLight(0xfff8ef, 330 / (size * size) * PT_KEY, size * s.k, size * s.k);
  box.position.copy(s.keyBase);
  box.lookAt(s.aim.position);
  s.scene.add(box);
  undo.push(() => { s.scene.remove(box); box.dispose(); });
  // A broad diffuser overhead, as a photographer hangs one: little light of its own, but something
  // bright for gloss and foil to catch, which otherwise mirror only the dim room.
  // Hung over the key's side, so its sheen falls across a cover rather than veiling all of it.
  const dsz = 7, diff = new THREE.RectAreaLight(0xffffff, 330 / (size * size) * PT_KEY * PT_DIFFUSER, dsz * s.k, dsz * s.k);
  const side = new THREE.Vector3(s.keyBase.x - s.aim.position.x, 0, s.keyBase.z - s.aim.position.z).setLength(4.5 * s.k);
  diff.position.copy(s.aim.position).add(side).add(new THREE.Vector3(0, 8 * s.k, 0));
  diff.lookAt(s.aim.position);
  s.scene.add(diff);
  undo.push(() => { s.scene.remove(diff); diff.dispose(); });
  const env = s.scene.environment, ei = s.scene.environmentIntensity;
  s.scene.environment = ptSky();
  s.scene.environmentIntensity = PT_SKY;
  undo.push(() => { s.scene.environment = env; s.scene.environmentIntensity = ei; });
  let done = false;
  s.ptUndo = () => { if (done) return; done = true; s.ptUndo = null; for (const f of undo.reverse()) f(); };
  return s.ptUndo;
}
const PT_KEY = 1.2, PT_SKY = 0.6, PT_DIFFUSER = 0.045;

// The room: brightest overhead, falling to the walls; under the table is never seen.
let skyTex = null;
function ptSky() {
  if (!skyTex) {
    skyTex = new PT.GradientEquirectTexture(256);
    skyTex.topColor.set(0xf4f2ec);
    skyTex.bottomColor.set(0x8a8780);
    skyTex.exponent = 1.4;
    skyTex.update();
  }
  return skyTex;
}

// The quick render's camera as a physical one, with its lens: depth of field is traced, not averaged.
function ptCamera(s, PT) {
  const c = s.camera, cam = new PT.PhysicalCamera();
  THREE.PerspectiveCamera.prototype.copy.call(cam, c);
  cam.position.copy(c.position); cam.quaternion.copy(c.quaternion);
  cam.clearViewOffset();
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld();
  if (s.aperture > 0) {
    cam.bokehSize = 20 * s.aperture; // the lens's diameter, as the tracer measures it (mm, of 1 m units)
    cam.focusDistance = s.focusDist;
  } else cam.fStop = 1e9;
  return cam;
}

// Every texture the tracer uses is packed into one array at one size: finer when there are fewer.
function ptTextureSize(s) {
  const seen = new Set();
  s.scene.traverseVisible(o => {
    if (!o.isMesh) return;
    for (const m of [].concat(o.material)) for (const k in m) if (m[k]?.isTexture) seen.add(m[k].source.uuid);
  });
  return seen.size <= 24 ? 2048 : 1024;
}

// A material as the tracer reads it. Bump maps become normal maps; a cover's special finishes, which
// the quick render draws in a shader of its own, become maps: foil a metal, varnish a clear coat, an
// emboss or deboss the true slope of its bevel, baked with the surface's grain into one normal map.
const ptMats = new WeakMap();
function ptMaterial(m) {
  if (ptMats.has(m)) return ptMats.get(m);
  let pm = m;
  if (m.isMeshStandardMaterial) {
    pm = new THREE.MeshPhysicalMaterial();
    if (m.isMeshPhysicalMaterial) pm.copy(m); else THREE.MeshStandardMaterial.prototype.copy.call(pm, m);
    pm.onBeforeCompile = () => {};
    if (m.bumpMap) {
      if (!pm.normalMap) { pm.normalMap = normalFromBump(m.bumpMap, m.bumpScale); pm.normalScale.set(1, 1); }
      pm.bumpMap = null;
    }
    const fin = m.userData.finishMap;
    if (fin) bakeFinish(pm, m, fin, m.userData.finishCoat ?? 0);
  }
  ptMats.set(m, pm);
  return pm;
}

const pixelsOf = (() => {
  const cache = new WeakMap();
  return img => {
    if (!cache.has(img)) {
      const c = img instanceof HTMLCanvasElement ? img : Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
      if (c !== img) c.getContext('2d').drawImage(img, 0, 0);
      cache.set(img, { w: c.width, h: c.height, d: c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data });
    }
    return cache.get(img);
  };
})();
const texLike = (src, canvas, srgb = false) => {
  const t = canvasTex(canvas, srgb);
  for (const k of ['wrapS', 'wrapT', 'flipY', 'rotation', 'channel']) t[k] = src[k];
  t.repeat.copy(src.repeat); t.offset.copy(src.offset); t.center.copy(src.center);
  return t;
};

// A bump map's heights as a normal map. The quick render's bump strength depends on how big each texel
// is on screen; this keeps the same character: a texel-to-texel step of the full range slopes at 3 × scale.
const bumpNormals = new WeakMap();
function normalFromBump(tex, scale) {
  const key = `${scale}`, per = bumpNormals.get(tex) ?? new Map();
  bumpNormals.set(tex, per);
  if (per.has(key)) return per.get(key);
  const { w, h, d } = pixelsOf(tex.image), k = 3 * scale / 255 / 2;
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h }), x = c.getContext('2d');
  const img = x.createImageData(w, h), H = (i, j) => { const o = (((j + h) % h) * w + ((i + w) % w)) * 4; return 0.3 * d[o] + 0.59 * d[o + 1] + 0.11 * d[o + 2]; };
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const dx = (H(i + 1, j) - H(i - 1, j)) * k, dy = (H(i, j + 1) - H(i, j - 1)) * k, l = Math.hypot(dx, dy, 1), o = (j * w + i) * 4;
    img.data[o] = (-dx / l * 0.5 + 0.5) * 255; img.data[o + 1] = (dy / l * 0.5 + 0.5) * 255; img.data[o + 2] = (1 / l * 0.5 + 0.5) * 255; img.data[o + 3] = 255;
  }
  x.putImageData(img, 0, 0);
  const t = texLike(tex, c);
  per.set(key, t);
  return t;
}

// The finish map (see finishLayers: red, height about mid-grey; green, varnish; blue, foil) as maps at
// its own resolution, with the surface's grain (normal and roughness maps, tiled) sampled into them.
function bakeFinish(pm, m, fin, coat) {
  const F = pixelsOf(fin.image), { w, h } = F, fd = F.d;
  let relief = false, foil = false, varnish = false;
  for (let o = 0; o < fd.length; o += 4) { if (fd[o] !== 128) relief = true; if (fd[o + 2] > 76) foil = true; if (fd[o + 1] > 0) varnish = true; }
  pm.clearcoat = coat > 0 || varnish ? 1 : 0;
  if (!relief && !foil && !varnish) return;
  const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
  const tile = tex => { // sample a tiled map at the finish map's texel, as the surface wears it
    if (!tex) return null;
    const P = pixelsOf(tex.image);
    return (i, j, ch) => {
      const u = ((i + 0.5) / w * tex.repeat.x + tex.offset.x) % 1, v = ((j + 0.5) / h * tex.repeat.y) % 1;
      return P.d[(Math.floor(v * P.h) * P.w + Math.floor(u * P.w)) * 4 + ch] / 255;
    };
  };
  const grainN = tile(m.normalMap), ns = m.normalScale?.x ?? 1, grainR = tile(m.roughnessMap);
  const mk = () => { const c = Object.assign(document.createElement('canvas'), { width: w, height: h }); return [c, c.getContext('2d'), c.getContext('2d').createImageData(w, h)]; };
  const [nc, nx, ni] = mk(), [rc, rx, ri] = mk(), [cc, cx, ci] = mk();
  const px = fin.userData.pxPerMM ?? 1, slope = FIN_RANGE / 255 * px / 2; // height step (levels) → slope
  const Hh = (i, j) => fd[((Math.min(h - 1, Math.max(0, j))) * w + Math.min(w - 1, Math.max(0, i))) * 4];
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const o = (j * w + i) * 4, fo = smooth(0.3, 0.6, fd[o + 2] / 255);
    // Normal: the grain (flattened by the hot foil die) plus the relief's slope, as derivatives.
    let ax = 0, ay = 0;
    if (grainN) { const gx = (grainN(i, j, 0) * 2 - 1) * ns, gy = (grainN(i, j, 1) * 2 - 1) * ns, gz = grainN(i, j, 2) * 2 - 1; ax = gx / gz * (1 - 0.85 * fo); ay = gy / gz * (1 - 0.85 * fo); }
    ax -= (Hh(i + 1, j) - Hh(i - 1, j)) * slope;
    ay += (Hh(i, j + 1) - Hh(i, j - 1)) * slope;
    const l = Math.hypot(ax, ay, 1);
    ni.data[o] = (ax / l * 0.5 + 0.5) * 255; ni.data[o + 1] = (ay / l * 0.5 + 0.5) * 255; ni.data[o + 2] = (1 / l * 0.5 + 0.5) * 255; ni.data[o + 3] = 255;
    // Roughness (green) and metalness (blue): foil is a metal, shiny or matt.
    const base = grainR ? grainR(i, j, 1) : 1, foilRough = (0.42 + (0.16 - 0.42) * smooth(0.85, 0.97, fd[o + 2] / 255)) / Math.max(0.05, pm.roughness);
    ri.data[o] = 255; ri.data[o + 1] = Math.min(255, (base + (foilRough - base) * fo) * 255); ri.data[o + 2] = fo * 255; ri.data[o + 3] = 255;
    // Clear coat (red): gloss laminate or spot varnish, but not over foil.
    ci.data[o] = Math.min(1, coat + fd[o + 1] / 255) * (1 - fo) * 255; ci.data[o + 3] = 255;
  }
  nx.putImageData(ni, 0, 0); rx.putImageData(ri, 0, 0); cx.putImageData(ci, 0, 0);
  pm.normalMap = texLike(fin, nc); pm.normalScale.set(1, 1);
  pm.roughnessMap = texLike(fin, rc);
  if (foil) { pm.metalnessMap = pm.roughnessMap; pm.metalness = 1; }
  if (pm.clearcoat) pm.clearcoatMap = texLike(fin, cc);
}

// The table top: a broad matte surface in the project's tint.
function makeTable(p) {
  const mat = new THREE.MeshStandardMaterial({ color: p.tint, roughness: 0.94 });
  if (p.table === 'paper') {
    // Same uncoated tooth as the Sonnets cover, at the same physical scale (one tile ≈ 14 mm).
    const tex = shared.tooth.clone();
    tex.needsUpdate = true;
    tex.repeat.set(60 / (14 * MM), 60 / (14 * MM));
    mat.normalMap = tex;
    mat.normalScale.set(0.9, 0.9);
  }
  const mesh = new THREE.Mesh(onSet(p) ? sweep() : new THREE.PlaneGeometry(60, 60), mat);
  if (!onSet(p)) mesh.rotation.x = -Math.PI / 2;
  mesh.receiveShadow = true;
  return mesh;
}

// The background for a standing book: a studio's paper sweep, the table running back and curving up into
// a wall with no line between them. The camera is on its +z side.
function sweep() {
  const BACK = 4, R = 5, line = [[30, 0], [6, 0], [0, 0], [-BACK, 0]]; // [z, y], front to back
  for (let i = 1; i <= 32; i++) { const a = i / 32 * Math.PI / 2; line.push([-BACK - R * Math.sin(a), R * (1 - Math.cos(a))]); }
  line.push([-BACK - R, 30]);
  const pos = [], nrm = [], uv = [], idx = [];
  let v = 0;
  line.forEach(([z, y], i) => {
    if (i) v += Math.hypot(z - line[i - 1][0], y - line[i - 1][1]) / 60;
    const a = Math.min(1, Math.max(0, i - 3) / 32) * Math.PI / 2;
    for (const x of [-30, 30]) { pos.push(x, y, z); nrm.push(0, Math.cos(a), Math.sin(a)); uv.push(x / 60, v); }
    if (i) { const k = 2 * i; idx.push(k - 2, k - 1, k + 1, k - 2, k + 1, k); }
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  return geo;
}

// Contact shadow: the dark, tight occlusion where the book's back board meets the table.
// box: an open book's bounds (in its own axes), which it lies under instead.
function contactShadow({ w, h }, box = null) {
  const bw = box ? box.max.x - box.min.x : w, bh = box ? box.max.y - box.min.y : h;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(bw * (box ? 1.04 : 1.1), bh * 1.1),
    new THREE.MeshBasicMaterial({ map: shared.contact, transparent: true, depthWrite: false, toneMapped: false, opacity: 0.55 }));
  m.rotation.x = -Math.PI / 2;
  m.position.y = 0.002;
  m.userData.fake = true; // a path-traced still has real contact shadows
  if (box) m.position.set((box.min.x + box.max.x) / 2, 0.002, -(box.min.y + box.max.y) / 2);
  return m;
}

// ---------- The book ----------
// Book options: format ("hardback" or "paperback"), size [w, h, d] in mm, jacket (true, or
// { flaps: mm, case: "#colour" }) and, for a paperback without one, flaps (true or mm: French flaps).
// size: width, height and bulk (the pages' thickness, as the printer gives it), in mm. The covers add to
// the bulk: a hardback's boards (board, in microns) and a paperback's card, and any flaps inside them.
async function makeBook(p) {
  const [w, h, bulk] = (p.size || [156, 234, 32]).map(v => v * MM);
  if (p.open > 0) { // open (without its jacket, which comes off to read it)
    p._studio ??= studioFor(p);
    const d = p.format === 'paperback' ? bulk + 2 * CARD : bulk + 2 * boardOf(p) + 2 * BLOCK_GAP;
    return makeOpenBook({ ...p, jacket: false, stand: p.stand || p.float }, w, h, d);
  }
  const g = new THREE.Group();
  const add = (mesh, parent = g) => { mesh.castShadow = mesh.receiveShadow = true; parent.add(mesh); return mesh; };
  const jacket = p.jacket && (p.jacket === true ? {} : p.jacket), paper = p.format === 'paperback';
  // Under a jacket the case (or cover) is plain, in a colour of its own: the jacket carries the print
  // and its finishes.
  p._studio ??= studioFor(p);
  const under = jacket ? {
    ...p, cover: jacket.case ?? p.cover, finish: paper ? 'matt' : 'cloth', lettering: false, effects: [],
    coverSrc: null, spineSrc: null, backSrc: null, wrapSrc: null,
  } : p;
  if (jacket) under._covered = true;
  const flaps = !jacket && flapWidth(p.flaps), inset = jacket ? 0.2 * MM : 0;
  const d = paper ? bulk + 2 * CARD + 2 * (flaps ? CARD : inset) : bulk + 2 * boardOf(p) + 2 * BLOCK_GAP;
  const shape = paper
    ? await makePaperback(under, add, w, h, d, { flaps, inset })
    : await makeCase(under, g, add, w, h, d);
  if (jacket) {
    // The jacket's inside is only seen in the gaps under it, where little light reaches: drawn a shade
    // darker than its cut edges, which catch the light.
    const t = shape.t, sheet = new THREE.MeshStandardMaterial({ color: '#f3f0e9', roughness: 0.9 });
    const inside = new THREE.MeshStandardMaterial({ color: '#a9a69f', roughness: 0.9 });
    await makeWrapper(p, add, { ...shape, score: null }, { // a jacket isn't scored
      T: 0.14 * MM, tb: t, s: paper ? 0.35 * MM : 0.3 * MM, sIn: paper ? 0.08 * MM : 0.075 * MM, bulge: 0.3 * MM,
      bow: Math.min(1.2 * MM, 0.03 * d), // a jacket isn't glued down: it arches off a square back
      settle: paper ? 0 : 0.75, // and lies closer to the boards in some places than others
      Hh: shape.H - (paper ? 0.1 : 0.25) * MM, F: flapWidth(jacket.flaps ?? true), inside, edge: sheet,
    });
  }
  return { group: g, dims: { w, h, d } };
}
// The pages' paper: "paper", one of these or a colour. Unless it says, a paperback is on the cream paper
// they're mostly printed on, and a hardback on something a little whiter.
const PAPERS = { bright: '#f8f8f5', white: '#f3efe5', ivory: '#ebe4d4', cream: '#e5dbc4', newsprint: '#d6cbb3' };
const paperOf = p => hexRGB(PAPERS[p.paper] ?? (/^#[0-9a-f]{6}$/i.test(p.paper ?? '') ? p.paper : PAPERS[p.format === 'paperback' ? 'cream' : 'ivory']));
const toned = (rgb, v) => `rgb(${rgb.map(c => Math.min(255, Math.round(c * v))).join(',')})`;
const flapWidth = f => f ? (typeof f === 'number' ? f : 90) : 0;
const CARD = 0.4 * MM;                // a paperback's cover
// A paperback cover's hinge score: PB_SCORE from the spine, a groove SCORE_W either side of its middle,
// pressed SCORE_D deep at the middle; scoreGroove(dx): how deep, dx from the middle.
const PB_SCORE = 6 * MM, SCORE_W = 0.6 * MM, SCORE_D = 0.15 * MM;
const scoreOf = p => p.scored === false ? null : PB_SCORE; // "scored": false for a cover with no hinge scores
// A paperback cover's card, where it isn't printed: its cut edges and its inside. White through,
// the edges a shade darker than the leaves beside them; or (rarely) dyed through in the cover colour,
// with "card": "dyed", the cut edges a touch deeper than its faces.
const cardMats = p => {
  const dyed = p.card === 'dyed' && p.cover;
  return {
    edge: new THREE.MeshStandardMaterial({ color: dyed ? new THREE.Color(p.cover).multiplyScalar(0.88) : '#ece8df', roughness: 0.85 }),
    inside: new THREE.MeshStandardMaterial({ color: dyed ? p.cover : '#f1ece1', roughness: 0.92 }),
  };
};
const scoreGroove = dx => { const q = Math.abs(dx) / SCORE_W; return q < 1 ? SCORE_D * (1 - q * q) ** 2 : 0; };
const BLOCK_GAP = 0.15 * MM;          // a hardback's text block to the inside of its boards
const boardOf = p => Math.min(4, Math.max(1, (p.board ?? 2500) / 1000)) * MM; // greyboard, given in microns: usually 2000 or 3000

// Cover finishes. A laminate is a film over the print: matt (the default) has a broad, soft sheen,
// soft-touch is matter still and faintly velvety, gloss is a clear coat that reflects the room.
// Uncoated paper is rough and toothy; cloth shows its weave.
const FINISHES = {
  matt: { rough: 0.6, normal: 'paper', ns: 0.18, spec: 0.5 },
  'soft-touch': { rough: 0.74, normal: 'paper', ns: 0.12, spec: 0.35, sheen: 0.3 },
  gloss: { rough: 0.6, normal: 'paper', ns: 0.1, spec: 0.2, coat: 1 },
  uncoated: { rough: 0.9, normal: 'tooth', ns: 1.8, spec: 0.25 },
  cloth: { rough: 0.92, normal: 'cloth', ns: 0.5, spec: 0.25, sheen: 0.6 },
};

// Printed paper or cloth in one of those finishes, with any special finishes (fin: see finishLayers).
// su, sv: how many front covers wide and tall the map is, so the surface grain stays the same
// physical size however much the map spans.
function surfaceMat(p, map, su = 1, sv = 1, fin = null) {
  const f = FINISHES[p.finish] ?? FINISHES.matt;
  const scaled = tex => {
    if (su === 1 && sv === 1) return tex;
    const c = tex.clone();
    c.repeat.set(tex.repeat.x * su, tex.repeat.y * sv);
    c.needsUpdate = true;
    return c;
  };
  const m = new THREE.MeshPhysicalMaterial({
    map,
    roughness: f.rough,
    roughnessMap: scaled(shared.rough),
    normalMap: scaled(shared[f.normal]),
    normalScale: new THREE.Vector2(f.ns, f.ns),
    specularIntensity: f.spec,
    sheen: f.sheen ?? 0,
    sheenRoughness: 0.6,
    sheenColor: new THREE.Color(p.cover).lerp(new THREE.Color('#ffffff'), 0.35),
  });
  if (f.coat || fin) {
    // A clear coat: the gloss laminate all over, or spot varnish where the finish map says.
    m.clearcoat = 1;
    m.clearcoatRoughness = 0.07;
    m.clearcoatNormalMap = scaled(shared.paper); // the film follows the board's slight unevenness
    m.clearcoatNormalScale = new THREE.Vector2(0.03, 0.03);
    finishShader(m, fin ?? shared.flat, f.coat ?? 0, p._studio ??= studioFor(p));
  }
  return m;
}

// Special finishes and gloss, in the shader. The finish map (laid out like the art: see finishLayers)
// makes foil a metal and spot varnish a clear coat, and its height tilts the surface to the true slope
// of an emboss or deboss, the print and any laminate over it alike. The hot die irons foil nearly flat,
// so it keeps only a little of the grain, tooth or weave beneath it. Glossy surfaces mirror a studio
// rather than the room the rest is lit by (whose ceiling lamp would sit in the middle of every cover seen
// from above): dim, but for the photographer's reflector (see studioFor). And the sky light, which moves
// round the whole sky pass by pass, is spread out in their reflections as a real sky would be, rather
// than glinting off them as a few separate suns.
const FIN_RANGE = 1.5; // mm: the finish map's height channel spans ±0.75 mm
function finishShader(m, tex, coat, studio) {
  m.customProgramCacheKey = () => 'finish';
  m.userData.finishMap = tex; // so it can be freed with the material
  m.userData.finishCoat = coat; // and for the path tracer, which can't run this shader (see ptMaterial)
  m.onBeforeCompile = sh => {
    Object.assign(sh.uniforms, {
      finishMap: { value: tex }, finishRange: { value: FIN_RANGE * MM }, finishCoat: { value: coat }, finishStudio: { value: studio },
    });
    const C = THREE.ShaderChunk;
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
uniform sampler2D finishMap;
uniform float finishRange, finishCoat;
uniform vec4 finishStudio;
vec3 finishTexel;
float finishFoil = 0.0, finishSky = 0.0;
// How much of the photographer's reflector a surface mirrors, given the way to the eye and its normal
// (view space) and its roughness, which softens the reflector's edge.
float finishWindow( vec3 v, vec3 n, float rough ) {
	vec3 r = inverseTransformDirection( reflect( - v, n ), viewMatrix );
	float w = 0.05 + 0.8 * rough * rough;
	return smoothstep( - w, w, dot( r, finishStudio.xyz ) - finishStudio.w ) * smoothstep( 0.0, 0.2, r.y );
}`)
      .replace('#include <lights_physical_pars_fragment>', C.lights_physical_pars_fragment.replace(
        'void RE_Direct_Physical( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {',
        `void RE_Direct_Physical( const in IncidentLight directLightIn, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial materialIn, inout ReflectedLight reflectedLight ) {
	IncidentLight directLight = directLightIn;
	PhysicalMaterial material = materialIn;
	if ( finishSky > 0.5 ) {
		material.roughness = max( material.roughness, 0.45 );
		#ifdef USE_CLEARCOAT
		material.clearcoatRoughness = max( material.clearcoatRoughness, 0.45 );
		#endif
		directLight.color *= 1.0 - 0.8 * finishFoil; // foil mirrors the room, not an even sky
	}`))
      .replace('void main() {', `vec3 finishBump( vec3 n, float faceDir ) {
	vec2 dx = dFdx( vMapUv ), dy = dFdy( vMapUv );
	float h = texture2D( finishMap, vMapUv ).r;
	vec2 dH = finishRange * vec2( texture2D( finishMap, vMapUv + dx ).r - h, texture2D( finishMap, vMapUv + dy ).r - h );
	vec3 sx = dFdx( - vViewPosition ), sy = dFdy( - vViewPosition );
	vec3 r1 = cross( sy, n ), r2 = cross( n, sx );
	float det = dot( sx, r1 ) * faceDir;
	return normalize( abs( det ) * n - sign( det ) * ( dH.x * r1 + dH.y * r2 ) );
}
void main() {`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
	finishTexel = texture2D( finishMap, vMapUv ).rgb;
	finishFoil = smoothstep( 0.3, 0.6, finishTexel.b );
	metalnessFactor = mix( metalnessFactor, 1.0, finishFoil );
	roughnessFactor = mix( roughnessFactor, mix( 0.42, 0.16, smoothstep( 0.85, 0.97, finishTexel.b ) ), finishFoil );`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
	normal = finishBump( normalize( mix( normal, nonPerturbedNormal, 0.85 * finishFoil ) ), faceDirection );`)
      .replace('#include <clearcoat_normal_fragment_maps>', `#include <clearcoat_normal_fragment_maps>
	#ifdef USE_CLEARCOAT
	clearcoatNormal = finishBump( clearcoatNormal, faceDirection );
	#endif`)
      .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>
	#ifdef USE_CLEARCOAT
	material.clearcoat = clamp( finishCoat + finishTexel.g, 0.0, 1.0 ) * ( 1.0 - finishFoil );
	#endif`)
      .replace('#include <lights_fragment_begin>', C.lights_fragment_begin.replace(
        'getDirectionalLightInfo( directionalLight, directLight );',
        'getDirectionalLightInfo( directionalLight, directLight );\n\t\tfinishSky = 1.0;'))
      .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>
	#if defined( USE_ENVMAP ) && defined( RE_IndirectSpecular )
	radiance = radiance * ( 1.0 + 2.0 * finishFoil ) + finishFoil * 1.5 * finishWindow( geometryViewDir, geometryNormal, material.roughness );
	#ifdef USE_CLEARCOAT
	clearcoatRadiance = vec3( 0.2 + 2.0 * finishWindow( geometryViewDir, geometryClearcoatNormal, material.clearcoatRoughness ) );
	#endif
	#endif`);
  };
}

// Under a jacket: what the jacket covers gets only the light that finds its way in at the head and tail,
// so it darkens with the distance from them, to what little comes through the paper. The faces at the
// head and tail are open to the room, but the jacket overhangs them: the further in under it they sit,
// the less of the sky they see. box: the jacket's inside, in object axes (y up the book): x0, the spine;
// x1, the fore-edge; z, the covers; H, the head.
function shadeCovered(m, { x0, x1, z, H }) {
  const prev = m.onBeforeCompile, key = m.customProgramCacheKey;
  m.onBeforeCompile = (sh, r) => {
    prev?.call(m, sh, r);
    Object.assign(sh.uniforms, { coverBox: { value: new THREE.Vector4(x0, x1, z, H) }, coverReach: { value: 1.6 * MM }, coverRecess: { value: 1.2 * MM } });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vCoverPos;\nvarying float vCoverNy;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvCoverPos = position;\n\tvCoverNy = normal.y;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec4 coverBox;\nuniform float coverReach, coverRecess;\nvarying vec3 vCoverPos;\nvarying float vCoverNy;')
      .replace('#include <opaque_fragment>', `float coverIn = max( 0.0, coverBox.w - abs( vCoverPos.y ) ) / coverReach;
	float coverDepth = max( 0.0, min( coverBox.z - abs( vCoverPos.z ), min( vCoverPos.x - coverBox.x, coverBox.y - vCoverPos.x ) ) );
	float coverOpen = smoothstep( 0.8, 0.98, abs( vCoverNy ) );
	outgoingLight *= mix( mix( 0.1, 1.0, exp( -coverIn ) ), mix( 0.45, 1.0, exp( -coverDepth / coverRecess ) ), coverOpen );
	#include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => (key?.call(m) ?? '') + '+covered';
}

// A photographer shows off a gloss by putting a big soft light where the cover will mirror it. This is
// that reflector, seen only in glossy finishes (gloss laminate, spot varnish): the sky beyond a soft edge
// that runs slantwise through the cover's reflection, so the far part of the cover shines, seen at an
// angle, or its top left, seen from above. A direction (world axes; the cover faces up) and an offset.
function studioFor(p) {
  if (onSet(p)) {
    // The same, for a cover facing the camera: what its middle mirrors, and the way up from there.
    const el = THREE.MathUtils.degToRad(frontOn(p) ? FRONT_ELEV : p.elevation ?? ELEV), az = THREE.MathUtils.degToRad(frontOn(p) ? 0 : p.azimuth ?? AZIM);
    const n = new THREE.Vector3(Math.sin(p.angle ?? 0), 0, Math.cos(p.angle ?? 0));
    if (p.float) n.applyQuaternion(floatTilt(p.float, frontOn(p) ? 0 : p.azimuth ?? AZIM));
    const eye = new THREE.Vector3(-Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
    const mid = n.multiplyScalar(2 * n.dot(eye)).sub(eye), up = new THREE.Vector3(0, 1, 1e-4).addScaledVector(mid, -mid.y).normalize().applyAxisAngle(mid, 0.7);
    return new THREE.Vector4(up.x, up.y, up.z, 0.03);
  }
  if (p.view !== 'angle') return new THREE.Vector4(-Math.SQRT1_2, 0, -Math.SQRT1_2, 0.03);
  const el = THREE.MathUtils.degToRad(p.elevation ?? ELEV), az = THREE.MathUtils.degToRad(p.azimuth ?? AZIM);
  // What the middle of the cover mirrors (the camera's direction, reflected in the table), and the way
  // from there down towards the horizon, turned a little so that the edge lies on a slant.
  const mid = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
  const down = new THREE.Vector3(Math.sin(az) * Math.sin(el), -Math.cos(el), -Math.cos(az) * Math.sin(el)).applyAxisAngle(mid, 0.4);
  return new THREE.Vector4(down.x, down.y, down.z, 0.03);
}

// A paperback: a card cover round the pages. With flaps (French flaps, mm wide) the cover is folded at
// the fore-edge and turned in, so it's built as a wrapper (see makeWrapper); inset: room left inside
// the cover for a jacket's flaps. Returns its shape, for a jacket to wrap.
// A paperback: its text block printed in signatures and sewn (or, perfect bound, gathered and its back
// ground off, which leaves loose leaves for the glue to hold), then the cover (one sheet of card, scored
// either side of the spine) glued round its back, and the whole trimmed flush on three sides. With
// French flaps the cover is wider and turned in at each fore-edge, and trimmed with the block at head
// and tail. Under a jacket (inset) the block is a shade thinner, so the jacket has room.
async function makePaperback(p, add, w, h, d, { flaps = 0, inset = 0 } = {}) {
  const t = CARD;
  const lift = x => 0.35 * ((x + w / 2) / w) ** 2 * MM; // the front cover lifts a little towards the fore-edge
  const shape = { w, h, t, X: w / 2, zFace: d / 2, H: h / 2, spine: (s, bow) => squareBack(-w / 2, 0.6 * MM, d / 2, s, bow), lift, flapMin: -w / 2 + 8 * MM, score: scoreOf(p) };
  const { edge: edgeMat, inside: inner } = cardMats(p);
  await makeWrapper(p, add, shape, flaps
    // Folded back on itself at each fore-edge: a sheet t thick round a "board" of two thicknesses.
    ? { T: t, tb: 2 * t, s: -t / 2, sIn: -t / 2, Hh: h / 2, F: flaps, inside: inner, edge: edgeMat }
    : { T: t, tb: t, s: -t / 2, sIn: -t / 2, Hh: h / 2, F: 0, inside: inner, edge: edgeMat });

  // The text block, between the covers' insides, its back glued to the cover's spine and its head, tail
  // and fore-edge cut with the cover's (inside the flaps' folds, with flaps).
  const tb = d / 2 - t - (flaps ? t : inset), x0 = -w / 2 + t, x1 = w / 2 - (flaps ? t : 0) - 0.05 * MM, Ye = h / 2 - 0.05 * MM;
  const epT = 0, nLeaves = extentOf(p) / 2, lps = sigOf(p) / 2, Ad = Math.min(8 * MM, (x1 - x0) / 3), Lmax = x1 - x0;
  const U = a => a <= Ad ? 0.5 * a / Ad : 0.5 + 0.5 * Math.min(1, (a - Ad) / (Lmax - Ad));
  const endTex = p.binding === 'perfect'
    ? perfectEndTexture({ tb: tb / MM, nLeaves, lps, Ad: Ad / MM, Lmax: Lmax / MM, stock: paperOf(p) })
    : blockEndTexture({ tb: tb / MM, nLeaves, lps, epT, Ad: Ad / MM, Lmax: Lmax / MM, spread: () => 1, endpaper: '#f1ede4', stock: paperOf(p) });
  const foreTex = foreEdgeTexture({ tb: tb / MM, nLeaves, lps, epT, endpaper: toned(paperOf(p), 0.9), stock: paperOf(p) });
  // Pressed flat when the cover went on: the signatures lie close, in less relief than a rounded block's.
  const endMat = new THREE.MeshStandardMaterial({ map: endTex, bumpMap: endTex, bumpScale: 0.45, roughness: 0.9 });
  const foreMat = new THREE.MeshStandardMaterial({ map: foreTex, bumpMap: foreTex, bumpScale: 0.6, roughness: 0.9 });
  const geo = new THREE.BoxGeometry(x1 - x0, 2 * Ye, 2 * tb, 70, 100, 1);
  geo.translate((x0 + x1) / 2, 0, 0);
  const pos = geo.attributes.position, nrm = geo.attributes.normal, uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) { // the edges' textures: across the stack, back (0) to front (1); along the leaves from the spine
    const x = pos.getX(i), z = pos.getZ(i), across = (z + tb) / (2 * tb);
    if (nrm.getX(i) > 0.5) uv.setXY(i, across, 0.5);
    else if (Math.abs(nrm.getY(i)) > 0.5) uv.setXY(i, U(x - x0), across);
  }
  // A paperback is never quite square: trimmed corners wear round, the guillotined edges wander a
  // fraction of a millimetre.
  const seed = [...(p.title || '')].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 9973, 7);
  const block = wear(geo, { A: w / 2, B: h / 2, fore: 0.2 * MM, spine: 0.2 * MM, amp: 0.06 * MM, seed });
  add(new THREE.Mesh(block, [foreMat, inner, endMat, endMat, inner, inner]));
  return shape;
}

// ---------- Jackets and flaps: a printed sheet wrapped round the book ----------
//
// A dust jacket, or a paperback's cover: one sheet T thick, laid round the back fore-edge, the back,
// the spine, the front and the front fore-edge, and (with flaps, F mm from the fold) turned in over
// each so its flaps lie inside the covers; with F = 0 it stops at the fore-edges. shape: what it wraps (from makeCase or
// makePaperback): X, the fore-edge; zFace, the covers' outer faces; spine(s), the back in plan, offset
// s outward; lift(x), how far the front stands up there; flapMin, how far in a flap may reach. The
// sheet's middle stands s off the outside and sIn off the inside of a cover tb thick, and the fold
// stands bulge further off the fore-edge. Its print is laid out flat like a case's (see caseSheet);
// whole-cover art may have the flaps or leave them off, with or without bleed.
async function makeWrapper(p, add, shape, { T, tb, s, sIn, bulge = 0, bow = 0, settle = 0, Hh, F, inside, edge }) {
  const { X, zFace, spine, lift, flapMin, joint, sag, score } = shape;
  // A paperback's cover is scored for its hinges, front and back, score from the spine: a groove pressed
  // into the card, so it bends there when the book opens instead of cracking.
  const SW = SCORE_W, groove = x => score == null ? 0 : scoreGroove(x - (-X + score));
  const zi = zFace - tb - sIn, cx = X - tb / 2;
  // The sheet in plan, standing sv off the covers, and further off a square back by arch(u) across it.
  // The front half, from the spine out: the panel, the fold round the fore-edge, the flap inside.
  // Over a hardback's joint the paper sags a little way into the groove (dip: how far, 0 to 1).
  let Lf = null;
  const build = (sv, arch, dipF = 0, dipB = 0) => {
    const zo = zFace + sv, zc = (zo + zi) / 2, rz = (zo - zi) / 2, rx = tb / 2 + sv + bulge;
    const back = spine(sv, arch), xe = back[back.length - 1][0];
    const xs = [];
    if (joint != null) {
      const xj = joint + 1 * MM;
      for (let i = 1; i <= 28; i++) xs.push(xe + (xj - xe) * i / 28);
      for (let i = 1; i < 6; i++) xs.push(xj + (cx - xj) * i / 6);
    } else if (F) for (let i = 1; i < 8; i++) xs.push(xe + (cx - xe) * i / 8);
    else for (let i = 1; i <= 8; i++) xs.push(xe + (X - xe) * i / 8); // no flap: the sheet stops at the fore-edge
    if (score != null) { // points enough across the score to shape its groove
      const xh = -X + score;
      for (let k = -4; k <= 4; k++) xs.push(xh + k * SW / 4);
      xs.sort((a, b) => a - b);
      for (let i = xs.length - 1; i > 0; i--) if (xs[i] - xs[i - 1] < 0.05 * MM) xs.splice(i, 1);
    }
    const panel = xs.map(x => [x, zo]);
    const panelAt = dip => xs.map(x => [x, zo - dip * (sag ? sag(x) : 0) - groove(x)]);
    const fold = [], flap = [];
    if (F) {
      for (let k = 0; k <= 12; k++) { const th = Math.PI / 2 - Math.PI * k / 12; fold.push([cx + rx * Math.cos(th), zc + rz * Math.sin(th)]); }
      if (Lf == null) {
        let q = 0;
        for (let k = 7; k <= 12; k++) q += Math.hypot(fold[k][0] - fold[k - 1][0], fold[k][1] - fold[k - 1][1]);
        Lf = Math.max(2 * MM, Math.min(F * MM - q, cx - flapMin));
      }
      flap.push(...[1, 2, 3, 4].map(i => [cx - Lf * i / 4, zi]));
    }
    const half = dip => [...panelAt(dip), ...fold, ...flap];
    return { path: [...half(dipB).map(([x, z]) => [x, -z]).reverse(), ...back.map(pt => [...pt]), ...half(dipF)], nf: fold.length + flap.length + panel.length, nb: back.length, np: panel.length };
  };
  const base = build(s, 0), path = base.path, { nf, nb, np } = base;

  // Where each point falls on the flat sheet: 0 at the middle of the spine.
  const len = [0];
  for (let i = 1; i < path.length; i++) len.push(len[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  const mid = nf + (nb - 1) / 2;
  const sx = len.map(l => l - len[mid]);
  const sxSpine = sx[nf + nb - 1], sxFold = F ? sx[nf + nb + np + 6] : sx[path.length - 1];

  // A jacket isn't laid on evenly. Along the spine it arches well off in one place and lies against it in
  // another, the arch leaning now one way, now the other; and it lies closer to the boards here than there.
  // So the sheet is built in rows up the book, each its own shape; the same for a book every time.
  const rnd = seeded(1 + [...(p.title || '')].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 99991, 7) * 7919);
  rnd(); rnd();
  const wave = () => { // a smooth, uneven rise and fall up the book, 0 to 1 or so; v from 0 (tail) to 1 (head)
    const k = [rnd(), rnd(), rnd(), rnd()];
    return v => 0.5 + 0.32 * Math.sin(2 * Math.PI * ((0.6 + 0.5 * k[0]) * v + k[1])) + 0.18 * Math.sin(2 * Math.PI * ((1.7 + k[2]) * v + k[3]));
  };
  const wBow = wave(), wLean = wave(), wSet = wave(), wDipF = wave(), wDipB = wave();
  const dipOf = (wv, v) => Math.min(0.85, Math.max(0.1, 0.15 + 0.7 * wv(v)));
  const NR = bow || settle ? 36 : 1;
  const ys = Array.from({ length: NR + 1 }, (_, r) => -Hh + 2 * Hh * r / NR);
  const rows = ys.map(y => {
    if (NR === 1) return path.map(pt => [...pt]);
    const v = (y + Hh) / (2 * Hh), amp = bow * (1.4 * wBow(v) - 0.35), lean = Math.exp(wLean(v) - 0.5);
    const sv = s * (1 - settle * Math.min(1, Math.max(0, 1 - wSet(v))));
    return build(sv, u => Math.max(0.04 * MM - sv, amp * Math.sin(Math.PI * u ** lean) ** 2), dipOf(wDipF, v), dipOf(wDipB, v)).path;
  });
  for (const row of rows) for (let i = mid + 1; i < row.length; i++) row[i][1] += lift(row[i][0]);

  // Its print: flaps, back, spine and front, as wide as they come out; anything past the folds is
  // hidden inside, so the sheet stops just beyond them.
  const sheet = { x0: -(sxFold + 4 * MM), x1: sxFold + 4 * MM, y0: -(Hh + 2 * MM), y1: Hh + 2 * MM };
  const uvOf = (a, b) => [(a - sheet.x0) / (sheet.x1 - sheet.x0), (b - sheet.y0) / (sheet.y1 - sheet.y0)];
  const widths = [2 * sx[path.length - 1], 2 * sxFold].map(v => v / MM);
  const art = await caseSheet(p, sheet, sxSpine, sxFold, Hh, img => spreadOn(img, widths, 2 * Hh / MM));
  const printed = surfaceMat(p, art.map, (sheet.x1 - sheet.x0) / shape.w, (sheet.y1 - sheet.y0) / shape.h, art.fin);
  if (p._covered) for (const m of [printed, edge]) shadeCovered(m, { x0: -shape.w / 2, x1: X, z: zFace, H: shape.H });

  // The sheet: its printed face (the way the path's left hand points), the inside, and the cut edges.
  const nrmOf = pts => pts.map((_, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const tx = b[0] - a[0], tz = b[1] - a[1], l = Math.hypot(tx, tz) || 1;
    return [-tz / l, tx / l];
  });
  const pos = [], nor = [], uv = [], idx = [];
  const vtx = (p3, n, u = [0, 0]) => { pos.push(...p3); nor.push(...n); uv.push(...u); return pos.length / 3 - 1; };
  const quad = (a, b, c, e, want) => { // a, b along one side, c, e along the other; facing want
    const P = i => [pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]];
    const [pa, pb, pc] = [P(a), P(b), P(c)];
    const e1 = pb.map((v, k) => v - pa[k]), e2 = pc.map((v, k) => v - pa[k]);
    const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    if (cr[0] * want[0] + cr[1] * want[1] + cr[2] * want[2] >= 0) idx.push(a, b, c, b, e, c);
    else idx.push(a, c, b, b, c, e);
  };
  const nrms = rows.map(nrmOf);
  const side = (r, k) => rows[r].map(([x, z], i) => [x + nrms[r][i][0] * k, z + nrms[r][i][1] * k]);
  const O = rows.map((_, r) => side(r, T / 2)), I = rows.map((_, r) => side(r, -T / 2)), n = path.length;
  const groups = [];
  const face = (S, sign, withUv) => {
    const start = idx.length;
    const vs = S.map((pts, r) => pts.map(([x, z], i) => vtx([x, ys[r], z], [sign * nrms[r][i][0], 0, sign * nrms[r][i][1]], withUv ? uvOf(sx[i], ys[r]) : undefined)));
    for (let r = 0; r < NR; r++) for (let i = 0; i < n - 1; i++) {
      quad(vs[r + 1][i], vs[r + 1][i + 1], vs[r][i], vs[r][i + 1], [sign * nrms[r][i][0], 0, sign * nrms[r][i][1]]);
    }
    groups.push([start, idx.length - start]);
  };
  face(O, 1, true);
  face(I, -1, false);
  const start = idx.length;
  for (const r of [NR, 0]) {
    const y = ys[r], ny = [0, Math.sign(y), 0];
    const o = O[r].map(([x, z]) => vtx([x, y, z], ny)), ii = I[r].map(([x, z]) => vtx([x, y, z], ny));
    for (let i = 0; i < n - 1; i++) quad(o[i], o[i + 1], ii[i], ii[i + 1], ny);
  }
  for (const [i, j] of [[0, 1], [n - 1, n - 2]]) { // the flaps' cut ends
    const tx = path[i][0] - path[j][0], tz = path[i][1] - path[j][1], l = Math.hypot(tx, tz) || 1, nn = [tx / l, 0, tz / l];
    for (let r = 0; r < NR; r++) {
      const v = [[O[r + 1][i], O[r][i]], [I[r + 1][i], I[r][i]]].flatMap(([a, b]) => [vtx([a[0], ys[r + 1], a[1]], nn), vtx([b[0], ys[r], b[1]], nn)]);
      quad(v[0], v[2], v[1], v[3], nn);
    }
  }
  groups.push([start, idx.length - start]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  groups.forEach(([a, c], m) => geo.addGroup(a, c, m));
  add(new THREE.Mesh(geo, [printed, inside, edge]));
}

// A book's back in plan, from the back cover round to the front, offset s outward (in, if negative),
// with its middle point at z = 0: flat at x0 with corners of radius rc, or round, bulging a past x0.
// zf: the covers' outer faces. bow: how far a loose sheet (a jacket) springs off the flat of a square
// back between the folds at its edges, which hold it, taking the shape of a strip clamped at both ends;
// or a function of the way across (0 to 1) giving how far off it stands there.
function squareBack(x0, rc, zf, s, bow = 0) {
  const R = rc + s, pts = [], arch = typeof bow === 'function' ? bow : u => bow * Math.sin(Math.PI * u) ** 2;
  for (let i = 0; i <= 8; i++) { const a = -Math.PI / 2 - (Math.PI / 2) * i / 8; pts.push([x0 + rc + R * Math.cos(a), -(zf - rc) + R * Math.sin(a)]); }
  for (let i = 1; i < 16; i++) pts.push([x0 - s - arch(i / 16), -(zf - rc) + 2 * (zf - rc) * i / 16]);
  for (let i = 0; i <= 8; i++) { const a = Math.PI - (Math.PI / 2) * i / 8; pts.push([x0 + rc + R * Math.cos(a), (zf - rc) + R * Math.sin(a)]); }
  return pts;
}
function roundBack(x0, a, zf, s) {
  const pts = [];
  for (let i = 0; i <= 24; i++) { const f = -Math.PI / 2 + Math.PI * i / 24; pts.push([x0 - (a + s) * Math.cos(f), (zf + s) * Math.sin(f)]); }
  return pts;
}

// Where whole-cover art falls on a wrapper's sheet (scene units, centred on the spine). widths: the
// spread's width in mm with its flaps, then without; H: its height. Art in either's proportions, give or
// take bleed (up to 25 mm all round), has the bleed trimmed off; any other is scaled to fill the spread
// without its flaps.
function spreadOn(img, widths, H) {
  const r = img.width / img.height, rect = (hx, hy) => ({ x0: -hx * MM, x1: hx * MM, y0: -hy * MM, y1: hy * MM });
  for (const S of widths) {
    const b = (S - r * H) / (2 * (r - 1));
    if (Number.isFinite(b) && b > -0.5 && b <= 25) { const e = Math.max(0, b); return rect(S / 2 + e, H / 2 + e); }
  }
  const S = widths[widths.length - 1], k = Math.max(S / img.width, H / img.height);
  return rect(img.width * k / 2, img.height * k / 2);
}

// ---------- Hardback: built the way a case-bound book is made ----------
//
// Text block: printed sheets folded into signatures of 16 pages (8 leaves), sewn through the folds
// and trimmed on three sides. A round back is then rounded and backed: the spine is pushed into a
// curve, which leaves the fore-edge concave, and the outer signatures are bent over into shoulders.
// A folded endpaper is tipped onto each side. Head and tail bands (a woven tape with a corded,
// striped bead) are glued across the spine at each end, the bead just proud of the page edges and
// covering the folds, and the spine is lined.
// Case: two greyboards and a spine board laid on the printed sheet, with a gap (the joint) between
// each board and the spine board. The sheet is turned in over every edge, so each edge is rounded
// by the paper and the turn-ins carry the print round onto the inside. At the joints there's only
// paper, folded double at head and tail.
// Casing-in: the endpapers are pasted to the boards and the joints pressed with a hot iron, leaving
// a groove. The case stands 3 mm proud of the text block at head, tail and fore-edge (the squares).
//
// Book options: spine ("round" or "square"), board (greyboard thickness in microns, default 2500), headband ("#colour", ["#a", "#b"] or false for none), endpaper,
// wrapSrc (art for the whole printed sheet) or coverSrc / spineSrc / backSrc for single panels.
// The case's layout and print: its cross-section between the boards, where each part falls on the
// printed sheet, and the material printed with it. Shared by the closed book and the open one.
async function caseLayout(p, w, h, d) {
  const square = p.spine === 'square';
  const t = boardOf(p);                // greyboard
  const sq = 3 * MM;                   // the squares
  const J = 8 * MM;                    // joint: spine edge to cover board
  const Tp = 0.9 * MM;                 // the hinge: case paper only, double where it's turned in
  const TI = 15 * MM;                  // turn-ins
  const Rb = Math.min(0.95 * MM, 0.4 * t); // radius of an edge the paper has been turned over
  const Lp = 2.2 * MM;                 // the pinch: where the turn-in, folded back on itself in the joint, opens round the board
  const ts = square ? t : 1.1 * MM;    // spine board: as thick as the covers on a square back, thinner on a round one
  const sp = 1.8 * MM, rc = 1.4 * MM;  // square back: how far the spine stands proud; its corner radius
  const ax = 0.36 * d / 2;             // round back: how far the spine bulges past the boards
  const xs = -w / 2 - sp;              // square back: outer face of the spine
  const H = h / 2, X = w / 2, xb = -w / 2 + J;
  const ss = (e0, e1, v) => { const k = Math.min(1, Math.max(0, (v - e0) / (e1 - e0))); return k * k * (3 - 2 * k); };
  const groove = u => { // u: distance in from the spine edge → depth of the pressed joint
    const c = 5.8 * MM, k = u < c ? 2.3 * MM : 1.2 * MM;
    return 1.1 * MM * Math.exp(-(((u - c) / k) ** 2)) * Math.min(1, Math.max(0, (J - u) / (0.7 * MM)));
  };

  // ----- The case between the boards (spine and hinges), as a cross-section of paired outer and
  // inner points, from the middle of the spine round to the front board's edge; mirrored for the back.
  const half = [];
  if (square) {
    const zs = d / 2 - rc;
    for (let i = 0; i <= 8; i++) { const z = zs * i / 8; half.push([[xs, z], [xs + ts, z * (d / 2 - Tp) / zs]]); }
    for (let i = 1; i <= 8; i++) {
      const a = Math.PI - (Math.PI / 2) * i / 8;
      half.push([[xs + rc + rc * Math.cos(a), zs + rc * Math.sin(a)], [xs + ts, d / 2 - Tp]]);
    }
  } else {
    for (let i = 0; i <= 20; i++) {
      const f = (Math.PI / 2) * i / 20;
      half.push([[-w / 2 - ax * Math.cos(f), (d / 2) * Math.sin(f)], [-w / 2 - (ax - ts) * Math.cos(f), (d / 2 - ts) * Math.sin(f)]]);
    }
  }
  const spineEnd = half.length;
  const xh = Math.max(half[half.length - 1][1][0], -w / 2); // where the hinge starts
  if (square) half.push([[xh, d / 2], [xh, d / 2 - Tp]]);
  // Across the joint the case is paper only, folded double at head and tail. Nearing the board it can't
  // step straight up to the board's thickness: the turn-in pinches open round the board's edge, over Lp,
  // so at head and tail the paper runs on from the hinge round the board without a break.
  for (let j = 1; j <= 40; j++) {
    const x = xh + (xb - xh) * j / 40, gz = d / 2 - groove(x + w / 2);
    const spineSide = square ? Tp : Tp + (ts - Tp) * Math.max(0, 1 - (x - xh) / MM); // a round back's spine board thins into the hinge
    const thick = Math.max(spineSide, Tp + (t - Tp) * ss(xb - Lp, xb, x));
    half.push([[x, gz], [x, gz - thick]]);
  }
  const back = half.slice(1).reverse().map(([o, i]) => [[o[0], -o[1]], [i[0], -i[1]]]);
  const sec = [...back, ...half];
  const O = sec.map(q => q[0]), I = sec.map(q => q[1]);
  const apex = back.length;
  const len = [0];
  for (let i = 1; i < O.length; i++) len.push(len[i - 1] + Math.hypot(O[i][0] - O[i - 1][0], O[i][1] - O[i - 1][1]));
  const sxSec = len.map(l => l - len[apex]);    // place on the printed sheet: 0 at the middle of the spine
  const sxSpine = sxSec[apex + spineEnd - 1];   // edge of the spine panel
  const sxB = sxSec[sxSec.length - 1];          // a cover board's spine edge
  const sxF = sxB + (X - xb);                   // fore-edge

  // ----- The printed sheet, with bleed for board edges and turn-ins.
  const bleed = t + TI + 4 * MM;
  const sheet = { x0: -(sxF + bleed), x1: sxF + bleed, y0: -(H + bleed), y1: H + bleed };
  const uvOf = (sx, sy) => [(sx - sheet.x0) / (sheet.x1 - sheet.x0), (sy - sheet.y0) / (sheet.y1 - sheet.y0)];
  const art = await caseSheet(p, sheet, sxSpine, sxF, H);
  const caseMat = surfaceMat(p, art.map, (sheet.x1 - sheet.x0) / w, (sheet.y1 - sheet.y0) / h, art.fin);
  if (p._covered) shadeCovered(caseMat, { x0: square ? xs : -w / 2 - ax, x1: X, z: d / 2, H });
  return { square, t, sq, J, Tp, TI, Rb, Lp, ts, sp, rc, ax, xs, H, X, xb, ss, groove, half, spineEnd, xh, O, I, sxSec, sxSpine, sxB, sxF, sheet, uvOf, caseMat, w, d };
}

// A cover board (side 1 front, -1 back), stopping at the joint, as the closed book has it.
function caseBoard(C, side) {
  const { xb, X, H, t, Rb, sxB, sxF, uvOf, d } = C;
  const depth = z => d / 2 - side * z;        // 0 on the printed face, t on the inside
  const sxAt = x => side * (sxB + (x - xb));
  const printed = side > 0 ? 'z+' : 'z-';
  return wrappedBoard({ x0: xb, x1: X, H, z0: side > 0 ? d / 2 - t : -d / 2, z1: side > 0 ? d / 2 : -d / 2 + t, R: Rb }, (face, x, y, z) => {
    if (face === printed) return uvOf(sxAt(x), y);
    if (face === 'y+') return uvOf(sxAt(x), H + depth(z));
    if (face === 'y-') return uvOf(sxAt(x), -H - depth(z));
    if (face === 'x+') return uvOf(side * (sxF + depth(z)), y);
    if (face === 'x-') return uvOf(side * sxB, Math.sign(y) * (H + depth(z) + H - Math.abs(y))); // turn-in, draped into the joint
    // The inside: turn-ins, mitred at the corners.
    const dh = H - y, dt = y + H, df = X - x, m = Math.min(dh, dt, df);
    if (m === df) return uvOf(side * (sxF + t + df), y);
    return m === dh ? uvOf(sxAt(x), H + t + dh) : uvOf(sxAt(x), -H - t - dt);
  });
}

async function makeCase(p, g, add, w, h, d) {
  const C = await caseLayout(p, w, h, d);
  const { square, t, sq, J, Tp, Rb, Lp, ts, rc, ax, xs, H, X, xb, ss, groove, xh, O, I, sxSec, uvOf, caseMat } = C;
  add(new THREE.Mesh(wrappedSection(O, I, sxSec, H, Rb, uvOf), caseMat));

  // Cover boards, stopping at the joint.
  for (const side of [1, -1]) {
    add(new THREE.Mesh(caseBoard(C, side), caseMat));
  }

  // ----- Text block.
  const endpaper = p.endpaper ?? '#f1ede4';
  const epT = 0.17 * MM;                                      // a leaf of endpaper
  const Ye = H - sq, tb = d / 2 - t - BLOCK_GAP, xf0 = X - sq;
  // The extent's leaves share what the endpapers leave of the block, in signatures of lps leaves.
  const nLeaves = extentOf(p) / 2, lps = sigOf(p) / 2;
  const Hs = square ? 0 : Math.max(0.5 * MM, t - 1.3 * MM);    // shoulders, from backing: made to take the boards
  const xc = square ? xs + ts + 0.3 * MM : -w / 2 + 0.3 * MM; // the text block's spine line
  const As = square ? 0 : Math.max(0.3 * MM, ax - ts - 0.9 * MM); // how far its rounded back bulges (leaving a hollow)
  const B = tb + Hs;
  const Ar = square ? 0 : Math.min(0.6 * As, 3 * MM);        // how concave the fore-edge is
  const xBody = -w / 2 + 6.5 * MM;                           // where backing stops bending the leaves
  const zEnv = x => tb + Hs * (1 - ss(1 * MM, xBody + w / 2, x + w / 2));
  // Rounding spreads the leaves evenly round the spine's curve.
  const NA = 200, arcL = [0];
  for (let i = 1; i <= NA; i++) { const f = (i - 0.5) * (Math.PI / 2) / NA; arcL.push(arcL[i - 1] + Math.hypot(As * Math.sin(f), B * Math.cos(f)) * (Math.PI / 2) / NA); }
  const phiOf = s => {
    const target = Math.abs(s) * arcL[NA];
    let i = 1;
    while (i < NA && arcL[i] < target) i++;
    const fr = Math.min(1, (target - arcL[i - 1]) / Math.max(1e-12, arcL[i] - arcL[i - 1]));
    return Math.sign(s) * (i - 1 + fr) * (Math.PI / 2) / NA;
  };
  const E = s => { const f = phiOf(s); return [xc - As * Math.cos(f), B * Math.sin(f)]; };
  const xf = s => xf0 - Ar * (1 - s * s);
  // A leaf's path in plan, s from -1 (back) to 1 (front); the same number of points for every leaf.
  const leaf = s => {
    const [ex, ez] = E(s), pts = [];
    for (let k = 0; k <= 5; k++) { const l = k / 5; pts.push([ex + (xc - ex) * l, ez + (s * B - ez) * ss(0, 1, l)]); }
    for (let k = 1; k <= 12; k++) { const x = xc + (xBody - xc) * k / 12; pts.push([x, s * zEnv(x)]); }
    for (let k = 1; k <= 4; k++) { const x = xBody + (xf(s) - xBody) * k / 4; pts.push([x, s * tb]); }
    return pts;
  };
  const NS = 96, rows = Array.from({ length: NS + 1 }, (_, i) => 1 - 2 * i / NS);
  const paths = rows.map(leaf);
  const Ad = 8 * MM, Lmax = xf0 - (xc - As);
  const U = a => a <= Ad ? 0.5 * a / Ad : 0.5 + 0.5 * Math.min(1, (a - Ad) / (Lmax - Ad));
  // How far rounding and backing fan the leaves apart, a (mm) from the spine.
  const zAt = (s, a) => {
    const pts = leaf(s), xq = pts[0][0] + a * MM;
    for (let k = 1; k < pts.length; k++) if (pts[k][0] >= xq) {
      const [x0, z0] = pts[k - 1], [x1, z1] = pts[k];
      return z0 + (z1 - z0) * (xq - x0) / Math.max(1e-9, x1 - x0);
    }
    return pts[pts.length - 1][1];
  };
  const spreadTab = Array.from({ length: 41 }, (_, i) => Math.abs(zAt(0.55, (Ad / MM) * i / 40) - zAt(0.45, (Ad / MM) * i / 40)) / (0.1 * tb));
  const spread = a => { const f = Math.min(40, Math.max(0, a / (Ad / MM) * 40)), i = Math.min(39, Math.floor(f)); return spreadTab[i] + (spreadTab[i + 1] - spreadTab[i]) * (f - i); };

  const endTex = blockEndTexture({ tb: tb / MM, nLeaves, lps, epT: epT / MM, Ad: Ad / MM, Lmax: Lmax / MM, spread, endpaper, stock: paperOf(p) });
  const endMat = new THREE.MeshStandardMaterial({ map: endTex, bumpMap: endTex, bumpScale: 1.4, roughness: 0.9 });
  for (const sign of [1, -1]) { // head and tail
    const pos = [], nor = [], uv = [], idx = [];
    paths.forEach((pts, i) => { const ex = pts[0][0]; pts.forEach(([x, z]) => { pos.push(x, sign * Ye, z); nor.push(0, sign, 0); uv.push(U(x - ex), (rows[i] + 1) / 2); }); });
    const nc = paths[0].length;
    for (let i = 0; i < NS; i++) for (let j = 0; j < nc - 1; j++) { const a = i * nc + j; idx.push(a, a + nc, a + 1, a + 1, a + nc, a + nc + 1); }
    add(new THREE.Mesh(faceTowards(geom(pos, nor, uv, idx), [0, sign, 0]), endMat));
  }
  const leafMat = new THREE.MeshStandardMaterial({ color: endpaper, roughness: 0.9 });
  const kraft = new THREE.MeshStandardMaterial({ color: '#bea47a', roughness: 0.92 }); // spine lining
  const foreTex = foreEdgeTexture({ tb: tb / MM, nLeaves, lps, epT: epT / MM, endpaper, stock: paperOf(p) });
  const foreMat = new THREE.MeshStandardMaterial({ map: foreTex, bumpMap: foreTex, bumpScale: 0.6, roughness: 0.9 });
  const zeros = a => a.map(() => 0);
  add(new THREE.Mesh(strip(paths[0], 2 * Ye, zeros(paths[0]), [0, 1]), leafMat));
  add(new THREE.Mesh(strip(paths[NS], 2 * Ye, zeros(paths[NS]), [0, -1]), leafMat));
  const spinePts = rows.map(E);
  add(new THREE.Mesh(strip(spinePts, 2 * Ye, zeros(spinePts), [-1, 0]), kraft));
  const forePts = rows.map(s => [xf(s), s * tb]);
  add(new THREE.Mesh(strip(forePts, 2 * Ye, rows.map(s => (s + 1) / 2), [1, 0]), foreMat));

  // The pastedowns. Each endpaper is folded: one leaf lies on the text block, tipped to its first page
  // along the spine edge; the other is pasted to the board, and between the two it runs up out of the
  // fold and into the joint, snug against the inside of the hinge. So the joint is closed underneath:
  // there's no way through between the case and the text block.
  const hingeIn = x => { // the inside of the case, x across the joint (on the front side)
    if (x >= xb) return d / 2 - t;
    const spineSide = square ? Tp : Tp + (ts - Tp) * Math.max(0, 1 - (x - xh) / MM);
    return d / 2 - groove(x + w / 2) - Math.max(spineSide, Tp + (t - Tp) * ss(xb - Lp, xb, x));
  };
  const xF = xc + 0.15 * MM, xT = xF + 0.6 * MM, gap = 0.05 * MM, zF = zEnv(xF) + gap;
  const paste = [];
  for (let i = 0; i <= 48; i++) { const x = xb + 2 * MM - (xb + 2 * MM - xT) * i / 48; paste.push([x, hingeIn(x) - gap]); }
  const [tx, tz] = paste[paste.length - 1];
  for (let i = 1; i <= 8; i++) { // the fold: across towards the spine, then down onto the block
    const k = i / 8, a = (1 - k) ** 2, b = 2 * k * (1 - k), c = k * k;
    paste.push([a * tx + b * xF + c * xF, a * tz + b * tz + c * zF]);
  }
  const pasteMat = new THREE.MeshStandardMaterial({ color: endpaper, roughness: 0.9, side: THREE.DoubleSide });
  for (const sign of [1, -1]) {
    const pts = paste.map(([x, z]) => [x, sign * z]);
    add(new THREE.Mesh(strip(pts, 2 * Ye, pts.map((_, i) => i / (pts.length - 1)), [0, -sign]), pasteMat));
  }

  // ----- Head and tail bands, glued to the spine of the text block: the tape down the spine, the
  // bead sitting on the folds at the very end, just proud of the page edges. The bead is a cord wrapped
  // in woven thread, and the weave shapes it as well as colouring it, so it isn't a smooth tube.
  if (p.headband !== false && p.headband !== 'none') { // none: the glued folds show at head and tail
    const hb = [].concat(p.headband ?? '#ebe4d4');
    const r = 0.95 * MM;
    const weave = headbandWeave(hb);
    // The yarn runs round the bead, so its shine is drawn out along it (anisotropy), the way a silk
    // or rayon headband catches the light in a band; sheen adds the soft glow of the fibres at the rim.
    const beadMat = new THREE.MeshPhysicalMaterial({
      map: weave.map, bumpMap: weave.bump, bumpScale: 2, roughness: 0.5, specularIntensity: 0.6,
      anisotropy: 0.8, sheen: 0.6, sheenRoughness: 0.4, sheenColor: new THREE.Color('#ffffff'), sheenColorMap: weave.map,
    });
    const linen = shared.cloth.clone();
    linen.needsUpdate = true;
    const tapeMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(hb[0]).multiplyScalar(0.85), roughness: 0.9, normalMap: linen, normalScale: new THREE.Vector2(0.7, 0.7) });
    const bead = [], tape = [];
    for (let i = 0; i <= 48; i++) {
      const s = -0.97 + 1.94 * i / 48, f = phiOf(s), [ex, ez] = E(s);
      let nx = -B * Math.cos(f), nz = As * Math.sin(f);       // outward from the spine
      const l = Math.hypot(nx, nz) || 1;
      nx /= l; nz /= l;
      bead.push(new THREE.Vector3(ex - nx * 0.45 * r, 0, ez - nz * 0.45 * r));
      tape.push([ex + nx * 0.08 * MM, ez + nz * 0.08 * MM]);
    }
    const curve = new THREE.CatmullRomCurve3(bead);
    const reps = curve.getLength() / (weave.period * MM);
    weave.map.repeat.set(reps, 1);
    weave.bump.repeat.set(reps, 1);
    const beadGeo = new THREE.TubeGeometry(curve, Math.min(1200, Math.ceil(reps * weave.picks * 5)), r, 40, false);
    { // each pick of yarn bulges a little between the warps that bind it
      const pos = beadGeo.attributes.position, nor = beadGeo.attributes.normal, uv = beadGeo.attributes.uv;
      for (let i = 0; i < pos.count; i++) {
        const e = (weave.height(uv.getX(i) * reps, uv.getY(i)) - 0.7) * 0.07 * MM;
        pos.setXYZ(i, pos.getX(i) + nor.getX(i) * e, pos.getY(i) + nor.getY(i) * e, pos.getZ(i) + nor.getZ(i) * e);
      }
    }
    linen.repeat.set(curve.getLength() / (6.4 * MM), 9 / 6.4); // threads about 0.4 mm
    // Cut flush at the shoulders: each end shows the cord inside its wrapping of thread.
    const endGeo = new THREE.CircleGeometry(r, 16);
    const cutMat = new THREE.MeshStandardMaterial({ map: headbandEnd(hb[0]), roughness: 0.8 });
    const ends = [[0, -1], [1, 1]].map(([u, k]) => [curve.getPointAt(u), new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), curve.getTangentAt(u).multiplyScalar(k))]);
    const tapeH = 9 * MM;
    const tapeGeo = strip(tape, tapeH, tape.map((_, i) => i / (tape.length - 1)), [-1, 0]);
    for (const sign of [1, -1]) {
      const y = sign * (Ye + 0.55 * r);
      add(new THREE.Mesh(beadGeo, beadMat)).position.y = y;
      for (const [q, rot] of ends) { const m = add(new THREE.Mesh(endGeo, cutMat)); m.position.set(q.x, y, q.z); m.quaternion.copy(rot); }
      add(new THREE.Mesh(tapeGeo, tapeMat)).position.y = sign * (Ye + 0.5 * r - tapeH / 2);
    }
  } else {
    // No headbands, so the glue shows: a wall of it between the folds and the spine lining, standing a
    // touch proud of the page edges and rolled over the lining's edge, but stopping at the folds.
    // Dried PVA: milky and a little translucent, so the folds and lining show faintly through it, with
    // the soft, broad shine of rubber rather than the sharp one of varnish.
    const glueMat = new THREE.MeshPhysicalMaterial({
      color: '#eeece6', roughness: 0.34, transparent: true, opacity: 0.82, depthWrite: false,
      clearcoat: 0.25, clearcoatRoughness: 0.45, sheen: 0.6, sheenRoughness: 0.5, sheenColor: new THREE.Color('#ffffff'),
    });
    const NU = 16, o = 0.12 * MM, drop = 0.35 * MM, h0 = 0.01 * MM;
    for (const sign of [1, -1]) {
      const rnd = seeded(sign > 0 ? 53 : 59), ph = Array.from({ length: 4 }, () => rnd() * 2 * Math.PI);
      const wob = (s, k) => 0.6 * Math.sin(7 * s + ph[k]) + 0.4 * Math.sin(23 * s + ph[k + 1]);
      const pos = [], uv = [], idx = [];
      rows.forEach((s, i) => {
        const [ex, ez] = paths[i][0], [nx, nz] = paths[i][1];
        const l = Math.hypot(nx - ex, nz - ez) || 1, ix = (nx - ex) / l, iz = (nz - ez) / l; // into the leaves
        const W = glueWall(s) * MM, hp = 0.12 * MM * (1 + 0.45 * wob(s, 0)), aPk = 0.3 * W;
        for (let j = 0; j <= NU; j++) {
          let a, h;
          if (j <= NU / 2) { // the roll: up from the lining, over its edge
            const th = (j / (NU / 2)) * Math.PI / 2;
            a = -o + (aPk + o) * (1 - Math.cos(th)); h = -drop + (hp + drop) * Math.sin(th);
          } else { // down to the folds, meeting them at the page edges
            const u = (j - NU / 2) / (NU / 2);
            a = aPk + (W - aPk) * u; h = h0 + (hp - h0) * 0.5 * (1 + Math.cos(Math.PI * u));
          }
          pos.push(ex + a * ix, sign * (Ye + h), ez + a * iz);
          uv.push(U(Math.max(0, a)), (rows[i] + 1) / 2);
        }
      });
      for (let i = 0; i < NS; i++) for (let j = 0; j < NU; j++) { const a = i * (NU + 1) + j, b = a + NU + 1; if (sign > 0) idx.push(a, a + 1, b, a + 1, b + 1, b); else idx.push(a, b, a + 1, a + 1, b, b + 1); }
      add(new THREE.Mesh(geom(pos, null, uv, idx), glueMat)); // wound to face out, the way the leaves run
    }
  }

  // Its shape, for a jacket to wrap. The boards lie closed.
  return {
    w, h, t, X, zFace: d / 2, H, flapMin: xb + 6 * MM,
    spine: (s, bow) => square ? squareBack(xs, rc, d / 2, s, bow) : roundBack(-w / 2, ax, d / 2, s),
    joint: xb, sag: x => x < xb ? groove(x + w / 2) : 0, // the pressed joint, which a jacket sags into
    lift: () => 0,
  };
}

// A board wrapped in the printed sheet: head, tail and fore-edge rounded by the paper turned over
// them (radius R), the spine-side edge left square (it faces into the joint, where the turn-ins drape
// over it). Rounded the Minkowski way, with samples bunched near the edges; uv(face, x, y, z) maps a
// point of the unrounded box to the sheet. Faces: z+, z-, y+ (head), y-, x+ (fore-edge), x-.
function wrappedBoard({ x0, x1, H, z0, z1, R }, uv) {
  const K = 5;
  const axis = (a, b, roundA, roundB, extra = []) => {
    const v = [a, b, ...extra.filter(e => e > a + R && e < b - R)];
    for (let k = 0; k < K; k++) {
      const e = R * (1 - Math.tan((Math.PI / 4) * k / K));
      if (roundA) v.push(a + e);
      if (roundB) v.push(b - e);
    }
    v.sort((p, q) => p - q);
    return v.filter((e, i) => i === 0 || e - v[i - 1] > 1e-6);
  };
  // Extra samples near the edges keep the mitred turn-ins on the inside crisp.
  const steps = [1.5, 3, 4.5, 6, 9, 12, 15, 20].map(v => v * MM);
  const xsA = axis(x0, x1, false, true, steps.map(v => x1 - v));
  const ysA = axis(-H, H, true, true, steps.flatMap(v => [H - v, -H + v]));
  const zsA = axis(z0, z1, true, true);
  const lo = [x0, -H + R, z0 + R], hi = [x1 - R, H - R, z1 - R];
  const pos = [], nor = [], uvs = [], idx = [];
  const face = (id, n, us, vs, at, sharp = false) => {
    const base = pos.length / 3, nu = us.length;
    for (const v of vs) for (const u of us) {
      const p = at(u, v);
      const q = p.map((c, k) => Math.min(Math.max(c, lo[k]), hi[k]));
      const dv = p.map((c, k) => c - q[k]), L = Math.hypot(...dv);
      pos.push(...(L > R ? q.map((c, k) => c + dv[k] / L * R) : p));
      nor.push(...(sharp || L < 1e-12 ? n : dv.map(c => c / L)));
      uvs.push(...uv(id, ...p));
    }
    const p00 = at(us[0], vs[0]), p10 = at(us[1], vs[0]), p01 = at(us[0], vs[1]);
    const e1 = p10.map((c, k) => c - p00[k]), e2 = p01.map((c, k) => c - p00[k]);
    const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const flip = cr[0] * n[0] + cr[1] * n[1] + cr[2] * n[2] < 0;
    for (let j = 0; j < vs.length - 1; j++) for (let i = 0; i < nu - 1; i++) {
      const a = base + j * nu + i, b = a + 1, c = a + nu, e = c + 1;
      if (flip) idx.push(a, c, b, b, c, e); else idx.push(a, b, c, b, e, c);
    }
  };
  face('z+', [0, 0, 1], xsA, ysA, (u, v) => [u, v, z1]);
  face('z-', [0, 0, -1], xsA, ysA, (u, v) => [u, v, z0]);
  face('y+', [0, 1, 0], xsA, zsA, (u, v) => [u, H, v]);
  face('y-', [0, -1, 0], xsA, zsA, (u, v) => [u, -H, v]);
  face('x+', [1, 0, 0], ysA, zsA, (u, v) => [x1, u, v]);
  face('x-', [-1, 0, 0], ysA, zsA, (u, v) => [x0, u, v], true);
  return geom(pos, nor, uvs, idx);
}

// The case between the boards (hinges and spine): its cross-section, as paired outer and inner
// points, swept from tail to head. At each end the sheet is turned in, rounding the end (radius up
// to Rmax, or a full round where the wall is only paper). sx: each column's place on the sheet;
// the turn-in carries it on round onto the inside.
function wrappedSection(O, I, sx, H, Rmax, uvOf, split = false) {
  const KA = 6, pos = [], uv = [], idx = [], rest = [];
  let rowsN = 0, sRow = [];
  O.forEach((o, i) => {
    const q = I[i], Dx = q[0] - o[0], Dz = q[1] - o[1], T = Math.hypot(Dx, Dz) || 1e-6;
    const dx = Dx / T, dz = Dz / T, R = Math.min(Rmax, T / 2 * 0.999);
    // From the outer face at mid-height, round the head, to the inner face at mid-height: [x, y, z, sheet y].
    const head = [[o[0], 0, o[1], 0], [o[0], H - R, o[1], H - R]];
    for (let k = 1; k <= KA; k++) {
      const th = (Math.PI / 2) * k / KA, e = R * (1 - Math.cos(th));
      head.push([o[0] + dx * e, H - R + R * Math.sin(th), o[1] + dz * e, H - R + R * th]);
    }
    const s1 = H - R + R * Math.PI / 2 + (T - 2 * R);
    for (let k = 0; k <= KA; k++) {
      const th = (Math.PI / 2) * k / KA, e = R * (1 - Math.sin(th));
      head.push([q[0] - dx * e, H - R + R * Math.cos(th), q[1] - dz * e, s1 + R * th]);
    }
    head.push([q[0], 0, q[1], s1 + R * Math.PI / 2 + H - R]);
    const tail = head.slice(1).reverse().map(([x, y, z, s]) => [x, -y, z, -s]);
    const loop = [...head, ...tail];
    rowsN = loop.length;
    sRow = loop.map(r => r[3]);
    loop.forEach(([x, y, z, s]) => { pos.push(x, y, z); uv.push(...uvOf(sx[i], s)); });
  });
  // split: the outer face (sheet y within ±H) one group, the edges and inside face another.
  const outer = r => !split || (Math.abs(sRow[r]) <= H + 1e-9 && Math.abs(sRow[(r + 1) % rowsN]) <= H + 1e-9);
  for (let i = 0; i < O.length - 1; i++) for (let r = 0; r < rowsN; r++) {
    const a = i * rowsN + r, b = i * rowsN + (r + 1) % rowsN, c = a + rowsN, e = b + rowsN;
    (outer(r) ? idx : rest).push(a, b, c, b, e, c);
  }
  const nOuter = idx.length;
  idx.push(...rest);
  const geo = geom(pos, null, uv, idx);
  if (split) { geo.addGroup(0, nOuter, 0); geo.addGroup(nOuter, rest.length, 1); }
  const mid = O.length >> 1, n = geo.attributes.normal;
  if (n.getX(mid * rowsN) * (O[mid][0] - I[mid][0]) + n.getZ(mid * rowsN) * (O[mid][1] - I[mid][1]) < 0) {
    for (let k = 0; k < idx.length; k += 3) [idx[k + 1], idx[k + 2]] = [idx[k + 2], idx[k + 1]];
    geo.setIndex(idx);
    geo.computeVertexNormals();
  }
  return geo;
}

// Sweep a cross-section ([x, z] points) up the given height, centred on y = 0, as one surface.
// us: a u coordinate per point (v = 1 at the top). want: [x, z], the way it should face mid-way.
function strip(pts, h, us, want) {
  const pos = [], uv = [], idx = [];
  for (const [y, v] of [[h / 2, 1], [-h / 2, 0]]) pts.forEach(([x, z], i) => { pos.push(x, y, z); uv.push(us[i], v); });
  const n = pts.length;
  for (let i = 0; i < n - 1; i++) idx.push(i, i + 1, n + i, i + 1, n + i + 1, n + i);
  const geo = geom(pos, null, uv, idx);
  const m = n >> 1, nr = geo.attributes.normal;
  if (nr.getX(m) * want[0] + nr.getZ(m) * want[1] < 0) {
    for (let k = 0; k < idx.length; k += 3) [idx[k + 1], idx[k + 2]] = [idx[k + 2], idx[k + 1]];
    geo.setIndex(idx);
    geo.computeVertexNormals();
  }
  return geo;
}

// Turn a geometry's triangles to face `want` (judged on its largest triangle).
function faceTowards(geo, want) {
  const ix = geo.index.array, p = geo.attributes.position;
  let best = 0, dot = 0;
  for (let k = 0; k < ix.length; k += 3) {
    const [a, b, c] = [ix[k], ix[k + 1], ix[k + 2]];
    const e1 = [p.getX(b) - p.getX(a), p.getY(b) - p.getY(a), p.getZ(b) - p.getZ(a)];
    const e2 = [p.getX(c) - p.getX(a), p.getY(c) - p.getY(a), p.getZ(c) - p.getZ(a)];
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(...n);
    if (l > best) { best = l; dot = n[0] * want[0] + n[1] * want[1] + n[2] * want[2]; }
  }
  if (dot < 0) {
    const arr = Array.from(ix);
    for (let k = 0; k < arr.length; k += 3) [arr[k + 1], arr[k + 2]] = [arr[k + 2], arr[k + 1]];
    geo.setIndex(arr);
  }
  return geo;
}

function geom(pos, nor, uv, idx) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  if (nor) geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  if (!nor) geo.computeVertexNormals();
  return geo;
}

// Round the corners (more at the fore-edge than the spine) and let the edges wander slightly.
// A, B: half the book's width and height; fore, spine: corner radii; amp: how far edges wander.
function wear(geo, { A, B, fore, spine, amp, seed }) {
  const wob = (mm, k) => 0.7 * Math.sin(mm * 0.09 + k * 1.7) + 0.3 * Math.sin(mm * 0.23 + k * 4.1); // long, gentle waves only
  const band = 1.5 * MM, fade = dist => Math.max(0, 1 - dist / band);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i), y = pos.getY(i);
    const sx = Math.sign(x) || 1, sy = Math.sign(y) || 1;
    x += sx * amp * wob(y / MM, seed + (sx > 0 ? 1 : 2)) * fade(A - Math.abs(x));
    y += sy * amp * wob(x / MM, seed + (sy > 0 ? 3 : 4)) * fade(B - Math.abs(y));
    const R = sx > 0 ? fore : spine, cx = sx * (A - R), cy = sy * (B - R);
    if (Math.abs(x) > A - R && Math.abs(y) > B - R) {
      const vx = x - cx, vy = y - cy, l = Math.hypot(vx, vy);
      if (l > R) { x = cx + vx / l * R; y = cy + vy / l * R; }
    }
    pos.setXY(i, x, y);
  }
  geo.computeVertexNormals();
  return geo;
}

// ---------- An open book ----------
// The pages are printed sheets folded into signatures (sig pages each: 8, 16 or 32), sewn through their
// folds. Opened on the table, each half of the text block lies on its board, every leaf rising from its
// place along the spine and curving over into its stack; the half with more leaves lies flatter, and the
// thinner half's board is propped up off the table by the spine. A leaf turns from one stack to the other
// with its free edge leading, so it bows as it goes over. Built in the closed book's axes (front +z,
// spine at -x, head +y, the table at z = -d/2), so the stage treats it like the closed book.

const SIGS = [8, 16, 32];
const sigOf = p => SIGS.includes(+p.signature) ? +p.signature : 16;
const LEAF = 0.12 * MM; // a leaf of text paper, for working out the extent from the bulk

// How many pages: as given, or as many as the bulk holds; whole signatures either way.
export function extentOf(p) {
  const sig = sigOf(p), bulk = (p.size?.[2] ?? 32) * MM;
  const n = p.pages > 0 ? p.pages : 2 * bulk / LEAF;
  return Math.max(sig, Math.round(n / sig) * sig);
}

// What lies open after n turns (the front cover is the first): [left, right] as words.
export function spreadOf(p, n) {
  const hard = p.format !== 'paperback', pages = extentOf(p), N = pages / 2;
  const units = 1 + (hard ? 2 : 0) + N;
  n = Math.max(0, Math.min(units, n));
  const leaf = k => hard ? k - 1 : k; // block leaf k → text leaf (or -1, N: the free endpapers)
  const name = (k, back) => { // the face of block leaf k: back = its verso
    const j = leaf(k);
    if (j < 0 || j >= N) return 'Endpaper';
    return `${2 * j + (back ? 2 : 1)}`;
  };
  const left = n === 0 ? null : n === 1 ? (hard ? 'Pastedown' : 'Inside cover') : name(n - 2, true);
  const right = n >= units ? (hard ? 'Pastedown' : 'Inside cover') : n === 0 ? 'Cover' : name(n - 1, false);
  return { left, right, units, pages };
}

async function makeOpenBook(p, w, h, d) {
  const g = new THREE.Group();
  const add = (mesh, parent = g) => { mesh.castShadow = mesh.receiveShadow = true; parent.add(mesh); return mesh; };
  const hard = p.format !== 'paperback';
  const sig = sigOf(p), pages = extentOf(p), N = pages / 2, lps = sig / 2; // leaves per signature
  const endpaper = p.endpaper ?? '#f1ede4';
  const H = h / 2, X = w / 2;
  const ease = v => v * v * (3 - 2 * v);
  let C = null, t, gap, sq, xc, delta, As = 0;
  if (hard) {
    C = await caseLayout(p, w, h, d);
    ({ t, sq } = C);
    gap = BLOCK_GAP;
    xc = C.square ? C.xs + C.ts + 0.3 * MM : -w / 2 + 0.3 * MM;      // the text block's spine line
    As = C.square ? 0 : Math.max(0.3 * MM, C.ax - C.ts - 0.9 * MM);  // how far its rounded back bulges
    delta = C.xb - xc;                                              // spine line to the board's edge
  } else {
    t = CARD; gap = 0; sq = 0.4 * MM;
    xc = -w / 2 + 2 * t;
    delta = 0;
  }
  const tb = d / 2 - t - gap, Lb = 2 * tb;            // half the block's thickness; the spine's length
  const Ye = H - sq, Wl = X - sq - xc;                // half a leaf's height; a leaf's width
  const Bw = X - (xc + delta);                        // a board's width
  const epT = hard ? 0.17 * MM : 0;
  const leafT = (Lb - 4 * epT) / N;
  // The leaves, front to back: (free endpaper,) the text, (free endpaper). u: its place on the spine.
  const leaves = [];
  if (hard) leaves.push({ th: epT, ep: true });
  for (let j = 0; j < N; j++) leaves.push({ th: leafT, j });
  if (hard) leaves.push({ th: epT, ep: true });
  let acc = epT;
  for (const l of leaves) { l.u = (acc + l.th / 2) / Lb; acc += l.th; }
  const nb = leaves.length, units = 1 + nb;
  const total = leaves.reduce((a, l) => a + l.th, 0);
  const suffix = new Float64Array(nb + 1); // thickness of the leaves from k on
  for (let k = nb - 1; k >= 0; k--) suffix[k] = suffix[k + 1] + leaves[k].th;

  // ----- Materials.
  const epMat = side => new THREE.MeshStandardMaterial({ color: endpaper, roughness: 0.9, side });
  const pageCache = new Map();
  // px per mm of a page: a real layout is worth drawing finer than placeholder text.
  const ppmm = Math.min(p.layouts?.length && !SMALL ? 12 : 7, Math.max(3.5, (p._ppmm || 4) * 1.2));
  const wait = one => { waiting.add(one); one.then(changed => { waiting.delete(one); if (changed) { paintFold(); rig.onArt?.(); } }); };
  const waiting = new Set(); // layouts still to come in
  const PAGES_KEPT = ppmm > 7 ? 10 : 24; // faces drawn and kept: enough to turn back and forth without drawing them again
  const pageMat = (k, back) => {
    // Riffling (rig.skim: where to), the leaves flying past aren't each drawn: they all show the pages
    // it will open at.
    if (rig.skim != null) k = Math.max(0, Math.min(nb - 1, rig.skim - (back ? 2 : 1)));
    const l = leaves[k], key = `${k}${back ? 'v' : 'r'}`;
    if (!pageCache.has(key)) {
      const shown = new Set([rightTop, leftTop, turning].flatMap(sh => [sh.a.material, sh.b.material]));
      for (const [old, m] of pageCache) {
        if (pageCache.size < PAGES_KEPT) break;
        if (!shown.has(m)) { m.map?.dispose(); m.dispose(); pageCache.delete(old); }
      }
      const side = back ? THREE.BackSide : THREE.FrontSide;
      pageCache.set(key, l.ep ? epMat(side)
        : new THREE.MeshStandardMaterial({ map: pageTexture(p, 2 * l.j + (back ? 2 : 1), Wl / MM, 2 * Ye / MM, back, ppmm, wait), roughness: 0.88, side }));
    }
    return pageCache.get(key);
  };
  // ----- Arc-length samples along a leaf, bunched towards the spine where it curves.
  const M = 44, sArr = Array.from({ length: M }, (_, j) => Wl * (j / (M - 1)) ** 1.6);
  // Where each row of the block's head and tail sits in its texture: most of the height given to the
  // millimetre or two by the spine, where the folds and the glue are.
  const vRow = sArr.map(s => (s / Wl) ** 0.4);
  const edgeTex = leafEdgeTexture(leaves, lps, endpaper, { sMm: sArr.map(s => s / MM), vRow, lt: leafT / MM, stock: paperOf(p), perfect: p.binding === 'perfect' && !hard });
  const edgeMat = new THREE.MeshStandardMaterial({ map: edgeTex, bumpMap: edgeTex, bumpScale: 0.6, roughness: 0.9 });

  // ----- Layout: where the spine and the boards lie with a share f of the block turned over.
  // A bound spine is stiff, and turns as a whole: nearly upright with the book opened near the front, as
  // it stands closed; lying flat at the middle; and nearly upright again, the other way, near the end.
  // The thin half's cover slopes down to the table from the top of it. How far it tips follows from the
  // two halves' top pages lying level: the thin half's hinge stands as high as the thick half is
  // thicker, (1 - 2f) of the whole. TIP: a little under that, since it's never quite on end.
  const TIP = hard ? 0.97 : 0.94;
  const SPLAYED = 62 * Math.PI / 180; // standing: how far short of flat it's opened
  // A paperback's back has no board to hold it: opened, the glued spine bends into an arch, bowed out
  // towards the table, deepest opened near the middle. Its lowest point rests on the table, so its ends
  // ride up off it and the covers rise to meet them at the hinges. Sewn, it gives freely; perfect
  // bound, the glue keeps it stiffer and flatter.
  const ARCH = hard ? 0 : (p.binding === 'perfect' ? 0.09 : 0.17);
  const layout = f => {
    const mid = 1 - Math.abs(1 - 2 * f);
    const bul = hard ? 0.75 * As * Math.abs(1 - 2 * f) : ARCH * Lb * mid ** 0.8;
    const c = hard ? Lb : Lb - 8 * bul * bul / (3 * Lb); // the chord: an arched back spans less
    const tip = Math.asin(TIP * Math.abs(1 - 2 * f)), dh = c * Math.sin(tip), run = c * Math.cos(tip);
    let A, B;
    if (f <= 0.5) { B = [xc, -tb]; A = [xc - run, -tb + dh]; } else { A = [xc - c, -tb]; B = [A[0] + run, -tb + dh]; }
    const e = [(B[0] - A[0]) / c, (B[1] - A[1]) / c], n = [-e[1], e[0]];
    const S0 = u => { const b = bul * 4 * u * (1 - u); return [A[0] + e[0] * c * u - n[0] * b, A[1] + e[1] * c * u - n[1] * b]; };
    // Lift the whole back until its lowest point sits on the table.
    let low = 0;
    if (!hard) for (let i = 0; i <= 20; i++) low = Math.min(low, S0(i / 20)[1] + tb);
    A = [A[0], A[1] - low]; B = [B[0], B[1] - low];
    const S = u => { const s = S0(u); return [s[0], s[1] - low]; };
    // Standing, no table holds the covers down: they stand at an angle, each half of the book swung in
    // from flat, the thinner the further, as it's the more easily moved.
    if (p.stand) return { A, B, e, n, S, bul, thB: SPLAYED * f, thOpen: Math.PI - SPLAYED * (1 - f) };
    const leanOf = z => Math.asin(Math.min(1, Math.max(0, z + tb) / Bw));
    return { A, B, e, n, S, bul, thB: -leanOf(B[1]), thOpen: Math.PI + leanOf(A[1]) };
  };
  // A board's frame: O its inside corner at the joint, ex along it away from the spine, ez its inside normal.
  const frameOf = (th, P0, front) => {
    const ex = [Math.cos(th), Math.sin(th)], ez = front ? [ex[1], -ex[0]] : [-ex[1], ex[0]];
    return { ex, ez, O: [P0[0] + delta * ex[0] - gap * ez[0], P0[1] + delta * ex[1] - gap * ez[1]] };
  };

  // ----- A leaf lying in a stack: from its root P, setting off along T0, rising to its level lvl above
  // the board (frame F) and on out to the fore-edge. Written into out (M points, [x, z]).
  // Paper bends gradually, never in a straight run and a tight radius: a leaf starts curving as soon
  // as it leaves the spine, and the bend is spread wide. Nor does it then lie dead flat: the stack is
  // fullest just past the gutter, where the folds and the sewing swell it, and each leaf slopes gently
  // down from there to the fore-edge. That dome is a share of a leaf's height above the board, so the
  // leaves deep in the stack lie flat and none passes through another.
  const DOME_UP = 0.035, DOME_DOWN = 0.05;
  // Where the spine runs nearly along a board (the rounded back flattening out towards it), the leaves
  // rooted there can only leave it square by rising: so the block lifts off the board at the joint,
  // the endpaper's hinge spanning the gap, and settles back onto it a little way out. Every leaf of the
  // stack rides up with it alike, so none passes through another. JOINT: how far out it settles.
  const JOINT = 28 * MM;
  const jointShape = s => s >= JOINT ? 0 : (1 - Math.exp(-s / (1.5 * MM))) * 0.5 * (1 + Math.cos(Math.PI * s / JOINT));
  const NG = 28, NT = 24, NP = NG + NT;
  const gx = new Float64Array(NP + 1), gz = new Float64Array(NP + 1), gl = new Float64Array(NP + 1);
  const rest = (P, T0, F, lvl, out, gm = 1, loft = 0, lift = 0) => { // gm: how much more broadly than usual it rounds over; loft: see LOFT; lift: see JOINT
    const rx = P[0] - F.O[0], rz = P[1] - F.O[1];
    const px = rx * F.ex[0] + rz * F.ex[1], pz = rx * F.ez[0] + rz * F.ez[1];
    const tx = T0[0] * F.ex[0] + T0[1] * F.ex[1], tz = T0[0] * F.ez[0] + T0[1] * F.ez[1];
    const hq = Math.max(0, lvl), rise = lvl - pz;
    // The shoulder: from the root to the top of the dome, a long way out, the bend spread along it
    // (a short pull along T0, so it turns at once; a long one into the dome).
    const G = (4 * MM + 2.1 * Math.abs(rise)) * gm, qx = px + G, qz = lvl + DOME_UP * hq;
    const Lt = Math.max(2 * MM, px + Wl - qx);          // the dome's top to about the fore-edge
    const slope = -1.3 * (DOME_UP + DOME_DOWN) * hq / Lt; // already easing down at the top
    const sl = Math.hypot(1, slope), ch = Math.hypot(G, qz - pz), m0 = Math.max(0.42 * ch, 3.5 * MM), m1 = 1.05 * ch; // m0: at least a few mm, so a leaf leaves its fold square before it turns
    for (let i = 0; i <= NG; i++) {
      const s = i / NG, s2 = s * s, s3 = s2 * s;
      const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
      gx[i] = h00 * px + h10 * m0 * tx + h01 * qx + h11 * m1 / sl;
      gz[i] = h00 * pz + h10 * m0 * tz + h01 * qz + h11 * m1 * slope / sl;
    }
    // Then down to the fore-edge, levelling off as it goes.
    const zEnd = lvl - DOME_DOWN * hq, sEnd = 0.15 * slope;
    for (let i = 1; i <= NT; i++) {
      const u = i / NT, u2 = u * u, u3 = u2 * u;
      gx[NG + i] = qx + Lt * u;
      gz[NG + i] = (2 * u3 - 3 * u2 + 1) * qz + (u3 - 2 * u2 + u) * Lt * slope + (-2 * u3 + 3 * u2) * zEnd + (u3 - u2) * Lt * sEnd;
    }
    for (let i = 0; i <= NP; i++) gl[i] = i ? gl[i - 1] + Math.hypot(gx[i] - gx[i - 1], gz[i] - gz[i - 1]) : 0;
    const ex = 1 / Math.hypot(1, sEnd), ez = sEnd * ex; // on past the end, if the leaf reaches it
    let i = 0;
    for (let j = 0; j < M; j++) {
      const s = sArr[j];
      let x, z;
      if (s >= gl[NP]) { x = gx[NP] + (s - gl[NP]) * ex; z = gz[NP] + (s - gl[NP]) * ez; }
      else {
        while (i < NP - 1 && gl[i + 1] < s) i++;
        const k = (s - gl[i]) / Math.max(1e-12, gl[i + 1] - gl[i]);
        x = gx[i] + (gx[i + 1] - gx[i]) * k; z = gz[i] + (gz[i + 1] - gz[i]) * k;
      }
      if (lift) z += lift * jointShape(s);
      if (loft) { // springing up over the shoulder, and keeping some of it to the fore-edge
        if (s < gl[NG]) { const r = s / gl[NG]; z += loft * r * r * (3 - 2 * r); }
        else z += loft * (1 - LOFT_DROP * Math.min(1, (s - gl[NG]) / Math.max(1e-9, sArr[M - 1] - gl[NG])) ** 0.7);
      }
      out[j * 2] = F.O[0] + x * F.ex[0] + z * F.ez[0];
      out[j * 2 + 1] = F.O[1] + x * F.ex[1] + z * F.ez[1];
    }
  };
  const curves = leaves.map(() => new Float64Array(M * 2));
  // Keep a leaf clear of the one beneath it (both as rest writes them, on the board of frame F): wherever
  // it dips into it, it's raised, square to the board, to lie just on top.
  const ux = new Float64Array(M), uz = new Float64Array(M), boardLine = new Float64Array(M * 2);
  // The page on top of a stack: by the spine, the leaves under it can still bulge past it, between its
  // points or back over its root, and show as slivers of blank paper. If any do, it's drawn taut round
  // them all: the outside of the lot, from its root to where it's well clear.
  const NEAR = 12; // the points of a leaf by the spine, the first couple of centimetres
  const overAll = (top, step, end, F) => {
    const leaf = curves[top], off = 0.08 * leafT;
    const at = (c, q, d = 0) => { const x = c[q * 2] - F.O[0], z = c[q * 2 + 1] - F.O[1]; return [x * F.ex[0] + z * F.ex[1] - d, x * F.ez[0] + z * F.ez[1] + d]; };
    const start = at(leaf, 0), goal = at(leaf, NEAR), all = [];
    for (let q = 1; q <= NEAR; q++) all.push(at(leaf, q));
    for (let k = top + step, i = 0; k !== end && i < 24; k += step, i++) for (let q = 0; q <= NEAR; q++) {
      const v = at(curves[k], q, off);
      if (v[0] < goal[0]) { v.under = true; all.push(v); }
    }
    // Round the outside, from one point to the next with nothing beyond the line between.
    const round = [start];
    while (round.length < 60) {
      const a = round.at(-1);
      let to = null, far = 0;
      for (const v of all) {
        const dx = v[0] - a[0], dz = v[1] - a[1], q = dx * dx + dz * dz;
        if (q < 1e-12) continue;
        const beyond = to ? (to[0] - a[0]) * dz - (to[1] - a[1]) * dx : 1;
        if (beyond > 1e-12 || (beyond > -1e-12 && q > far)) { to = v; far = q; }
      }
      if (!to) return;
      round.push(to);
      if (Math.hypot(to[0] - goal[0], to[1] - goal[1]) < 1e-9) break;
    }
    if (round.length >= 60 || !round.some(v => v.under)) return;
    // As many points as the leaf has there: leave out the flattest, or halve the longest gaps.
    while (round.length > NEAR + 1) {
      let at = 1, least = Infinity;
      for (let i = 1; i < round.length - 1; i++) {
        const [a, b, c] = [round[i - 1], round[i], round[i + 1]], area = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
        if (area < least) { least = area; at = i; }
      }
      round.splice(at, 1);
    }
    while (round.length < NEAR + 1) {
      const gaps = round.slice(1).map((v, i) => Math.hypot(v[0] - round[i][0], v[1] - round[i][1])), i = gaps.indexOf(Math.max(...gaps));
      round.splice(i + 1, 0, [(round[i][0] + round[i + 1][0]) / 2, (round[i][1] + round[i + 1][1]) / 2]);
    }
    for (let j = 1; j < NEAR; j++) for (const n of [0, 1]) leaf[j * 2 + n] = F.O[n] + round[j][0] * F.ex[n] + round[j][1] * F.ez[n];
  };
  const clear = (leaf, under, F) => {
    for (let j = 0; j < M; j++) {
      const x = under[j * 2] - F.O[0], z = under[j * 2 + 1] - F.O[1];
      ux[j] = x * F.ex[0] + z * F.ex[1]; uz[j] = x * F.ez[0] + z * F.ez[1];
    }
    const r0 = leaf[0] - F.O[0], r1 = leaf[1] - F.O[1];
    const x0 = r0 * F.ex[0] + r1 * F.ex[1], z0 = r0 * F.ez[0] + r1 * F.ez[1];
    let i = 0;
    for (let j = 1; j < M; j++) {
      const rx = leaf[j * 2] - F.O[0], rz = leaf[j * 2 + 1] - F.O[1];
      const x = rx * F.ex[0] + rz * F.ex[1], z = rx * F.ez[0] + rz * F.ez[1];
      while (i < M - 2 && ux[i + 1] < x) i++;
      // Short of the other's root, it's the spine between the two roots it has to clear.
      const over = x < ux[0], ax = over ? x0 : ux[i], az = over ? z0 : uz[i], bx = over ? ux[0] : ux[i + 1], bz = over ? uz[0] : uz[i + 1];
      const k = Math.min(1, Math.max(0, (x - ax) / Math.max(1e-12, bx - ax)));
      const up = az + (bz - az) * k + 0.3 * leafT - z;
      if (up > 0) { leaf[j * 2] += up * F.ez[0]; leaf[j * 2 + 1] += up * F.ez[1]; }
    }
  };
  // Paper is springy, so the leaves near the top of a stack don't lie pressed down on it: each rises out
  // of the gutter on a broader curve than the one beneath it, with air between, and comes down only
  // part way by the fore-edge, where their edges fan out a little. The top leaf springs up most, the
  // ones under it less and less, each by its own amount; a thicker stack, rising more steeply out of
  // the gutter, springs more. LOFT_N leaves a side; LOFT_DROP: how much of its lift a leaf loses by
  // the fore-edge.
  const LOFT_N = Math.min(8, Math.max(1, lps - 1)), LOFT_DROP = p.stand ? -1.2 : 0.7; // standing, nothing weighs the leaves down, and they fan out instead
  const jitter = k => { const v = Math.sin(k * 127.1 + 311.7) * 43758.5453; return v - Math.floor(v); };
  const lofts = new Float64Array(nb);
  // Even the top leaf of a stack leans a little its own way as it leaves the spine, so the two open out
  // from the fold in a U (where, at a signature's middle, the thread shows).
  const SPLAY = 0.3;

  // ----- How the block gives at the opening, by where the opening falls among the signatures (K: the
  // first leaf on the right). A sewn signature moves as one, held by the thread through its middle fold
  // and glued along its back:
  // - Open at a signature's middle, its sheets open right down to the thread, and the gutter is tight.
  // - Open further out, the sheets outside the opening are opened, and wrap round the closed sheets
  //   inside it (the bundle), which ride on them, lifted off the spine by their thickness. The glue in
  //   the outer folds stiffens the gutter: the nearer the signature's edge, the more broadly the pages
  //   round over into it.
  // - Open between two signatures, each leans away from the other about its far edge, and the gutter
  //   opens down to the spine between their backs.
  // Perfect bound, there are no units: every opening gives alike, stiffly. stiff: 0 (tight) to 1;
  // lift: how far each leaf's root stands off the spine; lean: how much more it leans to its board.
  const PART = 0.3; // how far two signatures lean apart, opened between them (radians)
  const gutters = new Map();
  const gutterAt = K => {
    if (gutters.has(K)) return gutters.get(K);
    const lift = new Float64Array(nb), lean = new Float64Array(nb), text = k => leaves[k]?.j != null;
    let stiff = 1;
    if (text(K - 1) && text(K)) {
      const i = leaves[K].j % lps;
      if (p.binding === 'perfect' && !hard) stiff = 0.7;
      else if (i) {
        const a = Math.min(i, lps - i), k0 = K - i; // a: the sheets opened round the bundle
        stiff = Math.abs(2 * i / lps - 1) ** 1.3;
        for (let k = k0 + a; k < k0 + lps - a; k++) lift[k] = a * leafT * 0.9;
      } else {
        for (let q = 0; q < lps; q++) {
          const before = K - lps + q, after = K + q;
          if (text(before)) { lift[before] = Math.sin(PART) * (q + 0.5) * leafT; lean[before] = 0.08; }
          if (text(after)) { lift[after] = Math.sin(PART) * (lps - q - 0.5) * leafT; lean[after] = 0.08; }
        }
      }
    }
    const g = { stiff, lift, lean };
    gutters.set(K, g);
    return g;
  };
  const restR = new Float64Array(M * 2), restL = new Float64Array(M * 2);
  const lvls = new Float64Array(nb), wgts = new Float64Array(nb), gms = new Float64Array(nb);

  // ----- Meshes. The two halves of the block: their head, tail and fore-edge faces, one grid over every
  // leaf, with the faces between leaves of different halves (or a turning one) left out.
  const blockPos = new Float32Array(nb * M * 2 * 3 + nb * 2 * 3);
  const blockUV = new Float32Array(blockPos.length / 3 * 2);
  const foreBase = nb * M * 2;
  for (let k = 0; k < nb; k++) {
    const u = (k + 0.5) / nb;
    for (let r = 0; r < 2; r++) for (let j = 0; j < M; j++) { const v = (r * nb + k) * M + j; blockUV[v * 2] = u; blockUV[v * 2 + 1] = vRow[j]; }
    for (let r = 0; r < 2; r++) { const v = foreBase + k * 2 + r; blockUV[v * 2] = u; blockUV[v * 2 + 1] = 0.95; } // the fore-edge: plain leaves, clear of the folds
  }
  const blockGeo = new THREE.BufferGeometry();
  blockGeo.setAttribute('position', new THREE.BufferAttribute(blockPos, 3));
  blockGeo.setAttribute('uv', new THREE.BufferAttribute(blockUV, 2));
  add(new THREE.Mesh(blockGeo, edgeMat));

  // A leaf's surface: M columns from the spine out, rows from tail to head. Its recto faces the way
  // its triangles do, its verso the other way: one mesh for each, sharing the geometry.
  const sheetGeo = rows => {
    const geo = new THREE.BufferGeometry(), pos = new Float32Array(M * rows * 3), uv = new Float32Array(M * rows * 2), idx = [];
    for (let r = 0; r < rows; r++) for (let j = 0; j < M; j++) { const v = r * M + j; uv[v * 2] = sArr[j] / Wl; uv[v * 2 + 1] = r / (rows - 1); }
    for (let r = 0; r < rows - 1; r++) for (let j = 0; j < M - 1; j++) { const a = r * M + j, b = a + 1, c = a + M; idx.push(a, b, c, b, c + 1, c); }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    return geo;
  };
  const sheet = (rows, role) => {
    const geo = sheetGeo(rows);
    const a = add(new THREE.Mesh(geo, epMat(THREE.FrontSide))), b = add(new THREE.Mesh(geo, epMat(THREE.BackSide)));
    a.userData.role = b.userData.role = role;
    return { geo, rows, a, b, k: -1 };
  };
  const rightTop = sheet(2, 'right'), leftTop = sheet(2, 'left'), turning = sheet(18, 'turning');
  // The sprung leaves under the top one on each side, drawn as leaves of their own, so the air between
  // them shows. Only their edges and a sliver of their faces are ever seen: plain paper.
  const leafPaper = side => new THREE.MeshStandardMaterial({ color: toned(paperOf(p), 0.99), roughness: 0.9, side });
  // With them, the faces of the block itself: its top leaf, under them, and its bottom one, over the joint.
  const looseLeaves = Array.from({ length: 2 * (LOFT_N + 2) }, (_, i) => {
    const sh = sheet(2, i < LOFT_N + 2 ? 'left' : 'right');
    sh.a.material = leafPaper(THREE.FrontSide); sh.b.material = leafPaper(THREE.BackSide);
    sh.a.visible = sh.b.visible = false;
    return sh;
  });
  const showSheet = (sh, k) => {
    sh.a.visible = sh.b.visible = k >= 0;
    sh.k = k;
    if (k < 0) return;
    sh.a.material = pageMat(k, false);
    sh.b.material = pageMat(k, true);
  };
  const fillSheet = (sh, curve) => {
    const pos = sh.geo.attributes.position.array;
    for (let r = 0; r < sh.rows; r++) {
      const y = -Ye + 2 * Ye * r / (sh.rows - 1);
      for (let j = 0; j < M; j++) { const v = (r * M + j) * 3; pos[v] = curve[j * 2]; pos[v + 1] = y; pos[v + 2] = curve[j * 2 + 1]; }
    }
    sh.geo.attributes.position.needsUpdate = true;
    sh.geo.computeVertexNormals();
    sh.geo.computeBoundingSphere(); // for culling and picking, as it moves
  };

  // ----- The covers, built closed and moved as a whole: each in a group whose matrix maps the closed
  // frame (O0, x along, z out from the inside) to the frame it lies in now.
  const boardF = new THREE.Group(), boardB = new THREE.Group();
  for (const b of [boardF, boardB]) { b.matrixAutoUpdate = false; g.add(b); }
  const O0F = [xc + delta, d / 2 - t], O0B = [xc + delta, -d / 2 + t];
  const place = (grp, F, O0, front) => {
    const bs = front ? -1 : 1, { ex, ez, O } = F;
    grp.matrix.set(
      ex[0], 0, bs * ez[0], O[0] - O0[0] * ex[0] - bs * O0[1] * ez[0],
      0, 1, 0, 0,
      ex[1], 0, bs * ez[1], O[1] - O0[0] * ex[1] - bs * O0[1] * ez[1],
      0, 0, 0, 1);
    grp.matrixWorldNeedsUpdate = true;
  };
  let caseMesh = null, jointF = null, jointB = null;
  const caseMat = hard ? C.caseMat : null;
  let paperMats = null, cardEdge = null;
  if (hard) {
    add(new THREE.Mesh(caseBoard(C, 1), caseMat), boardF);
    add(new THREE.Mesh(caseBoard(C, -1), caseMat), boardB);
    // The pastedowns: an endpaper's outer leaf, pasted to the inside of the board, square with the block.
    for (const [grp, z, want] of [[boardF, d / 2 - t - 0.02 * MM, -1], [boardB, -d / 2 + t + 0.02 * MM, 1]]) {
      add(new THREE.Mesh(strip([[C.xb, z], [X - sq, z]], 2 * Ye, [0, 1], [0, want]), epMat(THREE.FrontSide)), grp);
    }
  } else {
    const arts = await Promise.all(['front', 'spine', 'back'].map(side => coverTexture(p, side, w, h, d)));
    paperMats = arts.map(a => surfaceMat(p, a.map, 1, 1, a.fin));
    const { inside: inner, edge } = cardMats(p);
    cardEdge = edge;
    // Each cover, scored for its hinge as the closed book's is (makeWrapper): its columns of vertices
    // close together across the score, and pressed in there.
    const Wc = X - xc, score = scoreOf(p), xh = -X + (score ?? 0), cols = [];
    for (let i = 0; i <= 40; i++) cols.push(xc + Wc * i / 40);
    if (score != null) for (let k = -4; k <= 4; k++) cols.push(xh + k * SCORE_W / 4);
    cols.sort((a, b) => a - b);
    for (let i = cols.length - 1; i > 0; i--) if (cols[i] - cols[i - 1] < 0.05 * MM) cols.splice(i, 1);
    const N = cols.length - 1;
    const card = (z, inward) => {
      const geo = new THREE.BoxGeometry(Wc, h, t, N, 60, 1);
      geo.translate(xc + Wc / 2, 0, z);
      const pos = geo.attributes.position, nrm = geo.attributes.normal, uv = geo.attributes.uv;
      for (let i = 0; i < pos.count; i++) {
        const f0 = (pos.getX(i) - xc) / Wc, x = cols[Math.round(f0 * N)], f1 = (x - xc) / Wc;
        if (Math.abs(nrm.getZ(i)) > 0.5) uv.setX(i, uv.getX(i) + (f1 - f0) * Math.sign(nrm.getZ(i)));
        pos.setX(i, x);
        if (score != null) pos.setZ(i, pos.getZ(i) + inward * scoreGroove(x - xh));
      }
      geo.computeVertexNormals();
      return geo;
    };
    add(new THREE.Mesh(card(d / 2 - t / 2, -1), [edge, edge, edge, edge, paperMats[0], inner]), boardF);
    add(new THREE.Mesh(card(-d / 2 + t / 2, 1), [edge, edge, edge, edge, inner, paperMats[2]]), boardB);
  }
  for (const m of boardF.children) m.userData.role = 'cover';

  // ----- The case between the boards (or a paperback's spine), and the endpapers' joints: rebuilt as
  // the spine moves. Outer path: front board's joint, round the spine, back board's joint.
  const hermite = (P0, T0, P1, T1, n, out, k = 0.9) => {
    const ch = Math.hypot(P1[0] - P0[0], P1[1] - P0[1]), m = k * ch;
    for (let i = 0; i <= n; i++) {
      const s = i / n, s2 = s * s, s3 = s2 * s;
      const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
      out.push([h00 * P0[0] + h10 * m * T0[0] + h01 * P1[0] + h11 * m * T1[0], h00 * P0[1] + h10 * m * T0[1] + h01 * P1[1] + h11 * m * T1[1]]);
    }
    return out;
  };
  const buildCase = (L, FF, FB) => {
    const out = hard ? C.ts + 0.35 * MM : t; // how far out the spine's outer face stands from the block
    const S0 = L.S(0), S1 = L.S(1), n = L.n, ext = gap + t;
    // The spine's outer face, run on at each end along its board (not along the spine, which, sloping,
    // would carry it up over the leaves) to meet the joint.
    const s0 = [S0[0] - n[0] * out, S0[1] - n[1] * out], s1 = [S1[0] - n[0] * out, S1[1] - n[1] * out];
    const a0 = [s0[0] + FF.ex[0] * ext, s0[1] + FF.ex[1] * ext];
    const a1 = [s1[0] + FB.ex[0] * ext, s1[1] + FB.ex[1] * ext];
    const spinePts = [a0];
    for (let i = 0; i <= 24; i++) {
      const u = i / 24, x = s0[0] + (s1[0] - s0[0]) * u, z = s0[1] + (s1[1] - s0[1]) * u;
      const b = L.bul * 4 * u * (1 - u);
      spinePts.push([x - n[0] * b, z - n[1] * b]);
    }
    spinePts.push(a1);
    let O = [], kind = [];
    if (hard) {
      const cF = [FF.O[0] - t * FF.ez[0], FF.O[1] - t * FF.ez[1]], cB = [FB.O[0] - t * FB.ez[0], FB.O[1] - t * FB.ez[1]];
      // The joints: from a board's edge into the spine. Their ends lean towards each other, so the cloth
      // runs fairly straight across the groove and never loops up through the leaves lying over it.
      const towards = (T, P0, P1) => {
        const dx = P1[0] - P0[0], dz = P1[1] - P0[1], l = Math.hypot(dx, dz) || 1;
        const v = [T[0] + 1.5 * dx / l, T[1] + 1.5 * dz / l], q = Math.hypot(...v) || 1;
        return [v[0] / q, v[1] / q];
      };
      const inF = [-FF.ex[0], -FF.ex[1]];
      const h1 = hermite(cF, towards(inF, cF, a0), a0, towards(inF, cF, a0), 14, [], 0.6);
      const h2 = hermite(a1, towards(FB.ex, a1, cB), cB, towards(FB.ex, a1, cB), 14, [], 0.6);
      O = [...h1, ...spinePts.slice(1, -1), ...h2];
      kind = [...h1.map(() => 1), ...spinePts.slice(1, -1).map(() => 0), ...h2.map(() => -1)];
    } else { O = spinePts; kind = spinePts.map(() => 0); }
    // Inner points: in along the normal by the wall's thickness; place on the sheet by arc length.
    const I = O.map((q, i) => {
      const a = O[Math.max(0, i - 1)], b = O[Math.min(O.length - 1, i + 1)];
      let tx = b[0] - a[0], tz = b[1] - a[1];
      const l = Math.hypot(tx, tz) || 1;
      tx /= l; tz /= l;
      const th = hard ? (kind[i] === 0 ? C.ts : C.Tp) : t;
      return [q[0] - tz * th, q[1] + tx * th];
    });
    // The joints stay under their board's inside face, where the leaves lie over them.
    // So does the spine, where it falls away below a board propped up on it: its corner would stand up
    // through the gutter.
    const mid = O[O.length >> 1], below = F => (mid[0] - F.O[0]) * F.ez[0] + (mid[1] - F.O[1]) * F.ez[1] < -t;
    const propped = below(FF) ? FF : below(FB) ? FB : null;
    if (hard) for (let i = 0; i < O.length; i++) {
      const F = kind[i] > 0 ? FF : kind[i] < 0 ? FB : propped;
      if (!F) continue;
      const over = (I[i][0] - F.O[0]) * F.ez[0] + (I[i][1] - F.O[1]) * F.ez[1] + 0.03 * MM;
      if (over > 0) for (const q of [O[i], I[i]]) { q[0] -= over * F.ez[0]; q[1] -= over * F.ez[1]; }
    }
    const len = [0];
    for (let i = 1; i < O.length; i++) len.push(len[i - 1] + Math.hypot(O[i][0] - O[i - 1][0], O[i][1] - O[i - 1][1]));
    let sx;
    if (hard) {
      const iA = kind.indexOf(0), iB = kind.lastIndexOf(0);
      const lA = len[iA], lB = len[iB], lEnd = len[len.length - 1];
      sx = len.map((l, i) => kind[i] === 1 ? C.sxB - (C.sxB - C.sxSpine) * (l / lA)
        : kind[i] === 0 ? C.sxSpine - 2 * C.sxSpine * (l - lA) / Math.max(1e-9, lB - lA)
          : -C.sxSpine - (C.sxB - C.sxSpine) * (l - lB) / Math.max(1e-9, lEnd - lB));
    } else sx = len.map(l => l / len[len.length - 1]);
    const uvOf = hard ? C.uvOf : (a, s) => [1 - a, (s + H) / h];
    // A paperback's spine is card printed on the outside only: white through, and white inside.
    const geo = wrappedSection(O, I, sx, H, hard ? C.Rb : 0.2 * MM, uvOf, !hard);
    if (caseMesh) { caseMesh.geometry.dispose(); caseMesh.geometry = geo; }
    else caseMesh = add(new THREE.Mesh(geo, hard ? caseMat : [paperMats[1], cardEdge]));
    // The endpapers' joints: each folds round from its free leaf at the spine to the pastedown.
    if (hard) {
      const joint = (F, k, mesh) => {
        const P = L.S(leaves[k].u), A = [F.O[0] + F.ez[0] * 0.03 * MM, F.O[1] + F.ez[1] * 0.03 * MM];
        const towards = [A[0] - P[0], A[1] - P[1]], tl = Math.hypot(...towards) || 1;
        const pts = hermite(P, [towards[0] / tl, towards[1] / tl], [A[0] + F.ex[0] * 2 * MM, A[1] + F.ex[1] * 2 * MM], F.ex, 10, []);
        const geo2 = strip(pts, 2 * Ye, pts.map((_, i) => i / (pts.length - 1)), [F.ez[0], F.ez[1]]);
        if (mesh) { mesh.geometry.dispose(); mesh.geometry = geo2; return mesh; }
        return add(new THREE.Mesh(geo2, epMat(THREE.DoubleSide)));
      };
      jointF = joint(FF, 0, jointF);
      jointB = joint(FB, nb - 1, jointB);
    }
  };

  // ----- Head and tail bands, glued across the spine at each end, and the thread at a signature's middle.
  let bands = null;
  const hbList = hard && p.headband !== false && p.headband !== 'none' ? [].concat(p.headband ?? '#ebe4d4') : null;
  const bandMat = hbList ? new THREE.MeshStandardMaterial({ map: headbandWeave(hbList).map, roughness: 0.55 }) : null;
  const buildBands = L => {
    if (!hbList) return;
    const r = 0.95 * MM, pts = [];
    for (let i = 0; i <= 32; i++) { const u = 0.02 + 0.96 * i / 32, s = L.S(u); pts.push(new THREE.Vector3(s[0] - L.n[0] * 0.45 * r, 0, s[1] - L.n[1] * 0.45 * r)); }
    const curve = new THREE.CatmullRomCurve3(pts), geo = new THREE.TubeGeometry(curve, 64, r, 12, false);
    bandMat.map.repeat.set(curve.getLength() / (2.2 * MM), 1);
    if (!bands) bands = [1, -1].map(sign => { const m = add(new THREE.Mesh(geo, bandMat)); m.position.y = sign * (Ye + 0.55 * r); return m; });
    else for (const m of bands) { m.geometry.dispose(); m.geometry = geo; }
  };
  const threadMat = new THREE.MeshStandardMaterial({ color: '#ece6d6', roughness: 0.7 });

  // ----- The fold at the bottom of the gutter, joining the two pages showing (leaves kL and kR): each
  // carries on down from its root, round, and up into the other. Inside a signature it's paper: at
  // the middle, the one sheet the two pages are halves of; elsewhere, the left or right page turning
  // under the closed sheets on the other side. Between signatures, the glue between their backs.
  const foldMats = {
    paper: new THREE.MeshStandardMaterial({ color: toned(paperOf(p), 1), roughness: 0.88, side: THREE.DoubleSide }),
    glue: new THREE.MeshStandardMaterial({ color: '#eeede7', roughness: 0.6, side: THREE.DoubleSide }),
    endpaper: new THREE.MeshStandardMaterial({ color: endpaper, roughness: 0.9, side: THREE.DoubleSide }),
  };
  // With layouts on the pages, what's printed on them carries on round the fold: it's coloured with the
  // inner edge of each (column 0 of either page's picture is at the spine).
  if (p.layouts?.length) {
    const c = Object.assign(document.createElement('canvas'), { width: 2, height: 512 });
    foldMats.printed = new THREE.MeshStandardMaterial({ map: canvasTex(c), roughness: 0.88, side: THREE.DoubleSide });
  }
  let foldOf = null; // the leaves it's between
  const paintFold = () => {
    if (!foldOf || fold?.material !== foldMats.printed) return;
    const tex = foldMats.printed.map, x = tex.image.getContext('2d');
    [pageMat(foldOf[0], true), pageMat(foldOf[1], false)].forEach((m, i) => { const img = m.map?.image; if (img) x.drawImage(img, 1, 0, 2, img.height, i, 0, 1, 512); });
    tex.needsUpdate = true;
  };
  const laid = (k, back) => leaves[k].j != null && layoutOn(p, 2 * leaves[k].j + (back ? 2 : 1));
  let fold = null;
  const buildFold = (kL, kR) => {
    const cL = curves[kL], cR = curves[kR];
    if (!cL || !cR || Math.hypot(cR[0] - cL[0], cR[1] - cL[1]) < 1e-3 * MM) { if (fold) fold.visible = false; return; }
    const PL = [cL[0], cL[1]], PR = [cR[0], cR[1]];
    const unit = (x, z) => { const q = Math.hypot(x, z) || 1; return [x / q, z / q]; };
    const tL = unit(cL[0] - cL[2], cL[1] - cL[3]), tR = unit(cR[2] - cR[0], cR[3] - cR[1]); // into the gutter; out of it
    const pts = hermite(PL, tL, PR, tR, 14, [], 0.8);
    const geo = strip(pts, 2 * Ye, pts.map((_, i) => i / (pts.length - 1)), [L0.n[0], L0.n[1]]);
    const a = leaves[kL], b = leaves[kR];
    const mat = a.ep || b.ep ? foldMats.endpaper
      : foldMats.printed && rig.skim == null && (laid(kL, true) || laid(kR, false)) ? foldMats.printed
      : p.binding !== 'perfect' || hard ? (b.j % lps === 0 ? foldMats.glue : foldMats.paper) : foldMats.glue;
    if (fold) { fold.geometry.dispose(); fold.geometry = geo; fold.material = mat; fold.visible = true; }
    else fold = add(new THREE.Mesh(geo, mat));
    foldOf = [kL, kR];
    paintFold();
  };
  let L0 = null; // the layout the fold was last built in
  let threads = [];
  const buildThread = (L, k) => { // sewing showing along the fold between block leaves k - 1 and k
    for (const m of threads) { m.geometry.dispose(); g.remove(m); }
    threads = [];
    if (k <= 0 || k >= nb || p.binding === 'perfect') return; // perfect bound: no sewing, no folds
    const j = leaves[k].j;
    if (j == null || leaves[k - 1].j == null || j % lps !== lps / 2) return;
    const u = (leaves[k - 1].u + leaves[k].u) / 2, s = L.S(u), up = 0.22 * MM;
    const at = [s[0] + L.n[0] * up, s[1] + L.n[1] * up];
    const kettle = Ye - 9 * MM, n = Math.max(2, Math.round(2 * kettle / (55 * MM)));
    const st = [-kettle];
    for (let i = 1; i < n; i++) st.push(-kettle + 2 * kettle * i / n);
    st.push(kettle);
    for (let i = 0; i + 1 < st.length; i += 2) {
      const curve = new THREE.LineCurve3(new THREE.Vector3(at[0], st[i], at[1]), new THREE.Vector3(at[0], st[i + 1], at[1]));
      threads.push(add(new THREE.Mesh(new THREE.TubeGeometry(curve, 8, 0.16 * MM, 6, false), threadMat)));
    }
  };

  // ----- Posing: `at` turns so far (0: closed; the front cover is the first), fractional mid-turn.
  // dir: which way the turn under way goes (1 over to the left, -1 back); lead: which corner leads (1 head).
  const rig = { at: -1, dir: 1, lead: -1, units, nb, f: -1 };
  const idxCache = { key: '' };
  let lastBands = -1;
  rig.set = (at, { force = false } = {}) => {
    at = Math.max(0, Math.min(units, at));
    if (!force && at === rig.at) return;
    rig.at = at;
    const i = Math.min(units - 1, Math.floor(at)), tt = at - i; // turn i is under way, tt of the way over
    const moving = tt > 1e-6;
    const ti = moving && i >= 1 ? i - 1 : -1;                    // the block leaf turning, if one is
    const nLeft = Math.max(0, Math.min(nb, (moving ? i : Math.round(at)) - 1)); // block leaves wholly over
    let thL = 0;
    for (let k = 0; k < nLeft; k++) thL += leaves[k].th;
    if (ti >= 0) thL += leaves[ti].th * ease(tt);
    const f = thL / total;
    const L = layout(f);
    L0 = L;
    const cover = i === 0 && moving ? ease(tt) : at >= 1 ? 1 : 0;
    const FF = frameOf(L.thOpen * cover, L.A, true), FB = frameOf(L.thB, L.B, false);
    place(boardF, FF, O0F, true);
    place(boardB, FB, O0B, false);

    // Each leaf in its stack. Thickness of the stacks under each leaf, from the boards.
    let below = 0;
    const leftEnd = ti >= 0 ? ti : nLeft; // leaves [0, leftEnd) lie left; ti turns; the rest lie right
    const thLeft = (() => { let a = 0; for (let k = 0; k < leftEnd; k++) a += leaves[k].th; return a; })();
    const thRight = total - thLeft - (ti >= 0 ? leaves[ti].th : 0);
    // The give at the opening: mid-turn, between the opening before the turn and the one after.
    const firstRight = ti >= 0 ? ti + 1 : leftEnd;
    const gA = gutterAt(ti >= 0 ? ti : leftEnd), gB = ti >= 0 ? gutterAt(ti + 1) : gA, gk = ti >= 0 ? ease(tt) : 0;
    const stiff = gA.stiff + (gB.stiff - gA.stiff) * gk;
    const liftOf = k => gA.lift[k] + (gB.lift[k] - gA.lift[k]) * gk, leanOf = k => gA.lean[k] + (gB.lean[k] - gA.lean[k]) * gk;
    const topSplay = 0.12 + 0.38 * stiff; // the top leaves: upright out of a tight gutter, leaning out of a stiff one
    const rootOf = k => { const P = L.S(leaves[k].u), up = liftOf(k); return [P[0] + L.n[0] * up, P[1] + L.n[1] * up]; };
    if (rig.skim == null) edgeTex.userData.split(ti >= 0 ? (tt < 0.5 ? ti : ti + 1) : leftEnd);
    for (let k = 0; k < nb; k++) {
      if (k === ti) continue;
      const l = leaves[k], left = k < leftEnd;
      let depth;
      // depth: 0 at the top of its stack, 1 against the board, where a leaf sets off along the board
      // rather than straight out of the spine.
      if (left) { lvls[k] = gap + epT + below + l.th / 2; depth = 1 - below / Math.max(1e-9, thLeft); below += l.th; }
      else { const after = suffix[k + 1]; lvls[k] = gap + epT + after + l.th / 2; depth = 1 - after / Math.max(1e-9, thRight); }
      // Near the top of its stack, a leaf follows the give at the opening, less the further down it is.
      const w = Math.exp(-(left ? leftEnd - 1 - k : k - firstRight) / (0.6 * lps));
      const sp = SPLAY + (topSplay - SPLAY) * w;
      wgts[k] = Math.min(0.98, sp + (1 - sp) * depth + leanOf(k));
      gms[k] = 1 + 0.9 * stiff * w;
    }
    // How far each of the top leaves of each stack springs up off the one beneath (see LOFT): worked
    // out from the deepest up, so each stands at least a hair clear of the one under it.
    lofts.fill(0);
    const loftSide = (top, step, count, thick) => {
      const n = Math.min(LOFT_N, count), Lmax = Math.min(3 * MM, 0.5 * MM + 0.1 * thick);
      let under = 0;
      for (let i = n - 1; i >= 0; i--) {
        const k = top + step * i;
        if (k === ti) continue;
        const want = Lmax * Math.exp(-i / 2.2) * (0.6 + 0.8 * jitter(k)) * (1 - i / (n + 1));
        lofts[k] = under = Math.max(want, under + 0.06 * MM);
      }
      return under;
    };
    const loftL = loftSide(leftEnd - 1, -1, leftEnd, thLeft);
    const loftR = loftSide(firstRight, 1, nb - firstRight, thRight);
    // No leaf sets off more upright than the leaves beneath it, or it would pass through them.
    for (let k = leftEnd - 2; k >= 0; k--) if (k !== ti && k + 1 !== ti) wgts[k] = Math.max(wgts[k], wgts[k + 1]);
    for (let k = firstRight + 1; k < nb; k++) wgts[k] = Math.max(wgts[k], wgts[k - 1]);
    // A leaf leaves the spine from its fold, square to the spine where it's rooted (the rounded back
    // curves, so that's the spine's own direction there, not its chord's), and only then bends down
    // towards its board: were it to set off along the board from a spine sloping across it, the leaves'
    // edges would crowd along the spine, too many for the stretch they come from, and paper doesn't
    // squash. So in a thick stack none turns more than TURN from square before it's clear. The few
    // leaves of a thin one are free to hinge at their folds, up along the spine and over onto their board.
    const TURN = 20 * Math.PI / 180;
    const freeTo = thick => TURN + (1 - Math.min(1, thick / (12 * MM))) * 0.33 * Math.PI;
    const turnL = freeTo(thLeft), turnR = freeTo(thRight);
    const localN = u => {
      const a = L.S(Math.max(0, u - 0.01)), b = L.S(Math.min(1, u + 0.01)), q = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      return [-(b[1] - a[1]) / q, (b[0] - a[0]) / q]; // the same side as L.n
    };
    const setOff = (n, ex, want, most) => { // n turned towards ex, as far as blending them by want would, or most
      const vx = n[0] * (1 - want) + ex[0] * want, vz = n[1] * (1 - want) + ex[1] * want;
      const by = Math.max(-most, Math.min(most, Math.atan2(n[0] * vz - n[1] * vx, n[0] * vx + n[1] * vz)));
      return [n[0] * Math.cos(by) - n[1] * Math.sin(by), n[0] * Math.sin(by) + n[1] * Math.cos(by)];
    };
    // How far each stack's block lifts at its joint: by how steeply its bottom leaf has to leave the
    // spine, and less for a thin stack, too limp to stand. A paperback's cover is glued to the block there.
    const liftAt = (k, F, thick) => {
      if (!hard || k === ti || thick <= 0) return 0;
      const T0 = setOff(localN(leaves[k].u), F.ex, wgts[k], F === FF ? turnL : turnR), up = T0[0] * F.ez[0] + T0[1] * F.ez[1];
      return 2 * MM * Math.max(0, Math.min(1, (up - 0.25) / 0.75)) * Math.min(1, thick / (6 * MM));
    };
    const liftL = liftAt(0, FF, thLeft), liftR = liftAt(nb - 1, FB, thRight);
    for (let k = 0; k < nb; k++) {
      if (k === ti) continue;
      const F = k < leftEnd ? FF : FB, T0 = setOff(localN(leaves[k].u), F.ex, wgts[k], k < leftEnd ? turnL : turnR);
      rest(rootOf(k), T0, F, lvls[k], curves[k], gms[k], lofts[k], k < leftEnd ? liftL : liftR);
      // A lifted leaf still starts from the spine, where its fold is: what lifts it (the sheets wrapped
      // under it, or its signature leaning away) shows in the head and tail between.
      if (liftOf(k) > 0) { const S0 = L.S(leaves[k].u); curves[k][0] = S0[0]; curves[k][1] = S0[1]; }
    }
    // Inside a signature the two pages showing leave the spine together: halves of the one sheet at
    // its middle, or one turning in under the closed sheets beside the other. (Between signatures,
    // they're two signatures' outer leaves, with glue between.)
    const kL = leftEnd - 1, kR = leftEnd;
    if (ti < 0 && leaves[kL]?.j != null && leaves[kR]?.j != null && leaves[kR].j % lps !== 0) {
      const a = L.S(leaves[kL].u), b = L.S(leaves[kR].u), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      for (const k of [kL, kR]) { curves[k][0] = m[0]; curves[k][1] = m[1]; }
    }
    // From the boards up, each leaf clear of the one under it.
    const board = (F, P) => { // the board itself, from the spine's end out
      for (let j = 0; j < M; j++) { boardLine[j * 2] = j ? F.O[0] + F.ex[0] * sArr[j] : P[0]; boardLine[j * 2 + 1] = j ? F.O[1] + F.ex[1] * sArr[j] : P[1]; }
      return boardLine;
    };
    if (leftEnd > 0) clear(curves[0], board(FF, L.S(0)), FF);
    if (firstRight < nb) clear(curves[nb - 1], board(FB, L.S(1)), FB);
    for (let k = 1; k < leftEnd; k++) clear(curves[k], curves[k - 1], FF);
    for (let k = nb - 2; k >= firstRight; k--) clear(curves[k], curves[k + 1], FB);
    if (leftEnd > 1) overAll(leftEnd - 1, -1, -1, FF);
    if (firstRight < nb - 1) overAll(firstRight, 1, nb, FB);

    // The block's faces.
    const pos = blockPos;
    for (let k = 0; k < nb; k++) {
      const c = curves[k];
      for (let r = 0; r < 2; r++) {
        const y = r ? Ye : -Ye;
        for (let j = 0; j < M; j++) { const v = ((r * nb + k) * M + j) * 3; pos[v] = c[j * 2]; pos[v + 1] = y; pos[v + 2] = c[j * 2 + 1]; }
        const v = (foreBase + k * 2 + r) * 3;
        pos[v] = c[(M - 1) * 2]; pos[v + 1] = y; pos[v + 2] = c[(M - 1) * 2 + 1];
      }
    }
    const key = `${leftEnd},${ti},${[...lofts].map(Boolean).join('')}`;
    if (idxCache.key !== key) {
      idxCache.key = key;
      const idx = [];
      const joined = k => k + 1 < nb && k !== ti && k + 1 !== ti && !(k < leftEnd && k + 1 >= leftEnd) && !lofts[k] && !lofts[k + 1];
      for (let k = 0; k < nb - 1; k++) {
        if (!joined(k)) continue;
        for (let r = 0; r < 2; r++) for (let j = 0; j < M - 1; j++) {
          const a = (r * nb + k) * M + j, b = a + 1, c = a + M;
          if (r) idx.push(a, b, c, b, c + 1, c); else idx.push(a, c, b, b, c, c + 1);
        }
        const a = foreBase + k * 2, c = a + 2;
        idx.push(a, c, a + 1, a + 1, c, c + 1);
      }
      blockGeo.setIndex(idx);
    }
    blockGeo.attributes.position.needsUpdate = true;
    blockGeo.computeVertexNormals();
    blockGeo.computeBoundingSphere();

    // The top leaf of each stack shows its page; the turning leaf both of its pages.
    showSheet(rightTop, (ti >= 0 ? ti + 1 : leftEnd) < nb ? (ti >= 0 ? ti + 1 : leftEnd) : -1);
    showSheet(leftTop, leftEnd > 0 ? leftEnd - 1 : -1);
    if (rightTop.k >= 0) fillSheet(rightTop, curves[rightTop.k]);
    if (leftTop.k >= 0) fillSheet(leftTop, curves[leftTop.k]);
    buildFold(ti < 0 ? leftTop.k : -1, rightTop.k);
    // A sprung leaf's edges are the block's no more: a sheet each, and one for each face of the block.
    for (const sh of looseLeaves) sh.a.visible = sh.b.visible = false;
    let nL = 0, nR = LOFT_N + 2;
    for (let k = 0; k < nb; k++) {
      if (k === ti || k === leftTop.k || k === rightTop.k) continue;
      const left = k < leftEnd, above = left ? k + 1 : k - 1; // the leaf on top of it
      if (!lofts[k] && !lofts[above] && k !== 0 && k !== nb - 1) continue;
      const sh = looseLeaves[left ? nL++ : nR++];
      sh.a.visible = sh.b.visible = true;
      fillSheet(sh, curves[k]);
    }
    showSheet(turning, ti);
    if (ti >= 0) {
      // Its two rests: on top of the right stack, and on top of the left; between them, each point's
      // direction swings over, the free edge (and the leading corner) first.
      const l = leaves[ti], P = rootOf(ti), sp = topSplay;
      const off = F => { const v = [L.n[0] * (1 - sp) + F.ex[0] * sp, L.n[1] * (1 - sp) + F.ex[1] * sp], q = Math.hypot(...v); return [v[0] / q, v[1] / q]; };
      rest(P, off(FB), FB, gap + epT + thRight + l.th / 2, restR, 1 + 0.9 * stiff, loftR + 0.1 * MM, liftR); // over the sprung leaves
      rest(P, off(FF), FF, gap + epT + thLeft + l.th / 2, restL, 1 + 0.9 * stiff, loftL + 0.1 * MM, liftL);
      if (firstRight < nb) clear(restR, curves[firstRight], FB);
      if (leftEnd > 0) clear(restL, curves[leftEnd - 1], FF);
      const pos2 = turning.geo.attributes.position.array, rows = turning.rows;
      const dR = new Float64Array(M - 1), dL = new Float64Array(M - 1), seg = new Float64Array(M - 1);
      let prev = 0;
      for (let j = 0; j < M - 1; j++) {
        const aR = Math.atan2(restR[j * 2 + 3] - restR[j * 2 + 1], restR[j * 2 + 2] - restR[j * 2]);
        const aL = Math.atan2(restL[j * 2 + 3] - restL[j * 2 + 1], restL[j * 2 + 2] - restL[j * 2]);
        let dd = aL - aR;
        dd = prev + Math.atan2(Math.sin(dd - prev), Math.cos(dd - prev)); // unwrapped along the leaf: over the top
        prev = dd;
        dR[j] = aR; dL[j] = dd; seg[j] = sArr[j + 1] - sArr[j];
      }
      const k1 = 0.6, kc = 0.35;
      const prog = (v, s01, c01) => { const q = v * (1 + k1 + kc) - k1 * (1 - s01) - kc * c01; return q <= 0 ? 0 : q >= 1 ? 1 : ease(q); };
      for (let r = 0; r < rows; r++) {
        const y = -Ye + 2 * Ye * r / (rows - 1), c01 = rig.lead > 0 ? (Ye - y) / (2 * Ye) : (y + Ye) / (2 * Ye);
        let x = P[0], z = P[1];
        let v0 = r * M * 3;
        pos2[v0] = x; pos2[v0 + 1] = y; pos2[v0 + 2] = z;
        for (let j = 0; j < M - 1; j++) {
          const s01 = (sArr[j] + sArr[j + 1]) / 2 / Wl;
          const pr = rig.dir > 0 ? prog(tt, s01, c01) : 1 - prog(1 - tt, s01, c01);
          const a = dR[j] + dL[j] * pr;
          x += Math.cos(a) * seg[j]; z += Math.sin(a) * seg[j];
          v0 = (r * M + j + 1) * 3;
          pos2[v0] = x; pos2[v0 + 1] = y; pos2[v0 + 2] = z;
        }
      }
      turning.geo.attributes.position.needsUpdate = true;
      turning.geo.computeVertexNormals();
      turning.geo.computeBoundingSphere();
    }

    if (Math.abs(f - lastBands) > 0.004 || !moving) { buildCase(L, FF, FB); buildBands(L); lastBands = f; }
    buildThread(L, moving ? -1 : leftEnd);
    if (p.stand) g.rotation.y = SPLAYED * (f - 0.5) * cover; // the two pages open face the front between them
    rig.f = f;
  };

  // Where the open book lies, for the camera: from the front board's fore-edge to the back's.
  const fl = layout(0.5);
  const standBox = L => { // standing: round the covers, at the angle they're at
    const b = new THREE.Box3(), at = (P, th) => b.expandByPoint(new THREE.Vector3(P[0] + Math.cos(th) * Bw, H + 1 * MM, P[1] + Math.sin(th) * Bw));
    at(L.A, L.thOpen); at(L.B, L.thB);
    b.expandByPoint(new THREE.Vector3(L.A[0], -H - 1 * MM, L.A[1] - t)).expandByPoint(new THREE.Vector3(L.B[0], -H, L.B[1] - t));
    return b;
  };
  const openBox = p.stand ? standBox(fl) : new THREE.Box3(new THREE.Vector3(fl.A[0] - delta - Bw - 1 * MM, -H - 1 * MM, -d / 2), new THREE.Vector3(X + 1 * MM, H + 1 * MM, -d / 2 + t + tb + 4 * MM));
  const closedBox = new THREE.Box3(new THREE.Vector3(-w / 2 - 2 * MM, -H, -d / 2), new THREE.Vector3(X, H, d / 2));
  rig.frameBox = () => {
    const k = ease(Math.min(1, Math.max(0, rig.at)));
    const open = p.stand ? standBox(layout(Math.max(0, rig.f))) : openBox;
    return new THREE.Box3(closedBox.min.clone().lerp(open.min, k), closedBox.max.clone().lerp(open.max, k));
  };
  rig.openBox = openBox;
  // Screen-side helpers for dragging a leaf: a point on the right or left fore-edge at height y.
  rig.foreEdge = (side, y) => {
    const c = curves[side > 0 ? (rightTop.k >= 0 ? rightTop.k : nb - 1) : (leftTop.k >= 0 ? leftTop.k : 0)];
    return new THREE.Vector3(c[(M - 1) * 2], y, c[(M - 1) * 2 + 1]);
  };
  // Once every layout on show is in.
  rig.ready = async () => { while (waiting.size) await Promise.all(waiting); };
  // Have the pages either side to hand, for turning to.
  rig.warm = () => {
    const at = Math.round(rig.at);
    for (const n of [at - 1, at + 1]) for (const page of Object.values(spreadOf(p, n)).slice(0, 2)) {
      const l = /^\d+$/.test(page ?? '') && layoutOn(p, +page);
      if (l) pictureOf(l.src, wantOf(p, l, Math.round(2 * Ye / MM * ppmm))).catch(() => {});
    }
  };
  rig.dispose = () => { for (const m of pageCache.values()) { m.map?.dispose(); m.dispose(); } };
  rig.set(Math.max(0, Math.min(units, p.open ?? 1)), { force: true });
  return { group: g, dims: { w: openBox.max.x - openBox.min.x, h, d }, rig };
}

// The edges of the leaves in the open book, as they show at head, tail and fore-edge. U: leaf by leaf,
// front to back. V: along the leaf from the spine, as the block's rows run (sMm: each row's distance
// out, in mm; vRow: where it sits in the texture), so the spine end can show what the closed book's
// does (blockEndTexture): each folded sheet one tone, turning round its fold to come back as the
// other half of the signature, nested inside the sheet outside it, with glue in the notches between
// signatures. Perfect bound: separate leaves, and a band of glue along the spine. The endpapers in
// their colour.
// The texture is drawn for where the book is open (tex.userData.split(K), K the first leaf on the
// right). Opened inside a signature, its sheets outside the opening lie open, one half each side,
// their folds running across the gap under the sheets still closed inside them (the bundle): so from
// the head you can count how many sheets in the opening is.
function leafEdgeTexture(leaves, lps, endpaper, { sMm, vRow, lt, stock, perfect = false }) {
  const n = leaves.length, per = Math.max(1, Math.min(8, Math.floor(4096 / n))), CW = n * per, HH = 512, half = lps / 2;
  const c = Object.assign(document.createElement('canvas'), { width: CW, height: HH });
  const x = c.getContext('2d');
  const Mx = sMm.length - 1;
  const yOf = s => { // canvas y of a point s mm out from the spine
    if (s >= sMm[Mx]) return HH * (1 - vRow[Mx]);
    let j = 0;
    while (j < Mx - 1 && sMm[j + 1] < s) j++;
    const f = Math.max(0, (s - sMm[j]) / (sMm[j + 1] - sMm[j]));
    return HH * (1 - (vRow[j] + (vRow[j + 1] - vRow[j]) * f));
  };
  const paper = v => toned(stock, v);
  const sigs = [];
  leaves.forEach((l, k) => { if (!l.ep && l.j % lps === 0) sigs.push(k); });
  // Each signature's look, settled once, so it stays put however the book is opened.
  const rnd = seeded(41);
  const looks = sigs.map(() => ({
    flat: 0.45 + 0.3 * rnd(), sq: 2.6 + 1.4 * rnd(), base: 0.9 + (rnd() - 0.5) * 0.03, reach: 0.15 + 0.25 * rnd(),
    tone: Array.from({ length: lps }, (_, i) => (rnd() - 0.55) * 0.07 - (i === 0 ? 0.05 : 0)),
    wob: Array.from({ length: lps }, () => 1 + (rnd() - 0.5) * 0.1),
  }));

  // A sewn signature at leaf k0, with the opening at leaf K. Sheet k (0 the outermost) is leaves k0 + k
  // and k0 + lps - 1 - k; its fold sits k leaves in from the spine and rounds over as wide as the sheets
  // it holds. lines(k): its outline as polylines, each from the top of the texture round to the top
  // again or to the gap; depth(px): how far out the outer sheet's fold is there, for the glue under it.
  const signature = (k0, L, K) => {
    const i = K - k0, a = i > 0 && i < lps ? Math.min(i, lps - i) : 0, gap = K * per, mid = (k0 + half) * per;
    const sb = k => k * lt * 0.9 + 0.03, R = k => L.flat * (half - k) * lt * L.wob[k];
    const s = (k, X) => sb(k) + R(k) * (1 - (1 - Math.min(1, Math.abs(X)) ** L.sq) ** (1 / L.sq));
    const xl = k => (k0 + k) * per, xr = k => (k0 + lps - k) * per, hw = k => (half - k) * per;
    const qL = k => Math.min(hw(k), gap - xl(k)), qR = k => Math.min(hw(k), xr(k) - gap);
    const lines = k => {
      if (k >= a) { // closed: a U round the sheets inside it
        const pts = [[xl(k), 0]];
        for (let q = 0; q <= 32; q++) { const X = -1 + 2 * q / 32; pts.push([mid + X * hw(k), yOf(s(k, X))]); }
        pts.push([xr(k), 0]);
        return [pts];
      }
      // Opened: down its front half, round, and flat along the spine to the gap; from the gap, flat
      // under the bundle and round up its back half.
      const l = [[xl(k), 0]], r = [[gap, yOf(sb(k))]];
      for (let q = 0; q <= 16; q++) { const X = -1 + q / 16; l.push([xl(k) + (X + 1) * qL(k), yOf(s(k, X))]); }
      l.push([gap, yOf(sb(k))]);
      for (let q = 0; q <= 16; q++) { const X = q / 16; r.push([xr(k) - (1 - X) * qR(k), yOf(s(k, X))]); }
      r.push([xr(k), 0]);
      return [l, r];
    };
    const depth = px => {
      if (!a) return s(0, (px - mid) / hw(0));
      if (px < xl(0) + qL(0)) return s(0, -1 + (px - xl(0)) / qL(0));
      if (px > xr(0) - qR(0)) return s(0, (px - (xr(0) - qR(0))) / qR(0));
      return sb(0);
    };
    return { lines, depth, mid, hw: hw(0), reach: sb(0) + 0.6 * R(0) + L.reach };
  };

  const draw = K => {
    x.clearRect(0, 0, CW, HH);
    if (perfect) {
      sigs.forEach((k0, g) => {
        const L = looks[g];
        for (let q = 0; q < lps; q++) { x.fillStyle = paper(L.base + L.tone[q] * 0.7); x.fillRect((k0 + q) * per, 0, per, HH); }
        if (per > 1) { x.fillStyle = 'rgba(60, 50, 38, 0.12)'; x.fillRect(k0 * per, 0, 1, HH); }
      });
      // The glue, worked into the milled edge: a band along the spine with a ragged inner edge.
      if (sigs.length) {
        const r2 = seeded(97), xa = sigs[0] * per, xb = (sigs[sigs.length - 1] + lps) * per, G = 0.7;
        x.beginPath(); x.moveTo(xa, HH);
        for (let px = xa; px <= xb; px += 2) x.lineTo(px, yOf(G * (0.85 + 0.3 * r2())));
        x.lineTo(xb, HH); x.closePath();
        x.fillStyle = 'rgba(241, 240, 235, 0.9)'; x.fill();
        x.strokeStyle = 'rgba(90, 84, 74, 0.22)'; x.lineWidth = 1; x.stroke();
      }
    } else {
      const sh = sigs.map((k0, g) => signature(k0, looks[g], K));
      sh.forEach((S, g) => {
        for (let k = 0; k < half; k++) { // outermost first, each inside the last
          const lines = S.lines(k);
          x.fillStyle = paper(0.9 + looks[g].tone[k]);
          for (const pts of lines) {
            x.beginPath(); pts.forEach(([px, py], q) => q ? x.lineTo(px, py) : x.moveTo(px, py));
            x.lineTo(pts[pts.length - 1][0], 0); x.closePath(); x.fill();
          }
          x.strokeStyle = k === 0 ? 'rgba(60, 50, 38, 0.25)' : 'rgba(60, 50, 38, 0.13)'; x.lineWidth = 1;
          for (const pts of lines) { x.beginPath(); pts.forEach(([px, py], q) => q ? x.lineTo(px, py) : x.moveTo(px, py)); x.stroke(); }
        }
      });
      // Glue: a skin along the spine, filling the notches between the signatures' folds a good way up.
      if (sh.length) {
        const xa = sh[0].mid - sh[0].hw, xb = sh[sh.length - 1].mid + sh[sh.length - 1].hw;
        const top = px => {
          let g = 0;
          while (g < sh.length - 1 && px > sh[g].mid + sh[g].hw) g++;
          const S = sh[g], X = (px - S.mid) / S.hw;
          // The glue's reach at the nearer notch, curving down (a meniscus) towards the fold's middle.
          const r = X < 0 ? (g > 0 ? sh[g - 1].reach : 0.06) : (g < sh.length - 1 ? S.reach : 0.06);
          return Math.min(S.depth(px), Math.max(0.03, r * Math.abs(X) ** 0.5));
        };
        x.beginPath(); x.moveTo(xa, HH);
        for (let px = xa; px <= xb; px += 1) x.lineTo(px, yOf(top(px)));
        x.lineTo(xb, HH); x.closePath();
        x.fillStyle = 'rgb(238, 237, 231)'; x.fill();
        x.strokeStyle = 'rgba(90, 84, 74, 0.16)'; x.lineWidth = 1; x.stroke();
      }
    }
    leaves.forEach((l, k) => { if (l.ep) { x.fillStyle = endpaper; x.fillRect(k * per, 0, per, HH); } });
  };
  draw(-1);
  const tex = canvasTex(c);
  let shown = -1;
  tex.userData.split = K => { if (perfect || K === shown) return; shown = K; draw(K); tex.needsUpdate = true; };
  return tex;
}

// ---------- Page layouts ----------
// p.layouts: the book's real pages, a list of { page, src }, or with spread: true, { page, src } for a
// picture of the left-hand page `page` and the one facing it. Pages with none get placeholder text, unless
// "filler" is false.
// Where a layout's picture comes from: an image at src, unless something else provides it (the suite does,
// from a PDF). Given how big it's wanted: w × h mm, px pixels high.
let pageSource = null;
export function providePages(fn) { pageSource = fn; }
const pictures = new Map(); // the last few images, so turning back to a page is quick
function pictureOf(src, want) {
  const own = pageSource?.(src, want);
  if (own) return own;
  if (!pictures.has(src)) {
    const img = loadImage(src);
    pictures.set(src, img);
    img.catch(() => pictures.delete(src));
    if (pictures.size > 16) pictures.delete(pictures.keys().next().value);
  }
  return pictures.get(src);
}
// The layout on a page: { src, spread, half }, half: 0 the left of a spread, 1 the right.
function layoutOn(p, page) {
  let on = null;
  for (const l of p.layouts ?? []) {
    if (l.page === page) on = { ...l, half: 0 };
    else if (l.spread && l.page === page - 1) on = { ...l, half: 1 };
  }
  return on;
}
const wantOf = (p, l, px) => ({ w: p.size[0] * (l.spread ? 2 : 1), h: p.size[1], px });
// Draw a layout over a page cw × ch px of canvas x, cropped to its shape; how: as ink on the paper, or as it is.
function drawLayout(x, img, l, cw, ch, how) {
  const k = Math.min(img.width / (cw * (l.spread ? 2 : 1)), img.height / ch), sw = cw * k, sh = ch * k;
  x.globalCompositeOperation = how;
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, l.spread ? img.width / 2 - (l.half ? 0 : sw) : (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 0, 0, cw, ch);
  x.globalCompositeOperation = 'source-over';
}
// A page's layout on its own, trimmed, px pixels high: a canvas, or null if it has none.
export async function pagePicture(p, page, px) {
  const l = layoutOn(p, page);
  if (!l) return null;
  const c = Object.assign(document.createElement('canvas'), { width: Math.round(px * p.size[0] / p.size[1]), height: px });
  drawLayout(c.getContext('2d'), await pictureOf(l.src, wantOf(p, l, px)), l, c.width, c.height, 'source-over');
  return c;
}

// A page: its layout, printed on the paper. It's drawn on plain paper at once, and the layout as soon as
// it's in: wait(promise) hears of that, with true if it changed anything. Or, with none, stand-ins: paper, and (with placeholder lettering) a text block of type and a folio, the half-title and
// title on their pages. W, Hh in mm. A verso is drawn mirrored, as the leaf's back shows it.
const WORDS = 'the of and to in a is that for it as was with be by on not he this are or his from at which but have an they you were her she there would their we him been has when who will more no if out so said what up its about than into them can only other new some could time these two may then do first any my now such like our over man me even most made after also did many before must through back years where much your way well down should because each just those people how too little state good very make world still own see men work long get here between both life being under never day same another know while last might us great old year off come since against go came right used take three'.split(' ');
function pageTexture(p, page, Wmm, Hmm, verso, ppmm, wait) {
  const cw = Math.round(Wmm * ppmm), ch = Math.round(Hmm * ppmm);
  const c = Object.assign(document.createElement('canvas'), { width: cw, height: ch });
  const x = c.getContext('2d');
  x.fillStyle = toned(paperOf(p), 1);
  x.fillRect(0, 0, cw, ch);
  if (verso) { x.translate(cw, 0); x.scale(-1, 1); } // the leaf's back: seen through from its front
  const layout = layoutOn(p, page);
  if (layout) {
    const tex = canvasTex(c);
    wait(pictureOf(layout.src, wantOf(p, layout, ch)).then(img => {
      drawLayout(x, img, layout, cw, ch, 'multiply');
      tex.needsUpdate = true;
      return true;
    }).catch(err => { console.warn(`Page ${page}’s layout couldn’t be drawn:`, err); return false; }));
    return tex;
  }
  if (p.lettering !== false && p.filler !== false) {
    const k = ppmm, rnd = seeded(1000 + page * 7919);
    // The page as a reader holds it: the spine is on the left of a recto, the right of a verso.
    const inner = Wmm * 0.12, outer = Wmm * 0.17, top = Hmm * 0.09, foot = Hmm * 0.14;
    const x0 = (verso ? outer : inner) * k, x1 = (Wmm - (verso ? inner : outer)) * k;
    const lead = Math.max(3.6, Math.min(5.2, Hmm / 52)), size = lead * 0.74;
    const ink = '#2b2925';
    x.fillStyle = ink;
    x.textBaseline = 'alphabetic';
    if (page === 1 || page === 3) {
      x.textAlign = 'center';
      x.font = `420 ${(page === 1 ? size * 1.15 : size * 2.4) * k}px Newsreader, serif`;
      x.fillText(p.title || '', (x0 + x1) / 2, Hmm * (page === 1 ? 0.3 : 0.28) * k);
      if (page === 3) { x.font = `500 ${size * 0.8 * k}px "Inter Tight", sans-serif`; x.fillText((p.publisher || '').toUpperCase(), (x0 + x1) / 2, Hmm * 0.86 * k); }
    } else if (page > 4) {
      x.font = `400 ${size * k}px Newsreader, serif`;
      const space = x.measureText(' ').width, opening = page % 23 === 7;
      let y = (top + (opening ? Hmm * 0.22 : 0)) * k + size * k, indent = false;
      if (opening) { x.font = `420 ${size * 1.6 * k}px Newsreader, serif`; x.fillText(`${Math.ceil(page / 23)}`, x0, (top + Hmm * 0.08) * k); x.font = `400 ${size * k}px Newsreader, serif`; }
      while (y < (Hmm - foot) * k) {
        let cx = x0 + (indent ? size * 1.2 * k : 0), last = rnd() < 0.12;
        const line = [];
        let wl = cx;
        while (true) {
          const word = WORDS[Math.floor(rnd() * WORDS.length)], ww = x.measureText(word).width;
          if (wl + ww > x1) break;
          line.push([word, ww]);
          wl += ww + space;
          if (last && wl > x0 + (x1 - x0) * (0.3 + 0.5 * rnd())) break;
        }
        const gapW = !last && line.length > 1 ? (x1 - cx - line.reduce((a, q) => a + q[1], 0)) / (line.length - 1) : space;
        for (const [word, ww] of line) { x.fillText(word, cx, y); cx += ww + gapW; }
        y += lead * k;
        indent = last;
      }
    }
    if (page > 4) {
      x.font = `400 ${size * 0.85 * k}px Newsreader, serif`;
      x.textAlign = verso ? 'left' : 'right';
      x.fillText(String(page), verso ? x0 : x1, (Hmm - foot * 0.55) * k);
    }
  }
  return canvasTex(c);
}

// ---------- Textures ----------
function canvasTex(c, srgb = true) {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = maxAniso;
  return t;
}

const loadImage = src => new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = rej; i.src = src; });

// The largest a book's print is drawn, in px: what a GPU can bear, more for a close-up or a still to save.
const mostPx = p => p._most ?? (SMALL ? 3072 : p.focus ? 6144 : 4096);

async function coverTexture(p, side, w, h, d) {
  // At least 1400 px across the front; more if the frame shows it larger (a close-up, a still to save).
  const scale = Math.min(mostPx(p) / h, Math.max(1400 / w, (p._ppmm || 0) * 1.1 / MM));
  const cw = Math.round((side === 'spine' ? d * 1.15 : w) * scale);
  const ch = Math.round(h * scale);
  const c = Object.assign(document.createElement('canvas'), { width: cw, height: ch });
  const x = c.getContext('2d');
  x.fillStyle = p.cover;
  x.fillRect(0, 0, cw, ch);

  // Art for this panel, or for the whole cover (wrapSrc); with neither, lettering. Lettering is drawn over
  // whole-cover art, as on a case.
  const load = src => src ? loadImage(src).catch(() => null) : null;
  const [img, wrapImg] = await Promise.all([load(side === 'front' ? p.coverSrc : side === 'spine' ? p.spineSrc : p.backSrc), load(p.wrapSrc)]);
  const panels = { [side]: { x: 0, y: 0, w: cw, h: ch } };
  if (wrapImg) {
    panels.wrap = spreadRect(wrapImg, side, w, h, d, cw, ch);
    x.drawImage(wrapImg, panels.wrap.x, panels.wrap.y, panels.wrap.w, panels.wrap.h);
  }
  const lettered = !img && p.lettering !== false;
  if (img) x.drawImage(img, 0, 0, cw, ch);
  else grain(x, cw, ch);
  if (lettered) letter(x, p, side, cw, ch, inkFor(p, side));
  const fin = await finishLayers(p, c, scale, panels, lettered ? [side] : []);
  return { map: canvasTex(c), fin };
}

// Where art for a paperback's whole cover (back, spine and front in one, left to right) falls on one
// panel's canvas, cw × ch px. Art in the spread's proportions give or take bleed (up to 25 mm all round)
// has the bleed trimmed off; any other art is scaled to fill the spread. exact: draw it to this rectangle
// as it is, not to fill it (the spine's canvas is stretched across, and squeezed back onto the spine).
function spreadRect(img, side, w, h, d, cw, ch) {
  const [W, H, D] = [w, h, d].map(v => v / MM), S = 2 * W + D, r = img.width / img.height;
  const b = (S - r * H) / (2 * (r - 1)); // the bleed that would give the art its proportions
  let ox, oy, iw, ih;
  if (b > -0.5 && b <= 25) { const e = Math.max(0, b); [ox, oy, iw, ih] = [-e, -e, S + 2 * e, H + 2 * e]; }
  else {
    const k = Math.max(S / img.width, H / img.height);
    [iw, ih] = [img.width * k, img.height * k];
    [ox, oy] = [(S - iw) / 2, (H - ih) / 2];
  }
  const x0 = side === 'back' ? 0 : side === 'spine' ? W : W + D, kx = cw / (side === 'spine' ? D : W), ky = ch / H;
  return { x: (ox - x0) * kx, y: oy * ky, w: iw * kx, h: ih * ky, exact: true };
}

// The printed sheet a case (or a jacket) is made from, laid flat: back cover, spine and front cover,
// with bleed all round for the board edges and turn-ins. Art for the whole sheet (wrapSrc) is scaled
// to fill it, or put where fit says. Art for a single panel (coverSrc, spineSrc, backSrc) is mirrored
// out into the bleed, so the turn-ins carry on the print; any panel without art is lettered in the
// project's colours.
async function caseSheet(p, sheet, sxSpine, sxF, H, fit = null) {
  const spanX = sheet.x1 - sheet.x0, spanY = sheet.y1 - sheet.y0;
  // px per scene unit: at least what the frame shows (more for a close-up), within a size the GPU can bear
  const k = Math.min(Math.max(5.5, (p._ppmm || 0) * 1.1) / MM, mostPx(p) / spanX, mostPx(p) / spanY);
  const c = Object.assign(document.createElement('canvas'), { width: Math.round(spanX * k), height: Math.round(spanY * k) });
  const x = c.getContext('2d');
  const load = src => src ? loadImage(src).catch(() => null) : Promise.resolve(null);
  const [wrapImg, frontImg, spineImg, backImg] = await Promise.all([p.wrapSrc, p.coverSrc, p.spineSrc, p.backSrc].map(load));
  x.fillStyle = p.cover;
  x.fillRect(0, 0, c.width, c.height);
  // fit(img): where whole-cover art goes on the sheet, if not filling it (a jacket's, which may have flaps).
  const R = wrapImg && fit?.(wrapImg);
  const wrap = R ? { x: (R.x0 - sheet.x0) * k, y: (sheet.y1 - R.y1) * k, w: (R.x1 - R.x0) * k, h: (R.y1 - R.y0) * k, exact: true }
    : { x: 0, y: 0, w: c.width, h: c.height };
  if (R) x.drawImage(wrapImg, wrap.x, wrap.y, wrap.w, wrap.h);
  else if (wrapImg) drawCover(x, wrapImg, 0, 0, c.width, c.height);
  grain(x, c.width, c.height);
  const top = (sheet.y1 - H) * k, ph = 2 * H * k, pw = (sxF - sxSpine) * k;
  const panels = {
    wrap,
    back: { x: (-sxF - sheet.x0) * k, y: top, w: pw, h: ph },
    spine: { x: (-sxSpine - sheet.x0) * k, y: top, w: 2 * sxSpine * k, h: ph },
    front: { x: (sxSpine - sheet.x0) * k, y: top, w: pw, h: ph },
  };
  const lettered = [];
  for (const [side, img, bleeds] of [['back', backImg, 'ltb'], ['spine', spineImg, 'tb'], ['front', frontImg, 'rtb']]) {
    const r = panels[side];
    if (img) drawMirrored(x, img, r, bleeds);
    else if (p.lettering !== false) {
      lettered.push(side);
      x.save(); x.translate(r.x, r.y); letter(x, p, side, r.w, r.h, inkFor(p, side)); x.restore();
    }
  }
  const fin = await finishLayers(p, c, k, panels, lettered);
  return { map: canvasTex(c), fin };
}

// Faint print grain, so flat colour doesn't look digital.
function grain(x, w, h) {
  x.save();
  x.globalAlpha = 0.06;
  x.globalCompositeOperation = 'overlay';
  x.fillStyle = x.createPattern(shared.noiseCanvas, 'repeat');
  x.fillRect(0, 0, w, h);
  x.restore();
}

// Placeholder lettering for a panel cw × ch px, drawn from its top left. ink(part) is the colour for
// each part, "title" or "publisher", or null to leave it out.
function letter(x, p, side, cw, ch, ink = () => p.ink) {
  const put = (part, draw) => { const c = ink(part); if (c) { x.fillStyle = c; draw(); } };
  x.save();
  x.textBaseline = 'alphabetic';
  if (side === 'front') {
    const m = cw * 0.11, size = cw * 0.092;
    x.font = `420 ${size}px Newsreader, Georgia, serif`;
    put('title', () => wrap(x, p.title, cw - 2 * m).forEach((line, i) => x.fillText(line, m, m + size * 0.85 + i * size * 1.04)));
    x.font = `500 ${cw * 0.026}px "Inter Tight", Arial, sans-serif`;
    x.letterSpacing = `${cw * 0.002}px`;
    put('publisher', () => x.fillText(p.publisher.toUpperCase(), m, ch - m));
  } else if (side === 'spine') {
    x.translate(cw / 2, 0);
    x.rotate(Math.PI / 2); // reads top to bottom, letter tops toward the front cover
    let size = Math.min(cw * 0.36, ch * 0.05);
    x.font = `420 ${size}px Newsreader, Georgia, serif`;
    while (x.measureText(p.title).width > ch * 0.68 && size > 6) { size *= 0.94; x.font = `420 ${size}px Newsreader, Georgia, serif`; }
    x.textBaseline = 'middle';
    put('title', () => x.fillText(p.title, ch * 0.06, 0));
    x.font = `500 ${Math.min(cw * 0.2, size * 0.5)}px "Inter Tight", Arial, sans-serif`;
    const imp = p.publisher.toUpperCase();
    put('publisher', () => x.fillText(imp, ch * 0.94 - x.measureText(imp).width, 0));
  }
  x.restore();
}

// ---------- Special finishes: foil, emboss, deboss and spot varnish ----------
//
// Each is given as { type, on | src, panel, ... } in the book's "effects". Its shape is either the
// placeholder lettering (on: "title", "publisher" or "lettering", all of it) or a mask image the size
// of the art (src: black where the finish goes, on white or transparent), for one panel ("front",
// "spine" or "back") or for the whole cover ("wrap", the default when the book has art for it, wrapSrc).
// panel also limits lettering to one panel. Options: foil colour ("gold", "silver", "copper",
// "bronze", "rose" or a hex colour) and matt (true for a matt foil); emboss and deboss depth (mm,
// default 0.4) and blind (true: the lettering isn't printed, only pressed); varnish raised (true for
// a thick, raised spot UV).
const FOILS = { gold: '#e8c477', silver: '#e9e9e6', copper: '#eba98a', bronze: '#c99b5e', rose: '#f0b9a6' };
const onPart = (on, part) => on === 'lettering' || on === part || ([].concat(on)).includes(part);

// The ink for each part of a panel's lettering: none where foil covers it or it's pressed blind.
const inkFor = (p, side) => part => [].concat(p.effects ?? []).some(e => e.on && (!e.panel || e.panel === side)
  && onPart(e.on, part) && (e.type === 'foil' || e.blind)) ? null : p.ink;

// Lay each finish onto the art (foil) and into a finish map laid out like it, at most 3072 px (more for a
// still to save): R is
// height (0.5 flat), G spot varnish, B foil (1 shiny, 0.78 matt). k: the art's px per scene unit;
// panels: where each panel sits on the art; lettered: the panels with placeholder lettering.
async function finishLayers(p, art, k, panels, lettered) {
  const list = [].concat(p.effects ?? []);
  if (!list.length) return null;
  const fs = Math.min(1, (p._most ?? (SMALL ? 2048 : 3072)) / Math.max(art.width, art.height));
  const fin = Object.assign(document.createElement('canvas'), { width: Math.round(art.width * fs), height: Math.round(art.height * fs) });
  const fc = fin.getContext('2d');
  fc.fillStyle = 'rgb(128,0,0)';
  fc.fillRect(0, 0, fin.width, fin.height);
  const px = k * MM * fs;                                   // finish-map px per mm
  const lv = mm => Math.round(255 * mm / FIN_RANGE);         // mm of height, in the map's levels
  for (const e of list) {
    const shape = await finishShape(e, p, panels, lettered);
    if (!shape) continue;
    if (e.type === 'foil') {
      shape(art.getContext('2d'), 1, FOILS[e.colour ?? 'gold'] ?? e.colour);
      addLayer(fc, shape, fs, `rgb(0,0,${e.matt ? 200 : 255})`, 'lighter', 0);
      addLayer(fc, shape, fs, `rgb(${lv(0.04)},0,0)`, 'difference', 0.06 * px); // the die presses it in a little
    } else if (e.type === 'emboss' || e.type === 'deboss') {
      const depth = Math.min(0.7, e.depth ?? 0.4);               // the die's bevel is about as wide as it's deep
      addLayer(fc, shape, fs, `rgb(${lv(depth)},0,0)`, e.type === 'emboss' ? 'lighter' : 'difference', depth * px);
    } else if (e.type === 'varnish') {
      addLayer(fc, shape, fs, 'rgb(0,255,0)', 'lighter', 0);
      addLayer(fc, shape, fs, `rgb(${lv(e.raised ? 0.06 : 0.015)},0,0)`, 'lighter', 0.03 * px);
    }
  }
  const ft = canvasTex(fin, false);
  ft.userData.pxPerMM = px; // for the path tracer's emboss (see ptMaterial)
  return ft;
}

// A finish's shape, as a function drawing it in one colour at a given scale of the art's px.
async function finishShape(e, p, panels, lettered) {
  if (e.on) {
    const sides = lettered.filter(side => !e.panel || e.panel === side);
    return sides.length ? (ctx, s, fill) => {
      ctx.save();
      ctx.scale(s, s);
      for (const side of sides) {
        const r = panels[side];
        ctx.save(); ctx.translate(r.x, r.y); letter(ctx, p, side, r.w, r.h, part => onPart(e.on, part) ? fill : null); ctx.restore();
      }
      ctx.restore();
    } : null;
  }
  const panel = e.panel ?? (p.wrapSrc ? 'wrap' : 'front'), r = panels[panel];
  const img = e.src && r ? await loadImage(e.src).catch(() => null) : null;
  if (!img) return null;
  const mask = maskFrom(img), tints = {};
  return (ctx, s, fill) => {
    const t = tints[fill] ??= tinted(mask, fill);
    ctx.save();
    ctx.scale(s, s);
    if (panel === 'wrap' && !r.exact) drawCover(ctx, t, r.x, r.y, r.w, r.h);
    else ctx.drawImage(t, r.x, r.y, r.w, r.h);
    ctx.restore();
  };
}

// A mask from a finish's art: white, opaque where the art is dark and opaque.
function maskFrom(img) {
  const s = Math.min(1, 4096 / Math.max(img.width, img.height));
  const c = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * s), height: Math.round(img.height * s) });
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0, c.width, c.height);
  const d = x.getImageData(0, 0, c.width, c.height), a = d.data;
  for (let i = 0; i < a.length; i += 4) {
    a[i + 3] = Math.round(a[i + 3] * (1 - (0.2126 * a[i] + 0.7152 * a[i + 1] + 0.0722 * a[i + 2]) / 255));
    a[i] = a[i + 1] = a[i + 2] = 255;
  }
  x.putImageData(d, 0, 0);
  return c;
}
function tinted(mask, fill) {
  const c = Object.assign(document.createElement('canvas'), { width: mask.width, height: mask.height });
  const x = c.getContext('2d');
  x.drawImage(mask, 0, 0);
  x.globalCompositeOperation = 'source-in';
  x.fillStyle = fill;
  x.fillRect(0, 0, c.width, c.height);
  return c;
}

// Composite a shape into the finish map in one colour, softened over `blur` px by drawing it small and
// scaling it up (which works everywhere, unlike ctx.filter): an emboss die's bevel, a foil's edge.
function addLayer(fc, shape, s, fill, op, blur) {
  fc.save();
  fc.globalCompositeOperation = op;
  if (blur < 1.5) shape(fc, s, fill);
  else {
    const t = Object.assign(document.createElement('canvas'), { width: Math.ceil(fc.canvas.width / blur), height: Math.ceil(fc.canvas.height / blur) });
    shape(t.getContext('2d'), s / blur, fill);
    fc.imageSmoothingQuality = 'high';
    fc.drawImage(t, 0, 0, t.width * blur, t.height * blur);
  }
  fc.restore();
}

// Scale an image to fill a rectangle, cropping what overflows.
function drawCover(x, img, X, Y, W, H) {
  const s = Math.max(W / img.width, H / img.height), w = img.width * s, h = img.height * s;
  x.drawImage(img, X + (W - w) / 2, Y + (H - h) / 2, w, h);
}

// Draw an image into r, and mirror it out across the named edges (l, r, t, b) to fill the bleed.
function drawMirrored(x, img, r, sides) {
  for (const fy of [-1, 1, 0]) for (const fx of [-1, 1, 0]) {
    if ((fx === -1 && !sides.includes('l')) || (fx === 1 && !sides.includes('r'))) continue;
    if ((fy === -1 && !sides.includes('t')) || (fy === 1 && !sides.includes('b'))) continue;
    x.save();
    x.translate(r.x + (fx === 1 ? 2 * r.w : 0), r.y + (fy === 1 ? 2 * r.h : 0));
    x.scale(fx ? -1 : 1, fy ? -1 : 1);
    x.drawImage(img, 0, 0, r.w, r.h);
    x.restore();
  }
}

// How thick the wall of glue is (mm) between the fold of each signature and the spine lining, s from
// -1 (back) to 1 (front). The glue was brushed on, so it's thicker in places.
const glueWall = s => 0.36 + 0.11 * Math.sin(5.3 * s + 1.1) + 0.05 * Math.sin(13.7 * s + 0.4);

// A text block's head (or tail), lengths in mm: nLeaves page edges in signatures of lps leaves,
// each signature's folded sheets nesting round one another at the spine, the endpapers outermost.
// U runs along the leaves from the spine (its first half is the Ad mm nearest the spine, where the
// detail is); V across the stack, back (0) to front (1). spread(a): how far rounding and backing
// have fanned the leaves apart a mm from the spine, which opens gaps between the signatures.
function blockEndTexture({ tb, nLeaves, lps, epT, Ad, Lmax, spread, endpaper, stock }) {
  const CW = 1024, CH = 1024, rnd = seeded(97);
  const c = Object.assign(document.createElement('canvas'), { width: CW, height: CH });
  const x = c.getContext('2d');
  const pu = (CW / 2) / Ad, pv = CH / (2 * tb);
  const px = a => a <= Ad ? a * pu : CW / 2 + Math.min(1, (a - Ad) / (Lmax - Ad)) * CW / 2;
  const row = z => (tb - z) * pv;
  x.fillStyle = '#857b6a'; // shadow in the gaps between signatures
  x.fillRect(0, 0, CW, CH);
  const inner = 2 * tb - 4 * epT, nSig = Math.max(1, Math.round(nLeaves / lps)), lt = inner / (nSig * lps);
  // The glue: brushed across the spine to hold the signatures to the lining and to one another. It
  // stands as a wall between the folds and the lining (glueWall), runs a way into the notches between
  // the folds, and dries a milky white.
  const glueIn = Math.min(4 * lt, 0.5), reach = 0.6 + glueIn * 1.6, glue = x.createLinearGradient(px(0), 0, px(reach), 0);
  glue.addColorStop(0, '#efeee9');
  glue.addColorStop(0.45 / reach, '#e4e2dc');
  glue.addColorStop(1, 'rgba(133, 123, 106, 0)');
  x.fillStyle = glue;
  x.fillRect(0, 0, px(reach), CH);
  for (let yy = 0; yy < CH;) { // brush marks along the wall, soft and irregular
    const hh = 3 + Math.floor(10 * rnd());
    x.fillStyle = `rgba(${rnd() < 0.5 ? '120, 116, 108' : '250, 249, 245'}, ${0.04 + 0.07 * rnd()})`;
    x.fillRect(0, yy, px(0.15 + 0.4 * rnd()), hh);
    yy += hh;
  }
  const bands = [];
  for (let k = 0; k < nSig; k++) { const z1 = tb - 2 * epT - k * lps * lt; bands.push({ z0: z1 - lps * lt, z1, n: lps }); }
  if (epT > 0) bands.push({ z0: tb - 2 * epT, z1: tb, n: 2, col: endpaper }, { z0: -tb, z1: -tb + 2 * epT, n: 2, col: endpaper });
  const as = [...Array.from({ length: 30 }, (_, i) => Lmax - (Lmax - Ad) * i / 30), ...Array.from({ length: 41 }, (_, i) => Ad * (1 - i / 40))];
  const nar = a => 1 / Math.max(1, spread(a));
  // Each fold as it came out of the press: squashed flat against the spine rather than round (flat:
  // how far it reaches, as a share of the signature's half-thickness; sq: how square its corners),
  // leaning one way or the other, and a little uneven.
  for (const b of bands) Object.assign(b, { flat: 0.45 + 0.3 * rnd(), sq: 2.6 + 1.4 * rnd(), lean: (rnd() - 0.5) * 0.5, ph: 6.3 * rnd() });
  // Nor do they run dead straight: the line between one signature and the next undulates gently along
  // its length (mm, a from the spine), held still near the spine where the glue grips them, and each
  // signature lies between its two lines, so neighbours stay pressed together. The outermost lines lie
  // flat against the covers (or endpapers).
  const flatLine = () => 0, waveLine = () => {
    const w = [0, 1].map(() => ({ amp: 0.03 + 0.07 * rnd(), k: 2 * Math.PI / (18 + 45 * rnd()), p: 6.3 * rnd() }));
    return a => Math.min(1, a / Ad) * w.reduce((s, q) => s + q.amp * Math.sin(q.k * a + q.p), 0);
  };
  const lines = Array.from({ length: nSig + 1 }, (_, k) => k === 0 || k === nSig ? flatLine : waveLine());
  bands.forEach((b, k) => Object.assign(b, k < nSig ? { wTop: lines[k], wBot: lines[k + 1] } : { wTop: flatLine, wBot: flatLine }));
  // How far the line `f` of the way from the signature's middle (-1 bottom, 1 top) stands off straight.
  for (const b of bands) b.wav = (a, f) => ((1 + f) * b.wTop(a) + (1 - f) * b.wBot(a)) / 2;
  // The glue between the signatures: worked in from the spine, it fills the notches between the folds
  // and stops some way past them, unevenly, in a meniscus.
  for (let k = 0; k <= bands.length; k++) {
    const above = bands[k - 1], below = bands[k];
    const zb = above ? above.z0 : below.z1, span = Math.max(above ? above.z1 - above.z0 : 0, below ? below.z1 - below.z0 : 0) / 2;
    const reachG = Math.max(above ? above.flat * (above.z1 - above.z0) / 2 : 0, below ? below.flat * (below.z1 - below.z0) / 2 : 0)
      + glueWall(zb / tb) + 0.25 + 0.9 * rnd();
    const y0 = row(zb + span), y1 = row(zb - span), m = Math.min(px(reachG) * 0.5, 0.35 * pu);
    x.fillStyle = `rgb(${236 + Math.round(4 * rnd())}, ${235 + Math.round(4 * rnd())}, ${229 + Math.round(4 * rnd())})`;
    x.beginPath();
    x.moveTo(0, y0); x.lineTo(px(reachG) - m, y0);
    x.quadraticCurveTo(px(reachG) + m, (y0 + y1) / 2, px(reachG) - m, y1); // the meniscus, reaching furthest mid-gap
    x.lineTo(0, y1); x.closePath(); x.fill();
    x.strokeStyle = 'rgba(110, 102, 88, 0.25)';
    x.beginPath(); x.moveTo(px(reachG) - m, y0); x.quadraticCurveTo(px(reachG) + m, (y0 + y1) / 2, px(reachG) - m, y1); x.stroke();
  }
  for (const b of bands) {
    const zc = (b.z0 + b.z1) / 2, half = (b.z1 - b.z0) / 2, lb = (b.z1 - b.z0) / b.n, rf = b.flat * half + glueWall(zc / tb);
    const A = as.filter(a => a > rf).concat([rf]);
    const outline = o => { // the boundary `o` mm either side of the signature's middle, turning round at the fold
      const path = new Path2D();
      A.forEach((a, i) => path[i ? 'lineTo' : 'moveTo'](px(a), row(zc + b.wav(a, o / half) + o * nar(a))));
      if (o > 1e-6) for (let k = 1; k < 32; k++) { // from the top of the fold, round its end, to the bottom
        const th = -Math.PI / 2 - Math.PI * k / 32, c0 = Math.cos(th), s0 = Math.sin(th);
        const ex = -(Math.abs(c0) ** (2 / b.sq)), ey = Math.sign(s0) * Math.abs(s0) ** (2 / b.sq);
        const r = o * (1 + 0.05 * Math.sin(3 * th + b.ph));
        path.lineTo(px(rf) + r * b.flat * ex * pu, row(zc + b.wav(rf, -ey * o / half)) + (r * ey + b.lean * o * -ex) * nar(rf) * pv);
      }
      [...A].reverse().forEach(a => path.lineTo(px(a), row(zc + b.wav(a, -o / half) - o * nar(a))));
      return path;
    };
    const shape = outline(half);
    shape.closePath();
    x.save();
    x.clip(shape);
    // The signature is sheets folded one inside another: each sheet is a leaf above the middle and a
    // leaf below it, one piece of paper turning round the fold, so its tone runs along the top, round
    // the fold and back along the bottom. Filled outermost first, each inside the last.
    const tone = 0.93 + (rnd() - 0.5) * 0.04;
    for (let j = 0; j < b.n / 2; j++) {
      const v = tone + (rnd() - 0.5) * 0.05, sheet = outline(half - j * lb);
      sheet.closePath();
      x.fillStyle = b.col ? shade(b.col, 0.97 + (v - 0.93)) : toned(stock, v);
      x.fill(sheet);
    }
    // The line between one sheet and the next, turning at the fold, and the signature's middle, where
    // the innermost sheet's two halves meet (and the thread runs).
    x.strokeStyle = 'rgba(60, 50, 38, 0.13)';
    x.lineWidth = 1;
    for (let j = 1; j <= b.n / 2; j++) x.stroke(outline(half - j * lb));
    x.restore();
    x.strokeStyle = 'rgba(52, 42, 30, 0.26)';
    x.lineWidth = 1;
    x.stroke(shape);
  }
  // A skin of it against the lining, uneven, where it was brushed on.
  for (let yy = 0; yy < CH; yy += 2) {
    x.fillStyle = `rgba(236, 235, 230, ${0.55 + 0.3 * rnd()})`;
    x.fillRect(0, yy, Math.max(1, px(0.06 + 0.06 * rnd())), 2);
  }
  return canvasTex(c);
}

// A perfect-bound block's head (or tail), lengths in mm, laid out as blockEndTexture's: the signatures'
// folds were ground off, so the leaves run straight to the spine, each loose, and a layer of hot-melt
// glue (G mm) holds them to the cover, pressed a little way in between them where the grinding roughed
// their edges. The signatures show only as a faint change of tone from one to the next.
function perfectEndTexture({ tb, nLeaves, lps, Ad, Lmax, stock }) {
  const CW = 1024, CH = 1024, rnd = seeded(83), G = 0.7;
  const c = Object.assign(document.createElement('canvas'), { width: CW, height: CH });
  const x = c.getContext('2d');
  const pu = (CW / 2) / Ad, pv = CH / (2 * tb);
  const px = a => a <= Ad ? a * pu : CW / 2 + Math.min(1, (a - Ad) / (Lmax - Ad)) * CW / 2;
  const n = Math.max(1, Math.round(nLeaves)), lt = 2 * tb / n;
  let sigTone = 0.93;
  for (let i = 0; i < n; i++) { // back (row CH) to front (row 0)
    if (i % lps === 0) sigTone = 0.93 + (rnd() - 0.5) * 0.025;
    const v = sigTone + (rnd() - 0.5) * 0.05, y0 = CH - (i + 1) * lt * pv;
    x.fillStyle = toned(stock, v);
    x.fillRect(0, y0, CW, lt * pv + 0.5);
    x.fillStyle = 'rgba(60, 50, 38, 0.12)'; // the line between one leaf and the next
    x.fillRect(0, y0, CW, 1);
  }
  // The glue, its inner edge ragged leaf by leaf where it was pressed in between them.
  const path = new Path2D();
  path.moveTo(0, 0);
  for (let i = 0; i <= n; i++) {
    const y = i * lt * pv, a = G + 0.05 + 0.3 * rnd() ** 2;
    path.lineTo(px(a), y);
    if (i < n) path.lineTo(px(G + 0.03 * rnd()), y + 0.5 * lt * pv);
  }
  path.lineTo(0, CH);
  path.closePath();
  x.fillStyle = 'rgba(241, 240, 235, 0.9)'; // milky: whiter than the paper, the leaves just showing through
  x.fill(path);
  x.strokeStyle = 'rgba(90, 84, 74, 0.22)'; // a shadow along its edge, against the leaves
  x.lineWidth = 1;
  x.stroke(path);
  for (let yy = 0; yy < CH;) { // its surface, uneven where it cooled
    const hh = 2 + Math.floor(8 * rnd());
    x.fillStyle = `rgba(${rnd() < 0.5 ? '196, 194, 186' : '255, 255, 252'}, ${0.08 + 0.12 * rnd()})`;
    x.fillRect(0, yy, px(0.2 + 0.4 * rnd()), hh);
    yy += hh;
  }
  return canvasTex(c);
}

// The fore-edge, lengths in mm: hundreds of leaves, each a slightly different tone, endpapers
// outermost. U across the stack, back (0) to front (1).
function foreEdgeTexture({ tb, nLeaves, lps, epT, endpaper, stock }) {
  const CW = 2048, rnd = seeded(31);
  const c = Object.assign(document.createElement('canvas'), { width: CW, height: 4 });
  const x = c.getContext('2d');
  const col = z => (z / tb + 1) / 2 * CW;
  x.fillStyle = endpaper;
  x.fillRect(0, 0, CW, 4);
  const inner = 2 * tb - 4 * epT, n = Math.max(1, Math.round(nLeaves)), lt = inner / n;
  for (let i = 0; i < n; i++) {
    const z0 = -tb + 2 * epT + i * lt, v = 0.9 + (rnd() - 0.55) * 0.07 - (i % lps === 0 ? 0.03 : 0);
    x.fillStyle = toned(stock, v);
    x.fillRect(col(z0), 0, col(z0 + lt) - col(z0) + 0.3, 4);
  }
  for (const z of [-tb + epT, tb - epT]) { x.fillStyle = 'rgba(0,0,0,0.25)'; x.fillRect(col(z) - 0.5, 0, 1, 4); }
  return canvasTex(c);
}

// A headband's bead: a cord wrapped in woven thread. Picks of fine, twisted yarn run round the bead,
// packed close, half a dozen of each colour to a stripe; warps bind every pick at intervals round it,
// staggered from one pick to the next, so each pick dimples slightly between them, with a little fuzz.
// One tile is a whole period of stripes along the bead (u) and one turn round it (v), seamless both
// ways. Returns the colour map, a height map (for bump), and height(u, v) to shape the bead itself.
function headbandWeave(colours) {
  const rgb = colours.map(hexRGB), n = rgb.length, ns = Math.max(n, 2), picks = 6, P = ns * picks, binds = 10;
  const rnd = seeded(5);
  const tone = Array.from({ length: P }, () => 0.86 + 0.14 * rnd());
  const lift = Array.from({ length: P }, () => 0.86 + 0.14 * rnd());
  const height = (u, v) => {
    const q = (u - Math.floor(u)) * P, i = Math.min(P - 1, Math.floor(q)), f = q - i;
    const across = 0.35 + 0.65 * Math.sin(Math.PI * f) ** 0.45;          // the yarn's round section, packed tight
    const b = (((v * binds + (i % 2) * 0.5) % 1) + 1) % 1;              // between two binding warps
    const grain = 0.8 + 0.2 * Math.sin(Math.PI * b) ** 0.8;
    const ply = 0.5 + 0.5 * Math.sin(2 * Math.PI * (f * 1.5 + v * binds * 4)); // the yarn's twist
    return across * grain * lift[i] * (0.9 + 0.1 * ply);
  };
  const CW = P * 16, CH = binds * 28;
  const mk = () => Object.assign(document.createElement('canvas'), { width: CW, height: CH });
  const col = mk(), hgt = mk();
  const ci = col.getContext('2d').createImageData(CW, CH), hi = hgt.getContext('2d').createImageData(CW, CH);
  // Fuzz: noise drawn out along each pick (round the bead), wrapping so the tile stays seamless.
  const raw = Float32Array.from({ length: CW * CH }, () => rnd()), fib = new Float32Array(CW * CH);
  for (let i = 0; i < CW; i++) for (let j = 0; j < CH; j++) {
    let a = 0;
    for (let k = -3; k <= 3; k++) a += raw[((j + k + CH) % CH) * CW + i];
    fib[j * CW + i] = a / 7 - 0.5;
  }
  for (let j = 0; j < CH; j++) for (let i = 0; i < CW; i++) {
    const u = (i + 0.5) / CW, v = (j + 0.5) / CH, h = height(u, v), pick = Math.floor(u * P), o = (j * CW + i) * 4;
    const fz = fib[j * CW + i];
    const sh = (0.55 + 0.45 * h) * tone[pick] * (1 + fz * 0.35);
    const [r, g, b] = rgb[Math.floor(pick / picks) % n];
    ci.data[o] = Math.min(255, r * sh); ci.data[o + 1] = Math.min(255, g * sh); ci.data[o + 2] = Math.min(255, b * sh); ci.data[o + 3] = 255;
    const hv = Math.max(0, Math.min(255, (h * 0.85 + fz * 0.4 + 0.1) * 255));
    hi.data[o] = hi.data[o + 1] = hi.data[o + 2] = hv; hi.data[o + 3] = 255;
  }
  col.getContext('2d').putImageData(ci, 0, 0);
  hgt.getContext('2d').putImageData(hi, 0, 0);
  const map = canvasTex(col), bump = canvasTex(hgt, false);
  for (const t of [map, bump]) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return { map, bump, height, picks: P, period: P * 0.16 }; // period: mm of bead per tile (yarn ~0.16 mm)
}

// The cut end of a headband: a pale cord core inside a ring of thread.
function headbandEnd(colour) {
  const c = Object.assign(document.createElement('canvas'), { width: 64, height: 64 });
  const x = c.getContext('2d');
  x.fillStyle = shade(colour, 0.8);
  x.fillRect(0, 0, 64, 64);
  x.fillStyle = '#d9cfbb';
  x.beginPath();
  x.arc(32, 32, 19, 0, Math.PI * 2);
  x.fill();
  return canvasTex(c);
}

const seeded = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const hexRGB = hex => {
  const h = hex.replace('#', ''), f = h.length === 3 ? [...h].map(c => c + c).join('') : h;
  return [0, 2, 4].map(i => parseInt(f.slice(i, i + 2), 16));
};
const shade = (hex, v) => `rgb(${hexRGB(hex).map(c => Math.round(Math.min(255, c * v))).join(',')})`;

function wrap(ctx, text, max) {
  const words = text.split(' '), lines = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > max && line) { lines.push(line); line = word; } else line = test;
  }
  if (line) lines.push(line);
  return lines;
}

function makeSharedTextures() {
  const mk = (w, h, fn) => { const c = Object.assign(document.createElement('canvas'), { width: w, height: h }); fn(c.getContext('2d'), w, h); return c; };
  const rnd = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();

  const noiseCanvas = mk(256, 256, (x, w, h) => {
    const img = x.createImageData(w, h);
    for (let i = 0; i < img.data.length; i += 4) { const v = 128 + (rnd() - 0.5) * 255; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; }
    x.putImageData(img, 0, 0);
  });

  // Height field → normal map.
  const normalFrom = (size, height, strength) => mk(size, size, (x) => {
    const img = x.createImageData(size, size);
    const H = (i, j) => height((i + size) % size, (j + size) % size);
    for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      const dx = (H(i + 1, j) - H(i - 1, j)) * strength, dy = (H(i, j + 1) - H(i, j - 1)) * strength;
      const l = Math.hypot(dx, dy, 1), o = (j * size + i) * 4;
      img.data[o] = (-dx / l * 0.5 + 0.5) * 255;
      img.data[o + 1] = (dy / l * 0.5 + 0.5) * 255;
      img.data[o + 2] = (1 / l * 0.5 + 0.5) * 255;
      img.data[o + 3] = 255;
    }
    x.putImageData(img, 0, 0);
  });
  const N = 256, field = new Float32Array(N * N).map(() => rnd());
  // Soften the noise a little so it reads as paper tooth rather than static.
  const soft = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    let s = 0; for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) s += field[((j + b + N) % N) * N + ((i + a + N) % N)];
    soft[j * N + i] = s / 9;
  }
  const repeat = (t, u, v) => { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(u, v); return t; };
  const paper = repeat(canvasTex(normalFrom(N, (i, j) => soft[j * N + i], 2.2), false), 5, 7);
  // Uncoated tooth: soft, slightly fibrous mottle rather than pits (which read as concrete).
  // Fibres are short streaks in every direction, laid over a gentle cloudy unevenness.
  const T = 512, tf = new Float32Array(T * T).map(() => rnd());
  const blur = (src, rx, ry) => { // separable, wrapping box blur
    const a = new Float32Array(T * T), b = new Float32Array(T * T);
    for (let j = 0; j < T; j++) for (let i = 0; i < T; i++) { let t = 0; for (let k = -rx; k <= rx; k++) t += src[j * T + ((i + k + T) % T)]; a[j * T + i] = t / (2 * rx + 1); }
    for (let j = 0; j < T; j++) for (let i = 0; i < T; i++) { let t = 0; for (let k = -ry; k <= ry; k++) t += a[((j + k + T) % T) * T + i]; b[j * T + i] = t / (2 * ry + 1); }
    return b;
  };
  const fibreH = blur(tf, 5, 1), fibreV = blur(tf.slice().reverse(), 1, 5), cloud = blur(tf, 10, 10), fine = blur(tf, 1, 1);
  const toothH = (i, j) => { const k = j * T + i; return fine[k] * 0.35 + (fibreH[k] + fibreV[k]) * 0.9 + cloud[k] * 1.6; };
  const tooth = repeat(canvasTex(normalFrom(T, toothH, 6), false), 8, 12);
  const cloth = repeat(canvasTex(normalFrom(64, (i, j) => {
    const warp = Math.sin((i / 64) * Math.PI * 16), weft = Math.sin((j / 64) * Math.PI * 16);
    return ((Math.floor(i / 4) + Math.floor(j / 4)) % 2 ? warp : weft) * 0.5 + field[j * N + i] * 0.3;
  }, 1.4), false), 26, 38);
  const rough = repeat(canvasTex(mk(N, N, (x) => {
    const img = x.createImageData(N, N);
    for (let k = 0; k < N * N; k++) { const v = 200 + (soft[k] - 0.5) * 90; img.data[k * 4] = img.data[k * 4 + 1] = img.data[k * 4 + 2] = v; img.data[k * 4 + 3] = 255; }
    x.putImageData(img, 0, 0);
  }), false), 3, 4);

  // Page edges: hundreds of sheets, each a slightly different tone, darker toward the boards.
  const sheet = Array.from({ length: 1024 }, (_, i) => {
    const edge = Math.min(i, 1023 - i) / 1023;
    return 0.9 + (rnd() - 0.6) * 0.07 - (edge < 0.03 ? (0.03 - edge) * 2.2 : 0);
  });
  const pageColor = v => `rgb(${Math.round(247 * v)},${Math.round(242 * v)},${Math.round(231 * v)})`;
  const pagesU = canvasTex(mk(1024, 8, (x) => sheet.forEach((v, i) => { x.fillStyle = pageColor(v); x.fillRect(i, 0, 1, 8); })));
  const pagesV = canvasTex(mk(8, 1024, (x) => sheet.forEach((v, i) => { x.fillStyle = pageColor(v); x.fillRect(0, i, 8, 1); })));

  // Footprint of the book (the plane is 10% larger than the book), softened at the edges.
  const contact = canvasTex(mk(256, 256, (x) => {
    x.filter = 'blur(4px)';
    x.fillStyle = 'rgba(0,0,0,1)';
    x.fillRect(14, 14, 228, 228);
  }), false);

  // A finish map with nothing on it, for a gloss cover with no special finishes.
  const flat = canvasTex(mk(1, 1, (x) => { x.fillStyle = 'rgb(128,0,0)'; x.fillRect(0, 0, 1, 1); }), false);

  return { noiseCanvas, paper, tooth, cloth, rough, pagesU, pagesV, contact, flat };
}
