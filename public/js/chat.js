/* "Ask the Founder": the floating button and chat panel for advisors and investors.
   The whole conversation is stored on the server, so it resumes on every login when the button is clicked. */
(function () {
  'use strict';
  const VG = window.VG;

  const isSheet = (m) => !/^(application\/pdf|image\/)/.test(m.file_mime || '');
  // The file a message carries: a picture shows as a thumbnail, other files as a chip; both open in the viewer.
  const attachment = (m) => {
    if (!m.has_file) return '';
    const src = `/api/files/chat/${m.id}/raw`;
    if (/^image\//.test(m.file_mime || '')) return `<button type="button" class="msg-img" data-chat-file="${m.id}" aria-label="Open ${VG.esc(m.file_name)}"><img src="${src}" alt="${VG.esc(m.file_name)}" loading="lazy" draggable="false"></button>`;
    const kind = isSheet(m) ? ['excel', 'XLS'] : ['pdf', 'PDF'];
    return `<button type="button" class="msg-file" data-chat-file="${m.id}"><span class="kind ${kind[0]}">${kind[1]}</span><span class="mf-t"><b>${VG.esc(m.file_name)}</b><span>${VG.size(m.file_size)} · View or download</span></span></button>`;
  };
  VG.chatOpenFile = (m) => {
    const extra = { download: () => VG.chatDownload(m) };
    if (isSheet(m)) VG.openSheet(m.file_name, `/api/files/chat/${m.id}/sheet`, 'Shared in Ask the Founder · downloads are watermarked', extra);
    else VG.openStored(m.file_name, m.file_mime, `/api/files/chat/${m.id}/raw`, 'Shared in Ask the Founder · downloads are watermarked', extra);
  };

  // ---- Watermarked downloads: the same text as on screen, "<ID> · CONFIDENTIAL · <date>", tiled across the file.
  const markText = () => `${(VG.me && VG.me.uid) || 'VINC Global'} · CONFIDENTIAL · ${new Date().toLocaleDateString('en-IN')}`;
  function tileText(ctx, w, h, text, size) {
    ctx.save();
    ctx.font = `600 ${size}px ui-monospace, "DM Mono", Menlo, monospace`;
    ctx.fillStyle = 'rgba(154, 91, 10, 0.16)';
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-28 * Math.PI / 180);
    const step = ctx.measureText(text).width + size * 4;
    const reach = Math.hypot(w, h);
    for (let y = -reach / 2; y < reach / 2; y += size * 6) for (let x = -reach / 2; x < reach / 2; x += step) ctx.fillText(text, x, y);
    ctx.restore();
  }
  // A small transparent picture of the watermark, tiled behind the cells of a downloaded spreadsheet.
  function sheetTile() {
    const c = document.createElement('canvas'); c.width = 640; c.height = 360;
    tileText(c.getContext('2d'), c.width, c.height, markText(), 20);
    return c.toDataURL('image/png');
  }
  async function stampImage(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => bad(new Error('The picture could not be read.')); i.src = url; });
      const scale = Math.min(1, 4000 / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
      const band = Math.max(18, Math.round(w / 60));
      const c = document.createElement('canvas'); c.width = w; c.height = h + band;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h + band);
      ctx.drawImage(img, 0, 0, w, h);
      tileText(ctx, w, h, markText(), Math.max(14, Math.round(w / 45)));
      ctx.fillStyle = '#5a3f26';
      ctx.font = `${Math.round(band * 0.55)}px system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      const who = VG.me ? `${VG.me.name || VG.me.uid} (${VG.me.uid})` : 'VINC Global';
      ctx.fillText(`Downloaded from VINC Global by ${who} on ${new Date().toLocaleString('en-IN')}. Confidential: do not share.`, 8, h + band / 2, w - 16);
      return await new Promise((ok) => c.toBlob(ok, 'image/png'));
    } finally { URL.revokeObjectURL(url); }
  }
  function save(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  VG.chatDownload = async (m) => {
    const res = await fetch(`/api/files/chat/${m.id}/download`, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(isSheet(m) ? { tile: sheetTile() } : {}),
    });
    if (!res.ok) { let msg = 'The download failed.'; try { msg = (await res.json()).error || msg; } catch { /* not JSON */ } throw new Error(msg); }
    const name = (/filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '') || [])[1] || m.file_name;
    let blob = await res.blob();
    if (/^image\//.test(m.file_mime || '')) blob = await stampImage(blob);
    save(blob, name);
    VG.toast('Downloaded with a watermark carrying your ID.', 'ok');
  };

  // The composer's paperclip: pick one file, show it above the box, hand it to send(). Returns helpers.
  VG.chatAttach = function (form) {
    const input = document.createElement('input');
    input.type = 'file';
    input.hidden = true;
    input.accept = '.pdf,.jpg,.jpeg,.png,.webp,.xlsx,.xlsm,.csv,application/pdf,image/jpeg,image/png,image/webp';
    const clip = document.createElement('button');
    clip.type = 'button';
    clip.className = 'clip';
    clip.setAttribute('aria-label', 'Attach a file');
    clip.title = 'Attach a PDF, image or spreadsheet';
    clip.innerHTML = VG.icon.clip;
    form.prepend(clip);
    form.appendChild(input);
    const chip = document.createElement('div');
    chip.className = 'chat-pick';
    chip.hidden = true;
    form.parentNode.insertBefore(chip, form);
    const max = (VG.maxUploadMb || 25) * 1024 * 1024;
    const paint = () => {
      const f = input.files[0];
      chip.hidden = !f;
      clip.classList.toggle('on', !!f);
      chip.innerHTML = f ? `${VG.icon.clip.replace('<svg', '<svg width="15" height="15"')}<b>${VG.esc(f.name)}</b><span>${VG.size(f.size)}</span><button type="button" aria-label="Remove the file">${VG.icon.x.replace('<svg', '<svg width="14" height="14"')}</button>` : '';
      if (f) chip.querySelector('button').addEventListener('click', () => { input.value = ''; paint(); });
    };
    const take = (file) => {
      if (!file) return;
      if (!/\.(pdf|jpe?g|png|webp|xlsx|xlsm|csv)$/i.test(file.name)) { VG.toast('Attach a PDF, an image (JPG, PNG, WebP) or a spreadsheet (XLSX, CSV).', 'bad'); return; }
      if (file.size > max) { VG.toast(`Files can be up to ${VG.maxUploadMb || 25} MB.`, 'bad'); return; }
      const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files; paint();
    };
    clip.addEventListener('click', () => input.click());
    input.addEventListener('change', () => take(input.files[0]));
    // Drop a file on the conversation, or paste a screenshot into the box.
    const zone = form.parentNode;
    ['dragenter', 'dragover'].forEach((t) => zone.addEventListener(t, (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); zone.classList.add('drop-over'); } }));
    ['dragleave', 'drop'].forEach((t) => zone.addEventListener(t, (e) => { if (t === 'drop' || e.target === zone) zone.classList.remove('drop-over'); }));
    zone.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) { e.preventDefault(); take(e.dataTransfer.files[0]); } });
    form.querySelector('textarea').addEventListener('paste', (e) => {
      const f = [...(e.clipboardData ? e.clipboardData.files : [])][0];
      if (f) { e.preventDefault(); take(f.name && f.name !== 'image.png' ? f : new File([f], `screenshot-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.png`, { type: f.type })); }
    });
    return {
      file: () => input.files[0] || null,
      clear: () => { input.value = ''; paint(); },
      // The request body for a message: JSON for text only, a form when there is a file.
      body: (text) => {
        const f = input.files[0];
        if (!f) return { body: { body: text } };
        const fd = new FormData(); fd.append('body', text); fd.append('file', f);
        return { method: 'POST', form: fd };
      },
    };
  };

  VG.chatThread = function (log, msgs, mySide, { theirName = '' } = {}) {
    // Renders messages into `log`, adding day separators. Returns the last id rendered.
    let lastDay = log.dataset.lastDay || '';
    let lastId = Number(log.dataset.lastId || 0);
    const empty = log.querySelector('.chat-empty');
    if (msgs.length && empty) empty.remove();
    for (const m of msgs) {
      if (m.id <= lastId) continue;
      const day = new Date(m.created_at).toDateString();
      if (day !== lastDay) {
        const sep = document.createElement('div');
        sep.className = 'msg-day';
        sep.textContent = day === new Date().toDateString() ? 'Today' : VG.date(m.created_at);
        log.appendChild(sep);
        lastDay = day;
      }
      const el = document.createElement('div');
      el.className = 'msg ' + (m.sender === mySide ? 'me' : 'them') + (m.has_file ? ' has-file' : '');
      el.innerHTML = `${attachment(m)}${m.body ? `<span class="msg-t">${VG.esc(m.body)}</span>` : ''}<time>${m.sender !== mySide && theirName ? VG.esc(theirName) + ' · ' : ''}${VG.time(m.created_at)}</time>`;
      const fileBtn = el.querySelector('[data-chat-file]');
      if (fileBtn) fileBtn.addEventListener('click', () => VG.chatOpenFile(m));
      log.appendChild(el);
      lastId = m.id;
    }
    log.dataset.lastDay = lastDay;
    log.dataset.lastId = String(lastId);
    return lastId;
  };

  VG.askFounder = function ({ founderName = 'the Founder' } = {}) {
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'ask-fab';
    fab.setAttribute('aria-label', 'Ask the Founder');
    fab.innerHTML = `<span class="face">${VG.icon.chat}</span><span class="txt"><small>Have a question?</small><span><b class="typed"></b><i class="cursor"></i></span></span>`;
    document.body.appendChild(fab);
    const typed = fab.querySelector('.typed');

    // Typing animation on the button label.
    const phrases = ['Ask the Founder', 'Talk to us anytime', 'Ask the Founder'];
    let pi = 0;
    const type = async (text) => {
      if (VG.reducedMotion()) { typed.textContent = text; return; }
      for (let i = typed.textContent.length; i >= 0; i--) { typed.textContent = typed.textContent.slice(0, i); await new Promise((r) => setTimeout(r, 25)); }
      for (let i = 1; i <= text.length; i++) { typed.textContent = text.slice(0, i); await new Promise((r) => setTimeout(r, 55 + Math.random() * 40)); }
    };
    setTimeout(() => type(phrases[0]), 900);
    setInterval(() => { if (!panel) { pi = (pi + 1) % phrases.length; type(phrases[pi]); } }, 16000);

    let panel = null, poll = null, unreadTimer = null;
    const badge = (n) => {
      let b = fab.querySelector('.unread');
      if (!n) { if (b) b.remove(); return; }
      if (!b) { b = document.createElement('span'); b.className = 'unread'; fab.appendChild(b); }
      b.textContent = n > 9 ? '9+' : n;
    };
    const checkUnread = async () => { try { const r = await VG.api('/api/chat/unread'); badge(r.unread); } catch { /* ignore */ } };
    checkUnread();
    unreadTimer = setInterval(() => { if (!panel) checkUnread(); }, 25000);

    const close = () => {
      if (!panel) return;
      clearInterval(poll);
      const p = panel; panel = null;
      p.classList.add('closing');
      setTimeout(() => p.remove(), 220);
      fab.classList.remove('open');
      fab.focus();
    };

    const open = async () => {
      if (panel) return;
      fab.classList.add('open');
      badge(0);
      panel = document.createElement('section');
      panel.className = 'chat-panel';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', 'Ask the Founder');
      panel.innerHTML = `<header class="chat-head">
          <span class="avatar">${VG.icon.chat.replace('<svg', '<svg width="20" height="20"')}</span>
          <div class="who"><b>Ask the Founder</b><span>Messages go straight to ${VG.esc(founderName)}</span></div>
          <button class="x" type="button" aria-label="Close chat">${VG.icon.x.replace('<svg', '<svg width="18" height="18"')}</button>
        </header>
        <div class="chat-log" aria-live="polite"><div class="viewer-loading" style="min-height:200px"><div class="spinner"></div><span>Loading your conversation…</span></div></div>
        <div class="chat-status" hidden></div>
        <form class="chat-form"><label class="sr-only" for="chat-text">Message</label>
          <textarea id="chat-text" rows="1" placeholder="Type your question…" maxlength="4000"></textarea>
          <button type="submit" aria-label="Send">${VG.icon.send}</button></form>`;
      document.body.appendChild(panel);
      const log = panel.querySelector('.chat-log');
      const form = panel.querySelector('form');
      const ta = panel.querySelector('textarea');
      const attach = VG.chatAttach(form);
      panel.querySelector('.x').addEventListener('click', close);
      panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
      ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(140, ta.scrollHeight) + 'px'; });
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });

      const scroll = () => { log.scrollTop = log.scrollHeight; };
      let lastId = 0;
      try {
        const msgs = await VG.api('/api/chat?read=1');
        log.innerHTML = '';
        if (!msgs.length) {
          log.innerHTML = `<div class="chat-empty"><div class="bubbles"><i></i><i></i><i></i></div>
            <b style="font-family:var(--display);font-size:1.2rem">Start a conversation</b>
            <p class="small">Ask anything about VINC, the centre, the numbers or the plan. Your messages are saved, so you can come back to them any time.</p>
            <div class="chat-suggest">
              <button type="button">What are the plans for the first quarter?</button>
              <button type="button">How will the funds be used?</button>
              <button type="button">Can I visit the centre?</button>
            </div></div>`;
          log.querySelectorAll('.chat-suggest button').forEach((b) => b.addEventListener('click', () => { ta.value = b.textContent; ta.focus(); }));
        } else {
          lastId = VG.chatThread(log, msgs, 'advisor', { theirName: founderName });
          const resumed = document.createElement('div');
          resumed.className = 'msg-day';
          resumed.textContent = 'Conversation resumed';
          log.appendChild(resumed);
        }
        scroll();
      } catch (e) { log.innerHTML = `<div class="chat-empty"><p>${VG.esc(e.message)}</p></div>`; }
      ta.focus();

      poll = setInterval(async () => {
        try {
          const msgs = await VG.api(`/api/chat?read=1&after=${lastId}`);
          if (msgs.length) {
            const near = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
            lastId = VG.chatThread(log, msgs, 'advisor', { theirName: founderName });
            if (near) scroll();
          }
        } catch { /* keep polling */ }
      }, 4000);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = ta.value.trim();
        if (!body && !attach.file()) return;
        const send = form.querySelector('[type=submit]');
        ta.value = ''; ta.style.height = 'auto';
        try {
          send.disabled = true; send.classList.add('loading');
          const m = await VG.api('/api/chat', attach.body(body));
          attach.clear();
          lastId = VG.chatThread(log, [m], 'advisor', { theirName: founderName });
          scroll();
        } catch (ex) { VG.toast(ex.message, 'bad'); ta.value = body; }
        finally { send.disabled = false; send.classList.remove('loading'); }
      });
    };

    fab.addEventListener('click', open);
    return { open, close, destroy() { clearInterval(unreadTimer); close(); fab.remove(); } };
  };
})();
