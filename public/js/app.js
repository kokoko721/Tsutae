/**
 * Reader application: bootstrap, hash routing, article loading, archive panel.
 *
 * The page is a single reading surface: newest article on the home view, a
 * collapsible time archive on the left, and a settings entry at the bottom of
 * that navigation. No categories, no tags, no multi-level sections.
 */

import { api } from './api.js';
import { renderMarkdown } from './markdown.js';
import { createNavigation } from './navigation.js';
import { applyTheme, cycleTheme, fatal, notify, show } from './ui.js';
import { bindSettingsEvents, closeSettings, openSettings } from './settings.js';

const $ = (id) => document.getElementById(id);

const state = {
  timezone: 'UTC',
  list: [],
  index: -1,
};

let navigation = null;

// --------------------------------------------------------------------------
// time formatting in the configured zone
// --------------------------------------------------------------------------
let formatter = null;
let formatterZone = null;

function formatWhen(unixSeconds) {
  if (formatterZone !== state.timezone || !formatter) {
    try {
      formatter = new Intl.DateTimeFormat(undefined, {
        timeZone: state.timezone,
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
      formatterZone = state.timezone;
    } catch {
      formatter = null;
    }
  }
  const date = new Date(unixSeconds * 1000);
  return formatter ? formatter.format(date) : date.toISOString();
}

// --------------------------------------------------------------------------
// article loading
// --------------------------------------------------------------------------
function setLoading(on) {
  document.body.classList.toggle('loading', Boolean(on));
}

function showEmpty() {
  $('article')?.setAttribute('hidden', '');
  $('reader-empty')?.removeAttribute('hidden');
}

function paint(article) {
  $('reader-empty')?.setAttribute('hidden', '');
  $('article')?.removeAttribute('hidden');
  $('article-title').textContent = article.title;
  const time = $('article-time');
  time.textContent = formatWhen(article.created_at);
  time.dateTime = new Date(article.created_at * 1000).toISOString();
  $('article-tz').textContent = state.timezone;
  renderMarkdown($('article-body'), article.content);
  window.scrollTo(0, 0);
}

async function loadById(id) {
  setLoading(true);
  try {
    const res = await api.get(`/api/articles/${encodeURIComponent(id)}`);
    paint(res.article);
    state.index = state.list.findIndex((item) => item.id === res.article.id);
    navigation?.markSelected(res.article.id);
  } catch (error) {
    notify(`无法打开这篇文章：${error.message}`, 'error');
    showEmpty();
  } finally {
    setLoading(false);
  }
}

async function loadLatest() {
  setLoading(true);
  try {
    const res = await api.get('/api/articles/latest');
    if (!res.article) {
      showEmpty();
      return;
    }
    paint(res.article);
    state.index = state.list.findIndex((item) => item.id === res.article.id);
    if (state.index < 0) state.list.unshift({ id: res.article.id });
    navigation?.markSelected(res.article.id);
  } catch (error) {
    notify(`首页加载失败：${error.message}`, 'error');
    showEmpty();
  } finally {
    setLoading(false);
  }
}

function step(delta) {
  const target = state.list[state.index + delta];
  if (target) location.hash = `#/article/${target.id}`;
  else notify(delta > 0 ? '已经是最后一片了。' : '这已经是最新的文章。', 'info');
}

// --------------------------------------------------------------------------
// routing (hash based, so static assets stay in charge of the document)
// --------------------------------------------------------------------------
function route() {
  const hash = location.hash || '#/';
  if (hash.startsWith('#/setup')) return; // handled by the wizard view
  const match = /^#\/article\/([A-Za-z0-9_-]{6,40})/.exec(hash);
  if (match) return loadById(match[1]);
  return loadLatest();
}

window.addEventListener('hashchange', () => {
  if (!$('view-app')?.hidden) route();
});

// --------------------------------------------------------------------------
// app wiring
// --------------------------------------------------------------------------
function wireApp() {
  const layout = $('layout');
  const toggle = $('btn-toggle-archive');
  toggle?.addEventListener('click', () => {
    const expanded = layout?.classList.toggle('expanded');
    layout?.classList.toggle('collapsed', !expanded);
    toggle.setAttribute('aria-expanded', String(Boolean(expanded)));
    try {
      localStorage.setItem('infotoday.archive.open', expanded ? '1' : '0');
    } catch {
      /* storage may be blocked */
    }
  });

  try {
    if (localStorage.getItem('infotoday.archive.open') === '1') toggle?.click();
  } catch {
    /* ignore */
  }

  $('btn-older')?.addEventListener('click', () => step(1));
  $('btn-newer')?.addEventListener('click', () => step(-1));
  $('btn-latest')?.addEventListener('click', () => {
    location.hash = '#/';
    loadLatest();
  });
  $('btn-theme-quick')?.addEventListener('click', () => {
    const next = cycleTheme();
    api.patch('/api/settings', { theme: next === 'dark' ? 'dark' : 'light' }).catch(() => {});
  });
  $('btn-settings')?.addEventListener('click', () => openSettings(onSettingsSaved));

  bindSettingsEvents({
    onSaved: onSettingsSaved,
    onSignedOut: () => {
      closeSettings();
      location.hash = '#/';
      location.reload();
    },
  });
}

async function onSettingsSaved(updated) {
  if (updated?.timezone) {
    state.timezone = updated.timezone;
    if (navigation) await navigation.load().catch(() => {});
  }
  route();
}

async function startReader() {
  show('app');
  wireApp();

  try {
    const list = await api.get('/api/articles?limit=100&page=1');
    state.list = list.items ?? [];
    const meta = $('topbar-meta');
    if (meta) meta.textContent = `${list.total} 篇文章`;
  } catch {
    state.list = [];
  }

  navigation = createNavigation($('archive-tree'), (item) => {
    location.hash = `#/article/${item.id}`;
  });
  try {
    await navigation.load();
  } catch (error) {
    notify(`归档加载失败：${error.message}`, 'error');
  }
  await route();
}

// --------------------------------------------------------------------------
// bootstrap
// --------------------------------------------------------------------------
async function boot() {
  let bootstrap;
  try {
    bootstrap = await api.get('/api/bootstrap');
  } catch (error) {
    return fatal('站点不可用', error.message);
  }

  state.timezone = bootstrap.preferences?.timezone ?? 'UTC';
  applyTheme(bootstrap.preferences?.theme ?? 'system');

  // 1. site not initialized yet -> wizard (backend decides, not the browser)
  if (!bootstrap.initialized) {
    show('setup');
    const { initSetup } = await import('./setup.js');
    const wizard = initSetup({ onDone: () => boot() });
    try {
      await wizard.refresh();
    } catch (error) {
      fatal('无法进入初始化向导', error.message);
    }
    return;
  }

  // 2. initialized but anonymous -> GitHub login
  if (!bootstrap.authenticated) {
    show('login');
    const reason = new URLSearchParams((location.hash.split('?')[1] ?? '')).get('reason');
    const denied = $('login-denied');
    if (reason && denied) {
      denied.hidden = false;
      denied.textContent = decodeURIComponent(reason);
    }
    return;
  }

  // 3. logged in -> read
  await startReader();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    boot().catch((error) => fatal('启动失败', error?.message ?? String(error)));
  });
} else {
  boot().catch((error) => fatal('启动失败', error?.message ?? String(error)));
}
