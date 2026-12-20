/* Flair! — headless smoke + behavior tests.
   Loads the game's <script> from index.html into a Node vm with DOM/canvas
   stubs and drives real frames through the captured rAF callback.
   Run: node test-headless.js [file.html]   (exit code 0 = all checks passed)
   Passing orig.html runs the negative control: the remaster checks must fail. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const file = process.argv[2] || 'index.html';
const html = fs.readFileSync(path.join(__dirname, file), 'utf8');
const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const src = blocks.sort((a, b) => b.length - a.length)[0];
if (!src || src.length < 10000) { console.error('FAIL: game script not found'); process.exit(1); }

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log('  ok  ' + name); }
  else { failed++; console.log('FAIL  ' + name); }
}

/* ---- file-level checks: the icon fix lives in the markup ---- */
check('no dead favicon.ico reference', !/href="favicon\.ico"/.test(html));
check('no dead favicon.png reference', !/href="favicon\.png"/.test(html));
check('no dead apple-touch-icon.png reference', !/href="apple-touch-icon\.png"/.test(html));
check('favicon.svg is linked', /rel="icon" type="image\/svg\+xml" href="favicon\.svg"/.test(html));
check('apple-touch-icon falls back to og.png', /rel="apple-touch-icon"[^>]*href="og\.png"/.test(html));
check('menu documents the arrow keys', /arrow keys/.test(html));

function gradStub() { return { addColorStop() {} }; }
function ctxStub() {
  return new Proxy({}, {
    get(t, k) {
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return gradStub;
      if (k === 'measureText') return () => ({ width: 10 });
      if (k === 'canvas') return null;
      if (typeof k === 'string' && !(k in t)) t[k] = function () {};
      return t[k];
    },
    set(t, k, v) { t[k] = v; return true; }
  });
}
function elStub() {
  return {
    style: {}, textContent: '', value: '', disabled: false,
    setAttribute() {}, appendChild() {}, addEventListener() {},
    getContext: () => ctxStub(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540 })
  };
}

function loadGame() {
  const winListeners = {}, docListeners = {}, canvasListeners = {};
  const store = {};
  const canvas = elStub();
  canvas.addEventListener = (type, fn) => { (canvasListeners[type] = canvasListeners[type] || []).push(fn); };
  const wrap = elStub();
  const doc = {
    hidden: false,
    getElementById: id => (id === 'game' ? canvas : (id === 'wrap' ? wrap : null)),
    createElement: () => elStub(),
    addEventListener: (type, fn) => { (docListeners[type] = docListeners[type] || []).push(fn); },
    body: elStub()
  };
  let rafCb = null;
  const sandbox = {
    console, Math, JSON, Date, Blob,
    setInterval, clearInterval, setTimeout, clearTimeout,
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; }
    },
    navigator: {},
    document: doc,
    requestAnimationFrame: cb => { rafCb = cb; },
    addEventListener: (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); }
    // AudioContext deliberately absent: AU must degrade silently.
    // fetch deliberately absent: the tracker must no-op.
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.module = { exports: {} };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'flair-script.js' });
  return {
    api: sandbox.module.exports,
    winListeners, docListeners, canvasListeners, doc,
    _ts: 0,
    frames(n, stepMs) {
      for (let i = 0; i < n; i++) {
        const cb = rafCb; rafCb = null;
        if (!cb) throw new Error('rAF chain broke at frame ' + i);
        this._ts += (stepMs || 16.7);
        cb(this._ts);
      }
    },
    key(code) { (winListeners.keydown || []).forEach(fn => fn({ code, preventDefault() {}, target: null })); },
    tap(x, y) { (canvasListeners.pointerdown || []).forEach(fn => fn({ clientX: x, clientY: y })); }
  };
}

/* ---------------- instance 1: main behavior ---------------- */
console.log('— main instance —');
const G = loadGame();
const A = G.api;
const setP = p => { if (typeof A.setPaused === 'function') A.setPaused(p); };
check('exports present', !!A && typeof A.startGame === 'function');
check('pause API exported', typeof A.setPaused === 'function' && typeof A.togglePause === 'function');

G.frames(30); // menu frames (overlay draw path included)
check('boots to menu', A.state().state === 'menu');

A.startGame();
check('game starts', A.state().state === 'playing');
check('two bottles open the show', A.state().bottles.length === 2);
check('not paused at start', A.state().paused === false);

/* catch: shadow a falling bottle with the tray until it lands */
(function () {
  const st0 = A.state();
  let caught = false;
  for (let i = 0; i < 600 && !caught; i++) {
    const bs = A.state().bottles;
    const b = bs.find(x => x.vy > 0 && x.y < A.state().TRAY_Y) || bs[0];
    if (b) A.setTray(b.x);
    A.update(1 / 60);
    caught = A.state().catches > st0.catches;
  }
  check('shadowing a falling bottle catches it', caught);
  check('a normal catch pays 10', A.state().score >= st0.score + 10);
})();

/* flip: park a bottle in the window and flip it, then chain a second */
(function () {
  const b = A.state().bottles[0];
  const trayX = A.state().trayX;
  b.x = trayX; b.y = A.state().TRAY_Y - 90; b.vy = 100; b.vx = 0; b.golden = false;
  const s0 = A.state().score;
  check('flip connects in the window', A.flip() === true);
  check('first flip pays 25 x1', A.state().score === s0 + 25 && A.state().flipChain === 1);
  const b2 = A.spawnBottle(false);
  b2.x = A.state().trayX; b2.y = A.state().TRAY_Y - 90; b2.vy = 100; b2.vx = 0;
  const s1 = A.state().score;
  A.flip();
  check('second flip inside the window chains x2 for 50', A.state().score === s1 + 50 && A.state().flipChain === 2);
})();

/* golden catch: one-shot, pays 50, bottle leaves the show.
   Stage cleared first so no second bottle can land in the same update. */
(function () {
  A.state().bottles.length = 0;
  const g = A.spawnBottle(true);
  g.x = A.state().trayX; g.y = A.state().TRAY_Y - 4; g.vy = 500; g.vx = 0;
  const s0 = A.state().score, c0 = A.state().catches;
  A.update(0.02);
  check('golden catch pays 50', A.state().score === s0 + 50 && A.state().catches === c0 + 1);
  check('golden bottle is one-shot (removed)', A.state().bottles.indexOf(g) === -1);
})();

/* arrow keys drive the tray (bottles cleared so nothing can smash mid-test) */
(function () {
  A.state().bottles.length = 0;
  A.setTray(480);
  G.frames(2);
  G.key('ArrowLeft'); G.key('ArrowLeft'); G.key('ArrowLeft');
  G.frames(30);
  check('arrow keys move the tray left', A.state().trayX < 400);
  G.key('ArrowRight'); G.key('ArrowRight'); G.key('ArrowRight');
  G.frames(30);
  check('arrow keys move the tray back right', A.state().trayX > 440);
})();

/* pause: the whole sim freezes solid — bottles, clock, score.
   Fresh show so the pause section starts from a known, live state. */
A.startGame();
G.frames(20);
const before = A.state();
const snap = before.bottles.map(b => ({ x: b.x, y: b.y, vy: b.vy }));
setP(true);
check('pause engages', A.state().paused === true);
G.frames(180); // 3 simulated seconds while paused — draw path (incl. overlay) runs too
const during = A.state();
check('clock is frozen while paused', during.elapsed === before.elapsed);
check('score is frozen while paused', during.score === before.score);
check('bottles are frozen while paused',
  during.bottles.length === snap.length &&
  during.bottles.every((b, i) => b.x === snap[i].x && b.y === snap[i].y && b.vy === snap[i].vy));
setP(false);
check('resume releases the pause', A.state().paused === false);
G.frames(30);
check('clock runs again after resume', A.state().elapsed > before.elapsed);

/* keyboard pause: P toggles, Esc toggles back */
G.key('KeyP');
check('P key pauses', A.state().paused === true);
G.key('Escape');
check('Esc key resumes', A.state().paused === false);

/* auto-pause: window blur and tab hide */
(G.winListeners.blur || []).forEach(fn => fn());
check('window blur auto-pauses', A.state().paused === true);
setP(false);
G.doc.hidden = true;
(G.docListeners.visibilitychange || []).forEach(fn => fn());
check('tab hide auto-pauses', A.state().paused === true);
G.doc.hidden = false;
setP(false);
check('manual resume after auto-pause', A.state().paused === false);

/* canvas buttons: ⏸ pauses, RESUME resumes */
G.tap(925, 59); // ⏸ button, top-right
check('pause button pauses', A.state().paused === true);
G.frames(5); // let the pause overlay draw so RESUME has a rect
G.tap(480, 312); // RESUME button center
check('RESUME button resumes', A.state().paused === false);

/* while paused, gameplay input is dead: Space must not flip */
setP(true);
const frozenScore = A.state().score;
G.key('Space');
check('Space is ignored while paused', A.state().score === frozenScore && A.state().paused === true);
setP(false);

/* three smashes end the show */
(function () {
  let guard = 0;
  while (A.state().state === 'playing' && guard++ < 10) {
    const b = A.state().bottles[0] || A.spawnBottle(false);
    b.y = 600; b.vy = 100; b.vx = 0;
    A.update(0.016);
  }
  check('three smashes end the show', A.state().state === 'over' && A.state().misses === 3);
})();

/* a fresh game still starts cleanly after game over */
A.startGame();
check('next show starts clean', A.state().state === 'playing' && A.state().score === 0 && A.state().paused === false);
G.frames(300); // uncontrolled: the show may legitimately end — the check is that nothing breaks
check('long run survives 300 frames without errors',
  A.state().state === 'playing' || A.state().state === 'over');

/* ---------------- instance 2: tap-to-start ---------------- */
console.log('— tap instance —');
const T = loadGame();
T.frames(5); // menu renders, button gets its rect
T.tap(480, 389); // START THE SHOW button center
check('a tap starts the show', T.api.state().state === 'playing');
T.frames(60);
check('tap-started game runs clean', T.api.state().bottles.length >= 1);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
