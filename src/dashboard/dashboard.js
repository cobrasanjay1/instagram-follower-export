'use strict';

const BASE = 'https://www.instagram.com';
const HEADERS = {
  'X-IG-App-ID': '936619743392459',
  'X-ASBD-ID': '198387',
  'X-Requested-With': 'XMLHttpRequest',
  'Accept': '*/*'
};
const $ = (id) => document.getElementById(id);

let job = null;          // current job (persisted under job:<id>, listed in "history")
let seen = new Set();    // keys already collected
let running = false;
let resuming = false;
let autoResumeTimer = null;
let stopFlag = false;
let uiState = 'idle';    // idle | lookup | running | paused | done
let runStart = 0;        // users.length when the current run began
let useTab = false;      // switches on automatically if direct requests from this page don't work
let lastSave = 0, persisted = false, deleted = false;
let sessionOn = false;   // true while the browser's Instagram session is being injected into requests

class IGError extends Error {
  constructor(msg, kind, status) { super(msg); this.kind = kind; this.status = status; }
}

/* ---------- helpers ---------- */
const fmt = (n) => (n == null || n === '' ? '–' : Number(n).toLocaleString());
const rand = (a, b) => a + Math.random() * (b - a);
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function sleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopFlag) await new Promise((r) => setTimeout(r, Math.min(200, end - Date.now())));
}

// transient message line (countdowns, retries, errors)
function setStatus(text, isErr = false) {
  const el = job ? $('note') : $('startNote');
  el.textContent = text;
  el.classList.toggle('err', isErr);
}

function defaultNote() {
  if (!job) return;
  const el = $('note');
  el.classList.remove('err');
  if (job.done && !job.stoppedByUser) {
    const total = job.type === 'followers' ? job.profile.followers : job.profile.following;
    const target = job.limit ? Math.min(job.limit, total || job.limit) : total;
    const n = job.users.length;
    el.textContent = (target && n < target)
      ? `Instagram returned ${fmt(n)} of ${fmt(target)} ${job.type} (the remaining ${fmt(target - n)} are deactivated, suspended, or filtered by Instagram).`
      : '';
    return;
  }
  el.innerHTML = `Fetching <b>${job.pageSize}</b> ${job.type} per request. A larger value is faster but looks less like normal browsing — change it in the extension popup → Settings.` +
    (job.profile.isPrivate ? ' This account is private: the list only loads if it is yours or you follow it.' : '');
}

async function countdown(seconds, prefix) {
  for (let s = seconds; s > 0 && !stopFlag; s--) {
    setStatus(`${prefix} ${mmss(s)}`);
    await sleep(1000);
  }
}

/* ---------- persistence (job + history list) ---------- */
async function save(force = true) {
  if (deleted || !job) return;
  const now = Date.now();
  if (!force && now - lastSave < 5000) return;   // big lists: don't rewrite the whole job on every page
  lastSave = now;
  await chrome.storage.local.set({ [`job:${job.id}`]: job });
  const { history: hist = [] } = await chrome.storage.local.get('history');
  const meta = { id: job.id, username: job.username, type: job.type, time: job.startedAt, count: job.users.length, done: job.done };
  const i = hist.findIndex((h) => h.id === job.id);
  if (i >= 0) hist[i] = meta; else hist.unshift(meta);
  persisted = true;
  await chrome.storage.local.set({ history: hist });
}

// if the export is deleted from the popup's History while running, stop
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local' || !ch.history || !job || !persisted) return;
  const nv = ch.history.newValue || [];
  if (!nv.some((h) => h.id === job.id)) { deleted = true; stopFlag = true; setStatus('This export was deleted from History.', true); }
});

// let the popup know if this tab has an active export running
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'getActiveJob' && running && job) {
    sendResponse({ jobId: job.id });
  }
});

/* ---------- Instagram session (read from browser cookies, no instagram.com tab needed) ---------- */
// Cookie / Referer / Origin are forbidden headers for fetch(), so they are set by an in-memory
// declarativeNetRequest session rule that only applies to this extension's requests to instagram.com.
// The session is never written to storage and the rule is removed when the run ends.
async function installFromCookies(manualSessionId, manualCsrf) {
  const cookies = await chrome.cookies.getAll({ url: BASE + '/' });
  const hasBrowserSession = !!cookies.find((c) => c.name === 'sessionid' && c.value);

  let cookieHeader, csrf;

  if (hasBrowserSession) {
    // Use browser cookies
    csrf = (cookies.find((c) => c.name === 'csrftoken') || {}).value || '';
    cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } else if (manualSessionId) {
    // Fall back to manual session ID
    csrf = manualCsrf || '';
    cookieHeader = `sessionid=${manualSessionId}`;
    if (csrf) cookieHeader += `; csrftoken=${csrf}`;
    setStatus('Using manual session ID (no browser session found).');
  } else {
    throw new IGError('No Instagram session found. Log in at instagram.com, or paste a session ID in Settings → option 7.', 'auth');
  }

  const set = (header, value) => ({ header, operation: 'set', value });
  const full = [set('Cookie', cookieHeader), set('X-IG-WWW-Claim', '0'), set('X-Instagram-AJAX', '1'), set('Referer', BASE + '/'), { header: 'Origin', operation: 'remove' }];
  if (csrf) full.push(set('X-CSRFToken', csrf));
  const attempts = [full, full.filter((h) => h.header !== 'Referer' && h.header !== 'Origin'), full.filter((h) => h.header === 'Cookie')];
  let lastErr;
  for (const requestHeaders of attempts) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [1],
        addRules: [{
          id: 1, priority: 1,
          action: { type: 'modifyHeaders', requestHeaders },
          condition: { urlFilter: '||www.instagram.com/', initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest'] }
        }]
      });
      return;
    } catch (e) { lastErr = e; }
  }
  throw new IGError(`Could not apply the Instagram session (${lastErr && lastErr.message}).`, 'auth');
}

async function clearSession() {
  sessionOn = false;
  try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1] }); } catch { /* ignore */ }
}

async function setupSession(settings) {
  const s = { ...DEFAULTS, ...(settings || {}) };

  // 1. Try browser cookies first (even if useSession is off) — zero-friction if already logged in
  try {
    const cookies = await chrome.cookies.getAll({ url: BASE + '/' });
    if (cookies.find((c) => c.name === 'sessionid' && c.value)) {
      await installFromCookies(s.manualSessionId);
      sessionOn = true;
      return;
    }
  } catch { /* ignore */ }

  // 2. Try manual session ID
  if (s.manualSessionId) {
    await installFromCookies(s.manualSessionId);
    sessionOn = true;
    return;
  }

  // 3. No session at all — auto-open an instagram.com tab so viaTab() can work
  if (!s.useSession) {
    const tabs = await chrome.tabs.query({ url: 'https://www.instagram.com/*' });
    if (!tabs.length) {
      setStatus('Opening instagram.com…');
      await chrome.tabs.create({ url: 'https://www.instagram.com/', active: false });
      // wait for the page to load enough for scripting
      await sleep(4000);
    }
    await clearSession();
    return;
  }

  await installFromCookies(s.manualSessionId);
  sessionOn = true;
}

/* ---------- Instagram requests ---------- */
async function viaTab(path, headers) {
  const tabs = await chrome.tabs.query({ url: 'https://www.instagram.com/*' });
  if (!tabs.length) throw new IGError(sessionOn
    ? 'Instagram did not accept the loaded session. Make sure you are logged in at instagram.com in this browser (it may have expired), then press Continue.'
    : 'Could not reach Instagram. Turn on "Load my Instagram session" in the popup Settings, or open instagram.com in another tab.', 'auth');
  const [r] = await chrome.scripting.executeScript({
    target: { tabId: tabs[0].id },
    func: async (p, h) => {
      const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1];
      const headers = { ...h };
      if (csrf) headers['X-CSRFToken'] = csrf;
      try {
        const res = await fetch(p, { credentials: 'include', headers });
        return { status: res.status, text: await res.text() };
      } catch (e) { return { status: 0, text: '' }; }
    },
    args: [path, headers]
  });
  const v = r && r.result;
  if (!v || v.status === 0) throw new IGError('Network error', 'network');
  return v;
}

// opts.html: expect an HTML page instead of JSON; opts.forceTab: send from an open instagram.com tab
async function rawFetch(path, opts = {}) {
  const headers = opts.html ? { Accept: 'text/html,application/xhtml+xml' } : HEADERS;
  if (!useTab && !opts.forceTab) {
    try {
      const res = await fetch(BASE + path, { credentials: 'include', headers });
      const text = await res.text();
      if (res.status === 429) return { status: 429, text };
      const good = opts.html ? res.ok : (text.trim().startsWith('{') && res.status !== 401 && res.status !== 403);
      if (good) return { status: res.status, text };
    } catch { /* fall through to tab mode */ }
    if (!opts.html) useTab = true;
  }
  return viaTab(path, headers);
}

async function igFetch(path, opts) {
  const { status, text } = await rawFetch(path, opts);
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  const msg = String((json && json.message) || '');

  if (status === 429 || (json && json.spam) || /wait a few minutes|rate/i.test(msg))
    throw new IGError('Rate limited by Instagram', 'rate', status);
  if (status === 401 || status === 403 || /login_required|checkpoint_required|challenge_required/.test(msg))
    throw new IGError('Instagram rejected the request. Your session may have expired or Instagram wants a challenge solved: log in at instagram.com in this browser, then press Continue.', 'auth', status);
  if (status === 404) throw new IGError('Not found', 'notfound', 404);
  if (status < 200 || status >= 300) throw new IGError(msg || `HTTP ${status}`, 'http', status);
  if (!json) throw new IGError(`Unexpected response from Instagram (HTTP ${status}, not JSON). Make sure you are logged in at instagram.com in this browser.`, 'auth', status);
  return json;
}

async function igFetchRetry(path, opts) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await igFetch(path, opts);
    } catch (e) {
      const retryable = e.kind === 'network' || (e.kind === 'http' && e.status >= 500);
      if (!retryable || attempt >= 4) throw e;
      await countdown(Math.min(30 * 2 ** attempt, 300), `${e.message}. Retrying in`);
      if (stopFlag) throw new IGError('Paused', 'paused');
    }
  }
}

/* ---------- profile lookup (3 strategies) ---------- */
function parseCount(str) {
  const m = String(str || '').trim().replace(/,/g, '').match(/^([\d.]+)\s*([KkMmBb]?)$/);
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}

function profileFromHtml(html, username) {
  const esc = reEsc(username);
  const patterns = [
    /"profile_id":"(\d+)"/,
    /"target_id":"(\d+)"/,
    new RegExp(`"id":"(\\d+)","username":"${esc}"`, 'i'),
    new RegExp(`"username":"${esc}"[^{}]{0,300}?"id":"(\\d+)"`, 'i'),
    new RegExp(`"id":"(\\d+)"[^{}]{0,300}?"username":"${esc}"`, 'i'),
    /"user_id":"(\d+)"/
  ];
  let id = null;
  for (const re of patterns) { const m = html.match(re); if (m) { id = m[1]; break; } }
  if (!id) return null;

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const meta = (p) => { const el = doc.querySelector(`meta[property="${p}"]`); return el ? (el.getAttribute('content') || '') : ''; };
  const desc = meta('og:description');
  const c = desc.match(/([\d.,]+[KMB]?)\s+Followers?,\s+([\d.,]+[KMB]?)\s+Following,\s+([\d.,]+[KMB]?)\s+Posts?/i);
  return {
    id,
    username,
    fullName: meta('og:title').split(' (@')[0] || '',
    pic: meta('og:image'),
    followers: c ? parseCount(c[1]) : null,
    following: c ? parseCount(c[2]) : null,
    posts: c ? parseCount(c[3]) : null,
    isPrivate: false
  };
}

async function lookupProfile(username) {
  const tried = [];
  const keep = (e) => { if (e.kind === 'rate' || e.kind === 'paused') throw e; };

  // A) JSON profile API
  for (const forceTab of [false, true]) {
    if (forceTab && useTab) break;
    try {
      const json = await igFetchRetry(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`, { forceTab });
      const u = json && json.data && json.data.user;
      if (u && u.id) {
        return {
          id: u.id, username: u.username, fullName: u.full_name || '', pic: u.profile_pic_url || '',
          followers: u.edge_followed_by ? u.edge_followed_by.count : null,
          following: u.edge_follow ? u.edge_follow.count : null,
          posts: u.edge_owner_to_timeline_media ? u.edge_owner_to_timeline_media.count : null,
          isPrivate: !!u.is_private
        };
      }
      tried.push('profile API returned no user');
    } catch (e) { keep(e); tried.push(`profile API: ${e.message}`); }
  }

  // B) the profile web page itself
  for (const forceTab of [false, true]) {
    if (forceTab && useTab) break;
    try {
      const r = await rawFetch(`/${encodeURIComponent(username)}/`, { html: true, forceTab });
      if (r.status === 429) throw new IGError('Rate limited by Instagram', 'rate', 429);
      const p = profileFromHtml(r.text, username);
      if (p) return p;
      tried.push(`profile page: HTTP ${r.status}, no user id found`);
    } catch (e) { keep(e); tried.push(`profile page: ${e.message}`); }
  }

  // C) search endpoint (exact username match)
  try {
    const json = await igFetchRetry(`/web/search/topsearch/?context=blended&query=${encodeURIComponent(username)}&include_reel=false`);
    const hit = (json.users || []).map((x) => x.user).find((u) => u && u.username && u.username.toLowerCase() === username.toLowerCase());
    if (hit) {
      return { id: String(hit.pk || hit.id), username: hit.username, fullName: hit.full_name || '', pic: hit.profile_pic_url || '',
        followers: null, following: null, posts: null, isPrivate: !!hit.is_private };
    }
    tried.push('search: no exact match');
  } catch (e) { keep(e); tried.push(`search: ${e.message}`); }

  throw new IGError(`Could not find @${username}. (${tried.join(' · ')}). Check the spelling and make sure you are logged in at instagram.com in this browser.`, 'notfound');
}

/* ---------- pacing: random delay + long rest every N requests ---------- */
async function afterRequest() {
  job.reqCount = (job.reqCount || 0) + 1;
  if (sessionOn && job.reqCount % 25 === 0) {
    try {
      const { settings } = await chrome.storage.local.get('settings');
      const s = { ...DEFAULTS, ...(settings || {}) };
      await installFromCookies(s.manualSessionId, s.manualCsrf);
    } catch { /* keep the previous rule */ }
  }
  if (job.batchEvery && job.reqCount % job.batchEvery === 0) {
    await countdown(Math.round(rand(job.pauseMin, job.pauseMax) * 60), `Resting after ${job.reqCount} requests. Resuming in`);
  } else {
    await sleep(rand(job.delayMin, job.delayMax) * 1000);
  }
}

/* ---------- UI rendering ---------- */
const ICONS = {
  spin: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4a8 8 0 1 0 7.6 5.5"/><path d="M20 3v6.2h-6.2"/></svg>',
  pause: '<svg width="26" height="26" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="currentColor"/><rect x="8.2" y="7.5" width="2.6" height="9" rx="1" fill="#fff"/><rect x="13.2" y="7.5" width="2.6" height="9" rx="1" fill="#fff"/></svg>',
  done: '<svg width="26" height="26" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#1e9e5a"/><path d="M7.5 12.4l3 3 6-6.4" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
};

function setChip(id, n, label) {
  const el = $(id);
  el.replaceChildren();
  const b = document.createElement('b');
  b.textContent = fmt(n);
  el.append(b, ' ' + label);
}

function showProfile(p) {
  if (!p) return;
  $('result').hidden = false;
  $('avatar').src = p.pic || '';
  const a = $('pname');
  a.textContent = '@' + p.username;
  a.href = `${BASE}/${p.username}/`;
  setChip('pfollowers', p.followers, 'followers');
  setChip('pfollowing', p.following, 'following');
  setChip('pposts', p.posts, 'posts');
}

function renderHeading() {
  $('result').hidden = !(job || uiState === 'lookup');
  if ($('result').hidden) return;
  const num = (v) => `<b class="num">${fmt(v)}</b>`;
  let html = '', icon = ICONS.pause, spin = false;
  if (uiState === 'lookup' || !job) {
    html = 'Looking up profile…'; icon = ICONS.spin; spin = true;
  } else {
    const total = job.type === 'followers' ? job.profile.followers : job.profile.following;
    const target = job.limit ? Math.min(job.limit, total || job.limit) : total;
    const n = job.users.length;
    if (uiState === 'running') {
      html = `Exporting ${num(n)} / ${num(target)} ${job.type} (${num(n - runStart)} new in this run).`;
      icon = ICONS.spin; spin = true;
    } else if (uiState === 'done') {
      html = `Export complete: ${num(n)} ${job.type} extracted.`; icon = ICONS.done;
    } else {
      html = `${num(n)} / ${num(target)} ${job.type} have been extracted, in suspension`;
    }
  }
  $('htext').innerHTML = html;           // only numbers and constant strings go in here
  $('hicon').innerHTML = icon;
  $('hicon').classList.toggle('spin', spin);
}

function hasActiveFilters() {
  return !!(($('fSearch').value || '').trim() || $('fVerified').checked || $('fPublic').checked || $('fStory').checked || $('fNoDefault').checked);
}

function getFilteredUsers() {
  if (!job || !job.users) return [];
  const q = ($('fSearch').value || '').trim().toLowerCase();
  const ver = $('fVerified').checked;
  const pub = $('fPublic').checked;
  const story = $('fStory').checked;
  const noDef = $('fNoDefault').checked;
  if (!q && !ver && !pub && !story && !noDef) return job.users;
  return job.users.filter((u) => {
    if (ver && !u.is_verified) return false;
    if (pub && u.is_private) return false;
    if (story && !u.has_latest_reel_media) return false;
    if (noDef && u.has_default_avatar) return false;
    if (q && !(u.username || '').toLowerCase().includes(q) && !(u.full_name || '').toLowerCase().includes(q)) return false;
    return true;
  });
}

function formatEta(target, n) {
  if (!job || uiState !== 'running' || !target || n >= target) return '';
  const rem = target - n;
  const remReqs = Math.ceil(rem / Math.max(1, job.pageSize || 12)) + (job.enrich ? Math.max(0, target - (job.enrichIdx || 0)) : 0);
  const avgDelay = ((job.delayMin || 0) + (job.delayMax || 0)) / 2;
  const avgPause = (((job.pauseMin || 0) + (job.pauseMax || 0)) / 2) * 60;
  const pauses = job.batchEvery ? Math.floor(remReqs / job.batchEvery) : 0;
  const sec = Math.round(remReqs * avgDelay + pauses * avgPause);
  if (sec < 60) return `~${sec}s left`;
  const m = Math.round(sec / 60);
  if (m < 60) return `~${m}m left`;
  return `~${Math.floor(m / 60)}h ${m % 60}m left`;
}

function notifyUser(title, message) {
  try {
    if (chrome.notifications && chrome.notifications.create) {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title,
        message
      });
    }
  } catch { /* ignore */ }
}

function renderUserRows(tbody, list, withDetails, startIndex = 0, endIndex = list.length) {
  tbody.replaceChildren();
  const end = Math.min(endIndex, list.length);
  for (let i = startIndex; i < end; i++) {
    const u = list[i];
    const tr = document.createElement('tr');
    const add = (content, cls) => {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      if (content instanceof Node) td.appendChild(content); else td.textContent = content == null ? '' : content;
      tr.appendChild(td);
    };
    add(String(i + 1));
    const img = document.createElement('img');
    img.referrerPolicy = 'no-referrer';
    if (u.profile_pic_url) img.src = u.profile_pic_url;
    add(img);
    add(u.id);
    const a = document.createElement('a');
    a.href = `${BASE}/${u.username}/`; a.target = '_blank'; a.rel = 'noreferrer'; a.textContent = '@' + u.username;
    add(a);
    add(u.full_name, 'wrap');
    add(u.is_private ? 'YES' : 'NO');
    add(u.is_verified ? 'YES' : 'NO');
    if (tbody.id === 'rows') {
      add(u.has_default_avatar ? 'YES' : 'NO');
      add(u.has_latest_reel_media ? 'YES' : 'NO');
      if (withDetails) {
        add(u.followers_count); add(u.following_count); add(u.posts_count); add(u.category, 'wrap'); add(u.website, 'wrap');
      }
    }
    tbody.appendChild(tr);
  }
}

const PAGE_SIZE = 100;
let currentPage = 1;

function getPageItems(totalPages, page) {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
  const pages = new Set([1, totalPages, page - 1, page, page + 1]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) out.push('...');
    out.push(sorted[i]);
  }
  return out;
}

function renderPagination(container, totalItems, page, onPageChange) {
  container.replaceChildren();
  if (!totalItems) return;
  const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
  const addBtn = (label, targetPage, { active = false, disabled = false, title = '' } = {}) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pgbtn' + (active ? ' active' : '');
    btn.textContent = label;
    btn.disabled = disabled;
    if (title) btn.title = title;
    if (!disabled && !active) btn.onclick = () => onPageChange(targetPage);
    container.appendChild(btn);
  };

  for (const item of getPageItems(totalPages, page)) {
    if (item === '...') {
      const span = document.createElement('span');
      span.className = 'pgdots';
      span.textContent = '…';
      container.appendChild(span);
    } else {
      addBtn(String(item), item, { active: item === page, title: `Page ${item}` });
    }
  }
  addBtn('<', page - 1, { disabled: page <= 1, title: 'Previous page' });
  addBtn('>', page + 1, { disabled: page >= totalPages, title: 'Next page' });
}

function renderTable() {
  const total = job.users.length;
  $('filters').hidden = total === 0;
  $('tableWrap').hidden = total === 0;
  $('tableFoot').hidden = total === 0;
  if (!total) return;

  const list = getFilteredUsers();
  const n = list.length;
  const filtered = hasActiveFilters();
  $('fCount').textContent = filtered ? `${fmt(n)} / ${fmt(total)} match` : `${fmt(total)} total`;

  const withDetails = list.some((u) => u.enriched);
  const cols = ['#', 'Avatar', 'User Id', 'Username', 'Full Name', 'Private', 'Verified', 'Default Avatar', 'Last Story'];
  if (withDetails) cols.push('Followers', 'Following', 'Posts', 'Category', 'Website');
  const tr0 = document.createElement('tr');
  cols.forEach((c) => { const th = document.createElement('th'); th.textContent = c; tr0.appendChild(th); });
  $('thead').replaceChildren(tr0);

  const totalPages = Math.max(1, Math.ceil(n / PAGE_SIZE));
  currentPage = Math.max(1, Math.min(currentPage, totalPages));
  const start = (currentPage - 1) * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, n);

  renderUserRows($('rows'), list, withDetails, start, end);
  $('tableNote').textContent = n === 0 ? 'No rows match the current filter.' : `Showing ${fmt(start + 1)}–${fmt(end)} of ${fmt(n)} rows.`;
  renderPagination($('pager'), n, currentPage, (p) => {
    currentPage = p;
    renderTable();
    $('tableWrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function render() {
  if (!job) return;
  const total = job.type === 'followers' ? job.profile.followers : job.profile.following;
  const target = job.limit ? Math.min(job.limit, total || job.limit) : total;
  const n = job.users.length;
  const pct = job.done ? 100 : (target ? Math.min(100, (n / target) * 100) : 0);
  $('fill').style.width = pct + '%';
  const eta = formatEta(target, n);
  $('pct').textContent = (pct < 10 && pct > 0 ? pct.toFixed(1) : Math.round(pct)) + '%' +
    (eta ? ` · ${eta}` : '') +
    (job.enrich ? `  ·  details ${fmt(job.users.filter((u) => u.enriched).length)} / ${fmt(n)}` : '');

  const filtered = hasActiveFilters();
  const list = filtered ? getFilteredUsers() : job.users;
  const exCount = list.length;
  const ex = $('export');
  ex.disabled = exCount === 0;
  ex.replaceChildren();
  const u = document.createElement('u');
  u.textContent = fmt(exCount);
  ex.append(`⬇ EXPORT `, u, filtered ? ` FILTERED TO CSV` : ` ${job.type.toUpperCase()} TO CSV`);

  const exJ = $('exportJson');
  exJ.disabled = exCount === 0;
  exJ.textContent = filtered ? `⬇ EXPORT ${fmt(exCount)} FILTERED JSON` : `⬇ EXPORT JSON`;

  renderHeading();
  renderTable();
}

function updateButtons() {
  $('pause').hidden = !running;
  $('resume').hidden = running || !job || job.done;
  $('stop').hidden = !job || job.done;
}

/* ---------- optional per-account details ---------- */
async function enrichPending() {
  if (!job.enrich) return;
  job.enrichIdx = job.enrichIdx || 0;
  for (;;) {
    while (job.enrichIdx < job.users.length && job.users[job.enrichIdx].enriched) job.enrichIdx++;
    if (job.enrichIdx >= job.users.length || stopFlag) return;

    const u = job.users[job.enrichIdx];
    setStatus(`Fetching details ${job.enrichIdx + 1} / ${job.users.length} (@${u.username})`);
    try {
      const d = await igFetchRetry(`/api/v1/users/${u.id}/info/`);
      const i = d.user || {};
      Object.assign(u, {
        followers_count: i.follower_count ?? '',
        following_count: i.following_count ?? '',
        posts_count: i.media_count ?? '',
        biography: i.biography || '',
        category: i.category || i.category_name || '',
        website: i.external_url || ''
      });
    } catch (e) {
      // deleted / unavailable account: skip it, anything else stops the job
      if (!(e.kind === 'notfound' || (e.kind === 'http' && e.status === 400))) throw e;
    }
    u.enriched = true;
    job.enrichIdx++;
    if (job.enrichIdx % 5 === 0) await save(false);
    render();
    await afterRequest();
  }
}

/* ---------- main loop ---------- */
const MAX_AUTO_RETRIES = 5;           // how many times to auto-resume after an error
const AUTO_RETRY_BASE_SEC = 60;       // first retry waits 1 min, then 2, 3 … capped at 5 min

function userKeys(u) {
  if (!u) return [];
  const keys = [];
  const rawId = u.pk ?? u.id ?? u.pk_id;
  const id = rawId != null ? String(rawId).trim() : '';
  if (id && id !== 'undefined' && id !== 'null') keys.push(`id:${id}`);
  const uname = (u.username || '').trim().toLowerCase();
  if (uname) keys.push(`u:${uname}`);
  return keys;
}

function syncAndDedupeUsers() {
  seen = new Set();
  if (!job || !Array.isArray(job.users)) return;
  const deduped = [];
  for (const u of job.users) {
    const keys = userKeys(u);
    if (!keys.length || keys.some((k) => seen.has(k))) continue;
    for (const k of keys) seen.add(k);
    deduped.push(u);
  }
  if (deduped.length !== job.users.length) {
    job.users = deduped;
  }
}

const GQL_HASH = {
  followers: 'c76146de99bb02f6415203be841dd25a',
  following: 'd04b0a864b4b54837c0d870b0e77e076'
};
const GQL_EDGE = {
  followers: 'edge_followed_by',
  following: 'edge_follow'
};

function pushUser(u) {
  const keys = userKeys(u);
  if (!keys.length || keys.some((k) => seen.has(k))) return false;
  for (const k of keys) seen.add(k);
  const id = String(u.pk ?? u.id ?? u.pk_id ?? '');
  job.users.push({
    id,
    username: u.username || '',
    full_name: u.full_name || '',
    is_private: !!u.is_private,
    is_verified: !!u.is_verified,
    has_default_avatar: !u.profile_pic_url || /default|s150x150\/.*\.jpg/i.test(u.profile_pic_url || '') || !!u.has_anonymous_profile_picture,
    has_latest_reel_media: !!u.latest_reel_media || !!u.has_reel,
    profile_url: u.username ? `https://www.instagram.com/${u.username}/` : '',
    profile_pic_url: u.profile_pic_url || ''
  });
  return true;
}

async function fetchGraphqlPage() {
  const vars = { id: job.userId, include_reel: false, fetch_mutual: false, first: 50 };
  if (job.gqlCursor) vars.after = job.gqlCursor;
  const q = new URLSearchParams({
    query_hash: GQL_HASH[job.type],
    variables: JSON.stringify(vars)
  });
  const data = await igFetchRetry(`/graphql/query/?${q}`);
  const edge = data && data.data && data.data.user && data.data.user[GQL_EDGE[job.type]];
  if (!edge || !Array.isArray(edge.edges)) return { users: [], nextCursor: null };
  const users = edge.edges.map((e) => e && e.node).filter(Boolean);
  const pi = edge.page_info || {};
  return { users, nextCursor: pi.has_next_page && pi.end_cursor ? String(pi.end_cursor) : null };
}

async function run() {
  if (running || !job) return;
  syncAndDedupeUsers();
  running = true;
  stopFlag = false;
  job.stoppedByUser = false;          // track whether the user explicitly paused
  uiState = 'running';
  runStart = job.users.length;
  updateButtons();
  render();
  await save(true);
  let autoRetry = 0;

  outer:                               // auto-retry wrapper
  while (true) {
    let failed = false;
    try {
      while (!stopFlag) {
        defaultNote();
        await enrichPending();
        if (stopFlag || job.done) break;
        if (job.limit && job.users.length >= job.limit) { job.done = true; continue; }

        defaultNote();
        if (job.gqlMode) {
          let res;
          try {
            res = await fetchGraphqlPage();
          } catch (e) {
            const isTrueAuth = e.kind === 'auth' && (e.status === 401 || e.status === 403);
            if (e.kind === 'rate' || e.kind === 'network' || e.kind === 'paused' || isTrueAuth || (e.kind === 'http' && e.status >= 500)) throw e;
            // GraphQL query unsupported or returned HTML — finish with what we already collected
            job.gqlMode = false;
            job.gqlCursor = null;
            job.done = true;
            await save(true);
            render();
            break;
          }
          for (const u of res.users) pushUser(u);
          if (job.limit && job.users.length >= job.limit) { job.users.length = job.limit; job.done = true; }

          const prevCursor = job.gqlCursor;
          if (!job.done && res.nextCursor && res.nextCursor !== prevCursor) {
            job.gqlCursor = res.nextCursor;
          } else {
            job.gqlMode = false;
            job.gqlCursor = null;
            job.done = true;
          }
          await save(true);
          render();
          autoRetry = 0;
          if (job.done && !job.enrich) { job.reqCount = (job.reqCount || 0) + 1; break; }
          await afterRequest();
          continue;
        }

        const reqCount = job._paginationRetries ? Math.max(job.pageSize, 50) : job.pageSize;
        const q = new URLSearchParams({ count: String(reqCount), search_surface: 'follow_list_page' });
        if (job.nextMaxId) q.set('max_id', job.nextMaxId);
        const data = await igFetchRetry(`/api/v1/friendships/${job.userId}/${job.type}/?${q}`);

        for (const u of data.users || []) pushUser(u);
        if (job.limit && job.users.length >= job.limit) { job.users.length = job.limit; job.done = true; }

        const prevMaxId = job.nextMaxId;
        const nextMaxId = data.next_max_id ? String(data.next_max_id) : null;
        if (nextMaxId && nextMaxId === prevMaxId) {
          job.nextMaxId = null;
          if (!job.done && !job.gqlTried) {
            const total = job.type === 'followers' ? job.profile.followers : job.profile.following;
            const target = job.limit ? Math.min(job.limit, total || job.limit) : total;
            if (target && job.users.length < target) {
              job.gqlMode = true;
              job.gqlTried = true;
              job.gqlCursor = null;
              setStatus('Switching to GraphQL fallback to gather remaining accounts…');
              await save(true);
              continue;
            }
          }
          job.done = true;
        } else if (!nextMaxId || !(data.users || []).length) {
          const total = job.type === 'followers' ? job.profile.followers : job.profile.following;
          const target = job.limit ? Math.min(job.limit, total || job.limit) : total;
          job._paginationRetries = job._paginationRetries || 0;
          if (!job.done && prevMaxId && target && job.users.length < target && job._paginationRetries < 1) {
            job._paginationRetries++;
            job.nextMaxId = prevMaxId;   // keep cursor so retry does not restart from page 1
            await save(true);
            render();
            setStatus(`Instagram paused pagination at ${fmt(job.users.length)}. Retrying after cooldown…`);
            await countdown(30, 'Waiting before retry:');
            if (stopFlag) throw new IGError('Paused', 'paused');
            try {
              const { settings } = await chrome.storage.local.get('settings');
              await setupSession(settings);
            } catch { /* keep the previous session */ }
            continue;
          }
          job.nextMaxId = null;
          if (!job.done && target && job.users.length < target && !job.gqlTried) {
            job.gqlMode = true;
            job.gqlTried = true;
            job.gqlCursor = null;
            setStatus('Switching to GraphQL fallback to gather remaining accounts…');
            await save(true);
            continue;
          }
          job.done = true;
        } else {
          job.nextMaxId = nextMaxId;
          job._paginationRetries = 0;
        }
        await save(true);             // force-save after every page so progress is never lost
        render();
        autoRetry = 0;                // successful page resets the retry counter

        if (job.done && !job.enrich) { job.reqCount = (job.reqCount || 0) + 1; break; }
        await afterRequest();
      }
      if (job.done) defaultNote();
      break outer;                     // normal exit — done or user paused

    } catch (e) {
      if (e.kind === 'paused' || stopFlag) break outer;   // user pressed Pause

      const isRate = e.kind === 'rate';
      const retryable = isRate || e.kind === 'network' || (e.kind === 'http' && e.status >= 500);
      autoRetry++;

      if (!retryable || (!isRate && autoRetry > MAX_AUTO_RETRIES)) {
        // non-retryable or exhausted retries — stop but keep the job resumable
        failed = true;
        setStatus(`Stopped: ${e.message} (${fmt(job.users.length)} saved — press Continue to retry)`, true);
        break outer;
      }

      // --- auto-retry with cooldown ---
      await save(true);
      const waitSec = isRate
        ? Math.min(120 * autoRetry, 600)
        : Math.min(AUTO_RETRY_BASE_SEC * autoRetry, 300);
      const label = isRate ? `#${autoRetry}` : `${autoRetry}/${MAX_AUTO_RETRIES}`;
      setStatus(`${e.message}. Pausing before retry (${label})…`, true);
      await countdown(waitSec, isRate ? `Rate-limit cooldown (${label}) in` : `Auto-resume ${label} in`);
      if (stopFlag) break outer;       // user paused during cooldown

      // refresh session before retrying
      try {
        const { settings } = await chrome.storage.local.get('settings');
        await setupSession(settings);
      } catch { /* keep the previous session */ }

      setStatus('');
      // loop back to outer while(true) → retry the inner fetch loop
    }
  }

  // --- cleanup (runs for every exit path) ---
  if (stopFlag && !job.done) job.stoppedByUser = true;
  running = false;
  await clearSession();
  uiState = job.done ? 'done' : 'paused';
  await save(true);
  render();
  updateButtons();

  if (job.done) {
    if (!job.stoppedByUser) {
      notifyUser('Follower Export Complete', `@${job.username}: ${fmt(job.users.length)} ${job.type} extracted.`);
      await runNextInQueue(job.type);
    } else {
      setStatus(`Scan stopped with ${fmt(job.users.length)} ${job.type} — ready to export.`);
    }
  } else if (!deleted && !job.stoppedByUser) {
    notifyUser('Follower Export Paused', `@${job.username}: stopped at ${fmt(job.users.length)} ${job.type}.`);
    setStatus(`${fmt(job.users.length)} saved. Press Continue to retry, or the export will auto-resume next time you open it.`, true);
  }
}

/* ---------- batch queue ---------- */
async function updateQueueNote() {
  const { pendingQueue = [] } = await chrome.storage.local.get('pendingQueue');
  const el = $('queueNote');
  if (pendingQueue.length) {
    el.hidden = false;
    el.textContent = `Queue: ${pendingQueue.length} remaining (${pendingQueue.map((u) => '@' + u).join(', ')})`;
  } else {
    el.hidden = true;
    el.textContent = '';
  }
}

async function runNextInQueue(type) {
  const { pendingQueue = [] } = await chrome.storage.local.get('pendingQueue');
  if (!pendingQueue.length || stopFlag) { await updateQueueNote(); return; }
  const nextUser = pendingQueue.shift();
  await chrome.storage.local.set({ pendingQueue });
  await updateQueueNote();
  await countdown(3, `Next in queue (@${nextUser}) starting in`);
  if (stopFlag) return;
  await start(nextUser, type);
}

/* ---------- compare snapshots ---------- */
let cmpState = { onlyA: [], onlyB: [], both: [], tab: 'onlyA', page: 1, labelA: '', labelB: '' };

function diffUsers(usersA, usersB) {
  const mapA = new Map(usersA.map((u) => [u.id, u]));
  const mapB = new Map(usersB.map((u) => [u.id, u]));
  const onlyA = [], onlyB = [], both = [];
  for (const [id, u] of mapA) { if (mapB.has(id)) both.push(u); else onlyA.push(u); }
  for (const [id, u] of mapB) { if (!mapA.has(id)) onlyB.push(u); }
  return { onlyA, onlyB, both };
}

function renderCompareTable() {
  const list = cmpState[cmpState.tab] || [];
  $('cmpExportCsv').disabled = list.length === 0;
  $('cmpExportJson').disabled = list.length === 0;
  const n = list.length;
  const totalPages = Math.max(1, Math.ceil(n / PAGE_SIZE));
  cmpState.page = Math.max(1, Math.min(cmpState.page || 1, totalPages));
  const start = (cmpState.page - 1) * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, n);
  renderUserRows($('cmpRows'), list, false, start, end);
  $('cmpNote').textContent = n === 0 ? 'No accounts in this category.' : `Showing ${fmt(start + 1)}–${fmt(end)} of ${fmt(n)} accounts`;
  renderPagination($('cmpPager'), n, cmpState.page, (p) => {
    cmpState.page = p;
    renderCompareTable();
  });
}

async function updateCompare() {
  const idA = $('cmpA').value;
  const idB = $('cmpB').value;
  if (!idA || !idB) return;
  const res = await chrome.storage.local.get([`job:${idA}`, `job:${idB}`]);
  const jobA = res[`job:${idA}`];
  const jobB = res[`job:${idB}`];
  if (!jobA || !jobB) return;
  const d = diffUsers(jobA.users || [], jobB.users || []);
  cmpState.onlyA = d.onlyA;
  cmpState.onlyB = d.onlyB;
  cmpState.both = d.both;
  cmpState.page = 1;
  cmpState.labelA = `${jobA.username}_${jobA.type}`;
  cmpState.labelB = `${jobB.username}_${jobB.type}`;
  $('cntOnlyA').textContent = fmt(d.onlyA.length);
  $('cntOnlyB').textContent = fmt(d.onlyB.length);
  $('cntBoth').textContent = fmt(d.both.length);
  renderCompareTable();
}

async function openCompare() {
  $('result').hidden = true;
  $('startNote').hidden = true;
  $('compareSection').hidden = false;
  $('backToResult').hidden = !job;
  const { history = [] } = await chrome.storage.local.get('history');
  const opts = history.map((h) => {
    const dt = new Date(h.time).toLocaleString();
    return `<option value="${h.id}">@${h.username} · ${h.type} (${fmt(h.count)}) — ${dt}</option>`;
  }).join('');
  $('cmpA').innerHTML = opts;
  $('cmpB').innerHTML = opts;
  if (history.length > 1) $('cmpB').selectedIndex = 1;
  await updateCompare();
}

function closeCompare() {
  $('compareSection').hidden = true;
  $('startNote').hidden = false;
  if (job) $('result').hidden = false;
}

/* ---------- actions ---------- */
async function start(username, type) {
  username = (username || '').trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) { setStatus('Invalid username. Start an export from the extension popup.', true); return; }
  if (type !== 'following') type = 'followers';

  const { settings } = await chrome.storage.local.get('settings');
  stopFlag = false;
  running = true; uiState = 'lookup';
  setStatus('');
  updateButtons(); renderHeading();
  try {
    await setupSession(settings);
    const profile = await lookupProfile(username);
    showProfile(profile);
    job = { id: newId(), startedAt: Date.now(), type, userId: profile.id, username: profile.username, profile,
      users: [], nextMaxId: null, done: false, reqCount: 0, enrichIdx: 0, ...settingsToJob(settings) };
    seen = new Set(); persisted = false; deleted = false;
    window.history.replaceState(null, '', `#/?id=${job.id}`);   // a reload now resumes viewing this export
    $('startNote').textContent = '';
    await updateQueueNote();
    await save(true);
    render();
  } catch (e) {
    await clearSession();
    running = false;
    uiState = 'idle';
    updateButtons(); renderHeading();
    setStatus(e.message, true);
    return;
  }
  running = false;
  await run();
}

async function resume() {
  if (running || resuming || !job || job.done) return;
  if (autoResumeTimer) { clearTimeout(autoResumeTimer); autoResumeTimer = null; }
  resuming = true;
  try {
    const { settings } = await chrome.storage.local.get('settings');
    Object.assign(job, settingsToJob(settings));   // pick up any settings changed since
    try { await setupSession(settings); } catch (e) { setStatus(e.message, true); return; }
    await run();
  } finally {
    resuming = false;
  }
}

async function stopScan() {
  if (!job || job.done) return;
  if (autoResumeTimer) { clearTimeout(autoResumeTimer); autoResumeTimer = null; }
  stopFlag = true;
  job.done = true;
  job.stoppedByUser = true;
  if (running) {
    setStatus('Stopping…');
  } else {
    uiState = 'done';
    await save(true);
    render();
    updateButtons();
    setStatus(`Scan stopped with ${fmt(job.users.length)} ${job.type} — ready to export.`);
  }
}

/* ---------- init ---------- */
(async function init() {
  $('pause').onclick = () => { stopFlag = true; if (job) job.stoppedByUser = true; setStatus('Pausing…'); };
  $('resume').onclick = resume;
  $('stop').onclick = stopScan;
  $('export').onclick = () => {
    const filtered = hasActiveFilters();
    downloadCsv(job, filtered ? getFilteredUsers() : job.users, filtered ? '_filtered' : '');
  };
  $('exportJson').onclick = () => {
    const filtered = hasActiveFilters();
    downloadJson(job, filtered ? getFilteredUsers() : job.users, filtered ? '_filtered' : '');
  };

  for (const id of ['fSearch', 'fVerified', 'fPublic', 'fStory', 'fNoDefault']) {
    $(id).addEventListener('input', () => { currentPage = 1; render(); });
  }

  $('openCompare').onclick = openCompare;
  $('backToResult').onclick = closeCompare;
  $('cmpA').onchange = updateCompare;
  $('cmpB').onchange = updateCompare;
  document.querySelectorAll('.ctab').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('.ctab').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      cmpState.tab = b.dataset.tab;
      cmpState.page = 1;
      renderCompareTable();
    };
  });
  $('cmpExportCsv').onclick = () => {
    const list = cmpState[cmpState.tab] || [];
    downloadCsv({ username: `${cmpState.labelA}_vs_${cmpState.labelB}`, type: cmpState.tab, startedAt: Date.now() }, list);
  };
  $('cmpExportJson').onclick = () => {
    const list = cmpState[cmpState.tab] || [];
    downloadJson({ username: `${cmpState.labelA}_vs_${cmpState.labelB}`, type: cmpState.tab, startedAt: Date.now() }, list);
  };

  // migrate the single-job format used by earlier versions
  const { job: legacy } = await chrome.storage.local.get('job');
  if (legacy && legacy.users) {
    legacy.id = legacy.id || newId();
    legacy.startedAt = legacy.startedAt || Date.now();
    const { history: hist = [] } = await chrome.storage.local.get('history');
    hist.unshift({ id: legacy.id, username: legacy.username, type: legacy.type, time: legacy.startedAt, count: legacy.users.length, done: legacy.done });
    await chrome.storage.local.set({ [`job:${legacy.id}`]: legacy, history: hist });
  }
  if (legacy) await chrome.storage.local.remove('job');

  const p = new URLSearchParams(location.hash.replace(/^#\/?\??/, ''));
  if (p.get('mode') === 'compare') {
    await openCompare();
  } else if (p.get('id')) {
    const key = `job:${p.get('id')}`;
    const r = await chrome.storage.local.get(key);
    if (!r[key]) { setStatus('This export was not found (it may have been deleted). Start a new one from the extension popup.', true); return; }
    job = { enrichIdx: 0, ...r[key] };
    syncAndDedupeUsers();
    persisted = true;
    uiState = job.done ? 'done' : 'paused';
    showProfile(job.profile);
    render();
    defaultNote();
    updateButtons();
    if (p.get('action') === 'continue' && !job.done) {
      window.history.replaceState(null, '', `#/?id=${job.id}`);
      resume();
    } else if (!job.done && !job.stoppedByUser) {
      // Auto-resume: job was interrupted by an error or browser close, not by the user
      window.history.replaceState(null, '', `#/?id=${job.id}`);
      setStatus(`Resuming interrupted export (${fmt(job.users.length)} already saved)…`);
      autoResumeTimer = setTimeout(() => { autoResumeTimer = null; resume(); }, 1500);   // small delay so the user sees what's happening
    }
  } else if (p.get('username')) {
    start(p.get('username'), p.get('type'));
  } else {
    setStatus('Click the extension icon in the toolbar to start an export.');
  }
})();
