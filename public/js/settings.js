/**
 * Settings modal: preferences, bound GitHub account, TOTP rotation, sign out.
 */

import { api } from './api.js';
import { renderQr, copyText } from './qr.js';
import { applyTheme, notify } from './ui.js';

const $ = (id) => document.getElementById(id);
let stagedSecret = null;
let bound = false;

export function openSettings(onSaved) {
  const modal = $('modal-settings');
  if (!modal) return;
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
    $('set-github-id').textContent = `GitHub ID ${res.account.github_id}`;
    const avatar = $('set-avatar');
    if (res.account.avatar_url) {
      avatar.src = res.account.avatar_url;
      avatar.hidden = false;
    } else {
      avatar.hidden = true;
    }
    $('set-tz').value = res.settings.timezone;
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

  $('btn-save-settings')?.addEventListener('click', async () => {
    try {
      const timezone = $('set-tz').value.trim();
      const theme = $('set-theme').value;
      const res = await api.patch('/api/settings', { timezone, theme });
      applyTheme(res.updated.theme ?? theme);
      notify('设置已保存。', 'ok');
      onSaved?.(res.updated);
    } catch (error) {
      notify(error.message, 'error');
    }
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
