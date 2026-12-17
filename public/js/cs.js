/* View-only accounts (e.g. the Company Secretary): every published document, and every signed agreement.
   Everything opens in the portal's view-only viewer, watermarked with the viewer's ID. */
(function () {
  'use strict';
  const VG = window.VG;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  const CATS = {
    board_resolutions: 'Board resolutions (BRs)', registration: 'Registration docs', financials: 'Financials',
    reports: 'Reports & decks', legal: 'Legal', general: 'General',
  };
  const VIEWS = {
    documents: ['Documents', 'Everything published in the data room · view only'],
    agreements: ['To sign', 'Agreements VINC has asked you to sign'],
    signed: ['Signed agreements', 'Every agreement signed in the portal · view only'],
    kyc: ['KYC documents', 'Members’ KYC documents · view only'],
    news: ['News', 'Updates from the VINC team'],
    account: ['Account', 'Your login'],
  };
  const STATUS = { executed: ['Signed by both parties', 'ok'], member_signed: ['Signed by the member · awaiting VINC', 'warn'], others: ['Shared copy · waiting for other signers', 'teal'] };
  const statusOf = (a) => (a.status === 'member_signed' && a.joint && !a.joint.complete ? STATUS.others : STATUS[a.status]);
  let me = null, docs = [], signed = [], kyc = [], news = [];
  const KYC_STATUS = { verified: ['Verified', 'ok'], submitted: ['Waiting for review', 'warn'], rejected: ['Rejected', 'bad'] };

  document.addEventListener('DOMContentLoaded', async () => {
    try { me = (await VG.loadMe()).user; } catch { me = null; }
    if (!me) return location.replace('/login');
    if (me.role !== 'viewer' && me.role !== 'observer') return location.replace(me.role === 'admin' ? '/admin' : '/advisor');
    const observer = me.role === 'observer';
    if (observer) {
      // Observers: the documents, and the way to become an advisor.
      ['agreements', 'signed', 'kyc'].forEach((v) => { const a = $(`.side nav a[data-view=${v}]`); if (a) a.remove(); delete VIEWS[v]; });
      VIEWS.documents[1] = 'Documents shared with everyone · view only';
    } else {
      const a = $('.side nav a[data-view=news]'); if (a) a.remove(); delete VIEWS.news;
    }
    $$('[data-ic]').forEach((el) => { el.outerHTML = (VG.icon[el.dataset.ic] || '').replace('<svg', el.closest('.chip') ? '<svg width="14" height="14" style="vertical-align:-2px"' : '<svg'); });
    $('#me-name').textContent = me.name || me.uid;
    $('#me-role').textContent = `${me.uid} · ${me.role === 'observer' ? 'observer' : 'view only'}`;
    $('#me-avatar').textContent = VG.initials(me.name || 'CS');
    $('#app').hidden = false;
    $('#menu-toggle').onclick = () => $('#app').classList.add('nav-open');
    $('#side-scrim').onclick = () => $('#app').classList.remove('nav-open');
    if (me.role === 'observer') { me.kyc_access = false; }
    if (!me.kyc_access) { const tab = $('.side nav a[data-view=kyc]'); if (tab) tab.remove(); delete VIEWS.kyc; }
    [docs, signed, kyc] = await Promise.all([VG.api('/api/cs/documents').catch(() => []), me.role === 'observer' ? [] : VG.api('/api/cs/agreements').catch(() => []), me.kyc_access ? VG.api('/api/cs/kyc').catch(() => []) : []]);
    if ($('[data-count=kyc]')) $('[data-count=kyc]').textContent = kyc.length || '';
    $('[data-count=documents]').textContent = docs.length || '';
    if ($('[data-count=signed]')) $('[data-count=signed]').textContent = signed.length || '';
    if (me.role !== 'observer') countToSign();
    else news = await VG.api('/api/cs/news').catch(() => []);
    window.addEventListener('hashchange', show);
    show();
  });

  async function countToSign() {
    try {
      const d = await VG.api('/api/member/agreements');
      const n = d.agreements.filter((a) => a.status === 'pending' && !a.updating).length;
      $('[data-count=tosign]').textContent = n || '';
    } catch { /* not asked to sign anything */ }
  }

  function show() {
    const [name, sub] = (location.hash || '#documents').slice(1).split('/');
    const view = VIEWS[name] ? name : 'documents';
    $$('.view').forEach((v) => { v.hidden = v.dataset.view !== view; });
    $$('.side nav a').forEach((a) => { if (a.dataset.view === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    $('#view-title').textContent = VIEWS[view][0];
    $('#view-sub').textContent = VIEWS[view][1];
    $('#app').classList.remove('nav-open');
    document.title = `${VIEWS[view][0]} · VINC Global`;
    if (view === 'agreements') {
      VG.memberAgreements.render($('.view[data-view=agreements]'), sub, { onChanged: async () => { countToSign(); signed = await VG.api('/api/cs/agreements').catch(() => signed); $('[data-count=signed]').textContent = signed.length || ''; } });
    } else ({ documents: renderDocs, signed: renderSigned, kyc: renderKyc, news: renderNews, account: renderAccount })[view]();
    window.scrollTo({ top: 0 });
  }
  function renderNews() {
    const el = $('.view[data-view=news]');
    el.innerHTML = `<div class="section-title"><div><h2>News from the lab</h2><p>Milestones, partnerships and updates, newest first.</p></div></div>
      <div class="news-list">${news.map((n) => `<article class="news-item ${n.pinned ? 'pinned' : ''}">
        <div class="nm">${n.tag ? `<span class="chip warn">${VG.esc(n.tag)}</span>` : ''}<span>${VG.date(n.created_at)}</span>${n.pinned ? '<span class="chip teal">Pinned</span>' : ''}</div>
        <h3>${VG.esc(n.title)}</h3>${n.body ? `<p>${VG.esc(n.body)}</p>` : ''}${VG.newsFile(n)}</article>`).join('') || `<div class="card">${empty('news', 'No news yet. The team will post updates here.')}</div>`}</div>`;
    VG.bindNewsFiles(el, news);
  }
  const empty = (icon, text) => `<div class="empty">${VG.icon[icon] || VG.icon.inbox}<p>${VG.esc(text)}</p></div>`;

  // ---------------------------------------------------------------- documents
  // Observers: become an advisor (the full advisor portal, a temporary window and the onboarding agreements).
  function upgradeCard() {
    if (me.role !== 'observer') return '';
    const hours = (VG.settings && VG.settings.temp_access_hours) || 72;
    return `<div class="card upgrade-card"><span class="agr-ic">${VG.icon.spark}</span>
      <div style="flex:1;min-width:220px"><p class="label" style="margin:0 0 2px">Ready to join?</p><h3 style="margin:0 0 4px">Become a VINC advisor</h3>
        <p class="muted small" style="margin:0">Get the full advisor portal: news, KYC, Ask the Founder and your onboarding agreements. You start with a ${hours}-hour window; signing the Advisory Agreement and an investment agreement makes your access permanent.</p></div>
      <button class="btn btn-amber" type="button" data-upgrade>${VG.icon.arrow} Upgrade to advisor</button></div>`;
  }
  async function upgrade() {
    const ok = await VG.confirm('Your login stays the same. You move to the advisor portal, the VINC team is told, and your onboarding agreements are ready to sign.', { title: 'Upgrade to advisor?', ok: 'Upgrade now' });
    if (!ok) return;
    try {
      const r = await VG.api('/api/cs/upgrade', { body: { confirm: true } });
      try { sessionStorage.setItem('vg:intro', '1'); } catch { /* ignore */ }
      VG.toast('You are now an advisor. Opening your portal…', 'ok');
      setTimeout(() => location.assign(r.redirect || '/advisor'), 700);
    } catch (e) { VG.toast(e.message, 'bad'); }
  }
  const bindUpgrade = (el) => el.querySelectorAll('[data-upgrade]').forEach((b) => b.addEventListener('click', upgrade));

  function renderDocs() {
    const el = $('.view[data-view=documents]');
    const cats = [...new Set(docs.map((d) => d.category))];
    el.innerHTML = `${upgradeCard()}<div class="section-title"><div><h2>Data room documents</h2><p>${me.role === 'observer' ? 'Documents the VINC team shares with everyone.' : 'Every document the VINC team has published, including those shared with one member only.'} Each opens here, view only and watermarked with your ID.</p></div></div>
      ${docs.length ? `<div class="cs-bar"><input class="input" id="doc-q" type="search" placeholder="Search titles and descriptions" style="min-height:40px">
        <div class="filters" id="doc-filters"><button class="filter" type="button" aria-pressed="true" data-cat="">All <span class="muted">${docs.length}</span></button>
        ${cats.map((c) => `<button class="filter" type="button" aria-pressed="false" data-cat="${c}">${VG.esc(CATS[c] || c)}</button>`).join('')}</div></div>` : ''}
      <div class="docs" id="doc-grid"></div>`;
    let cat = '';
    const paint = () => {
      const q = ($('#doc-q') ? $('#doc-q').value : '').toLowerCase();
      const list = docs.filter((d) => (!cat || d.category === cat) && (!q || `${d.title} ${d.description || ''}`.toLowerCase().includes(q)));
      $('#doc-grid').innerHTML = list.map((d, i) => `<button type="button" class="doc" data-doc="${d.id}" style="--i:${i}">
          <span class="kind ${d.kind}">${{ pdf: 'PDF', excel: 'XLS', link: 'LINK' }[d.kind]}</span>
          <span class="dm"><b>${VG.esc(d.title)}</b>${d.description ? `<p>${VG.esc(d.description)}</p>` : ''}
            <span class="meta"><span class="chip">${VG.esc(CATS[d.category] || 'General')}</span>${d.audience_uid ? `<span class="chip plum" title="Shared with one member">For ${VG.esc(d.audience_name || d.audience_uid)}</span>` : ''}<span class="muted small">${VG.date(d.created_at)}</span></span></span>
        </button>`).join('') || `<div class="card">${empty('vault', docs.length ? 'Nothing matches that search.' : 'No documents have been published yet.')}</div>`;
      $$('[data-doc]', el).forEach((b) => b.addEventListener('click', () => VG.openDocument(docs.find((x) => String(x.id) === b.dataset.doc))));
    };
    $$('[data-cat]', el).forEach((b) => b.addEventListener('click', () => { cat = b.dataset.cat; $$('[data-cat]', el).forEach((x) => x.setAttribute('aria-pressed', String(x === b))); paint(); }));
    if ($('#doc-q')) $('#doc-q').addEventListener('input', paint);
    bindUpgrade(el);
    paint();
  }

  // ---------------------------------------------------------------- signed agreements
  function renderSigned() {
    const el = $('.view[data-view=signed]');
    el.innerHTML = `<div class="section-title"><div><h2>Signed agreements</h2><p>Every agreement a member has signed. Executed ones carry both signatures and the signature certificate; the others are waiting for VINC to countersign.</p></div></div>
      <div class="card">
        <div class="card-head"><input class="input" id="ag-q" type="search" placeholder="Search a name, VINC ID, document or reference" style="min-height:40px;max-width:360px">
          <div class="filters"><button class="filter" aria-pressed="true" data-f="">All <span class="muted">${signed.length}</span></button><button class="filter" aria-pressed="false" data-f="executed">Executed</button><button class="filter" aria-pressed="false" data-f="member_signed">Awaiting VINC</button></div></div>
        <div id="ag-table"></div></div>`;
    let f = '';
    const paint = () => {
      const q = $('#ag-q').value.toLowerCase();
      const rows = signed.filter((a) => (!f || a.status === f) && (!q || `${a.member.name} ${a.member.uid} ${a.title} ${a.ref}`.toLowerCase().includes(q)));
      $('#ag-table').innerHTML = rows.length ? `<div class="table-wrap"><table class="t"><thead><tr><th>Member</th><th>Agreement</th><th>Status</th><th>Member signed</th><th>VINC signed</th><th></th></tr></thead><tbody>
        ${rows.map((a) => `<tr><td><b>${VG.esc(a.member.name || '—')}</b><div class="muted small mono">${VG.esc(a.member.uid)} · ${VG.esc(a.member.label)}</div></td>
          <td>${VG.esc(a.title)}<div class="muted small mono">${VG.esc(a.ref)}</div></td>
          <td><span class="chip ${statusOf(a)[1]}"><span class="dot"></span>${statusOf(a)[0]}</span>${a.joint ? `<div class="muted small">${a.joint.signed} of ${a.joint.total} signed</div>` : ''}</td>
          <td class="small">${a.member_signed_at ? `${VG.dateTime(a.member_signed_at)}<div class="muted">${VG.esc(a.member_place || '')}</div>` : '—'}</td>
          <td class="small">${a.company_signed_at ? `${VG.dateTime(a.company_signed_at)}<div class="muted">${VG.esc(a.company_place || '')}</div>` : '—'}</td>
          <td><button class="btn btn-soft btn-xs" data-view-ag="${a.id}">${VG.icon.eye.replace('<svg', '<svg width="14" height="14"')} View</button></td></tr>`).join('')}
        </tbody></table></div>` : empty('file', signed.length ? 'Nothing matches that search.' : 'No agreements have been signed yet.');
      $$('[data-view-ag]', el).forEach((b) => b.addEventListener('click', () => {
        const a = signed.find((x) => String(x.id) === b.dataset.viewAg);
        VG.viewer.open({ kind: 'pdf', title: `${a.title} · ${a.ref}`, subtitle: `${a.member.name || a.member.uid} · ${statusOf(a)[0]}`, src: `/api/cs/agreements/${a.id}/pdf` });
      }));
    };
    $$('[data-f]', el).forEach((b) => b.addEventListener('click', () => { f = b.dataset.f; $$('[data-f]', el).forEach((x) => x.setAttribute('aria-pressed', String(x === b))); paint(); }));
    $('#ag-q').addEventListener('input', paint);
    paint();
  }

  // ---------------------------------------------------------------- KYC documents
  function renderKyc() {
    const el = $('.view[data-view=kyc]');
    const people = new Set(kyc.map((k) => k.member_uid)).size;
    el.innerHTML = `<div class="section-title"><div><h2>KYC documents</h2><p>Identity and bank documents uploaded by members${people ? ` (${people} ${people === 1 ? 'member' : 'members'})` : ''}, with where the VINC team's review stands. Each opens here, view only and watermarked with your ID, and every view is recorded.</p></div></div>
      <div class="card">
        <div class="card-head"><input class="input" id="kyc-q" type="search" placeholder="Search a name, VINC ID or document type" style="min-height:40px;max-width:360px">
          <div class="filters"><button class="filter" aria-pressed="true" data-kf="">All <span class="muted">${kyc.length}</span></button><button class="filter" aria-pressed="false" data-kf="verified">Verified</button><button class="filter" aria-pressed="false" data-kf="submitted">Waiting for review</button><button class="filter" aria-pressed="false" data-kf="rejected">Rejected</button></div></div>
        <div id="kyc-table"></div></div>`;
    let f = '';
    const paint = () => {
      const q = $('#kyc-q').value.toLowerCase();
      const rows = kyc.filter((k) => (!f || k.status === f) && (!q || `${k.member_name} ${k.member_uid} ${k.doc_type}`.toLowerCase().includes(q)));
      $('#kyc-table').innerHTML = rows.length ? `<div class="table-wrap"><table class="t"><thead><tr><th>Member</th><th>Document</th><th>Status</th><th>Uploaded</th><th></th></tr></thead><tbody>
        ${rows.map((k) => `<tr><td><b>${VG.esc(k.member_name || '—')}</b><div class="muted small mono">${VG.esc(k.member_uid)} · ${VG.esc(k.member_label)}</div></td>
          <td>${VG.esc(k.doc_type)}<div class="muted small">${VG.esc(k.original_name || '')}${k.size ? ' · ' + VG.size(k.size) : ''}</div></td>
          <td><span class="chip ${(KYC_STATUS[k.status] || ['', ''])[1]}"><span class="dot"></span>${(KYC_STATUS[k.status] || [k.status])[0]}</span>${k.status === 'rejected' && k.remark ? `<div class="muted small">${VG.esc(k.remark)}</div>` : ''}</td>
          <td class="small">${VG.date(k.uploaded_at)}</td>
          <td><button class="btn btn-soft btn-xs" data-kyc="${k.id}">${VG.icon.eye.replace('<svg', '<svg width="14" height="14"')} View</button></td></tr>`).join('')}
        </tbody></table></div>` : empty('id', kyc.length ? 'Nothing matches that search.' : 'No member has uploaded KYC documents yet.');
      $$('[data-kyc]', el).forEach((b) => b.addEventListener('click', () => {
        const k = kyc.find((x) => String(x.id) === b.dataset.kyc);
        VG.openStored(`${k.doc_type} · ${k.member_name || k.member_uid}`, k.mime, `/api/files/kyc/${k.id}/raw`, `${k.member_uid} · ${(KYC_STATUS[k.status] || [k.status])[0]}`);
      }));
    };
    $$('[data-kf]', el).forEach((b) => b.addEventListener('click', () => { f = b.dataset.kf; $$('[data-kf]', el).forEach((x) => x.setAttribute('aria-pressed', String(x === b))); paint(); }));
    $('#kyc-q').addEventListener('input', paint);
    paint();
  }

  // ---------------------------------------------------------------- account
  function renderAccount() {
    const el = $('.view[data-view=account]');
    el.innerHTML = `<div class="grid grid-2" style="align-items:start">
      <div class="card"><h3>Your access</h3>
        <div class="table-wrap"><table class="t"><tbody>
          <tr><th>Name</th><td>${VG.esc(me.name || '—')}</td></tr>
          <tr><th>VINC ID</th><td class="mono">${VG.esc(me.uid)}</td></tr>
          ${me.role === 'observer' ? '<tr><th>Role</th><td>Observer</td></tr>' : `<tr><th>Designation</th><td>${VG.esc(me.organisation || '—')}</td></tr>`}
          <tr><th>Access</th><td>${me.role === 'observer' ? 'View only: documents shared with everyone, and news from the VINC team' : `View only: documents, signed agreements${me.kyc_access ? ' and members’ KYC documents' : ''}; you sign the agreements VINC sends you`}</td></tr></tbody></table></div>
        <p class="muted small" style="margin:12px 0 0">You can read everything here but cannot change, download or send anything. Each document you open is recorded.</p>
        ${me.role === 'observer' ? `<label class="switch" style="margin-top:16px"><input type="checkbox" id="email-updates" ${me.email_updates !== false ? 'checked' : ''}><span class="track" aria-hidden="true"></span>
          <span><b>Email me the news</b><br><span class="muted small">An email${me.email ? ` to <b>${VG.esc(me.email)}</b>` : ''} whenever the VINC team posts an update.</span></span></label>` : ''}</div>
      <form class="card" id="pwd-form"><h3>Change password</h3>
        <label class="field"><span>Current password</span><div class="pwd-wrap"><input class="input" type="password" name="current" autocomplete="current-password" required><button type="button"></button></div></label>
        <label class="field"><span>New password</span><div class="pwd-wrap"><input class="input" type="password" name="next" autocomplete="new-password" required><button type="button"></button></div></label>
        <label class="field"><span>Confirm new password</span><div class="pwd-wrap"><input class="input" type="password" name="confirm" autocomplete="new-password" required><button type="button"></button></div></label>
        <p class="form-error" id="pwd-err"></p>
        <button class="btn btn-primary" type="submit">Change password</button></form></div>`;
    if (me.role === 'observer') { el.insertAdjacentHTML('afterbegin', upgradeCard()); bindUpgrade(el); }
    const upd = $('#email-updates', el);
    if (upd) upd.addEventListener('change', async (e) => {
      try {
        const u = await VG.api('/api/cs/prefs', { method: 'PATCH', body: { email_updates: e.target.checked } });
        me.email_updates = u.email_updates;
        VG.toast(u.email_updates ? 'You will get the news by email.' : 'News emails turned off.', 'ok');
      } catch (ex) { e.target.checked = !e.target.checked; VG.toast(ex.message, 'bad'); }
    });
    VG.bindPasswords(el);
    $('#pwd-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.currentTarget));
      $('#pwd-err').textContent = '';
      if (f.next !== f.confirm) { $('#pwd-err').textContent = 'The new passwords do not match.'; return; }
      await VG.busy(e.currentTarget.querySelector('[type=submit]'), async () => {
        try { await VG.api('/api/auth/password', { body: { current: f.current, next: f.next } }); VG.toast('Password changed.', 'ok'); e.target.reset(); }
        catch (ex) { $('#pwd-err').textContent = ex.message; }
      });
    });
  }
})();
