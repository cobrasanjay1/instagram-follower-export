'use strict';
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const fmtTime = (t) => { const d = new Date(t); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmt = (n) => Number(n || 0).toLocaleString();

const ICON = {
  followers: '<svg viewBox="0 0 24 24"><path d="M15 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-9 0V9H4v3H1v2h3v3h2v-3h3v-2zm9 2c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4z"/></svg>',
  following: '<svg viewBox="0 0 24 24"><path d="M10 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4zm6.6-3.6-1.4-1.4-3.2 3.2-1.4-1.4L9.2 12 12 14.8z" transform="translate(2 0)"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-2 15-5-5 1.4-1.4L10 14.2l7.6-7.6L19 8z"/></svg>',
  ongoing: '<svg class="spin" viewBox="0 0 24 24"><path d="M12 4V1L8 5l4 4V6a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z"/></svg>',
  download: '<svg viewBox="0 0 24 24"><path d="M19 9h-4V3H9v6H5l7 7zM5 18v2h14v-2z"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z"/></svg>'
};

function openDash(hash) {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/dashboard/dashboard.html') + hash });
  window.close();
}

/* ---------- navigation ---------- */
function showPane(name) {
  document.querySelectorAll('.nav').forEach((b) => b.classList.toggle('active', b.dataset.pane === name));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.id === name));
  if (name === 'history') renderHistory();
}
document.querySelectorAll('.nav').forEach((b) => (b.onclick = () => showPane(b.dataset.pane)));
$('moreSettings').onclick = () => showPane('settings');

/* ---------- home ---------- */
function currentType() { return document.querySelector('input[name=type]:checked').value; }
function updateGoLabel() { $('goLabel').textContent = 'EXPORT ' + currentType().toUpperCase(); }
document.querySelectorAll('input[name=type]').forEach((r) => r.addEventListener('change', updateGoLabel));

async function go() {
  const raw = $('username').value.trim();
  const list = raw.split(/[\s,]+/).map((s) => s.trim().replace(/^@/, '')).filter(Boolean);
  if (!list.length || list.some((u) => !/^[A-Za-z0-9._]{1,30}$/.test(u))) {
    $('err').textContent = 'Enter valid Instagram username(s) separated by commas or spaces.';
    return;
  }
  $('err').textContent = '';
  const [first, ...rest] = list;
  await chrome.storage.local.set({
    lastInput: { username: raw, type: currentType() },
    pendingQueue: rest
  });
  openDash(`#/?username=${encodeURIComponent(first)}&type=${currentType()}&action=start`);
}
$('go').onclick = go;
$('username').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });

/* ---------- history ---------- */
async function getActiveJobId() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'getActiveJob' });
    return res && res.jobId ? res.jobId : null;
  } catch {
    return null;
  }
}

async function renderHistory() {
  const [{ history = [] }, activeJobId] = await Promise.all([
    chrome.storage.local.get('history'),
    getActiveJobId()
  ]);
  const body = $('hbody');
  body.replaceChildren();
  $('hempty').hidden = history.length > 0;
  $('htable').hidden = !history.length;
  $('clearAll').hidden = !history.length;
  $('compareBtn').hidden = history.length < 2;

  for (const h of history) {
    const tr = document.createElement('tr');
    const td = (child) => { const c = document.createElement('td'); if (child instanceof Node) c.appendChild(child); else c.textContent = child; tr.appendChild(c); return c; };

    const user = document.createElement('a');
    user.className = 'uic lnk';
    user.style.color = '#222';
    user.innerHTML = h.type === 'followers' ? ICON.followers : ICON.following;
    user.append(h.username);
    user.title = 'View results';
    user.onclick = () => openDash(`#/?id=${h.id}`);
    td(user);

    td(fmtTime(h.time));

    const ext = document.createElement('span');
    const dl = document.createElement('button');
    dl.className = 'icb';
    dl.title = 'Download CSV';
    dl.innerHTML = ICON.download;
    dl.onclick = async () => { const k = `job:${h.id}`; const r = await chrome.storage.local.get(k); downloadCsv(r[k]); };
    const cnt = document.createElement('span');
    cnt.className = 'lnk';
    cnt.textContent = fmt(h.count) + ' ';
    ext.append(cnt, dl);
    td(ext);

    if (h.done) {
      const s = document.createElement('span');
      s.className = 'ok';
      s.innerHTML = ICON.check + 'Complete';
      td(s);
    } else if (h.id === activeJobId) {
      const s = document.createElement('span');
      s.className = 'ongoing';
      s.innerHTML = ICON.ongoing + 'Ongoing';
      td(s);
    } else {
      const c = document.createElement('a');
      c.className = 'lnk';
      c.textContent = 'CONTINUE>>';
      c.onclick = () => openDash(`#/?id=${h.id}&action=continue`);
      td(c);
    }

    const del = document.createElement('button');
    del.className = 'icb';
    del.title = 'Delete';
    del.innerHTML = ICON.trash;
    del.onclick = async () => {
      await chrome.storage.local.remove(`job:${h.id}`);
      const cur = (await chrome.storage.local.get('history')).history || [];
      await chrome.storage.local.set({ history: cur.filter((x) => x.id !== h.id) });
      renderHistory();
    };
    td(del);
    body.appendChild(tr);
  }
}

$('clearAll').onclick = async () => {
  if (!confirm('Delete all export history and collected data?')) return;
  const { history = [] } = await chrome.storage.local.get('history');
  await chrome.storage.local.remove(history.map((h) => `job:${h.id}`));
  await chrome.storage.local.set({ history: [] });
  renderHistory();
};

chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && c.history && $('history').classList.contains('active')) renderHistory();
});

/* ---------- settings (auto-saved) ---------- */
function fmtNum(n) { return Number(n).toLocaleString(); }

function readSettings() {
  const num = (id, d, min, max) => {
    let v = parseFloat($(id).value);
    if (!Number.isFinite(v)) v = d;
    return Math.min(max, Math.max(min, v));
  };
  const delayMin = num('delayMin', DEFAULTS.delayMin, 0, 3600);
  const pauseMin = num('pauseMin', DEFAULTS.pauseMin, 0, 120);
  return {
    pageSize: parseInt(document.querySelector('input[name=pageSize]:checked').value, 10),
    delayMin,
    delayMax: Math.max(delayMin, num('delayMax', DEFAULTS.delayMax, 0, 3600)),
    batchEvery: Math.round(num('batchEvery', DEFAULTS.batchEvery, 1, 1e6)),
    pauseMin,
    pauseMax: Math.max(pauseMin, num('pauseMax', DEFAULTS.pauseMax, 0, 120)),
    limitOn: $('limitOn').checked,
    limit: Number($('limitRange').value),
    enrich: $('enrich').checked,
    useSession: $('useSession').checked,
    manualSessionId: ($('manualSessionId').value || '').trim()
  };
}

function applySettings(s) {
  s = { ...DEFAULTS, ...(s || {}) };
  (document.querySelector(`input[name=pageSize][value="${s.pageSize}"]`) || document.querySelector('input[name=pageSize][value="12"]')).checked = true;
  $('delayMin').value = s.delayMin; $('delayMax').value = s.delayMax;
  $('batchEvery').value = s.batchEvery;
  $('pauseMin').value = s.pauseMin; $('pauseMax').value = s.pauseMax;
  $('limitOn').checked = s.limitOn;
  $('limitRange').value = s.limit || DEFAULTS.limit;
  $('enrich').checked = s.enrich;
  $('useSession').checked = s.useSession;
  $('manualSessionId').value = s.manualSessionId || '';
  refreshLabels();
}

function refreshLabels() {
  const s = readSettings();
  $('vPage').textContent = s.pageSize;
  $('vDelay').textContent = `${s.delayMin} ~ ${s.delayMax}`;
  $('vBatch').textContent = s.batchEvery;
  $('vPause').textContent = `${s.pauseMin} ~ ${s.pauseMax}`;
  $('limitRange').disabled = !$('limitOn').checked;
  $('vLimit').textContent = $('limitOn').checked ? fmtNum($('limitRange').value) : 'unlimited';
}

document.querySelectorAll('.stp').forEach((b) => {
  b.onclick = () => {
    const inp = $(b.dataset.for);
    const step = parseFloat(inp.step) || 1;
    const min = inp.min !== '' ? parseFloat(inp.min) : -Infinity;
    inp.value = Math.max(min, (parseFloat(inp.value) || 0) + step * Number(b.dataset.dir));
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  };
});

$('settings').addEventListener('input', (e) => {
  refreshLabels();
  if (e.target && (e.target.id === 'useSession' || e.target.id === 'manualSessionId')) checkSession();
  chrome.storage.local.set({ settings: readSettings() });
});

/* ---------- Instagram session status (read-only check) ---------- */
async function checkSession() {
  const show = (cls, text, withReload = true) => {
    for (const id of ['sessHome', 'sessSet']) {
      const el = $(id);
      el.className = 'sess ' + cls;
      el.textContent = text + (withReload && id === 'sessHome' ? ' ' : '');
      if (withReload && id === 'sessHome') {
        const a = document.createElement('a');
        a.className = 'lnk';
        a.textContent = 'Reload';
        a.onclick = checkSession;
        el.appendChild(a);
      }
    }
  };
  if (!$('useSession').checked) { show('', 'Session loading is off: an open instagram.com tab is used instead.'); return; }

  // Check browser cookies first
  let hasBrowserSession = false;
  try {
    const cookies = await chrome.cookies.getAll({ url: 'https://www.instagram.com/' });
    const sid = cookies.find((c) => c.name === 'sessionid' && c.value);
    const uid = cookies.find((c) => c.name === 'ds_user_id');
    if (sid) {
      hasBrowserSession = true;
      show('ok', `✓ Instagram session loaded${uid ? ` (account id ${uid.value})` : ''}.`);
    }
  } catch { /* ignore */ }

  // Check manual session ID fallback
  const manualId = ($('manualSessionId').value || '').trim();
  const manualStatus = $('manualSessStatus');
  if (manualId) {
    if (hasBrowserSession) {
      manualStatus.className = 'sess';
      manualStatus.textContent = 'ℹ Browser session found — manual ID will be used as fallback.';
    } else {
      manualStatus.className = 'sess ok';
      manualStatus.textContent = '✓ Manual session ID set — will be used for requests.';
      show('ok', '✓ Using manual session ID (no browser session found).');
    }
  } else {
    manualStatus.className = 'sess';
    manualStatus.textContent = '';
    if (!hasBrowserSession) {
      show('bad', '✗ No Instagram session found. paste session ID in settings', false);
    }
  }
}

/* ---------- test manual session ID ---------- */
async function testManualSession() {
  const sid = ($('manualSessionId').value || '').trim();
  const st = $('manualSessStatus');
  if (!sid) {
    st.className = 'sess bad';
    st.textContent = '✗ Paste a sessionid first.';
    return;
  }
  const btn = $('testSession');
  btn.disabled = true;
  btn.textContent = 'Testing…';
  st.className = 'sess';
  st.textContent = 'Checking session against Instagram…';
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [2],
      addRules: [{
        id: 2, priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'set', value: `sessionid=${sid}` }] },
        condition: { urlFilter: '||www.instagram.com/', initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest'] }
      }]
    });
    const res = await fetch('https://www.instagram.com/api/v1/accounts/current_user/?edit=true', {
      credentials: 'include',
      headers: { 'X-IG-App-ID': '936619743392459', 'X-Requested-With': 'XMLHttpRequest', 'Accept': '*/*' }
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json && json.user && json.user.username) {
      st.className = 'sess ok';
      st.textContent = `✓ Valid session (@${json.user.username}).`;
    } else {
      st.className = 'sess bad';
      st.textContent = `✗ Session invalid or expired (HTTP ${res.status}).`;
    }
  } catch (e) {
    st.className = 'sess bad';
    st.textContent = `✗ Test failed: ${e.message}`;
  } finally {
    try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [2] }); } catch { /* ignore */ }
    btn.disabled = false;
    btn.textContent = 'Test';
  }
}

/* ---------- init ---------- */
(async function init() {
  $('compareBtn').onclick = () => openDash('#/?mode=compare');
  $('testSession').onclick = testManualSession;
  const { settings, lastInput } = await chrome.storage.local.get(['settings', 'lastInput']);
  applySettings(settings);
  if (lastInput) {
    $('username').value = lastInput.username || '';
    const r = document.querySelector(`input[name=type][value="${lastInput.type}"]`);
    if (r) r.checked = true;
  }
  updateGoLabel();
  checkSession();
  $('username').focus();
})();
