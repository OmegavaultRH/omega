/**
 * Native-app gestures for the phone layout of the web app (no library, touch only, off with reduced motion where it
 * matters):
 *  - drag a bottom sheet down to close it (from its handle / header, or from anywhere while its body is at the top);
 *  - swipe left / right between the bottom tabs;
 *  - pull down at the top of a page to refresh its data.
 * Every gesture ignores touches that start in inputs, sliders, horizontally scrolling rows or anything marked
 * `data-noswipe`, so typing, segment pickers and carousels keep working.
 */

const NO_SWIPE = 'input, textarea, select, button[role="slider"], [role="slider"], [contenteditable], [data-noswipe], .om-tabs__list, .w-seg, .g-seg, canvas, video, pre';

function scrollsSideways(el: Element | null): boolean {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 2) {
      const ox = getComputedStyle(n).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
  }
  return false;
}

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Drag any open bottom sheet (`dialog.om-dialog--sheet`) down to close it. Returns the cleanup. */
export function installSheetDrag(): () => void {
  let sheet: HTMLDialogElement | null = null;
  let body: HTMLElement | null = null;
  let y0 = 0;
  let t0 = 0;
  let dy = 0;
  let active = false;

  const start = (e: TouchEvent) => {
    const t = e.target as Element | null;
    const d = t?.closest?.('dialog.om-dialog--sheet[open]') as HTMLDialogElement | null;
    if (!d || e.touches.length !== 1 || t!.closest(NO_SWIPE)) return;
    const inner = d.querySelector('.om-dialog__inner') as HTMLElement | null;
    body = d.querySelector('.om-dialog__body') as HTMLElement | null;
    const top = inner?.getBoundingClientRect().top ?? 0;
    const y = e.touches[0]!.clientY;
    const onHandle = !!t!.closest('.om-dialog__h') || y - top < 44;
    const scrolled = [body, inner].some((n) => n && n.scrollTop > 0);
    if (!onHandle && scrolled) return;
    sheet = d;
    y0 = y;
    t0 = performance.now();
    dy = 0;
    active = false;
  };
  const move = (e: TouchEvent) => {
    if (!sheet) return;
    dy = Math.max(0, e.touches[0]!.clientY - y0);
    if (!active && dy < 6) return;
    active = true;
    if (e.cancelable) e.preventDefault();
    sheet.style.transition = 'none';
    sheet.style.transform = `translateY(${dy}px)`;
  };
  const end = () => {
    const d = sheet;
    sheet = null;
    if (!d) return;
    const v = dy / Math.max(1, performance.now() - t0);
    d.style.transition = reduced() ? 'none' : 'transform 220ms cubic-bezier(.2,.8,.2,1)';
    if (active && (dy > 110 || v > 0.7)) {
      d.style.transform = `translateY(${Math.max(dy, d.getBoundingClientRect().height)}px)`;
      // Same path as Esc: the Dialog component listens for `cancel` and calls its onClose.
      window.setTimeout(() => {
        d.dispatchEvent(new Event('cancel', { cancelable: true }));
        d.style.transform = '';
        d.style.transition = '';
      }, reduced() ? 0 : 180);
    } else {
      d.style.transform = '';
      window.setTimeout(() => (d.style.transition = ''), 240);
    }
    active = false;
  };
  document.addEventListener('touchstart', start, { passive: true });
  document.addEventListener('touchmove', move, { passive: false });
  document.addEventListener('touchend', end);
  document.addEventListener('touchcancel', end);
  return () => {
    document.removeEventListener('touchstart', start);
    document.removeEventListener('touchmove', move);
    document.removeEventListener('touchend', end);
    document.removeEventListener('touchcancel', end);
  };
}

/** Swipe left / right on the page to move between the bottom tabs. `go(+1 | -1)` is called; returns the cleanup. */
export function installTabSwipe(target: HTMLElement, go: (dir: 1 | -1) => void): () => void {
  let x0 = 0;
  let y0 = 0;
  let t0 = 0;
  let ok = false;
  const start = (e: TouchEvent) => {
    const t = e.target as Element | null;
    ok = e.touches.length === 1 && !t?.closest(NO_SWIPE) && !scrollsSideways(t) && !document.querySelector('dialog[open]');
    if (!ok) return;
    x0 = e.touches[0]!.clientX;
    y0 = e.touches[0]!.clientY;
    t0 = performance.now();
    // Leave the screen edges to the browser's own back / forward swipe.
    if (x0 < 24 || x0 > window.innerWidth - 24) ok = false;
  };
  const end = (e: TouchEvent) => {
    if (!ok) return;
    ok = false;
    const p = e.changedTouches[0]!;
    const dx = p.clientX - x0;
    const dy = p.clientY - y0;
    const fast = performance.now() - t0 < 600;
    if (fast && Math.abs(dx) > 70 && Math.abs(dx) > 2.2 * Math.abs(dy)) go(dx < 0 ? 1 : -1);
  };
  target.addEventListener('touchstart', start, { passive: true });
  target.addEventListener('touchend', end);
  return () => {
    target.removeEventListener('touchstart', start);
    target.removeEventListener('touchend', end);
  };
}

/**
 * Pull down at the very top of the page to refresh. `indicator` gets `--pull` (0…1) while pulling and the class
 * `is-refreshing` for a moment after release past the threshold. Returns the cleanup.
 */
export function installPullToRefresh(target: HTMLElement, indicator: HTMLElement, refresh: () => void): () => void {
  const LIMIT = 72;
  let y0 = 0;
  let pull = 0;
  let on = false;
  const set = (p: number) => {
    indicator.style.setProperty('--pull', String(p));
    indicator.classList.toggle('is-pulling', p > 0);
  };
  const start = (e: TouchEvent) => {
    const t = e.target as Element | null;
    on = window.scrollY <= 0 && e.touches.length === 1 && !t?.closest(NO_SWIPE) && !document.querySelector('dialog[open]');
    y0 = e.touches[0]?.clientY ?? 0;
    pull = 0;
  };
  const move = (e: TouchEvent) => {
    if (!on) return;
    const dy = e.touches[0]!.clientY - y0;
    if (dy <= 0 || window.scrollY > 0) {
      if (pull) set(0);
      pull = 0;
      return;
    }
    pull = Math.min(1.25, dy / 2 / LIMIT);
    set(Math.min(1, pull));
  };
  const end = () => {
    if (!on) return;
    on = false;
    if (pull >= 1) {
      indicator.classList.add('is-refreshing');
      refresh();
      window.setTimeout(() => {
        indicator.classList.remove('is-refreshing');
        set(0);
      }, 900);
    } else set(0);
    pull = 0;
  };
  target.addEventListener('touchstart', start, { passive: true });
  target.addEventListener('touchmove', move, { passive: true });
  target.addEventListener('touchend', end);
  target.addEventListener('touchcancel', end);
  return () => {
    target.removeEventListener('touchstart', start);
    target.removeEventListener('touchmove', move);
    target.removeEventListener('touchend', end);
    target.removeEventListener('touchcancel', end);
  };
}
