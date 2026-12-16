/**
 * First-run initialization wizard (spec 4 + 5).
 *
 * The UI mirrors the server state machine but never drives it: the current step
 * is always derived from GET /api/setup/status, and the backend independently
 * rejects any step whose prerequisites are unmet.
 */

import { api } from './api.js?v=20261216d';
import { renderQr, copyText } from './qr.js?v=20261216d';
import { fillTimezoneSelect } from './ui.js?v=20261216d';

const PANELS = ['gate', '1', '2', '3', '4'];

export function initSetup({ onDone }) {
  const panels = new Map(PANELS.map((name) => [name, document.querySelector(`[data-panel="${name}"]`)]));
  const railItems = [...document.querySelectorAll('#wizard-rail li')];
  const msg = document.getElementById('setup-msg');
  fillTimezoneSelect(document.getElementById('setup-tz'), 'Etc/GMT-8');

  let totp = null; // { secret, otpauthUri }
  let progress = null;

  function say(text, kind = 'info') {
    if (msg) {
      msg.textContent = text;
      msg.className = `form-msg ${kind}`;
    }
  }

  function showPanel(name) {
    for (const [key, node] of panels) if (node) node.hidden = key !== name;
    railItems.forEach((li, index) => {
      const mine = index === 0 ? 'gate' : String(index);
      li.classList.toggle('done', PANELS.indexOf(mine) < PANELS.indexOf(name));
      li.classList.toggle('active', mine === name);
    });
  }

  function toggleGate() {
    const needs = Boolean(progress?.needsPassword);
    const form = document.getElementById('gate-form');
    const open = document.getElementById('gate-none');
    if (form) form.hidden = !needs;
    if (open) open.hidden = needs;
  }

  function markOAuth(bound) {
    const note = document.getElementById('oauth-bound');
    const next = document.getElementById('btn-next-1');
    const start = document.getElementById('btn-oauth');
    if (note) {
      note.hidden = !bound;
      if (bound && progress?.boundUser) note.querySelector('strong').textContent = `@${progress.boundUser.username}`;
    }
    if (next) next.disabled = !bound;
    if (start) start.classList.toggle('invisible', bound);
  }

  /** Server-derived step selection. */
  async function refresh() {
    progress = await api.get('/api/setup/status');
    if (progress.status === 'INITIALIZED') {
      onDone();
      return progress;
    }
    if (!progress.hasSetupSession) {
      toggleGate();
      showPanel('gate');
      return progress;
    }
    if (!progress.steps.githubBound) {
      markOAuth(false);
      showPanel('1');
      return progress;
    }
    markOAuth(true);
    if (!progress.steps.totpGenerated) {
      showPanel('2');
      await ensureGenerated();
      return progress;
    }
    if (!progress.steps.totpVerified) {
      showPanel('3');
      return progress;
    }
    showPanel('4');
    return progress;
  }

  async function ensureGenerated() {
    if (totp) return totp;
    const res = await api.post('/api/setup/totp/generate', {});
    totp = res.totp;
    const secretEl = document.getElementById('totp-secret');
    const uriEl = document.getElementById('totp-uri');
    if (secretEl) secretEl.textContent = totp.secret;
    if (uriEl) uriEl.textContent = totp.otpauthUri;
    const box = document.getElementById('qr-box');
    if (box) renderQr(box, totp.otpauthUri);
    return totp;
  }

  // ---- gate -------------------------------------------------------------
  document.getElementById('btn-start')?.addEventListener('click', async () => {
    try {
      say('');
      await api.post('/api/setup/unlock', {});
      await refresh();
    } catch (error) {
      say(error.message, 'error');
    }
  });

  document.getElementById('gate-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = document.getElementById('gate-password');
    try {
      say('');
      await api.post('/api/setup/unlock', { password: input?.value ?? '' });
      if (input) input.value = '';
      await refresh();
    } catch (error) {
      say(error.message, 'error');
    }
  });

  document.getElementById('btn-restart-setup')?.addEventListener('click', async (event) => {
    event.preventDefault();
    const needsPassword = Boolean(progress?.needsPassword);
    const value = needsPassword
      ? window.prompt('请输入初始化密码以确认重置：')
      : '';
    if (needsPassword && value === null) return;
    if (!window.confirm('将清除本次未完成的初始化数据（GitHub 绑定与 TOTP 密钥），确认继续？')) return;
    try {
      say('');
      await api.post('/api/setup/restart', { password: needsPassword ? value : '' });
      totp = null;
      await refresh();
      say('已重置，请重新开始初始化。', 'ok');
    } catch (error) {
      say(error.message, 'error');
    }
  });

  // ---- STEP 01 : GitHub -------------------------------------------------
  document.getElementById('btn-next-1')?.addEventListener('click', async () => {
    try {
      say('');
      showPanel('2');
      await ensureGenerated();
    } catch (error) {
      say(error.message, 'error');
    }
  });

  // ---- STEP 02 : secret -------------------------------------------------
  document.getElementById('btn-regen-totp')?.addEventListener('click', async () => {
    try {
      say('');
      totp = null;
      await ensureGenerated();
      say('已生成新的密钥，请重新扫码保存。', 'ok');
    } catch (error) {
      say(error.message, 'error');
    }
  });

  document.getElementById('btn-copy-secret')?.addEventListener('click', async () => {
    if (!totp) return;
    say((await copyText(totp.secret)) ? '密钥已复制到剪贴板。' : '复制失败，请手动选择复制。', 'ok');
  });

  document.getElementById('btn-copy-uri')?.addEventListener('click', async () => {
    if (!totp) return;
    say((await copyText(totp.otpauthUri)) ? 'otpauth URI 已复制。' : '复制失败，请手动选择复制。', 'ok');
  });

  document.getElementById('btn-next-2')?.addEventListener('click', async () => {
    try {
      say('');
      await ensureGenerated();
      showPanel('3');
    } catch (error) {
      say(error.message, 'error');
    }
  });

  // ---- STEP 03 : verify -------------------------------------------------
  document.getElementById('totp-verify-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = document.getElementById('totp-code');
    const code = (input?.value ?? '').replace(/\D/g, '');
    if (code.length !== 6) return say('请输入 6 位动态码。', 'error');
    try {
      say('');
      const res = await api.post('/api/setup/totp/verify', { code });
      if (input) input.value = '';
      await refresh();
      say(res.message ?? '验证通过。', 'ok');
    } catch (error) {
      say(error.message, 'error');
    }
  });

  // ---- STEP 04 : preferences -------------------------------------------
  document.getElementById('btn-finish')?.addEventListener('click', async () => {
    const timezone = document.getElementById('setup-tz')?.value?.trim() || 'UTC';
    const theme = document.getElementById('setup-theme')?.value || 'system';
    try {
      say('');
      const res = await api.post('/api/setup/complete', { timezone, theme });
      say(res.message ?? '初始化完成。', 'ok');
      onDone();
    } catch (error) {
      say(error.message, 'error');
    }
  });

  return { refresh };
}
