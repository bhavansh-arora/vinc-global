/* New Year look, across the whole portal, for the first week of January (1 to 7 January, India time).
   It switches itself on and off by the date, so nothing needs to be changed afterwards. While it is on:
   a gold shimmer along the top of the page, a "2027" badge on the VINC wordmark, a short burst of
   fireworks the first time someone opens the portal in a browser session, a greeting card (dismissible,
   with a link to the New Year message in News) and, on the landing page, gentle fireworks in the hero.
   Preview it on any date with ?newyear=1 (and turn the preview off with ?newyear=0). */
(function () {
  'use strict';
  const IST = 5.5 * 3600e3;
  const now = new Date(Date.now() + IST);                  // read with getUTC* = the date in India
  const inWindow = now.getUTCMonth() === 0 && now.getUTCDate() <= 7;
  let force = null;
  try {
    const q = new URLSearchParams(location.search).get('newyear');
    if (q === '1' || q === '0') sessionStorage.setItem('vg:ny-force', q);
    force = sessionStorage.getItem('vg:ny-force');
  } catch { /* storage blocked */ }
  if (force === '0' || (!inWindow && force !== '1')) return;

  const year = inWindow || now.getUTCMonth() !== 11 ? now.getUTCFullYear() : now.getUTCFullYear() + 1;
  const root = document.documentElement;
  root.classList.add('ny');
  root.style.setProperty('--ny-year', `"${year}"`);
  const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const store = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch { return null; } return null; };
  const once = (k) => { try { if (sessionStorage.getItem(k)) return false; sessionStorage.setItem(k, '1'); return true; } catch { return true; } };

  const dark = () => root.getAttribute('data-theme') === 'dark' || (root.getAttribute('data-theme') !== 'light' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  const PALETTE = { light: ['#E0961F', '#C9731A', '#D9A93A', '#2A8F84', '#B0406B', '#7A5BC4'], dark: ['#F0B44C', '#FFD98A', '#E8973A', '#3FB3A4', '#D06A93', '#FFFFFF'] };
  let COLORS = PALETTE.light;

  /** Fireworks on a canvas: bursts of sparks that rise, open, fall and fade. */
  function fireworks(canvas, { every = 700, until = Infinity, density = 1 } = {}) {
    const ctx = canvas.getContext('2d');
    let w = 0, h = 0, dpr = 1, raf = 0, last = 0, nextAt = 0, stopped = false;
    const rockets = [], sparks = [];
    const size = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = Math.max(1, w * dpr); canvas.height = Math.max(1, h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    size();
    const onResize = () => size();
    window.addEventListener('resize', onResize);
    COLORS = dark() ? PALETTE.dark : PALETTE.light;
    const launch = () => {
      const x = w * (0.15 + Math.random() * 0.7);
      rockets.push({ x, y: h + 10, vx: (Math.random() - 0.5) * 0.6, vy: -(h * 0.012 + 5 + Math.random() * 2.5), top: h * (0.14 + Math.random() * 0.32), c: COLORS[(Math.random() * COLORS.length) | 0] });
    };
    const burst = (r) => {
      const n = Math.round((46 + Math.random() * 30) * density);
      const speed = 2.2 + Math.random() * 1.8;
      const c2 = COLORS[(Math.random() * COLORS.length) | 0];
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + Math.random() * 0.2;
        const s = speed * (0.55 + Math.random() * 0.5);
        sparks.push({ x: r.x, y: r.y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 1, fade: 0.010 + Math.random() * 0.010, c: Math.random() < 0.7 ? r.c : c2 });
      }
    };
    const frame = (t) => {
      if (stopped) return;
      raf = requestAnimationFrame(frame);
      if (document.hidden) { last = t; return; }
      const dt = Math.min(3, (t - (last || t)) / 16.7); last = t;
      if (t < until && t >= nextAt) { launch(); nextAt = t + every * (0.6 + Math.random() * 0.8); }
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = dark() ? 'lighter' : 'source-over';
      for (let i = rockets.length - 1; i >= 0; i--) {
        const r = rockets[i];
        r.x += r.vx * dt; r.y += r.vy * dt; r.vy += 0.06 * dt;
        ctx.fillStyle = r.c; ctx.beginPath(); ctx.arc(r.x, r.y, 2, 0, Math.PI * 2); ctx.fill();
        if (r.y <= r.top || r.vy >= 0) { burst(r); rockets.splice(i, 1); }
      }
      for (let i = sparks.length - 1; i >= 0; i--) {
        const s = sparks[i];
        s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= 0.985; s.vy = s.vy * 0.985 + 0.035 * dt; s.life -= s.fade * dt;
        if (s.life <= 0) { sparks.splice(i, 1); continue; }
        ctx.globalAlpha = Math.max(0, s.life);
        ctx.fillStyle = s.c; ctx.beginPath(); ctx.arc(s.x, s.y, 1.2 + s.life * 1.3, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (t >= until && !rockets.length && !sparks.length) stop();
    };
    const stop = () => { stopped = true; cancelAnimationFrame(raf); window.removeEventListener('resize', onResize); canvas.dispatchEvent(new Event('fireworks-done')); };
    raf = requestAnimationFrame((t) => { nextAt = t; until = until === Infinity ? Infinity : t + until; frame(t); });
    return { stop, burst: () => { launch(); launch(); } };
  }

  /** A full-screen show, over everything, that clears itself after a few seconds. */
  function show(seconds = 5) {
    if (calm) return;
    const c = document.createElement('canvas');
    c.className = 'ny-show';
    c.setAttribute('aria-hidden', 'true');
    document.body.appendChild(c);
    const fw = fireworks(c, { every: 380, until: seconds * 1000, density: 1.1 });
    c.addEventListener('fireworks-done', () => c.remove());
    setTimeout(() => { fw.stop(); c.remove(); }, (seconds + 5) * 1000);
  }

  function newsLink() {
    if (document.querySelector('.side a[href="#news"]')) return '#news';
    if (document.getElementById('news') && location.pathname === '/') return '#news';
    return '/#news';
  }

  function greeting() {
    if (store(`vg:ny-hide-${year}`) === '1') return;
    const card = document.createElement('aside');
    card.className = 'ny-card';
    card.setAttribute('aria-label', `Happy New Year ${year}`);
    card.innerHTML = `<button type="button" class="ny-spark" title="Fireworks" aria-label="Fireworks">✦</button>
      <span class="ny-pill">Happy New Year ${year}</span><div class="ny-text"><b>Happy New Year ${year}</b><span>Thank you for being part of VINC's journey. Lots of new and exciting updates are coming up.</span>
        <a href="${newsLink()}" class="ny-link">Read our New Year message →</a></div>
      <button type="button" class="ny-x" aria-label="Close">×</button>`;
    document.body.appendChild(card);
    card.querySelector('.ny-x').addEventListener('click', () => { store(`vg:ny-hide-${year}`, '1'); card.classList.add('out'); setTimeout(() => card.remove(), 400); });
    card.querySelector('.ny-spark').addEventListener('click', () => show(3));
    // After a few seconds the card folds into a small pill, so it never sits over the page for long.
    const fold = () => { if (card.isConnected && !card.matches(':hover, :focus-within')) card.classList.add('mini'); };
    let foldTimer = setTimeout(fold, 12000);
    card.addEventListener('mouseleave', () => { clearTimeout(foldTimer); foldTimer = setTimeout(fold, 6000); });
    card.addEventListener('click', (e) => { if (card.classList.contains('mini') && !e.target.closest('.ny-x')) { e.preventDefault(); card.classList.remove('mini'); clearTimeout(foldTimer); foldTimer = setTimeout(fold, 12000); } }, true);
    card.querySelector('.ny-link').addEventListener('click', () => { if (newsLink() === '#news') { const n = document.getElementById('news'); if (n) n.hidden = false; } });
  }

  function heroTouches() {
    const hero = document.querySelector('.hero');
    if (!hero) return;
    const label = hero.querySelector('.hero-copy .label');
    if (label) label.insertAdjacentHTML('beforebegin', `<p class="ny-hero"><span aria-hidden="true">✦</span> Happy New Year ${year} <span aria-hidden="true">✦</span></p>`);
    if (calm) return;
    const c = document.createElement('canvas');
    c.className = 'ny-hero-fw';
    c.setAttribute('aria-hidden', 'true');
    hero.prepend(c);
    let fw = null;
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting && !fw) fw = fireworks(c, { every: 2400, density: 0.75 });
      else if (!e.isIntersecting && fw) { fw.stop(); fw = null; c.getContext('2d').clearRect(0, 0, c.width, c.height); }
    });
    io.observe(hero);
  }

  function start() {
    const strip = document.createElement('div');
    strip.className = 'ny-strip';
    strip.setAttribute('aria-hidden', 'true');
    document.body.appendChild(strip);
    heroTouches();
    greeting();
    if (once(`vg:ny-show-${year}`)) setTimeout(() => show(5), 900);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
  window.VGNewYear = { year, show };
})();
