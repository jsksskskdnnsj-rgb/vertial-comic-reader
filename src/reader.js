// reader.js - vertical-scroll reader core for MH Reader (ES module, no bundler needed).
// Requires tauri.conf.json: app.withGlobalTauri = true   (so window.__TAURI__ exists)
//
// Objects:  Strip (DOM + layout)   ViewportTracker (scroll -> position/direction/speed)
//           ImageWindow (IO-driven mount/unmount)   Prefetcher (-> Rust set_reading_window)
//           ProgressSaver (debounced save)   Scrubber (bottom slider)   Reader (glue)
import { Layout, applyRealDims as applyRealPageDims, clampWidthPct } from './layout.js';
import { createListenerBag } from './listener-bag.js';
import { tunePerf } from './decode-budget.js';
import { applyCropStyle, cropCacheKey, detectCropFromImage, mergeCropInsets } from './reader-crop.js';
import { rtlPageDelta } from './reader-rtl.js';
import {
  KEY_PAGE_DURATION_MS, KEY_SOFT_LAND_PX, createPageKey, extendPageKey,
  glideChase, glideTauMs, keyReleaseSpeed, latchWheelKind, pageKeyDistance, pageSeamCover, stepPageKey,
} from './reader-feel.js';

const T = globalThis.window?.__TAURI__;
const invoke = (cmd, args) => (T?.core?.invoke ? T.core.invoke(cmd, args) : Promise.reject(new Error('no backend')));
// Windows/WebView2: "http://mhpage.localhost"   (macOS/Linux would be "mhpage://localhost")
const PAGE_BASE = T?.core?.convertFileSrc ? T.core.convertFileSrc('', 'mhpage').replace(/\/$/, '') : '';
/** 160px-wide preview of virtual page `i` (a slice for tall images). Used by the bookmarks panel; same URL shape as the scrubber. */
export const thumbUrl = (info, i) => `${PAGE_BASE}/${info.bookId}/${i}?v=160&s=${info.sig}`;
/** URL of virtual page `i` at a given width variant (0 = full size). Shared with flip.js. */
export const pageUrl = (info, i, variant = 0) => `${PAGE_BASE}/${info.bookId}/${i}?v=${variant}&s=${info.sig}`;

export const api = {
  openBook:      (bookId) => invoke('open_book', { bookId }),
  rescanBook:    (bookId) => invoke('rescan_book', { bookId }),
  closeBook:     (bookId) => invoke('close_book', { bookId }),
  setWindow:     (a) => invoke('set_reading_window', a),
  saveProgress:  (bookId, pos, reachedEnd) => invoke('save_progress', { bookId, pos, reachedEnd }),
  fixDims:       (bookId, fixes) => invoke('fix_page_dims', { bookId, fixes }),
  cacheStats:    () => invoke('cache_stats'),
  cacheSetLimit: (bytes) => invoke('cache_set_limit', { bytes }),
  cacheClear:    (bookId = null) => invoke('cache_clear', { bookId }),
};

// Margins are IntersectionObserver rootMargins. A page mounts inside `near` and stays
// mounted until it leaves `far`, so a short scroll back does not drop the bitmap.
// v0.7.6 closed the mount gate above ~3 viewport-heights/sec and waited 90ms of calm,
// so a fast scroll showed empty boxes on the first open and on every re-read, ZIP or
// folder. Mounting now tracks the viewport the whole time. `warm` is how many
// not-yet-mounted pages in the reading direction get a browser fetch started early.
// Saver still uses the width-variant decode path; balanced non-slice pages do not.
export const PERF = {
  balanced: { nearVh: 2.4, farVh: 5, maxMounted: 18,
              aheadVh: 8, behindVh: 2.5, maxAhead: 18, maxBehind: 6, variant: 0, warm: 6 },
  saver:    { nearVh: 1, farVh: 2.2, maxMounted: 8,
              aheadVh: 3.5, behindVh: 0.5, maxAhead: 6, maxBehind: 1, variant: 1600, warm: 2 },
};
const rootMargin = (vh) => `${Math.round(vh * 100)}% 0px`;
// Virtual pages overlapping the viewport expanded by `nearVh` screens.
// Used on every scroll frame so mounting does not wait for IntersectionObserver.
export function virtualsNear(layout, scrollTop, viewH, nearVh) {
  if (!layout.n || viewH <= 0) return [];
  const i0 = layout.findVirtual(Math.max(0, scrollTop - viewH * nearVh));
  const i1 = layout.findVirtual(scrollTop + viewH * (1 + nearVh));
  const out = [];
  for (let i = i0; i <= i1 && i < layout.n; i++) out.push(i);
  return out;
}
/**
 * Bitmaps to keep. Pages that intersect the viewport are always included;
 * `maxMounted` only limits extras outside that screen.
 */
export function pagesToMount(layout, scrollTop, viewH, perf, extraNear) {
  const vh = viewH > 0 ? viewH : 0;
  const top = Number(scrollTop) || 0;
  const must = vh > 0 ? virtualsNear(layout, top, vh, 0) : [];
  const mustSet = new Set(must);
  const near = new Set(must);
  if (extraNear) for (const i of extraNear) near.add(i);
  for (const i of virtualsNear(layout, top, vh, perf?.nearVh || 0)) near.add(i);
  const c = top + vh / 2;
  const dist = (i) => Math.abs((layout.vTop[i] || 0) + (layout.vH[i] || 0) / 2 - c);
  const rest = [];
  for (const i of near) if (!mustSet.has(i)) rest.push(i);
  rest.sort((a, b) => dist(a) - dist(b));
  const cap = Math.max(must.length, Number(perf?.maxMounted) || must.length);
  return must.concat(rest.slice(0, Math.max(0, cap - must.length)));
}
/** A programmatic scroll write this close to the current offset is a no-op, so a fling survives. */
export function sameScroll(current, next) {
  return Math.abs((Number(current) || 0) - (Number(next) || 0)) < 1;
}
// Zoom lays out on the next frame. The gap stays the configured pixel size
// instead of being scaled by a CSS transform and then snapped back.
export const ZOOM_COMMIT_MS = 0;
/** Virtual pages at or above this defer a zoom gesture to one compositor scale.
 *  Shorter books still lay the column out every frame, so a non-zero gap never snaps. */
export const ZOOM_LAYOUT_EVERY_FRAME_MAX = 800;
/** How long a long-book zoom may sit on the compositor before the real column lands. */
export const ZOOM_SETTLE_MS = 72;
export function zoomDefersLayout(pageCount) {
  return (pageCount | 0) >= ZOOM_LAYOUT_EVERY_FRAME_MAX;
}
export const PAGE_WINDOW_CAP = 96;
export function clampZoom(z) {
  const n = Number(z);
  if (!Number.isFinite(n)) return 1;
  return Math.min(3, Math.max(0.5, Math.round(n * 100) / 100));
}
/** CSS scale that shows `live` while the laid-out zoom is still `committed`. */
export function zoomPreviewScale(committed, live) {
  const base = committed > 0 && Number.isFinite(committed) ? committed : 1;
  return clampZoom(live) / base;
}
/** Sizer Y that stays under the pointer. Fixed for the whole gesture. */
export function zoomOriginY(scrollTop, anchorY) {
  return Math.max(0, (Number(scrollTop) || 0) + (Number(anchorY) || 0));
}
/**
 * Virtual pages that need a DOM box. `viewH <= 0` (unmeasured, or a unit test)
 * keeps every page. Otherwise the window is the viewport plus `padVh` screens,
 * capped so a book of tiny slices cannot mount the whole list.
 */
export function pageWindow(layout, scrollTop, viewH, padVh) {
  const n = layout?.n | 0;
  if (!n) return { from: 0, to: -1, count: 0 };
  if (!(viewH > 0)) return { from: 0, to: n - 1, count: n };
  const yTop = Math.max(0, Number(scrollTop) || 0);
  const yBot = yTop + viewH;
  let visFrom = layout.findVirtual(yTop);
  let visTo = layout.findVirtual(yBot);
  visFrom = Math.max(0, Math.min(visFrom, n - 1));
  visTo = Math.max(visFrom, Math.min(n - 1, visTo));
  const pad = Math.max(0, Number(padVh) || 0) * viewH;
  let from = layout.findVirtual(Math.max(0, yTop - pad));
  let to = layout.findVirtual(yBot + pad);
  from = Math.max(0, from - 1);
  to = Math.min(n - 1, to + 1);
  if (to < from) to = from;
  const visCount = visTo - visFrom + 1;
  if (to - from + 1 > PAGE_WINDOW_CAP) {
    if (visCount <= PAGE_WINDOW_CAP) {
      let budget = PAGE_WINDOW_CAP - visCount;
      let lo = visFrom;
      let hi = visTo;
      while (budget > 0 && (lo > from || hi < to)) {
        if (lo > from) { lo--; budget--; }
        if (budget > 0 && hi < to) { hi++; budget--; }
      }
      from = lo;
      to = hi;
    } else {
      const mid = layout.findVirtual(yTop + viewH / 2);
      from = Math.max(0, mid - Math.floor(PAGE_WINDOW_CAP / 2));
      to = Math.min(n - 1, from + PAGE_WINDOW_CAP - 1);
      from = Math.max(0, to - PAGE_WINDOW_CAP + 1);
    }
  }
  return { from, to, count: to - from + 1 };
}
/** Dev timing. Always `console.debug`. `localStorage mh-perf=1` also prints info. */
export function perfLog(phase, t0, extra) {
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  const tail = extra ? ' ' + JSON.stringify(extra) : '';
  const line = `[mh-perf] ${phase} ${ms}ms${tail}`;
  console.debug(line);
  try {
    if (globalThis.localStorage?.getItem('mh-perf') === '1') console.info(line);
  } catch { /* private mode */ }
  return ms;
}
const CFG = {
  prefetchMinGapMs: 40,        // trailing send still lets the final position win
  saveDebounceMs: 1500, saveMaxWaitMs: 4000,
  endPad: 360,                 // room under the last page for the end card
};
export const WHEEL_GEAR_MIN = 1;
export const WHEEL_GEAR_MAX = 5;
export const WHEEL_GEAR_DEFAULT = 2;   // one step above native; multiplier 2
const WHEEL_MUL = [1, 2, 3, 4, 6];     // gear 1 keeps the browser's own wheel distance
export function wheelGear(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return WHEEL_GEAR_DEFAULT;
  return Math.min(WHEEL_GEAR_MAX, Math.max(WHEEL_GEAR_MIN, n));
}
export function wheelMultiplier(gear) { return WHEEL_MUL[wheelGear(gear) - 1]; }
// Gear 1 returns null: the caller must leave that notch to the browser.
// `page` is {w,h} in px, used only for deltaMode page (2).
export function wheelScrollDelta(e, gear, page) {
  const mul = wheelMultiplier(gear);
  if (mul === 1) return null;
  let dx = e.deltaX || 0, dy = e.deltaY || 0;
  if (e.deltaMode === 1) { dx *= 32; dy *= 32; }
  else if (e.deltaMode === 2) { dx *= page?.w || 0; dy *= page?.h || 0; }
  if (!dx && !dy) return null;
  return { dx: dx * mul, dy: dy * mul };
}
// Arrow up/down stay on one velocity for a tap and a hold.
// Space / PageUp / PageDown are a browser page step (pressPageKey): about 7/8
// of the viewport in a short ease-out, not this 1800px/s crawl.
export const KEY_NUDGE_PX_PER_SEC = 560;
export const KEY_NUDGE_MIN_PX = 72;
export function keyScrollPlan(key, { shift = false, viewH = 800 } = {}) {
  if (key === 'ArrowDown') return { kind: 'nudge', dir: 1, pxPerSec: KEY_NUDGE_PX_PER_SEC, minTravel: KEY_NUDGE_MIN_PX, key };
  if (key === 'ArrowUp') return { kind: 'nudge', dir: -1, pxPerSec: KEY_NUDGE_PX_PER_SEC, minTravel: KEY_NUDGE_MIN_PX, key };
  const distance = pageKeyDistance(viewH);
  if (key === 'PageUp') return { kind: 'page', dir: -1, distance, duration: KEY_PAGE_DURATION_MS, key };
  if (key === 'PageDown') return { kind: 'page', dir: 1, distance, duration: KEY_PAGE_DURATION_MS, key };
  if (key === ' ') return { kind: 'page', dir: shift ? -1 : 1, distance, duration: KEY_PAGE_DURATION_MS, key };
  return null;
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// --p on the scrub track is a 0–1 fraction. CSS turns it into a length with
// calc(var(--p) * 100%). A bare number is not a valid width/left, which left
// the thumb pinned to the start while the labels kept moving.
export function scrubProgress(page, realPages, frac = 0) {
  const n = Math.max(0, Math.floor(Number(realPages) || 0));
  if (n <= 1) return 0;
  const p = Math.min(n - 1, Math.max(0, Math.floor(Number(page) || 0)));
  const f = Math.min(1, Math.max(0, Number(frac) || 0));
  return Math.min(1, (p + f) / (n - 1));
}

/** Inverse of scrubProgress(..., 0): the real page under a 0–1 track fraction. */
export function pageFromScrub(t, realPages) {
  const n = Math.max(0, Math.floor(Number(realPages) || 0));
  if (n <= 1) return 0;
  const u = Math.min(1, Math.max(0, Number(t) || 0));
  return Math.min(n - 1, Math.round(u * (n - 1)));
}

/** 1-based page pair shared by the top counter and the bottom bar. */
export function pageReadout(page, realPages) {
  const n = Math.max(0, Math.floor(Number(realPages) || 0));
  if (!n) return { page: 0, total: 0, text: '- / -' };
  const p = Math.min(n - 1, Math.max(0, Math.floor(Number(page) || 0)));
  return { page: p + 1, total: n, text: `${p + 1} / ${n}` };
}

const READER_BLANK_BLOCK = [
  'button', 'a', 'input', 'textarea', 'select', 'label',
  '.scrub', '.drawer', '.flyout', '.endcard', '.reader-err', '.help-overlay',
  '.thumbstrip', '.page', '.flip-arrow', '.flip-image', '.chrome-toggle',
  '.modal', '.modal-backdrop', '.mp__head', '.tb', '.bb', '.bp',
  '.shell-top', '.shell-rail', '.vp__auto', '.reader-loading', '.hcard',
].join(', ');

/** True for empty reading surface (margins, gaps). Comic pages and controls are not blank. */
export function isReaderBlankTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.closest(READER_BLANK_BLOCK)) return false;
  return !!target.closest('.viewport, .scroller, .sizer, #host, #vp');
}

/** Sticky show/hide for the reader shell. Scroll position does not call this. */
export function applyReaderChromeClasses(doc, hidden) {
  const on = !!hidden;
  doc.body?.classList.toggle('reader-chrome-away', on);
  const rg = doc.querySelector?.('#rg') || doc.querySelector?.('.rg');
  rg?.classList.toggle('chrome-away', on);
  return on;
}
const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };

// ---------------------------------------------------------------- Strip
// Owns the scroller, the sizer and one absolutely-positioned box per virtual page.
// Every box gets an explicit integer top/height from Layout, so reserved space is exact and
// image loading can never shift the content (no layout shift, no scroll-anchoring surprises).
class Strip {
  constructor(host) {
    this.scroller = el('div', 'scroller');
    this.sizer = el('div', 'sizer');
    this.scroller.append(this.sizer);
    host.append(this.scroller);
    this.layout = new Layout();
    this.pages = [];               // sparse: only the live window has elements
    this.padVh = 5;                // matches PERF.balanced.farVh; open() copies the active preset
    this.onBox = null;             // (index, el, 'add'|'remove') — ImageWindow observes live boxes
    this.layoutGen = 0;
    this._winFrom = 0;
    this._winTo = -1;
    this._placedGen = -1;
  }
  get viewW() { return this.scroller.clientWidth; }  // excludes the scrollbar
  get viewH() { return this.scroller.clientHeight; }
  get liveCount() {
    let n = 0;
    for (let i = 0; i < this.pages.length; i++) if (this.pages[i]) n++;
    return n;
  }

  build(dims, src) {
    this.layout.setBook(dims, src);
    this.pages = new Array(dims.length);
    this.layoutGen = 0;
    this._winFrom = 0;
    this._winTo = -1;
    this._placedGen = -1;
    this.sizer.replaceChildren();
  }

  apply(params) {
    this.layout.compute(params);
    this.layoutGen = (this.layoutGen + 1) | 0;
    this.sizer.style.width = this.layout.sizerW + 'px';
    this.sizer.style.height = this.layout.sizerH + 'px';
    this.syncBoxes();
  }

  // Re-layout while keeping the same (page, frac) under viewport line `anchorY`
  // (0 = top edge: resize / dim fixes; pointer y: Ctrl+wheel zoom).
  // Scroll is restored before boxes are created, so a resume jump does not
  // mount the pages at the top and then throw them away.
  relayout(params, anchorY = 0) {
    const sc = this.scroller;
    const pos = this.layout.getPosition(sc.scrollTop + anchorY);   // 1. read BEFORE touching anything
    this.layout.compute(params);
    this.layoutGen = (this.layoutGen + 1) | 0;
    this.sizer.style.width = this.layout.sizerW + 'px';
    this.sizer.style.height = this.layout.sizerH + 'px';
    const next = this.layout.posToY(pos) - anchorY;
    // Writing an unchanged scrollTop cancels a trackpad fling.
    if (!sameScroll(sc.scrollTop, next)) sc.scrollTop = next;
    this.syncBoxes();                                              // boxes at the restored scroll
  }

  // One height change: write the sizer and the live boxes. The scroll anchor
  // is applied by the caller before this, so the window matches the new offset.
  commitShift() {
    this.layoutGen = (this.layoutGen + 1) | 0;
    this.sizer.style.height = this.layout.sizerH + 'px';
    this._placedGen = -1;
    this.syncBoxes();
  }

  syncBoxes() {
    const win = pageWindow(this.layout, this.scroller.scrollTop, this.viewH, this.padVh);
    if (win.from === this._winFrom && win.to === this._winTo && this._placedGen === this.layoutGen) return;
    const prevFrom = this._winFrom | 0;
    const prevTo = this._winTo ?? -1;
    if (prevTo >= prevFrom) {
      const dropTo = Math.min(prevTo, win.from - 1);
      for (let i = prevFrom; i <= dropTo; i++) this.dropBox(i);
      const dropFrom = Math.max(prevFrom, win.to + 1);
      for (let i = dropFrom; i <= prevTo; i++) this.dropBox(i);
    }
    for (let i = win.from; i <= win.to; i++) this.ensureBox(i);
    this._winFrom = win.from;
    this._winTo = win.to;
    this._placedGen = this.layoutGen;
  }

  ensureBox(i) {
    if (i < 0 || i >= this.layout.n) return null;
    let d = this.pages[i];
    if (!d) {
      d = el('div', 'page');
      d.dataset.i = i;
      const label = el('span', 'page-label');
      label.textContent = (this.layout.src[i] ?? i) + 1; // faint number while loading
      d.append(label);
      this.pages[i] = d;
      let before = null;
      for (let j = i + 1; j < this.pages.length; j++) {
        if (this.pages[j]) { before = this.pages[j]; break; }
      }
      if (before) this.sizer.insertBefore(d, before);
      else this.sizer.append(d);
      this.onBox?.(i, d, 'add');
    }
    if (d._placeGen !== this.layoutGen) this.placeBox(i, d);
    return d;
  }

  dropBox(i) {
    const d = this.pages[i];
    if (!d) return;
    this.onBox?.(i, d, 'remove');
    d.remove();
    this.pages[i] = null;
  }

  placeBox(i, d) {
    const L = this.layout;
    const cover = pageSeamCover(L, i);
    const left = (L.vLeft[i] ?? L.left);
    const width = (L.vW[i] || L.colW);
    const top = L.vTop[i] - cover;
    const height = L.vH[i] + cover;
    d._placeGen = this.layoutGen;
    if (d._boxL === left && d._boxW === width && d._boxT === top && d._boxH === height) return;
    d._boxL = left;
    d._boxW = width;
    d._boxT = top;
    d._boxH = height;
    const s = d.style;
    s.left = left + 'px';
    s.width = width + 'px';
    // One extra pixel upward, painted by this later page, hides the hairline
    // the compositor flashes between abutting boxes. Gap > 0 does not abut.
    s.top = top + 'px';
    s.height = height + 'px';
  }
}

// ---------------------------------------------------------------- ViewportTracker
// rAF-coalesced scroll handler. Computes: position at viewport top (what we SAVE),
// page at viewport middle (what we SHOW), direction and speed.
class ViewportTracker {
  constructor(reader) {
    this.r = reader; this.raf = 0;
    this.lastY = reader.strip.scroller.scrollTop; this.lastT = performance.now(); this.dir = 1;
    this.onScroll = () => { if (!this.raf) this.raf = requestAnimationFrame(() => this.tick()); };
    reader.strip.scroller.addEventListener('scroll', this.onScroll, { passive: true });
  }
  // Call right before a programmatic jump so the jump isn't mistaken for a fling.
  expectJump(toY) { this.lastY = toY; this.lastT = performance.now(); }

  tick() {
    this.raf = 0;
    const { strip, imageWindow: iw, prefetcher, saver } = this.r;
    const sc = strip.scroller, L = strip.layout;
    const y = sc.scrollTop, vh = sc.clientHeight, now = performance.now();
    const dy = y - this.lastY;
    this.lastY = y; this.lastT = now;
    if (Math.abs(dy) > 1) this.dir = dy > 0 ? 1 : -1;

    const pos = L.getPosition(y);                              // viewport TOP -> saved
    const midPos = L.getPosition(y + vh * 0.5);                // viewport MIDDLE -> shown
    const atEnd = y + vh >= sc.scrollHeight - 4;
    this.r.emitPosition({ ...pos, shownPage: midPos.page, shownFrac: midPos.frac, realPages: L.realPages, atEnd });

    prefetcher.update(this.r.computeWindow(y, this.dir));
    saver.mark(pos, atEnd);
    if (sc.isConnected) strip.syncBoxes();                     // mount the window around the viewport, not the whole book
    iw.flush();                                                // nearest pages, including while the strip is still moving
    iw.warmAhead(this.dir);
  }
  destroy() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.r.strip.scroller.removeEventListener('scroll', this.onScroll);
  }
}

// ---------------------------------------------------------------- ImageWindow
// Two IntersectionObservers over every page box = hysteresis:
//   near (PERF.nearVh): candidate for mounting
//   far  (PERF.farVh): leaving -> unmount
// flush() also mounts from layout math on each scroll frame, so a fast fling does not
// wait for the observer. Far stays larger than near, so those pages are not dropped
// on the next observer callback.
class ImageWindow {
  constructor(reader, perf) {
    this.r = reader; this.perf = perf;
    this.mounted = new Map();   // virtual idx -> { img, tries }
    this.near = new Set();      // virtual idx currently inside the near margin
    this.warm = new Map();      // virtual idx -> Image not in the document yet
    const root = reader.strip.scroller;
    this.nearIO = new IntersectionObserver(es => this.onNear(es), { root, rootMargin: rootMargin(perf.nearVh), threshold: 0 });
    this.farIO  = new IntersectionObserver(es => this.onFar(es),  { root, rootMargin: rootMargin(perf.farVh), threshold: 0 });
    reader.strip.onBox = (i, node, op) => this.onBox(i, node, op);
    for (const p of reader.strip.pages) {
      if (p) { this.nearIO.observe(p); this.farIO.observe(p); }
    }
  }

  onBox(i, node, op) {
    if (op === 'add') {
      this.nearIO.observe(node);
      this.farIO.observe(node);
      return;
    }
    this.nearIO.unobserve(node);
    this.farIO.unobserve(node);
    this.near.delete(i);
    this.release(i);
  }

  onNear(entries) {
    for (const e of entries) {
      const i = +e.target.dataset.i;
      if (e.isIntersecting) this.near.add(i); else this.near.delete(i);
    }
    this._nearGen = (this._nearGen | 0) + 1;
    this.flush();
  }
  onFar(entries) { for (const e of entries) if (!e.isIntersecting) this.release(+e.target.dataset.i); }

  // Mount the nearest-to-viewport-centre pages first (and only up to the budget), so the
  // page being read is always the first request Rust sees. Called on every scroll frame:
  // a fast fling used to skip this until the wheel went quiet.
  flush() {
    const { strip } = this.r, L = strip.layout;
    if (!L.n) return;
    const vh = strip.viewH;
    const top = strip.scroller.scrollTop;
    const vis0 = vh > 0 ? L.findVirtual(top) : 0;
    const vis1 = vh > 0 ? L.findVirtual(top + vh) : 0;
    // Same visible pages and the same near-set already have their bitmaps.
    // Scrolling inside one tall page must not walk the mount list every frame.
    if (vis0 === this._vis0 && vis1 === this._vis1 && (this._nearGen | 0) === (this._flushGen | 0) && this._flushDone) return;
    const c = top + vh / 2;
    const dist = (i) => Math.abs(L.vTop[i] + L.vH[i] / 2 - c);
    const want = pagesToMount(L, top, vh, this.perf, this.near);
    let urgent = false;
    let pending = false;
    for (const i of want) {
      if (this.mounted.has(i)) continue;
      pending = true;
      // Priority only. A synchronous decode on the scroll frame freezes the
      // strip for a whole page bitmap — that hitch reads as a seam stutter.
      const high = !urgent && dist(i) <= vh;
      this.mount(i, high);
      if (high) urgent = true;
    }
    this._vis0 = vis0;
    this._vis1 = vis1;
    this._flushGen = this._nearGen | 0;
    this._flushDone = !pending;
  }

  // Start fetches for the next few pages before they enter the mount margin.
  // The element is reused by mount(), so the bitmap is not decoded twice.
  warmAhead(dir) {
    const { strip } = this.r, L = strip.layout;
    const nWarm = this.perf.warm || 0;
    if (!nWarm || !L.n) return;
    const y = strip.scroller.scrollTop, vh = strip.viewH;
    const center = L.findVirtual(y + vh * 0.5);
    const step = dir < 0 ? -1 : 1;
    // The center page has not changed, so the warm set is already the one we want.
    if (this._warmAt === center && this._warmStep === step) return;
    this._warmAt = center;
    this._warmStep = step;
    const want = [];
    for (let k = 1; want.length < nWarm && k < L.n; k++) {
      const i = center + step * k;
      if (i < 0 || i >= L.n) break;
      if (!this.mounted.has(i)) want.push(i);
    }
    const keep = new Set(want);
    const slack = nWarm + 2;
    for (const [i, img] of this.warm) {
      if (keep.has(i)) continue;
      const ahead = step > 0 ? i - center : center - i;
      // A one-page wobble must not cancel a decode and start it again.
      if (ahead > 0 && ahead <= slack) { keep.add(i); continue; }
      img.removeAttribute('src');
      this.warm.delete(i);
    }
    for (const i of want) {
      if (this.warm.has(i)) continue;
      const img = new Image();
      img.className = 'pg'; img.decoding = 'async'; img.draggable = false; img.alt = '';
      if ('fetchPriority' in img) img.fetchPriority = 'low';
      const note = () => this.r.notePageSize(i, img.naturalWidth, img.naturalHeight);
      img.addEventListener('load', note, { once: true });
      img.src = this.url(i);
      if (img.complete && img.naturalWidth > 0) note();
      this.warm.set(i, img);
    }
  }

  takeWarm(i) {
    const img = this.warm.get(i);
    if (!img) return null;
    this.warm.delete(i);
    if (img.complete && !img.naturalWidth) { img.removeAttribute('src'); return null; }
    return img;
  }

  url(i, tries = 0) {
    const { bookId, sig } = this.r.info;
    return `${PAGE_BASE}/${bookId}/${i}?v=${this.perf.variant}&s=${sig}` + (tries ? `&r=${tries}` : '');
  }

  mount(i, urgent = false) {
    if (this.mounted.has(i)) return;
    const box = this.r.strip.ensureBox(i);
    if (!box) return;
    let img = this.takeWarm(i);
    if (!img) {
      img = new Image();
      img.className = 'pg'; img.draggable = false; img.alt = '';
      img.decoding = 'async';
      if ('fetchPriority' in img) img.fetchPriority = urgent ? 'high' : 'auto';
      img.src = this.url(i);
    } else if ('fetchPriority' in img && urgent) {
      img.fetchPriority = 'high';
    }
    // Already-decoded warm bitmaps paint on the first frame. A fade here
    // would show the page fill along the join while the strip is moving.
    if (img.complete && img.naturalWidth > 0) img.classList.add('ready', 'pg-hot');
    const rec = { img, tries: 0 };
    this.mounted.set(i, rec);
    box.append(img);
    this.afterDecode(i, rec);
  }

  afterDecode(i, rec) {
    rec.img.decode().then(() => {
      if (this.mounted.get(i) !== rec) return;           // unmounted meanwhile
      rec.img.classList.add('ready');
      this.checkDims(i, rec.img);
      this.applyCrop(i, rec.img);
    }).catch(() => { if (this.mounted.get(i) === rec) this.onError(i, rec); });
  }

  applyCrop(i, img) {
    const crop = this.r.crop;
    if (!crop?.enabled) {
      applyCropStyle(img, null, false);
      return;
    }
    const { bookId, sig } = this.r.info;
    const key = cropCacheKey(bookId, sig, i);
    let base = crop.cache.get(key);
    if (base === undefined && crop.auto) {
      base = detectCropFromImage(img, crop.detectOpts);
      if (crop.cache.size > 480) crop.cache.delete(crop.cache.keys().next().value);
      crop.cache.set(key, base);
    }
    base = base || { top: 0, right: 0, bottom: 0, left: 0 };
    const insets = mergeCropInsets(base, crop.manualTrim);
    applyCropStyle(img, insets, true);
  }

  refreshCrop() {
    for (const [i, rec] of this.mounted) this.applyCrop(i, rec.img);
  }

  release(i) {
    const rec = this.mounted.get(i);
    if (!rec) return;
    this.mounted.delete(i);
    rec.img.removeAttribute('src');        // cancels an in-flight request and frees the bitmap
    rec.img.remove();
    this.r.strip.pages[i]?.classList.remove('failed');
  }

  async onError(i, rec) {
    const box = this.r.strip.pages[i];
    if (rec.tries < 2) {                   // transient (e.g. 503 cancelled by a jump): retry
      rec.tries++;
      await new Promise(r => setTimeout(r, 400 * rec.tries));
      if (this.mounted.get(i) !== rec) return;
      rec.img.src = this.url(i, rec.tries);
      this.afterDecode(i, rec);
      return;
    }
    // Permanent: ask the protocol WHY (img.onerror gives no body), show it in the placeholder.
    let why = 'failed to load';
    try { const r = await fetch(this.url(i)); if (!r.ok) { const j = await r.json(); why = j.code || why; } } catch {}
    const live = this.r.strip.pages[i];
    if (!live) return;
    live.classList.add('failed'); live.dataset.error = why;   // CSS: .page.failed::after{content:"Page " attr(data-n) " - " attr(data-error)}
    rec.img.remove();
  }

  // Real size differs from what the header said (EXIF-rotated JPEG, unknown dims, lying header)
  checkDims(i, img) {
    this.r.notePageSize(i, img.naturalWidth, img.naturalHeight);
  }

  destroy() {
    this.nearIO.disconnect(); this.farIO.disconnect();
    for (const img of this.warm.values()) img.removeAttribute('src');
    this.warm.clear();
    for (const i of [...this.mounted.keys()]) this.release(i);
  }
}

// ---------------------------------------------------------------- Prefetcher
// Tells Rust which pages the extraction queue should work on. Sends only when the window
// changed, at most every prefetchMinGapMs, with a trailing send so the final position wins.
class Prefetcher {
  constructor(reader) { this.r = reader; this.lastKey = ''; this.pending = null; this.timer = 0; this.lastAt = 0; }

  update(w) {
    const key = `${w.center}:${w.direction}:${w.ahead}:${w.behind}`;
    if (key === this.lastKey) return;
    this.pending = w;
    if (this.timer) return;
    const wait = Math.max(0, CFG.prefetchMinGapMs - (performance.now() - this.lastAt));
    this.timer = setTimeout(() => this.send(), wait);
  }
  send() {
    this.timer = 0;
    const w = this.pending; if (!w) return;
    this.lastKey = `${w.center}:${w.direction}:${w.ahead}:${w.behind}`;
    this.lastAt = performance.now();
    api.setWindow({ bookId: this.r.info.bookId, variant: this.r.perf.variant, ...w }).catch(() => {});
  }
  // Jumps (scrubber commit, chapter click, resume) bypass the throttle: Rust must re-aim
  // the queue BEFORE the <img> requests for the new place arrive.
  jumpNow(w) { clearTimeout(this.timer); this.timer = 0; this.pending = w; this.send(); }
  destroy() { clearTimeout(this.timer); }
}

// ---------------------------------------------------------------- ProgressSaver
// Writes (page, frac) when it changed: 1.5 s after scrolling pauses, but never less often
// than every 4 s during continuous reading. flush() is awaited on close/blur/hide.
export class ProgressSaver {
  constructor(bookId) {
    this.bookId = bookId; this.dirty = null; this.saved = null; this.lastAt = performance.now();
    this.timer = 0; this._reschedAt = 0;
  }

  mark(pos, reachedEnd) {
    const s = this.saved;
    if (!reachedEnd && s && s.page === pos.page && Math.abs(s.frac - pos.frac) < 0.002) return;
    this.dirty = { pos, reachedEnd: !!(reachedEnd || this.dirty?.reachedEnd) };
    const now = performance.now();
    // A fling calls this every frame. The latest position is already in `dirty`;
    // resetting the timer 60 times a second only stole time from the scroll.
    if (this.timer && now < this._reschedAt) return;
    this._reschedAt = now + 80;
    const delay = Math.max(0, Math.min(CFG.saveDebounceMs, this.lastAt + CFG.saveMaxWaitMs - now));
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), delay);
  }
  async flush() {
    clearTimeout(this.timer);
    this.timer = 0;
    const d = this.dirty; if (!d) return;
    this.dirty = null;
    try {
      await api.saveProgress(this.bookId, d.pos, d.reachedEnd);
      this.saved = d.pos; this.lastAt = performance.now();
    } catch (e) { this.dirty = this.dirty ?? d; }          // keep it, next mark/flush retries
  }
}

// ---------------------------------------------------------------- Scrubber
// Track maps linearly to REAL pages. While dragging we only preview (label + 160px thumb);
// nothing is mounted or requested for intermediate pages. The jump happens once, on release.
export class Scrubber {
  constructor(track, thumbImg, label, reader) {
    this.track = track; this.thumb = thumbImg; this.label = label; this.r = reader;
    this.dragging = false; this.thumbTimer = 0;
    this._bag = createListenerBag();
    this._bag.add(track, 'pointerdown', (e) => { this.dragging = true; track.setPointerCapture(e.pointerId); this.move(e); });
    this._bag.add(track, 'pointermove', (e) => { if (this.dragging) this.move(e); });
    this._bag.add(track, 'pointerup', (e) => { if (!this.dragging) return; this.dragging = false; this.r.jumpTo({ page: this.pageAt(e), frac: 0 }); });
  }
  destroy() {
    clearTimeout(this.thumbTimer);
    this._bag?.clear();
    this._bag = null;
  }
  pageAt(e) {
    const n = this.r.strip?.layout?.realPages || 0;
    const rc = this.track.getBoundingClientRect();
    const t = clamp((e.clientX - rc.left) / Math.max(1, rc.width), 0, 1);
    this.track.style.setProperty('--p', String(Math.min(1, Math.max(0, t))));
    return pageFromScrub(t, n);
  }
  move(e) {
    const page = this.pageAt(e), L = this.r.strip.layout, n = L.realPages;
    const txt = pageReadout(page, n).text;
    this.label.textContent = txt;
    this.r.onScrubPreview?.(page, n);
    clearTimeout(this.thumbTimer);                          // debounce: one thumb request per pause
    this.thumbTimer = setTimeout(() => {
      const { bookId, sig } = this.r.info;
      const vi = L.gFirst[page];
      if (vi == null) return;
      this.thumb.src = `${PAGE_BASE}/${bookId}/${vi}?v=160&s=${sig}`;
    }, 60);
  }
  setValue(page, realPages, frac = 0) {                     // from tracker, when not dragging
    if (this.dragging) return;
    const p = String(scrubProgress(page, realPages, frac));
    const txt = pageReadout(page, realPages).text;
    if (this._p === p && this._label === txt) return;
    this._p = p;
    this._label = txt;
    this.track.style.setProperty('--p', p);
    if (this.label.textContent !== txt) this.label.textContent = txt;
  }
}

// ---------------------------------------------------------------- Reader (glue)
export class Reader {
  constructor(host, { onPosition = () => {}, scrubber = null } = {}) {
    this.host = host; this.onPosition = onPosition; this.scrubberEls = scrubber;
    this.strip = new Strip(host);
    this.rtl = false;
    this.params = { widthPct: 100, maxW: Infinity, zoom: 1, gap: 0, endPad: CFG.endPad, spread: false, spreadGap: 8 };
    this.crop = { enabled: false, auto: true, manualTrim: 0, cache: new Map(), detectOpts: {} };
    this.wheelGear = WHEEL_GEAR_DEFAULT;
    this.perfName = 'balanced'; this.perf = PERF.balanced;
    this.info = null; this.fixes = new Map(); this.fixRaf = 0;
    this._keyScroll = null;
    this._glide = null;
    this._glideWrite = false;
    this._glideWrittenY = 0;
    this._glideWrittenX = 0;
    this._wheelGesture = null;
    this._openToken = 0;
    this._zoom = null;          // { live, anchorY, raf } until the frame lays the column out
    this._layoutRaf = 0;
    this._layoutAnchor = 0;
    this._inLayout = false;
    this._fixFull = false;
    this._fixMoved = false;
    this._fixPos = null;
  }

  layoutParams() { return { viewW: this.strip.viewW, ...this.params }; }

  _begin(opts) {
    const perf = opts.perf || 'balanced';
    this.perfName = perf;
    this.perf = PERF[perf] || PERF.balanced;
    this.wheelGear = wheelGear(opts.wheelSpeed);
    Object.assign(this.params, {
      widthPct: clampWidthPct(opts.widthPct ?? 100),
      gap: opts.gap ?? 0,
      spread: !!opts.spread,
    });
  }

  // Synchronous: the boxes exist before this returns. Mode switches call this
  // while the previous surface is still on screen, then unmount that surface.
  _mount(token, startPos) {
    if (token !== this._openToken) throw { code: 'superseded', detail: 'superseded' };
    this.perf = tunePerf(this.perf, this.info?.realPages);
    this.strip.padVh = this.perf.farVh || 5;
    const { dims, src } = this.info, resume = startPos ?? this.info.resume;
    const bookId = this.info.bookId;

    const tDom = performance.now();
    this.strip.build(dims, src);
    const sc = this.strip.scroller, L = this.strip.layout;
    L.compute(this.layoutParams());
    this.strip.sizer.style.width = L.sizerW + 'px';
    this.strip.sizer.style.height = L.sizerH + 'px';
    sc.scrollTop = resume ? L.posToY(resume) : 0;           // exact resume, before any image is requested
    this.imageWindow = new ImageWindow(this, this.perf);    // onBox is live before the first boxes exist
    this.strip.layoutGen = 1;
    this.strip.syncBoxes();
    perfLog('firstBoxes', tDom, { boxes: this.strip.liveCount, pages: L.n });
    this.prefetcher = new Prefetcher(this);
    this.saver = new ProgressSaver(bookId);
    this.tracker = new ViewportTracker(this);
    if (this.scrubberEls) this.scrubber = new Scrubber(...this.scrubberEls, this);

    // Re-aim Rust first, then let the observers fire (first IO callbacks arrive next frame)
    this.prefetcher.jumpNow(this.computeWindow(sc.scrollTop, 1));
    this.tracker.tick();

    // width changes -> relayout with (page, frac) preserved. Height-only changes need nothing.
    // A zoom preview is committed first so the transform and the new column are not stacked.
    let lastW = this.strip.viewW;
    this.ro = new ResizeObserver(() => {
      if (this._inLayout) return;
      const w = this.strip.viewW; if (w === lastW) return; lastW = w;
      this.relayoutNow(0);
    });
    this.ro.observe(sc);

    // Replacing the bag drops the previous open's page/key listeners before new ones attach.
    this._listen?.clear();
    this._listen = createListenerBag();
    this._listen.add(sc, 'wheel', (e) => this.onWheel(e), { passive: false });
    this._listen.add(sc, 'pointerdown', () => { this.stopGlide(); this.stopKeyScroll(); }, { passive: true });
    // Scroll events from our own glide can arrive after the write flag clears.
    // Only a position we did not just apply cancels the chase (user grabbed it).
    this._listen.add(sc, 'scroll', () => {
      if (this._glideWrite || !this._glide) return;
      if (Math.abs(sc.scrollTop - this._glideWrittenY) < 1 && Math.abs(sc.scrollLeft - this._glideWrittenX) < 1) return;
      this.stopGlide();
    }, { passive: true });
    this._listen.add(window, 'keydown', this.keyHandler = (e) => this.onKey(e));
    this._listen.add(document, 'visibilitychange', this.visHandler = () => { if (document.hidden) this.saver.flush(); });
    this._listen.add(window, 'blur', this.blurHandler = () => this.saver.flush());
  }

  // opts: perf, widthPct, gap, startPos ({page,frac}: overrides the saved resume point),
  //       beforeMount(info) -> false (cancel) | {perf} | undefined   (used for the large-book warning)
  async open(bookId, { perf = 'balanced', widthPct = 100, gap = 0, spread = false, startPos = null, beforeMount = null, wheelSpeed = WHEEL_GEAR_DEFAULT, info: knownInfo = null } = {}) {
    const token = ++this._openToken;
    const superseded = () => {
      const err = { code: 'superseded', detail: 'superseded' };
      throw err;
    };
    this._begin({ perf, widthPct, gap, spread, wheelSpeed });
    const tOpen = performance.now();
    let info = knownInfo;
    if (!info) {
      try {
        info = await api.openBook(bookId);          // { bookId, sig, dims, src, realPages, chapters, resume, ... }
      } catch (e) {
        if (token !== this._openToken || e?.detail === 'superseded') superseded();
        throw e;
      }
    }
    if (token !== this._openToken) superseded();
    this.info = info;
    perfLog('openBook', tOpen, { bookId, pages: info?.realPages });
    if (beforeMount) {
      const r = await beforeMount(this.info);
      if (token !== this._openToken) superseded();
      if (r === false) { await api.closeBook(bookId).catch(() => {}); throw { code: 'cancelled' }; }
      if (r?.perf) { this.perfName = r.perf; this.perf = PERF[r.perf] || PERF.balanced; }
    }
    this._mount(token, startPos);
    return this.info;
  }

  // Already-open book: no IPC and no await, so the caller can paint this
  // surface before dropping the previous one.
  prepare(bookId, { perf = 'balanced', widthPct = 100, gap = 0, spread = false, startPos = null, wheelSpeed = WHEEL_GEAR_DEFAULT, info: knownInfo = null } = {}) {
    const token = ++this._openToken;
    this._begin({ perf, widthPct, gap, spread, wheelSpeed });
    if (!knownInfo) throw { code: 'no_info', detail: 'no_info' };
    this.info = knownInfo;
    this._mount(token, startPos);
    return this.info;
  }

  // Which virtual pages should Rust keep warm? Sized in viewport heights, not page counts,
  // so 8000px slices and 300px strips both get sensible windows.
  computeWindow(y, dir) {
    const L = this.strip.layout, vh = this.strip.viewH, p = this.perf;
    const center = L.findVirtual(y + vh * 0.5);
    const ahead  = clamp(L.findVirtual(y + vh * (1 + p.aheadVh)) - center, 1, p.maxAhead);
    const behind = clamp(center - L.findVirtual(Math.max(0, y - vh * p.behindVh)), 0, p.maxBehind);
    return { center, direction: dir >= 0 ? 1 : -1, ahead, behind };
  }

  // ---- common view API (flip.js implements the same surface) ----
  get mode() { return 'scroll'; }
  get layout() { return this.strip.layout; }
  get viewH() { return this.strip.viewH; }
  topPos() { return this.strip.layout.getPosition(this.strip.scroller.scrollTop); }                       // what is saved
  centerPos() { return this.strip.layout.getPosition(this.strip.scroller.scrollTop + this.strip.viewH / 2); }   // what B bookmarks
  stepPage(dir) { const p = this.topPos(); const to = clamp(p.page + dir, 0, this.strip.layout.realPages - 1); this.jumpTo({ page: to, frac: 0 }); }
  refresh() { this.tracker?.tick(); }
  setRtl(on) { this.rtl = !!on; }
  setFit() {                                                                   // "fit to panel"
    this.dismissZoomPreview();
    this.params.zoom = 1;
    this.params.widthPct = 100;
    this.relayoutNow(0);
  }
  keysEnabled = true;

  emitPosition(p) {
    this.onPosition(p);
    this.scrubber?.setValue(p.shownPage, p.realPages, p.shownFrac || 0);
  }

  jumpTo(pos, { smooth = false, atCenter = false } = {}) {   // atCenter: put the position at the viewport CENTER (bookmarks)
    const sc = this.strip.scroller, L = this.strip.layout;
    const y = clamp(L.posToY(pos) - (atCenter ? sc.clientHeight / 2 : 0), 0, sc.scrollHeight - sc.clientHeight);
    const center = L.findVirtual(y + sc.clientHeight * 0.5);
    this.prefetcher.jumpNow({ ...this.computeWindow(y, y >= sc.scrollTop ? 1 : -1), center });
    if (smooth) { this.glideTo(y); return; }
    this.stopGlide();
    if (!sameScroll(sc.scrollTop, y)) {
      this.tracker?.expectJump(y);
      sc.scrollTop = y;
    }
    // Mount the destination in this turn. Waiting for the scroll event left
    // a blank frame between the click and the page.
    if (this.tracker) {
      cancelAnimationFrame(this.tracker.raf);
      this.tracker.tick();
    }
  }

  // Notch scrolling and keyboard page jumps share one chase. The target moves
  // immediately; the viewport eases onto it, including when another notch lands
  // mid-glide. Trackpad pixel streams never enter here.
  glideBy(dx, dy) {
    const sc = this.strip.scroller;
    const maxY = Math.max(0, sc.scrollHeight - sc.clientHeight);
    const maxX = Math.max(0, sc.scrollWidth - sc.clientWidth);
    if (!this._glide) this._glide = { y: sc.scrollTop, x: sc.scrollLeft, tau: 70, last: 0, raf: 0 };
    this._glide.y = clamp(this._glide.y + (dy || 0), 0, maxY);
    this._glide.x = clamp(this._glide.x + (dx || 0), 0, maxX);
    this._glide.tau = glideTauMs(Math.hypot(this._glide.y - sc.scrollTop, this._glide.x - sc.scrollLeft));
    this._kickGlide();
  }

  glideTo(y, x = null) {
    const sc = this.strip.scroller;
    const maxY = Math.max(0, sc.scrollHeight - sc.clientHeight);
    const maxX = Math.max(0, sc.scrollWidth - sc.clientWidth);
    if (!this._glide) this._glide = { y: sc.scrollTop, x: sc.scrollLeft, tau: 70, last: 0, raf: 0 };
    this._glide.y = clamp(y, 0, maxY);
    this._glide.x = x == null ? sc.scrollLeft : clamp(x, 0, maxX);
    this._glide.tau = glideTauMs(Math.abs(this._glide.y - sc.scrollTop));
    this._kickGlide();
  }

  _kickGlide() {
    const g = this._glide;
    if (!g || g.raf) return;
    g.last = performance.now();
    const tick = (now) => {
      const cur = this._glide;
      if (!cur) return;
      const sc = this.strip.scroller;
      const dt = Math.min(48, Math.max(0, now - cur.last));
      cur.last = now;
      const maxY = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const maxX = Math.max(0, sc.scrollWidth - sc.clientWidth);
      cur.y = clamp(cur.y, 0, maxY);
      cur.x = clamp(cur.x, 0, maxX);
      const beforeY = sc.scrollTop;
      const beforeX = sc.scrollLeft;
      const y = glideChase(beforeY, cur.y, dt, cur.tau);
      const x = glideChase(beforeX, cur.x, dt, cur.tau);
      this._glideWrite = true;
      if (y !== beforeY) sc.scrollTop = y;
      if (x !== beforeX) sc.scrollLeft = x;
      this._glideWrittenY = sc.scrollTop;
      this._glideWrittenX = sc.scrollLeft;
      this._glideWrite = false;
      // The engine sometimes keeps an integer scroll offset. Chasing a
      // fraction it will not apply would spin forever.
      if (sc.scrollTop === beforeY && sc.scrollLeft === beforeX && (y !== beforeY || x !== beforeX)) {
        cur.raf = 0; this._glide = null; return;
      }
      if (Math.abs(sc.scrollTop - cur.y) < 0.5 && Math.abs(sc.scrollLeft - cur.x) < 0.5) {
        sc.scrollTop = cur.y; sc.scrollLeft = cur.x;
        this._glideWrittenY = sc.scrollTop;
        this._glideWrittenX = sc.scrollLeft;
        cur.raf = 0; this._glide = null; return;
      }
      cur.raf = requestAnimationFrame(tick);
    };
    g.raf = requestAnimationFrame(tick);
  }

  stopGlide() {
    const g = this._glide;
    if (!g) return;
    cancelAnimationFrame(g.raf);
    this._glide = null;
  }

  // Ctrl+wheel zoom anchored on the pointer. Plain wheel uses the saved gear;
  // gear 1 is the browser's own distance. Auto-scroll and the page keys do not come through here.
  onWheel(e) {
    if (e.ctrlKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      if (!this._zoom) {
        const anchorY = e.clientY - this.strip.scroller.getBoundingClientRect().top;
        this.previewZoom((this.params.zoom || 1) * factor, anchorY);
      } else {
        this.previewZoom(this._zoom.live * factor, this._zoom.anchorY);
      }
      return;
    }
    this.stopKeyScroll();
    const now = e.timeStamp || performance.now();
    // Notch bursts stay notches. classifyWheel alone treats a fast second detent as a trackpad.
    const kind = latchWheelKind(e, this._wheelGesture, now);
    this._wheelGesture = { kind, t: now };
    // Trackpad and other pixel streams keep the platform's own inertia.
    // Multiplying those and calling preventDefault is what made a flick step.
    if (kind !== 'notch') return;
    const d = wheelScrollDelta(e, this.wheelGear, { w: this.strip.viewW, h: this.strip.viewH });
    if (!d) return;
    e.preventDefault();
    this.stopGlide();
    const sc = this.strip.scroller;
    if (typeof sc.scrollBy === 'function') sc.scrollBy(d.dx, d.dy);
    else {
      sc.scrollLeft += d.dx;
      sc.scrollTop += d.dy;
    }
  }
  setWheelSpeed(gear) { this.wheelGear = wheelGear(gear); }

  // Space / PageDown / PageUp. One press eases out across a browser page step
  // in KEY_PAGE_DURATION_MS. A second press, and each OS key-repeat, adds
  // another of those steps onto the in-flight animation. Releasing the key
  // adds nothing: the steps already queued finish on the same curve.
  pressPageKey(plan) {
    const sc = this.strip.scroller;
    const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
    const now = performance.now();
    const cur = this._keyScroll;
    if (cur?.kind === 'page' && cur.dir === plan.dir) {
      cur.phys = extendPageKey(cur.phys, now, max);
      return;
    }
    this.stopKeyScroll();
    this.stopGlide();
    const y = sc.scrollTop;
    const to = clamp(y + plan.dir * plan.distance, 0, max);
    if (to === y) return;
    // A short remainder (end of the book) should not take the full 200ms.
    const span = Math.abs(to - y);
    const hop = Math.max(1, plan.duration * Math.max(span / Math.max(1, plan.distance), 0.4));
    const phys = createPageKey({ y, to, dir: plan.dir, page: plan.distance, duration: hop, now });
    phys.duration = plan.duration;
    const hold = { kind: 'page', dir: plan.dir, key: plan.key, phys, raf: 0 };
    this._keyScroll = hold;
    const tick = (t) => {
      if (this._keyScroll !== hold) return;
      const limit = Math.max(0, this.strip.scroller.scrollHeight - this.strip.scroller.clientHeight);
      const step = stepPageKey(hold.phys, t, limit);
      hold.phys = step.state;
      if (step.y !== this.strip.scroller.scrollTop) this.strip.scroller.scrollTop = step.y;
      if (step.done) { this.stopKeyScroll(); return; }
      hold.raf = requestAnimationFrame(tick);
    };
    hold.raf = requestAnimationFrame(tick);
  }

  beginKeyScroll(key, shift = false) {
    const plan = keyScrollPlan(key, { shift, viewH: this.strip.viewH });
    if (!plan || plan.kind !== 'nudge') return;
    this.stopKeyScroll();
    this.stopGlide();
    const hold = {
      ...plan,
      traveled: 0,
      holding: true,
      stopAt: Infinity,
      raf: 0,
      lastT: performance.now(),
      onUp: null,
    };
    this._keyScroll = hold;
    hold.onUp = (ev) => {
      if (ev.key !== hold.key) return;
      const extra = Math.min(KEY_SOFT_LAND_PX, Math.max(36, hold.pxPerSec * 0.06));
      hold.stopAt = Math.max(hold.minTravel, hold.traveled + extra);
      hold.holding = false;
      window.removeEventListener('keyup', hold.onUp);
      hold.onUp = null;
    };
    window.addEventListener('keyup', hold.onUp);
    const tick = (now) => {
      if (this._keyScroll !== hold) return;
      const dt = Math.min(0.05, Math.max(0, (now - hold.lastT) / 1000));
      hold.lastT = now;
      const sc = this.strip.scroller;
      const remain = hold.holding ? Infinity : (hold.stopAt - hold.traveled);
      const speed = hold.holding ? hold.pxPerSec : keyReleaseSpeed(hold.pxPerSec, remain);
      if (speed <= 0) { this.stopKeyScroll(); return; }
      const before = sc.scrollTop;
      const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
      sc.scrollTop = clamp(before + hold.dir * speed * dt, 0, max);
      hold.traveled += Math.abs(sc.scrollTop - before);
      const atEnd = (hold.dir > 0 && sc.scrollTop >= max - 0.5)
        || (hold.dir < 0 && sc.scrollTop <= 0);
      if (atEnd) { this.stopKeyScroll(); return; }
      hold.raf = requestAnimationFrame(tick);
    };
    hold.raf = requestAnimationFrame(tick);
  }

  stopKeyScroll() {
    const hold = this._keyScroll;
    if (!hold) return;
    this._keyScroll = null;
    cancelAnimationFrame(hold.raf);
    if (hold.onUp) window.removeEventListener('keyup', hold.onUp);
  }
  // Ctrl+wheel, anchored on the pointer. A shorter book lays the column out
  // every frame so the gap stays the configured pixel size. A very long book
  // would relayout a huge scroll height on each notch, so the gesture scales
  // on the compositor and the real column (same gap) lands once the wheel pauses.
  previewZoom(nextZoom, anchorY) {
    const live = clampZoom(nextZoom);
    const heavy = zoomDefersLayout(this.strip?.layout?.n || 0);
    if (!this._zoom) this._zoom = { live, base: this.params.zoom || 1, anchorY, raf: 0, timer: 0, heavy };
    else {
      this._zoom.live = live;
      this._zoom.anchorY = anchorY;
    }
    const z = this._zoom;
    if (z.heavy) {
      const s = zoomPreviewScale(z.base, z.live);
      const sizer = this.strip.sizer;
      sizer.style.transformOrigin = `50% ${zoomOriginY(this.strip.scroller.scrollTop, z.anchorY)}px`;
      sizer.style.transform = s === 1 ? '' : `scale(${s})`;
      sizer.classList.toggle('zoom-live', s !== 1);
      if (!z.timer) z.timer = setTimeout(() => this.flushZoom(), ZOOM_SETTLE_MS);
      return;
    }
    if (!z.raf) z.raf = requestAnimationFrame(() => this.flushZoom());
  }
  flushZoom() {
    const z = this._zoom;
    if (!z) return;
    cancelAnimationFrame(z.raf);
    clearTimeout(z.timer);
    z.raf = 0;
    z.timer = 0;
    this._zoom = null;
    this.clearZoomStyle();
    const anchor = z.anchorY;
    if (z.live !== this.params.zoom) this.params.zoom = z.live;
    if (this._inLayout) return;
    this._inLayout = true;
    try { this.strip.relayout(this.layoutParams(), anchor); }
    finally { this._inLayout = false; }
  }
  clearZoomStyle() {
    const sizer = this.strip?.sizer;
    if (!sizer) return;
    sizer.style.transform = '';
    sizer.style.transformOrigin = '';
    sizer.classList.remove('zoom-live');
  }
  dismissZoomPreview() {
    const z = this._zoom;
    if (!z) return;
    cancelAnimationFrame(z.raf);
    clearTimeout(z.timer);
    this._zoom = null;
    this.clearZoomStyle();
  }
  commitZoom() { this.flushZoom(); }
  relayoutNow(anchorY = 0) {
    if (this._layoutRaf) {
      cancelAnimationFrame(this._layoutRaf);
      this._layoutRaf = 0;
    }
    if (this._zoom) {
      const z = this._zoom;
      cancelAnimationFrame(z.raf);
      clearTimeout(z.timer);
      this._zoom = null;
      this.clearZoomStyle();
      this.params.zoom = z.live;
      anchorY = z.anchorY;
    }
    if (this._inLayout) return;
    this._inLayout = true;
    try { this.strip.relayout(this.layoutParams(), anchorY); }
    finally { this._inLayout = false; }
  }
  queueRelayout(anchorY = 0) {
    this._layoutAnchor = anchorY;
    if (this._layoutRaf) return;
    this._layoutRaf = requestAnimationFrame(() => this.relayoutNow(this._layoutAnchor || 0));
  }
  setZoom(z, anchorY = 0) {
    this.dismissZoomPreview();
    this.params.zoom = clampZoom(z);
    this.relayoutNow(anchorY);
  }
  setWidthPct(pct) { this.params.widthPct = clampWidthPct(pct); this.queueRelayout(0); }
  setGap(px)       { this.params.gap = px; this.relayoutNow(0); }
  setSpread(on, spreadGap = this.params.spreadGap) {
    this.params.spread = !!on;
    this.params.spreadGap = spreadGap;
    this.relayoutNow(0);
  }
  setCrop(opts = {}) {
    Object.assign(this.crop, opts);
    if (opts.enabled === false) this.crop.cache.clear();
    this.imageWindow?.refreshCrop();
  }
  refreshCropAll() { this.imageWindow?.refreshCrop(); }

  // Real pixel size from a decode, including a warm image that is still off screen.
  notePageSize(i, w, h) {
    if (!(w > 0) || !(h > 0)) return;
    const L = this.strip.layout;
    const [cw, ch] = L.dims[i] || [0, 0];
    const known = cw > 0 && ch > 0;
    if (!known || Math.abs((h / w) / (ch / cw) - 1) > 0.01) this.fixDim(i, w, h);
  }

  // Header sizes that arrived after open, one [w, h] per real page.
  applyRealDims(realDims) {
    const n = applyRealPageDims(this.strip.layout, realDims);
    if (n > 0) this.relayoutNow(0);
    return n;
  }

  // Corrections for pages whose real size differs from the header (batched per frame).
  // One page slides the tail. A spread row still recomputes, because the two
  // pages share a height. The anchor is read once, before any of those slides.
  fixDim(i, w, h) {
    const L = this.strip.layout;
    const [cw, ch] = L.dims[i] || [0, 0];
    if (cw === w && ch === h) return;
    if (!this.fixRaf) this._fixPos = L.getPosition(this.strip.scroller.scrollTop);
    L.setDim(i, w, h);
    const g = L.src[i];
    if (L.gFirst[g] === L.gLast[g]) this.fixes.set(g, { page: g, w, h });   // sliced pages: ignore
    if (L.spread) this._fixFull = true;
    else if (!this._fixFull) {
      const col = L.vW[i] || L.colW || 1;
      const nextH = Math.max(1, Math.round(col * (h / w)));
      const delta = L.shiftHeight(i, nextH);
      if (delta) this._fixMoved = true;
    }
    if (this.fixRaf) return;
    this.fixRaf = requestAnimationFrame(() => {
      this.fixRaf = 0;
      const full = this._fixFull;
      const moved = this._fixMoved;
      const pos = this._fixPos;
      this._fixFull = false;
      this._fixMoved = false;
      this._fixPos = null;
      if (full) this.relayoutNow(0);
      else if (moved && pos) {
        const sc = this.strip.scroller;
        const next = L.posToY(pos);
        if (!sameScroll(sc.scrollTop, next)) {
          this.tracker?.expectJump(next);
          sc.scrollTop = next;
        }
        this.strip.commitShift();
      }
      const batch = [...this.fixes.values()]; this.fixes.clear();
      if (batch.length) api.fixDims(this.info.bookId, batch).catch(() => {});
    });
  }

  onKey(e) {
    if (!this.keysEnabled || document.documentElement.dataset.modal === '1') return;     // dialogs own the keyboard
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

    const plan = keyScrollPlan(e.key, { shift: e.shiftKey, viewH: this.strip.viewH });
    if (plan?.kind === 'page') {
      e.preventDefault();
      this.pressPageKey(plan);
      return;
    }
    // Arrow nudges: one velocity for tap and hold. OS repeat must not stack.
    if (plan?.kind === 'nudge') {
      e.preventDefault();
      if (e.repeat) return;
      this.beginKeyScroll(e.key, e.shiftKey);
      return;
    }

    if (e.repeat) return;                                      // don't stack Home/End/side jumps
    const page = this.strip.layout.getPosition(this.strip.scroller.scrollTop).page;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowLeft': {
        const d = rtlPageDelta(e.key, this.rtl);
        if (d) this.jumpTo({ page: page + d, frac: 0 });
        break;
      }
      case 'Home': this.jumpTo({ page: 0, frac: 0 }); break;
      case 'End':  this.jumpTo({ page: this.strip.layout.realPages - 1, frac: 0.9999 }); break;
      default:
        if (e.ctrlKey && (e.key === '+' || e.key === '=')) this.setZoom(this.params.zoom * 1.1);
        else if (e.ctrlKey && e.key === '-') this.setZoom(this.params.zoom / 1.1);
        else if (e.ctrlKey && e.key === '0') this.setZoom(1);
        else return;
    }
    e.preventDefault();
  }

  // Stop input and start the save. The scroller stays until unmount(), so a
  // mode switch can paint the next surface first.
  release({ releaseBook = true } = {}) {
    this._openToken = (this._openToken || 0) + 1;
    this.dismissZoomPreview();
    if (this._layoutRaf) { cancelAnimationFrame(this._layoutRaf); this._layoutRaf = 0; }
    if (this.fixRaf) { cancelAnimationFrame(this.fixRaf); this.fixRaf = 0; }
    this.stopKeyScroll();
    this.stopGlide();
    const flush = this.saver?.flush();
    this.saver = null;
    this._listen?.clear();
    this._listen = null;
    this.scrubber?.destroy();
    this.scrubber = null;
    this.ro?.disconnect();
    this.ro = null;
    this.tracker?.destroy();
    this.tracker = null;
    this.imageWindow?.destroy();
    this.imageWindow = null;
    this.prefetcher?.destroy();
    this.prefetcher = null;
    const closing = releaseBook ? this.info?.bookId : 0;
    return (async () => {
      if (closing) await api.closeBook(closing).catch(() => {});
      await flush;
    })();
  }
  unmount() {
    this.strip?.scroller?.remove();
  }
  async close(opts) {
    const tail = this.release(opts);
    await tail;
    this.unmount();
  }
}

// ---------------------------------------------------------------- boot (reader.html)
// const reader = new Reader(document.getElementById('host'), {
//   onPosition: p => { counter.textContent = `${p.shownPage + 1} / ${p.realPages}`; },
//   scrubber: [track, thumbImg, labelEl],
// });
// await reader.open(Number(new URLSearchParams(location.search).get('book')));
// const win = window.__TAURI__.window.getCurrentWindow();
// await win.onCloseRequested(async (e) => { e.preventDefault(); await reader.close(); await win.destroy(); });
