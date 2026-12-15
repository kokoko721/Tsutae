/**
 * Settings modal: preferences, bound GitHub account, TOTP rotation, sign out.
 */

import { api } from './api.js';
import { renderQr, copyText } from './qr.js';
import { applySiteTitle, applyTheme, fillTimezoneSelect, notify } from './ui.js';

const $ = (id) => document.getElementById(id);
let stagedSecret = null;
let bound = false;

export function openSettings(onSaved) {
  const modal = $('modal-settings');
  if (!modal) return;
  fillTimezoneSelect($('set-tz'), $('set-tz')?.value || 'Etc/GMT-8');
  modal.hidden = false;
  document.body.classList.add('modal-open');
  refresh(onSaved);
}

export function closeSettings() {
  const modal = $('modal-settings');
  if (!modal) return;
  modal.hidden = true;
  document.body.classList.remove('modal-open');
}

async function refresh(onSaved) {
  try {
    const res = await api.get('/api/settings');
    $('set-username').textContent = `@${res.account.username}`;
    const avatar = $('set-avatar');
    if (res.account.avatar_url) {
      avatar.src = '/api/avatar';
      avatar.hidden = false;
    } else {
      avatar.hidden = true;
    }
    $('set-title').value = res.settings.site_name ?? 'InfoToday';
    fillTimezoneSelect($('set-tz'), res.settings.timezone);
    $('set-theme').value = res.settings.theme;
    $('rotate-idle').hidden = Boolean(res.totp.rotation_pending);
    $('rotate-flow').hidden = !res.totp.rotation_pending;
    if (!res.totp.rotation_pending) resetRotationUi();
    void onSaved;
    void res;
  } catch (error) {
    notify(error.message, 'error');
  }
}

function resetRotationUi() {
  stagedSecret = null;
  $('rotate-result')?.setAttribute('hidden', '');
  const a = $('rotate-current');
  const b = $('rotate-new');
  if (a) a.value = '';
  if (b) b.value = '';
}

export function bindSettingsEvents({ onSaved, onSignedOut }) {
  if (bound) return;
  bound = true;

  $('btn-close-settings')?.addEventListener('click', closeSettings);
  $('modal-settings')?.addEventListener('click', (event) => {
    if (event.target?.id === 'modal-settings') closeSettings();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSettings();
  });

  // Preferences apply immediately; there is no save button.
  async function patchPreferences(patch) {
    try {
      const res = await api.patch('/api/settings', patch);
      if (res.updated.theme) applyTheme(res.updated.theme);
      if (res.updated.site_name) applySiteTitle(res.updated.site_name);
      onSaved?.(res.updated);
    } catch (error) {
      notify(error.message, 'error');
      refresh(onSaved);
    }
  }
  $('set-title')?.addEventListener('change', (event) => {
    const title = event.target.value.trim();
    if (!title) {
      notify('标题不能为空。', 'error');
      refresh(onSaved);
      return;
    }
    event.target.value = title;
    patchPreferences({ site_name: title });
  });
  $('set-title')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.target.blur();
  });
  $('set-tz')?.addEventListener('change', (event) => patchPreferences({ timezone: event.target.value }));
  $('set-theme')?.addEventListener('change', (event) => {
    applyTheme(event.target.value);
    patchPreferences({ theme: event.target.value });
  });

  $('btn-rotate-totp')?.addEventListener('click', () => {
    $('rotate-idle')?.setAttribute('hidden', '');
    $('rotate-flow')?.removeAttribute('hidden');
  });

  $('rotate-confirm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const res = await api.post('/api/settings/totp/rotate', {
        current_totp_code: $('rotate-current').value.trim(),
      });
      stagedSecret = res.totp;
      $('rotate-secret').textContent = res.totp.secret;
      renderQr($('rotate-qr'), res.totp.otpauthUri);
      $('rotate-result')?.removeAttribute('hidden');
      notify(res.message, 'ok');
    } catch (error) {
      notify(error.message, 'error');
    }
  });

  $('btn-copy-rotate')?.addEventListener('click', async () => {
    if (!stagedSecret) return;
    notify((await copyText(stagedSecret.secret)) ? '新密钥已复制。' : '复制失败，请手动选择。', 'ok');
  });

  $('rotate-verify')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const res = await api.post('/api/settings/totp/rotate/verify', {
        code: $('rotate-new').value.trim(),
      });
      $('rotate-flow')?.setAttribute('hidden', '');
      $('rotate-idle')?.removeAttribute('hidden');
      resetRotationUi();
      notify(res.message, 'ok');
    } catch (error) {
      notify(error.message, 'error');
    }
  });

  $('btn-rotate-cancel')?.addEventListener('click', async () => {
    try {
      await api.post('/api/settings/totp/rotate/cancel', {});
      notify('已取消轮换，原密钥继续有效。', 'ok');
    } catch (error) {
      notify(error.message, 'error');
    }
    $('rotate-flow')?.setAttribute('hidden', '');
    $('rotate-idle')?.removeAttribute('hidden');
    resetRotationUi();
  });

  $('btn-signout')?.addEventListener('click', async () => {
    try {
      await api.post('/api/logout', {});
    } finally {
      onSignedOut?.();
    }
  });

  $('btn-signout-all')?.addEventListener('click', async () => {
    if (!window.confirm('注销所有设备？当前登录也会失效。')) return;
    try {
      const res = await api.post('/api/logout-all', {});
      notify(`已注销 ${res.revoked} 个会话。`, 'ok');
      onSignedOut?.();
    } catch (error) {
      notify(error.message, 'error');
    }
  });
}
