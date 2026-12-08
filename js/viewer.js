// PDF viewer built on PDF.js. Renders pages as canvases, only the ones near the screen.
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const FONTS = new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href;

const MIN_ZOOM = 0.5, MAX_ZOOM = 6, PAD = 16;

export class Viewer {
  constructor(scroller, pagesEl, onPage) {
    this.scroller = scroller;
    this.pagesEl = pagesEl;
    this.onPage = onPage || (() => {});
    this.zoom = 1;
    this.doc = null; this.task = null;
    this.pages = [];
    this.current = 1;
    this.io = null;
    this.ticking = false;

    scroller.addEventListener('scroll', () => {
      if (this.ticking) return;
      this.ticking = true;
      requestAnimationFrame(() => { this.ticking = false; this.updateCurrent(); });
    }, { passive: true });

    // Ctrl + mouse wheel zooms on desktop
    scroller.addEventListener('wheel', e => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      this.setZoom(this.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), { x: e.clientX, y: e.clientY });
    }, { passive: false });

    // Two-finger pinch on phones
    let d0 = 0, z0 = 1, mid = null, ratio = 1;
    const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    scroller.addEventListener('touchstart', e => {
      if (e.touches.length === 2) {
        d0 = dist(e.touches); z0 = this.zoom; ratio = 1;
        mid = { x: (e.touches[0].clientX + e.touches[1].clientX) / 2, y: (e.touches[0].clientY + e.touches[1].clientY) / 2 };
      }
    }, { passive: true });
    scroller.addEventListener('touchmove', e => {
      if (e.touches.length === 2 && d0) {
        ratio = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z0 * dist(e.touches) / d0)) / z0;
        const r = scroller.getBoundingClientRect();
        pagesEl.style.transformOrigin = `${scroller.scrollLeft + mid.x - r.left}px ${scroller.scrollTop + mid.y - r.top}px`;
        pagesEl.style.transform = `scale(${ratio})`;
      }
    }, { passive: true });
    const end = () => {
      if (d0) {
        const m = mid, r = ratio; d0 = 0;
        pagesEl.style.transform = ''; pagesEl.style.transformOrigin = '';
        if (Math.abs(r - 1) > 0.02) this.setZoom(z0 * r, m);
      }
    };
    scroller.addEventListener('touchend', e => { if (e.touches.length < 2) end(); }, { passive: true });
    scroller.addEventListener('touchcancel', end, { passive: true });

    window.addEventListener('resize', () => { if (this.doc && !scroller.hidden) this.layout(); });
  }

  async load(blob) {
    this.close();
    const data = new Uint8Array(await blob.arrayBuffer());
    this.task = pdfjs.getDocument({ data, standardFontDataUrl: FONTS });
    this.doc = await this.task.promise;
    this.pages = [];
    for (let i = 1; i <= this.doc.numPages; i++) {
      const page = await this.doc.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      this.pages.push({ page, w: vp.width, h: vp.height, el: null, canvas: null, task: null, shown: false });
    }
    this.zoom = 1;
    this.current = 1;
    this.scroller.scrollTop = 0; this.scroller.scrollLeft = 0;
    this.build();
    return this.doc.numPages;
  }

  close() {
    if (this.io) this.io.disconnect();
    this.pages.forEach(p => p.task && p.task.cancel());
    this.pagesEl.replaceChildren();
    if (this.task) this.task.destroy();
    this.task = null; this.doc = null; this.pages = [];
  }

  get count() { return this.pages.length; }

  build() {
    this.pagesEl.replaceChildren();
    this.io = new IntersectionObserver(entries => {
      for (const e of entries) {
        const p = this.pages[+e.target.dataset.i];
        if (e.isIntersecting) this.render(p); else this.unrender(p);
      }
    }, { root: this.scroller, rootMargin: '100% 0px' });
    this.pages.forEach((p, i) => {
      const el = document.createElement('div');
      el.className = 'pdf-page'; el.dataset.i = i;
      p.el = el;
      this.pagesEl.appendChild(el);
      this.io.observe(el);
    });
    this.layout();
  }

  cssWidth() { return Math.max(100, (this.scroller.clientWidth - PAD * 2) * this.zoom); }

  layout() {
    const w = this.cssWidth();
    this.pages.forEach(p => {
      p.el.style.width = w + 'px';
      p.el.style.height = (w * p.h / p.w) + 'px';
      if (p.shown) { this.unrender(p); this.render(p); }
    });
  }

  async render(p) {
    if (p.shown) return;
    p.shown = true;
    const cssW = this.cssWidth();
    const factor = Math.max(1, Math.min(window.devicePixelRatio || 1, 3, 4096 / cssW));
    const vp = p.page.getViewport({ scale: (cssW / p.w) * factor });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
    canvas.style.width = '100%'; canvas.style.height = '100%';
    p.canvas = canvas;
    p.task = p.page.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
    try {
      await p.task.promise;
      if (p.shown && p.canvas === canvas) p.el.replaceChildren(canvas);
    } catch (e) { /* cancelled while scrolling - fine */ }
  }

  unrender(p) {
    if (!p.shown) return;
    p.shown = false;
    if (p.task) { p.task.cancel(); p.task = null; }
    if (p.canvas) { p.canvas.width = 0; p.canvas.height = 0; p.canvas = null; }
    p.el.replaceChildren();
  }

  setZoom(z, anchor) {
    z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
    if (!this.doc || Math.abs(z - this.zoom) < 0.001) return;
    const s = this.scroller, r = s.getBoundingClientRect();
    const ax = anchor ? anchor.x - r.left : s.clientWidth / 2;
    const ay = anchor ? anchor.y - r.top : s.clientHeight / 2;
    const k = z / this.zoom;
    const cx = s.scrollLeft + ax, cy = s.scrollTop + ay;
    this.zoom = z;
    this.layout();
    s.scrollLeft = cx * k - ax;
    s.scrollTop = cy * k - ay;
  }
  zoomBy(f) { this.setZoom(this.zoom * f); }
  fit() { this.setZoom(1); this.scroller.scrollLeft = 0; }

  goTo(n) {
    n = Math.min(this.count, Math.max(1, n | 0));
    const p = this.pages[n - 1];
    if (!p) return;
    this.scroller.scrollTop = p.el.offsetTop - PAD / 2;
    this.current = n; this.onPage(n);
  }

  updateCurrent() {
    if (!this.pages.length) return;
    const mid = this.scroller.scrollTop + this.scroller.clientHeight / 3;
    let n = 1;
    for (let i = 0; i < this.pages.length; i++) {
      if (this.pages[i].el.offsetTop <= mid) n = i + 1; else break;
    }
    if (n !== this.current) { this.current = n; this.onPage(n); }
  }
}
