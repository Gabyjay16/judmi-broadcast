/* Judmi Broadcast — Control Dashboard (vanilla JS, no build step) */
(() => {
  'use strict';

  const LS = {
    url: 'judmi_api_url',
    secret: 'judmi_api_secret',
    session: 'judmi_session',
  };

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  const fmtDate = (v) => {
    if (!v) return '—';
    const d = new Date(v.endsWith('Z') ? v : v + 'Z');
    return isNaN(d) ? v : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  };

  const state = {
    apiUrl: localStorage.getItem(LS.url) || '',
    apiSecret: localStorage.getItem(LS.secret) || '',
    session: '',
    me: null,
    settings: null,
    messages: [],
    pages: [],
    logs: [],
    payments: [],
    selectedPlan: '',
  };

  /* --------------------------------------------------------------------- */
  /* API                                                                    */
  /* --------------------------------------------------------------------- */

  function authHeader() {
    const token = state.session || state.apiSecret;
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  async function api(path, opts = {}) {
    if (!state.apiUrl) throw new Error('Worker API URL is not configured.');
    const headers = { ...authHeader(), ...(opts.headers || {}) };
    let body = opts.body;
    if (body && !(body instanceof FormData) && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(state.apiUrl.replace(/\/+$/, '') + path, { ...opts, headers, body });
    } catch {
      throw new Error('Cannot reach the Worker API. Check your connection and Worker URL.');
    }
    let data = {};
    try { data = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok) {
      if (res.status === 401 && path !== '/api/settings') {
        state.session = '';
        localStorage.removeItem(LS.session);
        showAuth('Your session expired. Please sign in again.');
      }
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.code = data.code;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let toastTimer;
  function toast(message, kind = '') {
    const el = $('toast');
    el.textContent = message;
    el.className = `toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast'; }, 3500);
  }

  function fail(err) {
    toast(err.message || 'Something went wrong', 'error');
    console.error(err);
  }

  /* --------------------------------------------------------------------- */
  /* Screen / auth flow                                                     */
  /* --------------------------------------------------------------------- */

  function hideAllScreens() {
    ['setup-screen', 'auth-screen', 'paywall', 'dashboard', 'topbar'].forEach((id) => $(id).hidden = true);
  }

  function showSetup() {
    hideAllScreens();
    $('setup-screen').hidden = false;
  }

  function showAuth(message) {
    hideAllScreens();
    $('auth-screen').hidden = false;
    $('auth-error').textContent = message || '';
    $('auth-error').hidden = !message;
  }

  function showShell() {
    hideAllScreens();
    $('topbar').hidden = false;
    const u = state.me?.user;
    const chip = $('user-chip');
    if (u) {
      chip.innerHTML = `${u.picture ? `<img src="${esc(u.picture)}" alt="" />` : ''}<span>${esc(u.name || u.email)}</span>`;
    } else {
      chip.textContent = 'Service key';
    }
    const admin = Boolean(state.me?.isAdmin);
    document.querySelectorAll('.admin-only').forEach((el) => el.hidden = !admin);
    document.querySelectorAll('.admin-only-col').forEach((el) => el.hidden = !admin);
    if (!admin && $('tabs').querySelector('.tab.active')?.dataset.tab === 'admin') {
      switchTab('messages');
    }
    if (!state.me?.canUseFeatures) {
      $('paywall').hidden = false;
      renderPaywall();
    } else {
      $('dashboard').hidden = false;
      loadDashboard();
    }
  }

  function extractSessionFromHash() {
    const hash = location.hash.replace(/^#/, '');
    if (!hash) return;
    const params = new URLSearchParams(hash);
    const session = params.get('session');
    if (session) {
      state.session = session;
      localStorage.setItem(LS.session, session);
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  async function boot() {
    extractSessionFromHash();
    state.session = localStorage.getItem(LS.session) || '';
    if (!state.apiUrl) return showSetup();
    try {
      state.me = await api('/api/me');
      state.settings = state.me.settings;
      showShell();
    } catch (err) {
      if (err.status === 401) return; // showAuth already called
      showSetup();
      toast(err.message, 'error');
    }
  }

  /* --------------------------------------------------------------------- */
  /* Tabs                                                                   */
  /* --------------------------------------------------------------------- */

  function switchTab(tab) {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tab}`));
    if (tab === 'messages') loadMessages();
    if (tab === 'pages') { loadMessages(); loadPages(); }
    if (tab === 'logs') loadLogs();
    if (tab === 'admin') loadAdmin();
  }

  async function loadDashboard() {
    const active = $('tabs').querySelector('.tab.active')?.dataset.tab || 'messages';
    switchTab(active);
    if (state.me?.isAdmin) $('settings-form').reset();
    if (state.me?.isAdmin) loadAdminSettings();
  }

  /* --------------------------------------------------------------------- */
  /* Payment wall                                                           */
  /* --------------------------------------------------------------------- */

  function renderPaywall() {
    const s = state.settings || {};
    $('pay-phone').textContent = s.payment_phone || '681597837';
    $('pay-instructions').textContent = s.payment_instructions || '';
    const plans = [
      s.weekly_enabled ? { key: 'weekly', label: 'Weekly', price: s.weekly_price } : null,
      s.monthly_enabled ? { key: 'monthly', label: 'Monthly', price: s.monthly_price } : null,
    ].filter(Boolean);

    if (!plans.some((p) => p.key === state.selectedPlan)) state.selectedPlan = plans[0]?.key || '';
    $('plan-options').innerHTML = plans.length
      ? plans.map((p) => `
          <label class="plan-option ${p.key === state.selectedPlan ? 'selected' : ''}">
            <input type="radio" name="plan" value="${p.key}" ${p.key === state.selectedPlan ? 'checked' : ''} />
            <strong>${p.label}</strong><br/>
            <span class="plan-price">${esc(s.currency || '')} ${esc(p.price || '0')}</span>
          </label>`).join('')
      : '<p class="muted">Payment plans are currently being configured by the admin. Please check back shortly.</p>';

    document.querySelectorAll('input[name="plan"]').forEach((input) => {
      input.addEventListener('change', () => {
        state.selectedPlan = input.value;
        $('plan-options').querySelectorAll('.plan-option').forEach((el) => el.classList.remove('selected'));
        input.closest('.plan-option').classList.add('selected');
      });
    });

    const banner = $('pay-status-banner');
    const status = state.me?.user?.access_status;
    if (status === 'pending' || status === 'suspended') {
      banner.className = 'banner pending';
      banner.textContent = status === 'suspended'
        ? 'Your access is suspended. Contact the admin or submit a new payment proof.'
        : 'Payment proof submitted — waiting for admin approval. You can submit another screenshot if needed.';
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
    loadMyPayments();
  }

  async function loadMyPayments() {
    try {
      const { payments } = await api('/api/payments');
      state.payments = payments;
      $('my-payments').innerHTML = payments.length
        ? payments.map((p) => `
            <div class="item">
              <div class="item-head">
                <span class="item-title">${esc(p.plan)} plan — ${esc(p.currency || '')} ${esc(p.amount || '')}</span>
                <span class="badge ${esc(p.status)}">${esc(p.status)}</span>
              </div>
              <div class="item-meta">Submitted ${fmtDate(p.created_at)} · Paid to ${esc(p.payment_phone || '')}${p.admin_note ? ` · Admin note: ${esc(p.admin_note)}` : ''}</div>
              <div class="item-actions"><button class="btn small ghost" data-proof-id="${p.id}">View screenshot</button></div>
            </div>`).join('')
        : '<p class="muted small">No payment submissions yet.</p>';
      bindProofButtons($('my-payments'));
    } catch (err) { fail(err); }
  }

  function bindProofButtons(root) {
    root.querySelectorAll('[data-proof-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const { screenshot } = await api(`/api/payments/${btn.dataset.proofId}/screenshot`);
          openImage(screenshot);
        } catch (err) { fail(err); }
      });
    });
  }

  function openImage(src) {
    $('image-preview').src = src;
    $('image-modal').hidden = false;
  }

  /* --------------------------------------------------------------------- */
  /* Saved Messages                                                         */
  /* --------------------------------------------------------------------- */

  async function loadMessages() {
    try {
      const { messages } = await api('/api/messages');
      state.messages = messages;
      $('msg-list').innerHTML = messages.length
        ? messages.map((m) => `
            <div class="item">
              <div class="item-head">
                <span class="item-title">${esc(m.title || 'Untitled message')}</span>
                ${state.me?.isAdmin ? `<span class="item-meta">${esc(m.user_email || '')}</span>` : ''}
              </div>
              <div class="item-body">${esc(m.body)}</div>
              <div class="item-meta">Created ${fmtDate(m.created_at)}</div>
              <div class="item-actions">
                <button class="btn small ghost" data-edit-msg="${m.id}">Edit</button>
                <button class="btn small danger" data-del-msg="${m.id}">Delete</button>
              </div>
            </div>`).join('')
        : '<p class="empty">No saved messages yet. Create one on the left.</p>';

      $('msg-list').querySelectorAll('[data-edit-msg]').forEach((b) => b.addEventListener('click', () => editMessage(Number(b.dataset.editMsg))));
      $('msg-list').querySelectorAll('[data-del-msg]').forEach((b) => b.addEventListener('click', () => deleteMessage(Number(b.dataset.delMsg))));
      fillMessageDropdown();
    } catch (err) { fail(err); }
  }

  function resetMessageForm() {
    $('msg-id').value = '';
    $('msg-title').value = '';
    $('msg-body').value = '';
    $('msg-form-title').textContent = 'New Message';
    $('btn-msg-save').textContent = 'Save Message';
    $('btn-msg-cancel').hidden = true;
  }

  function editMessage(id) {
    const m = state.messages.find((x) => x.id === id);
    if (!m) return;
    $('msg-id').value = m.id;
    $('msg-title').value = m.title || '';
    $('msg-body').value = m.body;
    $('msg-form-title').textContent = 'Edit Message';
    $('btn-msg-save').textContent = 'Update Message';
    $('btn-msg-cancel').hidden = false;
    $('msg-body').focus();
  }

  async function deleteMessage(id) {
    if (!confirm('Delete this saved message?')) return;
    try {
      await api(`/api/messages/${id}`, { method: 'DELETE' });
      toast('Message deleted', 'success');
      if (Number($('msg-id').value) === id) resetMessageForm();
      loadMessages();
    } catch (err) { fail(err); }
  }

  /* --------------------------------------------------------------------- */
  /* Target Pages                                                           */
  /* --------------------------------------------------------------------- */

  function fillMessageDropdown() {
    const select = $('page-message');
    const prev = select.value;
    select.innerHTML = state.messages.length
      ? state.messages.map((m) => `<option value="${m.id}">${esc(m.title || m.body.slice(0, 48))}${state.me?.isAdmin ? ` (${esc(m.user_email || '')})` : ''}</option>`).join('')
      : '<option value="">Create a saved message first</option>';
    if (prev && state.messages.some((m) => String(m.id) === prev)) select.value = prev;
  }

  async function loadPages() {
    try {
      const { pages } = await api('/api/pages');
      state.pages = pages;
      $('page-list').innerHTML = pages.length
        ? pages.map((p) => `
            <div class="item">
              <div class="item-head">
                <div>
                  <div class="item-title">${esc(p.page_name || p.page_url)}</div>
                  <div class="item-meta"><a href="${esc(p.page_url)}" target="_blank" rel="noopener noreferrer">${esc(p.page_url)}</a></div>
                </div>
                <span class="badge ${p.is_active ? 'active' : 'paused'}">${p.is_active ? 'Active' : 'Paused'}</span>
              </div>
              <div class="item-meta">Message: ${esc(p.message_title || 'None')}${state.me?.isAdmin && p.user_email ? ` · Owner: ${esc(p.user_email)}` : ''}</div>
              <div class="item-actions">
                <button class="btn small ghost" data-toggle-page="${p.id}">${p.is_active ? 'Pause' : 'Activate'}</button>
                <button class="btn small ghost" data-edit-page="${p.id}">Edit</button>
                <button class="btn small danger" data-del-page="${p.id}">Delete</button>
              </div>
            </div>`).join('')
        : '<p class="empty">No target pages yet. Add a Facebook Page on the left.</p>';

      $('page-list').querySelectorAll('[data-toggle-page]').forEach((b) => b.addEventListener('click', () => {
        const p = state.pages.find((x) => x.id === Number(b.dataset.togglePage));
        if (p) togglePage(p);
      }));
      $('page-list').querySelectorAll('[data-edit-page]').forEach((b) => b.addEventListener('click', () => editPage(Number(b.dataset.editPage))));
      $('page-list').querySelectorAll('[data-del-page]').forEach((b) => b.addEventListener('click', () => deletePage(Number(b.dataset.delPage))));
    } catch (err) { fail(err); }
  }

  function resetPageForm() {
    $('page-id').value = '';
    $('page-name').value = '';
    $('page-url').value = '';
    $('page-active').checked = true;
    $('page-form-title').textContent = 'Add Target Page';
    $('btn-page-save').textContent = 'Save Target Page';
    $('btn-page-cancel').hidden = true;
    fillMessageDropdown();
  }

  function editPage(id) {
    const p = state.pages.find((x) => x.id === id);
    if (!p) return;
    $('page-id').value = p.id;
    $('page-name').value = p.page_name || '';
    $('page-url').value = p.page_url || '';
    $('page-active').checked = Boolean(p.is_active);
    fillMessageDropdown();
    if (p.message_id) $('page-message').value = String(p.message_id);
    $('page-form-title').textContent = 'Edit Target Page';
    $('btn-page-save').textContent = 'Update Target Page';
    $('btn-page-cancel').hidden = false;
    $('page-name').focus();
  }

  async function togglePage(p) {
    try {
      await api(`/api/pages/${p.id}`, { method: 'PUT', body: { is_active: p.is_active ? 0 : 1 } });
      toast(p.is_active ? 'Page paused' : 'Page activated', 'success');
      loadPages();
    } catch (err) { fail(err); }
  }

  async function deletePage(id) {
    if (!confirm('Delete this target page and its comment history?')) return;
    try {
      await api(`/api/pages/${id}`, { method: 'DELETE' });
      toast('Target page deleted', 'success');
      if (Number($('page-id').value) === id) resetPageForm();
      loadPages();
    } catch (err) { fail(err); }
  }

  /* --------------------------------------------------------------------- */
  /* Activity Logs                                                          */
  /* --------------------------------------------------------------------- */

  function logsTableHTML(logs, admin = false) {
    if (!logs.length) return `<tr><td colspan="${admin ? 5 : 4}" class="empty">No commented posts yet.</td></tr>`;
    return logs.map((l) => `
      <tr>
        <td>${esc(fmtDate(l.commented_at))}</td>
        ${admin ? `<td>${esc(l.user_email || '—')}</td>` : ''}
        <td>${esc(l.page_name || '—')}<div class="item-meta"><a href="${esc(l.page_url || '#')}" target="_blank" rel="noopener noreferrer">Page</a></div></td>
        <td><a href="${esc(l.post_url)}" target="_blank" rel="noopener noreferrer">Open post ↗</a></td>
        <td class="comment-cell">${esc(l.comment_text || '')}</td>
      </tr>`).join('');
  }

  async function loadLogs() {
    try {
      const { logs } = await api('/api/logs');
      state.logs = logs;
      $('logs-body').innerHTML = logsTableHTML(logs, state.me?.isAdmin);
    } catch (err) { fail(err); }
  }

  /* --------------------------------------------------------------------- */
  /* Admin panel                                                            */
  /* --------------------------------------------------------------------- */

  async function loadAdmin() {
    try {
      const [payData, usersData, pagesData, logsData] = await Promise.all([
        api('/api/payments'), api('/api/users'), api('/api/pages'), api('/api/logs'),
      ]);
      state.payments = payData.payments;
      loadAdminSettings();
      renderAdminPayments();
      renderAdminUsers(usersData.users);
      renderAdminPages(pagesData.pages);
      $('admin-logs-body').innerHTML = logsTableHTML(logsData.logs, true);
    } catch (err) { fail(err); }
  }

  async function loadAdminSettings() {
    try {
      const s = await api('/api/settings');
      state.settings = s;
      $('set-phone').value = s.payment_phone || '';
      $('set-currency').value = s.currency || '';
      $('set-weekly-price').value = s.weekly_price || '';
      $('set-monthly-price').value = s.monthly_price || '';
      $('set-weekly-enabled').checked = Boolean(s.weekly_enabled);
      $('set-monthly-enabled').checked = Boolean(s.monthly_enabled);
      $('set-instructions').value = s.payment_instructions || '';
    } catch (err) { fail(err); }
  }

  function renderAdminPayments() {
    $('admin-payments').innerHTML = state.payments.length
      ? state.payments.map((p) => `
          <div class="item">
            <div class="item-head">
              <div>
                <div class="item-title">${esc(p.user_email || p.user_name || 'User #' + p.user_id)}</div>
                <div class="item-meta">${esc(p.plan)} plan · ${esc(p.currency || '')} ${esc(p.amount || '')} · sent to ${esc(p.payment_phone || '')} · ${fmtDate(p.created_at)}</div>
              </div>
              <span class="badge ${esc(p.status)}">${esc(p.status)}</span>
            </div>
            ${p.admin_note ? `<div class="item-meta">Note: ${esc(p.admin_note)}</div>` : ''}
            <div class="item-actions">
              <button class="btn small ghost" data-proof-id="${p.id}">View screenshot</button>
              ${p.status === 'pending' ? `
                <button class="btn small success" data-review="${p.id}" data-status="approved">Approve &amp; activate</button>
                <button class="btn small danger" data-review="${p.id}" data-status="rejected">Reject</button>` : ''}
            </div>
          </div>`).join('')
      : '<p class="empty">No payment proofs submitted yet.</p>';
    bindProofButtons($('admin-payments'));
    $('admin-payments').querySelectorAll('[data-review]').forEach((b) => b.addEventListener('click', () => {
      reviewPayment(Number(b.dataset.review), b.dataset.status);
    }));
  }

  async function reviewPayment(id, status) {
    let note = null;
    if (status === 'rejected') {
      note = prompt('Optional reason for rejecting this payment proof:') || null;
    }
    try {
      await api(`/api/payments/${id}`, { method: 'PUT', body: { status, note } });
      toast(status === 'approved' ? 'User approved and activated' : 'Payment rejected', 'success');
      loadAdmin();
    } catch (err) { fail(err); }
  }

  function renderAdminUsers(users) {
    $('admin-user-count').textContent = `${users.length} user(s)`;
    $('admin-users-body').innerHTML = users.map((u) => `
      <tr>
        <td><strong>${esc(u.name || u.email)}</strong><div class="item-meta">${esc(u.email)}</div></td>
        <td><span class="badge ${esc(u.access_status)}">${esc(u.access_status)}</span>${u.role === 'admin' ? ' <span class="badge admin">admin</span>' : ''}</td>
        <td>${esc(u.plan || '—')}</td>
        <td>${u.page_count}</td>
        <td>${u.message_count}</td>
        <td>${u.comment_count}</td>
        <td><button class="btn small danger" data-del-user="${u.id}" data-email="${esc(u.email)}">Delete</button></td>
      </tr>`).join('');
    $('admin-users-body').querySelectorAll('[data-del-user]').forEach((b) => b.addEventListener('click', () => {
      if (!confirm(`Permanently delete ${b.dataset.email} and all their messages, pages, payments, and comment history?`)) return;
      api(`/api/users/${b.dataset.delUser}`, { method: 'DELETE' })
        .then(() => { toast('User deleted', 'success'); loadAdmin(); })
        .catch(fail);
    }));
  }

  function renderAdminPages(pages) {
    $('admin-pages-body').innerHTML = pages.length
      ? pages.map((p) => `
          <tr>
            <td>${esc(p.user_email || '—')}</td>
            <td>${esc(p.page_name || '—')}</td>
            <td><a href="${esc(p.page_url)}" target="_blank" rel="noopener noreferrer">${esc(p.page_url)}</a></td>
            <td><span class="badge ${p.is_active ? 'active' : 'paused'}">${p.is_active ? 'Active' : 'Paused'}</span></td>
          </tr>`).join('')
      : '<tr><td colspan="4" class="empty">No target pages yet.</td></tr>';
  }

  /* --------------------------------------------------------------------- */
  /* Settings modal & event wiring                                          */
  /* --------------------------------------------------------------------- */

  function openSettings() {
    $('cfg-url').value = state.apiUrl;
    $('cfg-secret').value = state.apiSecret;
    $('settings-modal').hidden = false;
  }
  function closeSettings() { $('settings-modal').hidden = true; }

  function saveSettings() {
    state.apiUrl = $('cfg-url').value.trim().replace(/\/+$/, '');
    state.apiSecret = $('cfg-secret').value.trim();
    localStorage.setItem(LS.url, state.apiUrl);
    if (state.apiSecret) localStorage.setItem(LS.secret, state.apiSecret);
    else localStorage.removeItem(LS.secret);
  }

  function wire() {
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-setup-settings').addEventListener('click', openSettings);
    $('btn-settings-close').addEventListener('click', closeSettings);
    $('settings-modal').addEventListener('click', (e) => { if (e.target.id === 'settings-modal') closeSettings(); });
    $('btn-image-close').addEventListener('click', () => { $('image-modal').hidden = true; });
    $('image-modal').addEventListener('click', (e) => { if (e.target.id === 'image-modal') $('image-modal').hidden = true; });

    $('settings-form-modal').addEventListener('submit', async (e) => {
      e.preventDefault();
      saveSettings();
      closeSettings();
      await boot();
      toast('Settings saved', 'success');
    });
    $('btn-settings-test').addEventListener('click', async () => {
      saveSettings();
      try {
        await api('/api/settings');
        toast('Connection successful', 'success');
        closeSettings();
        boot();
      } catch (err) { fail(err); }
    });

    $('btn-google').addEventListener('click', () => {
      const returnTo = location.origin + location.pathname;
      location.href = `${state.apiUrl.replace(/\/+$/, '')}/api/auth/google?return_to=${encodeURIComponent(returnTo)}`;
    });

    $('btn-logout').addEventListener('click', async () => {
      try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
      state.session = '';
      localStorage.removeItem(LS.session);
      state.me = null;
      showAuth('You have signed out.');
    });

    document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

    $('msg-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = { title: $('msg-title').value.trim(), body: $('msg-body').value.trim() };
      if (!body.body) return toast('Message text is required', 'error');
      const id = $('msg-id').value;
      try {
        await api(id ? `/api/messages/${id}` : '/api/messages', { method: id ? 'PUT' : 'POST', body });
        toast(id ? 'Message updated' : 'Message saved', 'success');
        resetMessageForm();
        loadMessages();
      } catch (err) { fail(err); }
    });
    $('btn-msg-cancel').addEventListener('click', resetMessageForm);
    $('btn-msg-refresh').addEventListener('click', loadMessages);

    $('page-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = {
        page_name: $('page-name').value.trim(),
        page_url: $('page-url').value.trim(),
        message_id: Number($('page-message').value) || null,
        is_active: $('page-active').checked ? 1 : 0,
      };
      const id = $('page-id').value;
      try {
        await api(id ? `/api/pages/${id}` : '/api/pages', { method: id ? 'PUT' : 'POST', body });
        toast(id ? 'Target page updated' : 'Target page added', 'success');
        resetPageForm();
        loadPages();
      } catch (err) { fail(err); }
    });
    $('btn-page-cancel').addEventListener('click', resetPageForm);
    $('btn-page-refresh').addEventListener('click', () => { loadMessages(); loadPages(); });
    $('btn-logs-refresh').addEventListener('click', loadLogs);
    $('btn-admin-refresh').addEventListener('click', loadAdmin);

    $('pay-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const file = $('pay-screenshot').files[0];
      if (!file) return toast('Please choose a screenshot', 'error');
      if (file.size > 1_800_000) return toast('Screenshot must be under ~1.8 MB', 'error');
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          await api('/api/payments', { method: 'POST', body: { plan: state.selectedPlan, screenshot: reader.result } });
          toast('Payment proof submitted. Waiting for admin approval.', 'success');
          $('pay-screenshot').value = '';
          state.me = await api('/api/me');
          renderPaywall();
        } catch (err) { fail(err); }
      };
      reader.readAsDataURL(file);
    });

    $('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/settings', {
          method: 'PUT',
          body: {
            payment_phone: $('set-phone').value.trim(),
            currency: $('set-currency').value.trim(),
            weekly_price: $('set-weekly-price').value.trim(),
            monthly_price: $('set-monthly-price').value.trim(),
            weekly_enabled: $('set-weekly-enabled').checked,
            monthly_enabled: $('set-monthly-enabled').checked,
            payment_instructions: $('set-instructions').value.trim(),
          },
        });
        toast('Payment settings saved', 'success');
        state.me = await api('/api/me');
        state.settings = state.me.settings;
        loadAdminSettings();
      } catch (err) { fail(err); }
    });
  }

  wire();
  boot();
})();
