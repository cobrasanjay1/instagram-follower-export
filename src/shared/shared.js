'use strict';
// Shared by popup.js and dashboard.js

const DEFAULTS = { pageSize: 12, delayMin: 2, delayMax: 12, batchEvery: 200, pauseMin: 1, pauseMax: 3, limitOn: true, limit: 50000, enrich: false, useSession: false };

// stored popup settings -> the fields a job needs
function settingsToJob(s) {
  s = { ...DEFAULTS, ...(s || {}) };
  const delayMin = Number(s.delayMin), pauseMin = Number(s.pauseMin);
  return {
    pageSize: Number(s.pageSize),
    delayMin,
    delayMax: Math.max(delayMin, Number(s.delayMax)),
    batchEvery: Math.max(1, Math.round(Number(s.batchEvery))),
    pauseMin,
    pauseMax: Math.max(pauseMin, Number(s.pauseMax)),
    limit: s.limitOn ? Number(s.limit) : 0,
    enrich: !!s.enrich
  };
}

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;           // neutralise spreadsheet formula injection
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function downloadCsv(job, usersOverride, suffix = '') {
  const users = usersOverride || (job && job.users);
  if (!job || !users || !users.length) return;
  const withDetails = users.some((u) => u.enriched);
  const head = ['#', 'user_id', 'username', 'full_name', 'is_private', 'is_verified', 'has_default_avatar', 'last_story', 'profile_url', 'avatar_url'];
  if (withDetails) head.push('followers_count', 'following_count', 'posts_count', 'biography', 'category', 'website');
  const lines = [head.join(',')];
  users.forEach((u, i) => {
    const row = [i + 1, u.id, u.username, u.full_name, u.is_private ? 'YES' : 'NO', u.is_verified ? 'YES' : 'NO',
      u.has_default_avatar ? 'YES' : 'NO', u.has_latest_reel_media ? 'YES' : 'NO',
      u.profile_url || (u.username ? `https://www.instagram.com/${u.username}/` : ''), u.profile_pic_url];
    if (withDetails) row.push(u.followers_count, u.following_count, u.posts_count, u.biography, u.category, u.website);
    lines.push(row.map(csvCell).join(','));
  });
  const date = new Date(job.startedAt || Date.now()).toISOString().slice(0, 10);
  downloadBlob(new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }), `${job.username}_${job.type}${suffix}_${date}.csv`);
}

function downloadJson(job, usersOverride, suffix = '') {
  const users = usersOverride || (job && job.users);
  if (!job || !users || !users.length) return;
  const out = users.map((u, i) => {
    const item = {
      index: i + 1,
      user_id: u.id,
      username: u.username,
      full_name: u.full_name,
      is_private: !!u.is_private,
      is_verified: !!u.is_verified,
      has_default_avatar: !!u.has_default_avatar,
      last_story: !!u.has_latest_reel_media,
      profile_url: u.profile_url || (u.username ? `https://www.instagram.com/${u.username}/` : ''),
      avatar_url: u.profile_pic_url || ''
    };
    if (u.enriched) {
      Object.assign(item, {
        followers_count: u.followers_count,
        following_count: u.following_count,
        posts_count: u.posts_count,
        biography: u.biography,
        category: u.category,
        website: u.website
      });
    }
    return item;
  });
  const date = new Date(job.startedAt || Date.now()).toISOString().slice(0, 10);
  downloadBlob(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json;charset=utf-8' }), `${job.username}_${job.type}${suffix}_${date}.json`);
}
