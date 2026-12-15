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
import { applySiteTitle, applyTheme, fatal, notify, show, timezoneLabel } from './ui.js';
import { bindSettingsEvents, closeSettings, openSettings } from './settings.js';

const $ = (id) => document.getElementById(id);

const state = {
  timezone: 'UTC',
  list: [],
  index: -1,
  latestId: null,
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
      formatter = new Intl.DateTimeFormat('zh-CN', {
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
  $('article-tz').textContent = timezoneLabel(state.timezone);
  // The upload guide's example repeats the title as a leading H1 in the
  // Markdown; the page already shows the title, so drop an identical one.
  const body = String(article.content ?? '').replace(
    /^\s*#\s+(.+?)\s*(?:\r?\n|$)/,
    (line, heading) => (heading.trim() === String(article.title ?? '').trim() ? '' : line)
  );
  renderMarkdown($('article-body'), body);
  window.scrollTo(0, 0);
}

/** “最新文章” is a way back, so it only appears when there is somewhere
 *  to go back to: never on the newest article itself. */
function updatePager(articleId) {
  const latest = $('btn-latest');
  if (latest) latest.hidden = Boolean(state.latestId && articleId === state.latestId);
}

async function loadById(id) {
  setLoading(true);
  try {
    const res = await api.get(`/api/articles/${encodeURIComponent(id)}`);
    paint(res.article);
    state.index = state.list.findIndex((item) => item.id === res.article.id);
    updatePager(res.article.id);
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
    state.latestId = res.article.id;
    paint(res.article);
    state.index = state.list.findIndex((item) => item.id === res.article.id);
    if (state.index < 0) {
      state.list.unshift({ id: res.article.id });
      state.index = 0;
    }
    updatePager(res.article.id);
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
function setArchiveOpen(expanded, remember = true) {
  const open = Boolean(expanded);
  // The state lives on the whole app, not just the layout: the top bar,
  // reader and travelling toggle all move from the same class.
  $('view-app')?.classList.toggle('archive-open', open);
  $('layout')?.classList.toggle('expanded', open);
  $('layout')?.classList.toggle('collapsed', !open);
  const toggle = $('btn-toggle-archive');
  toggle?.setAttribute('aria-expanded', String(open));
  if (toggle) toggle.title = open ? '收起时间归档' : '展开时间归档';
  if (remember) {
    try {
      localStorage.setItem('infotoday.archive.open', open ? '1' : '0');
    } catch {
      /* storage may be blocked */
    }
  }
}

function wireApp() {
  const toggle = $('btn-toggle-archive');
  toggle?.addEventListener('click', () => {
    setArchiveOpen(!$('view-app')?.classList.contains('archive-open'));
  });

  try {
    if (localStorage.getItem('infotoday.archive.open') === '1') setArchiveOpen(true, false);
  } catch {
    /* ignore */
  }

  $('btn-older')?.addEventListener('click', () => step(1));
  $('btn-newer')?.addEventListener('click', () => step(-1));
  $('btn-latest')?.addEventListener('click', () => {
    location.hash = '#/';
    loadLatest();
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
    route();
  }
}

/** The Worker normally serves the avatar in the document itself; this only
 *  covers a document that arrived without one (local static serving). */
function showBootAvatar(user) {
  const stack = document.querySelector('.boot-stack');
  if (!stack || !user?.avatar_url || stack.querySelector('.boot-avatar')) return;
  const img = document.createElement('img');
  img.className = 'boot-avatar';
  img.alt = '';
  img.width = 80;
  img.height = 80;
  img.src = '/api/avatar';
  stack.insertBefore(img, stack.firstChild);
}

async function startReader() {
  // The loading screen stays up until the archive and the first article are
  // in, so the page arrives finished instead of assembling itself in view.
  wireApp();

  try {
    const list = await api.get('/api/articles?limit=100&page=1');
    state.list = list.items ?? [];
    state.latestId = state.list[0]?.id ?? null;
    const meta = $('topbar-meta');
    if (meta) meta.textContent = `全站共${list.total ?? state.list.length}篇文章`;
  } catch {
    state.list = [];
  }

  navigation = createNavigation($('archive-tree'), (item) => {
    location.hash = `#/article/${item.id}`;
    if (window.matchMedia('(max-width: 900px)').matches) setArchiveOpen(false);
  });
  try {
    await navigation.load();
  } catch (error) {
    notify(`归档加载失败：${error.message}`, 'error');
  }
  try {
    await route();
  } finally {
    show('app');
  }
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
      // The OAuth callback reports failures via #/login-denied?reason=...;
      // during initialization the wizard must surface that reason instead of
      // silently showing the GitHub step again.
      const reason = new URLSearchParams((location.hash.split('?')[1] ?? '')).get('reason');
      const msg = $('setup-msg');
      if (reason && msg) {
        msg.textContent = `GitHub 授权未完成：${reason}`;
        msg.className = 'form-msg error';
      }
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
  applySiteTitle(bootstrap.preferences?.site_name);
  showBootAvatar(bootstrap.user);
  await startReader();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    boot().catch((error) => fatal('启动失败', error?.message ?? String(error)));
  });
} else {
  boot().catch((error) => fatal('启动失败', error?.message ?? String(error)));
}
