/**
 * Settings modal, in iOS Settings levels: the home level (account with
 * nickname + role seal, site preferences, public access, registration),
 * then article management and user management as pushed levels with a
 * back button. Site-wide controls are administrator-only; a regular
 * account sees its own account row and sign-out.
 */

import { api } from './api.js?v=20261218l';
import { renderQr, copyText } from './qr.js?v=20261218l';
import { applySiteTitle, applyTheme, fillTimezoneSelect, notify } from './ui.js?v=20261218l';
import { LANGUAGES, applyLanguage } from './i18n.js?v=20261218l';

const $ = (id) => document.getElementById(id);
let stagedSecret = null;
let bound = false;
let account = null;
let isAdmin = false;
let savedCallback = null;
let level = 'home';
let backTo = null;
let articlesCache = [];
let usersCache = [];
let currentArticle = null;
let currentUser = null;
let levelsCache = [];
let currentLevel = null;
let defaultReaders = { mode: 'site', user_ids: [], level_ids: [] };
let readersContext = { endpoint: '/api/admin/default-readers', hint: '没有单独设置黑白名单的文章，按这里决定谁可以看' };
let levelColor = 'blue';
let siteTheme = 'system';
let siteTimezone = 'Etc/GMT-8';
let siteLanguage = 'zh-Hans';
let commentOffset = 0;

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Nickname with its level seal (gold administrator, custom colour for a
 *  custom level, none for an ordinary user), @handle underneath. */
function paintAccount() {
  if (!account) return;
  $('set-nickname').textContent = account.nickname || account.username;
  $('set-username').textContent = `@${account.username}`;
  const badge = $('set-role-badge');
  if (account.level) {
    badge.className = `role-badge ${account.level.color}`;
    $('set-role-label').textContent = account.level.name;
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

function setNicknameEditing(editing) {
  $('account-name-line').hidden = editing;
  $('nickname-form').hidden = !editing;
  $('btn-edit-nickname').hidden = editing;
  $('btn-save-nickname').hidden = !editing;
  $('btn-cancel-nickname').hidden = !editing;
  if (editing) {
    const input = $('set-nickname-input');
    input.value = account?.nickname || account?.username || '';
    input.focus();
    input.select();
  }
}

function paintSwitch(id, on) {
  $(id)?.setAttribute('aria-checked', String(Boolean(on)));
}

const SEAL_SVG =
  '<svg class="role-seal" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path d="M12 1.6l2.4 1.9 3-.6 1.2 2.8 2.8 1.2-.6 3 1.9 2.4-1.9 2.4.6 3-2.8 1.2-1.2 2.8-3-.6-2.4 1.9-2.4-1.9-3 .6-1.2-2.8-2.8-1.2.6-3L1.3 12l1.9-2.4-.6-3 2.8-1.2 1.2-2.8 3 .6z" fill="currentColor"/>' +
  '<path d="M8.6 12.4l2.3 2.3 4.5-4.9" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CHEVRON_SVG =
  '<svg class="row-chevron" width="8" height="14" viewBox="0 0 8 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 1.5 6.5 7l-5 5.5"/></svg>';

function levelBadgeHtml(user, mini = false) {
  if (!user.level) return '';
  return `<span class="role-badge ${user.level.color}${mini ? ' mini' : ''}">${SEAL_SVG}<span>${escapeHtml(user.level.name)}</span></span>`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDate(unixSeconds) {
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
    .format(new Date(unixSeconds * 1000));
}

// ---------------------------------------------------------------- levels
const LEVELS = {
  home: { panel: 'panel-home', title: '设置' },
  articles: { panel: 'panel-articles', title: '文章管理', back: 'home', backLabel: '设置' },
  article: { panel: 'panel-article', title: '文章', back: 'articles', backLabel: '文章管理' },
  readers: { panel: 'panel-default-readers', title: '默认允许的读者', back: 'articles', backLabel: '文章管理' },
  users: { panel: 'panel-users', title: '用户管理', back: 'home', backLabel: '设置' },
  user: { panel: 'panel-user', title: '用户', back: 'users', backLabel: '用户管理' },
  levels: { panel: 'panel-levels', title: '用户层级', back: 'users', backLabel: '用户管理' },
  level: { panel: 'panel-level', title: '层级', back: 'levels', backLabel: '用户层级' },
  comments: { panel: 'panel-comments', title: '评论足迹', back: 'home', backLabel: '设置' },
  tempLinks: { panel: 'panel-temp-links', title: '临时链接', back: 'home', backLabel: '设置' },
  tags: { panel: 'panel-tags', title: '标签管理', back: 'articles', backLabel: '文章管理' },
  tagReaders: { panel: 'panel-tag-readers', title: '标签默认读者设置', back: 'readers', backLabel: '默认允许的读者' },
  tagReader: { panel: 'panel-default-readers', title: '标签默认读者', back: 'tagReaders', backLabel: '标签默认读者设置' },
  contentDisplay: { panel: 'panel-content-display', title: '内容显示', back: 'home', backLabel: '设置' },
};

function showLevel(name) {
  level = name;
  const meta = LEVELS[name];
  backTo = meta.back ?? null;
  for (const value of Object.values(LEVELS)) $(value.panel).hidden = true;
  $(meta.panel).hidden = false;
  $('settings-title').textContent = meta.title;
  $('btn-settings-back').hidden = !backTo;
  $('settings-back-label').textContent = meta.backLabel ?? '设置';
  document.querySelector('#modal-settings .modal-head')?.classList.toggle('has-back', Boolean(backTo));
  $('modal-settings').scrollTop = 0;
  const entry = $('tag-readers-entry');
  if (entry) entry.hidden = name !== 'readers';
  // Hide the centred title when it would overlap the back label
  const title = $('settings-title');
  title.style.visibility = '';
  if (backTo) {
    const head = document.querySelector('#modal-settings .modal-head');
    const back = $('btn-settings-back');
    const headRect = head.getBoundingClientRect();
    const backRect = back.getBoundingClientRect();
    const titleWidth = title.getBoundingClientRect().width;
    const titleLeft = headRect.left + headRect.width / 2 - titleWidth / 2;
    if (titleLeft < backRect.right + 8) title.style.visibility = 'hidden';
  }
}

// ------------------------------------------------------- article levels
const MODE_LABELS = {
  site: '不限制',
  default: '跟随默认允许的读者',
  user_whitelist: '用户白名单',
  user_blacklist: '用户黑名单',
  level_whitelist: '层级白名单',
  level_blacklist: '层级黑名单',
};
const MODE_HINTS = {
  site: '按站点规则：开启「访问无需登录」时任何人可看，否则登录后可看',
  default: '按「默认允许的读者」的设置决定谁可以看这篇文章',
  user_whitelist: '只有你和下面勾选的用户可以看，其他人连标题都看不到',
  user_blacklist: '下面勾选的看不到（包括访客），其他人可以看',
  level_whitelist: '只有你和下面勾选层级的用户可以看，其他人连标题都看不到',
  level_blacklist: '下面勾选层级的看不到（包括访客），其他人可以看',
};
const articleMode = (a) =>
  a.visibility === 'default' ? 'default' : `${a.acl_kind ?? 'user'}_${a.visibility}`;
const modeParts = (mode) =>
  mode === 'default' || mode === 'site'
    ? { visibility: 'default', acl_kind: 'user' }
    : { visibility: mode.split('_')[1], acl_kind: mode.split('_')[0] };

const ACL_CHECK_SVG =
  '<svg width="13" height="10" viewBox="0 0 17 13" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 7 6 11.5 15.5 1.5"/></svg>';

function aclUserRow(user, chosen, onToggle) {
  const row = el('button', `list-row${chosen ? ' selected' : ''}`);
  row.type = 'button';
  if (user.avatar_url) {
    const img = el('img');
    img.src = user.avatar_url;
    img.alt = '';
    row.append(img);
  }
  const main = el('span', 'list-main');
  const title = el('span', 'list-title');
  title.append(el('span', 'name', user.nickname || user.username));
  title.insertAdjacentHTML('beforeend', levelBadgeHtml(user, true));
  main.append(title, el('span', 'list-sub', `@${user.username} · ID ${user.id}`));
  const check = el('span', 'acl-check');
  check.innerHTML = ACL_CHECK_SVG;
  row.append(main, check);
  row.addEventListener('click', onToggle);
  return row;
}

function aclLevelRow(level, chosen, onToggle) {
  const row = el('button', `list-row${chosen ? ' selected' : ''}`);
  row.type = 'button';
  const main = el('span', 'list-main');
  const title = el('span', 'list-title');
  if (level.color) {
    title.insertAdjacentHTML(
      'beforeend',
      `<span class="role-badge ${level.color} mini">${SEAL_SVG}<span>${escapeHtml(level.name)}</span></span>`
    );
  } else {
    title.append(el('span', 'name', level.name));
  }
  main.append(
    title,
    el('span', 'list-sub', level.id === -1 ? '没有登录的访问者' : level.id === 0 ? '没有自定义层级的注册用户' : `${level.user_count ?? 0} 人`)
  );
  const check = el('span', 'acl-check');
  check.innerHTML = ACL_CHECK_SVG;
  row.append(main, check);
  row.addEventListener('click', onToggle);
  return row;
}

const aclLevelOptions = () => [
  { id: -1, name: '访客', color: null },
  { id: 0, name: '普通用户', color: null },
  ...levelsCache,
];

/** Paint a user or level picker into a list element. */
function paintAclPicker(list, kind, chosenIds, onToggle) {
  list.replaceChildren();
  const chosen = new Set(chosenIds);
  if (kind === 'level') {
    for (const level of aclLevelOptions()) {
      list.append(aclLevelRow(level, chosen.has(level.id), () => onToggle(level.id)));
    }
    if (levelsCache.length === 0) {
      list.append(el('p', 'panel-empty', '还没有自定义层级。在「用户管理 → 用户层级」里新增'));
    }
    return;
  }
  const guestRow = el('button', `list-row${chosen.has(-1) ? ' selected' : ''}`);
  guestRow.type = 'button';
  const guestMain = el('span', 'list-main');
  guestMain.append(el('span', 'list-title', '访客'));
  guestMain.append(el('span', 'list-sub', '没有登录的访问者'));
  const guestCheck = el('span', 'acl-check');
  guestCheck.innerHTML = ACL_CHECK_SVG;
  guestRow.append(guestMain, guestCheck);
  guestRow.addEventListener('click', () => onToggle(-1));
  list.append(guestRow);
  for (const user of usersCache) {
    if (user.role === 'admin') continue;
    list.append(aclUserRow(user, chosen.has(user.id), () => onToggle(user.id)));
  }
  if (list.childElementCount === 1) {
    list.append(el('p', 'panel-empty', '还没有注册用户。开启「允许注册」后，用户会出现在这里'));
  }
}

let articleSearchTimer = null;
async function loadArticles() {
  const q = encodeURIComponent($('article-search')?.value.trim() ?? '');
  const res = await api.get(`/api/admin/articles?limit=200&q=${q}`);
  articlesCache = res.items ?? [];
  paintArticles();
}

function paintArticles() {
  const query = $('article-search').value.trim().toLowerCase();
  const list = $('article-list');
  list.replaceChildren();
  const items = articlesCache.filter((a) => !query || a.title.toLowerCase().includes(query));
  $('article-list-empty').hidden = items.length > 0;
  list.hidden = items.length === 0;
  for (const article of items) {
    const row = el('button', 'list-row');
    row.type = 'button';
    const main = el('span', 'list-main');
    const title = el('span', 'list-title');
    title.append(el('span', 'name', article.title));
    const scope = article.visibility === 'default'
      ? MODE_LABELS.default
      : `${MODE_LABELS[articleMode(article)]} · ${article.acl_count} ${article.acl_kind === 'level' ? '个层级' : '人'}`;
    const counts = (article.like_count || article.comment_count)
      ? ` · ${article.like_count ?? 0} 赞 · ${article.comment_count ?? 0} 评论`
      : '';
    main.append(title, el('span', 'list-sub', `${formatDate(article.created_at)} · ${scope}${counts}`));
    row.append(main);
    row.insertAdjacentHTML('beforeend', CHEVRON_SVG);
    row.addEventListener('click', () => openArticle(article.id));
    list.append(row);
  }
}

async function openArticle(id) {
  try {
    const [detail, users] = await Promise.all([
      api.get(`/api/admin/articles/${encodeURIComponent(id)}`),
      api.get('/api/admin/users?limit=200'),
      loadLevels().catch(() => {}),
    ]);
    currentArticle = detail.article;
    usersCache = users.users ?? [];
    paintArticleDetail();
    showLevel('article');
  } catch (error) {
    notify(error.message, 'error');
  }
}

function paintArticleDetail() {
  const article = currentArticle;
  $('article-detail-title').textContent = article.title;
  $('article-detail-meta').textContent =
    `${formatDate(article.created_at)} · ${article.like_count ?? 0} 个赞 · ${article.comment_count ?? 0} 条评论`;
  paintSwitch('article-comments-switch', article.comments_enabled);
  const mode = articleMode(article);
  for (const btn of document.querySelectorAll('#visibility-options .check-row')) {
    btn.classList.toggle('selected', btn.dataset.mode === mode);
  }
  $('visibility-hint').textContent = MODE_HINTS[mode];
  $('delete-article-confirm').hidden = true;
  $('btn-delete-article').hidden = false;
  paintArticleTags();

  const list = $('acl-user-list');
  const showList = article.visibility !== 'default';
  $('acl-search-row').hidden = !showList || article.acl_kind === 'level';
  list.hidden = !showList;
  if (!showList) return;
  const kind = article.acl_kind ?? 'user';
  paintAclPicker(list, kind, kind === 'level' ? article.level_ids : article.user_ids, (id) => {
    const key = kind === 'level' ? 'level_ids' : 'user_ids';
    const next = new Set(currentArticle[key]);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    saveArticleAccess(articleMode(currentArticle), { [key]: [...next] });
  });
}

async function paintArticleTags() {
  const list = $('article-tag-list');
  if (!list || !currentArticle) return;
  try {
    const res = await api.get('/api/admin/tags');
    const chosen = new Set(currentArticle.tags ?? []);
    list.replaceChildren();
    for (const tag of res.tags ?? []) {
      const row = el('button', `list-row${chosen.has(tag.name) ? ' selected' : ''}`);
      row.type = 'button';
      const main = el('span', 'list-main');
      main.append(el('span', 'list-title', tag.name));
      const check = el('span', 'acl-check');
      check.innerHTML = ACL_CHECK_SVG;
      row.append(main, check);
      row.addEventListener('click', async () => {
        let names = new Set(currentArticle.tags ?? []);
        if (tag.name === '未分类') names = new Set(['未分类']);
        else if (names.has(tag.name)) names.delete(tag.name);
        else { names.delete('未分类'); names.add(tag.name); }
        if (!names.size) names = new Set(['未分类']);
        const ids = (res.tags ?? []).filter((t) => names.has(t.name)).map((t) => t.id);
        try {
          const r = await api.patch(`/api/admin/articles/${encodeURIComponent(currentArticle.id)}`, { tag_ids: ids });
          currentArticle.tags = r.article.tags;
          paintArticleTags();
          savedCallback?.({ articles_changed: true });
        } catch (error) {
          notify(error.message, 'error');
        }
      });
      list.append(row);
    }
  } catch { /* keep current */ }
}

async function saveArticleAccess(mode, lists = {}) {
  const { visibility, acl_kind } = modeParts(mode);
  try {
    const res = await api.patch(`/api/admin/articles/${encodeURIComponent(currentArticle.id)}`, {
      visibility,
      acl_kind,
      user_ids: lists.user_ids ?? currentArticle.user_ids,
      level_ids: lists.level_ids ?? currentArticle.level_ids,
    });
    currentArticle = { ...currentArticle, ...res.article };
    paintArticleDetail();
    savedCallback?.({ articles_changed: true });
  } catch (error) {
    notify(error.message, 'error');
    paintArticleDetail();
  }
}

// ------------------------------------------------- default allowed readers
async function loadDefaultReaders() {
  const res = await api.get(readersContext.endpoint);
  defaultReaders = { mode: res.mode, user_ids: res.user_ids ?? [], level_ids: res.level_ids ?? [] };
  paintDefaultReadersValue();
  return defaultReaders;
}

function paintDefaultReadersValue() {
  const elValue = $('default-readers-value');
  if (elValue) elValue.textContent = MODE_LABELS[defaultReaders.mode] ?? '';
}

function paintDefaultReaders() {
  for (const btn of document.querySelectorAll('#default-readers-options .check-row')) {
    btn.classList.toggle('selected', btn.dataset.mode === defaultReaders.mode);
  }
  $('default-readers-hint').textContent =
    readersContext.hint + MODE_HINTS[defaultReaders.mode];
  const list = $('default-readers-list');
  const showList = defaultReaders.mode !== 'site';
  const kind = defaultReaders.mode.startsWith('level_') ? 'level' : 'user';
  $('default-readers-search-row').hidden = !showList || kind === 'level';
  list.hidden = !showList;
  if (!showList) return;
  paintAclPicker(list, kind, kind === 'level' ? defaultReaders.level_ids : defaultReaders.user_ids, (id) => {
    const key = kind === 'level' ? 'level_ids' : 'user_ids';
    const next = new Set(defaultReaders[key]);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    saveDefaultReaders(defaultReaders.mode, { [key]: [...next] });
  });
}

async function saveDefaultReaders(mode, lists = {}) {
  try {
    const res = await api.patch(readersContext.endpoint, {
      mode,
      user_ids: lists.user_ids ?? defaultReaders.user_ids,
      level_ids: lists.level_ids ?? defaultReaders.level_ids,
    });
    defaultReaders = { mode: res.mode, user_ids: res.user_ids, level_ids: res.level_ids };
    paintDefaultReaders();
    paintDefaultReadersValue();
    savedCallback?.({ articles_changed: true });
  } catch (error) {
    notify(error.message, 'error');
    paintDefaultReaders();
  }
}

// ---------------------------------------------------------- user levels
const levelLabel = (user) => user.level?.name ?? '普通用户';

function banStatusText(user) {
  if (!user.banned) return '正常';
  if (user.ban_permanent) return '永久封锁';
  return `封锁至 ${formatDate(user.banned_until)}`;
}

async function loadUsers() {
  const q = encodeURIComponent($('user-search').value.trim());
  const res = await api.get(`/api/admin/users?limit=200&q=${q}`);
  usersCache = res.users ?? [];
  paintUsers();
}

function paintUsers() {
  const list = $('user-list');
  list.replaceChildren();
  $('user-list-empty').hidden = usersCache.length > 0;
  list.hidden = usersCache.length === 0;
  for (const user of usersCache) {
    const row = el('button', 'list-row');
    row.type = 'button';
    if (user.avatar_url) {
      const img = el('img');
      img.src = user.avatar_url;
      img.alt = '';
      row.append(img);
    }
    const main = el('span', 'list-main');
    const title = el('span', 'list-title');
    title.append(el('span', 'name', user.nickname || user.username));
    title.insertAdjacentHTML('beforeend', levelBadgeHtml(user, true));
    const sub = el('span', 'list-sub');
    sub.textContent = `@${user.username} · ID ${user.id}`;
    if (user.banned) {
      const banned = el('span', 'banned', ` · ${banStatusText(user)}`);
      sub.append(banned);
    }
    main.append(title, sub);
    row.append(main);
    row.insertAdjacentHTML('beforeend', CHEVRON_SVG);
    row.addEventListener('click', async () => {
      currentUser = user;
      try { await loadLevels(); } catch { /* options still show built-ins */ }
      paintUserDetail();
      showLevel('user');
    });
    list.append(row);
  }
}

async function loadLevels() {
  const res = await api.get('/api/admin/levels');
  levelsCache = res.levels ?? [];
  return levelsCache;
}

function paintLevelOptions() {
  const box = $('level-options');
  box.replaceChildren();
  const user = currentUser;
  const isSelf = account && user.username === account.username;
  const options = [
    { value: 'user', name: '普通用户', color: null, selected: user.role !== 'admin' && !user.level },
    ...levelsCache.map((l) => ({
      value: l.id,
      name: l.name,
      color: l.color,
      selected: user.level?.id === l.id,
    })),
    { value: 'admin', name: user.role === 'admin' && !user.admin_granted ? '管理员' : '授权管理', color: 'gold', selected: user.role === 'admin' },
  ];
  for (const option of options) {
    const row = el('button', `check-row${option.selected ? ' selected' : ''}`);
    row.type = 'button';
    const label = el('span', `check-main level-check-label ${option.color ?? ''}`);
    if (option.color) label.innerHTML = SEAL_SVG;
    label.append(document.createTextNode(option.name));
    const mark = el('span', 'check-mark');
    mark.innerHTML = '<svg class="row-check" width="17" height="13" viewBox="0 0 17 13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 7 6 11.5 15.5 1.5"/></svg>';
    row.append(label, mark);
    row.disabled = Boolean(isSelf) || (user.role === 'admin' && !user.admin_granted);
    row.addEventListener('click', async () => {
      if (option.selected) return;
      try {
        const res = await api.patch(`/api/admin/users/${user.id}/level`, { level: option.value });
        currentUser = res.user;
        paintUserDetail();
        notify(`已设为${option.name}`, 'ok');
      } catch (error) {
        notify(error.message, 'error');
      }
    });
    box.append(row);
  }
  $('level-options-hint').textContent = isSelf
    ? '不能修改自己的层级'
    : '注册的用户默认是普通用户。自定义层级在「用户管理 → 用户层级」里新增；设为授权管理会同时给予管理员权限，之后可以撤销；管理员本人不可被撤销';
}

function paintLevels() {
  const list = $('level-list');
  list.replaceChildren();
  $('level-list-empty').hidden = levelsCache.length > 0;
  list.hidden = levelsCache.length === 0;
  for (const level of levelsCache) {
    const row = el('button', 'list-row');
    row.type = 'button';
    const main = el('span', 'list-main');
    const title = el('span', 'list-title');
    title.insertAdjacentHTML(
      'beforeend',
      `<span class="role-badge ${level.color} mini">${SEAL_SVG}<span>${escapeHtml(level.name)}</span></span>`
    );
    main.append(title, el('span', 'list-sub', `${level.user_count} 位用户`));
    row.append(main);
    row.insertAdjacentHTML('beforeend', CHEVRON_SVG);
    row.addEventListener('click', () => openLevel(level));
    list.append(row);
  }
}

const LEVEL_COLORS = ['green', 'blue', 'red', 'pink'];

function openLevel(level) {
  currentLevel = level;
  levelColor = level?.color ?? 'blue';
  $('level-name-input').value = level?.name ?? '';
  $('level-delete-block').hidden = !level;
  $('delete-level-confirm').hidden = true;
  $('btn-delete-level').hidden = false;
  paintLevelColors();
  showLevel('level');
  if (!level) setTimeout(() => $('level-name-input').focus(), 60);
}

function paintLevelColors() {
  const box = $('level-colors');
  box.replaceChildren();
  for (const color of LEVEL_COLORS) {
    const btn = el('button', `level-color-btn ${color}${color === levelColor ? ' selected' : ''}`);
    btn.type = 'button';
    btn.setAttribute('aria-label', `图标颜色 ${color}`);
    btn.innerHTML = SEAL_SVG;
    btn.addEventListener('click', () => {
      levelColor = color;
      paintLevelColors();
    });
    box.append(btn);
  }
}

function paintUserDetail() {
  const user = currentUser;
  const avatar = $('user-detail-avatar');
  if (user.avatar_url) {
    avatar.src = user.avatar_url;
    avatar.hidden = false;
  } else {
    avatar.hidden = true;
  }
  $('user-detail-nickname').textContent = user.nickname || user.username;
  const badge = $('user-detail-badge');
  if (user.level) {
    badge.className = `role-badge ${user.level.color}`;
    badge.innerHTML = `${SEAL_SVG}<span>${escapeHtml(user.level.name)}</span>`;
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
  $('user-detail-username').textContent = `@${user.username}`;
  $('user-detail-id').textContent = String(user.id);
  $('user-detail-github-id').textContent = user.github_id;
  $('user-detail-role').textContent = levelLabel(user);
  const status = $('user-detail-status');
  status.textContent = banStatusText(user);
  status.classList.toggle('banned', Boolean(user.banned));
  paintLevelOptions();
  $('btn-unban-user').hidden = !user.banned;
  for (const btn of document.querySelectorAll('#ban-options [data-ban-days]')) {
    const raw = btn.dataset.banDays;
    const selected = user.ban_permanent
      ? raw === 'permanent'
      : user.banned && raw !== 'permanent' &&
        Math.ceil((user.banned_until - Date.now() / 1000) / 86400) === Number(raw);
    btn.classList.toggle('selected', Boolean(selected));
  }
  $('delete-user-confirm').hidden = true;
  $('btn-delete-user').hidden = false;
}

function fillLanguageSelects() {
  const own = $('set-own-language');
  if (own && own.options.length === 0) {
    const follow = document.createElement('option');
    follow.value = '';
    follow.textContent = '跟随站点';
    own.append(follow, ...LANGUAGES.map((item) => {
      const option = document.createElement('option');
      option.value = item.code;
      option.textContent = item.name;
      return option;
    }));
  }
  const site = $('set-language');
  if (site && site.options.length === 0) {
    site.append(...LANGUAGES.map((item) => {
      const option = document.createElement('option');
      option.value = item.code;
      option.textContent = item.name;
      return option;
    }));
  }
}

export function openSettings(onSaved) {
  const modal = $('modal-settings');
  if (!modal) return;
  savedCallback = onSaved;
  fillTimezoneSelect($('set-tz'), $('set-tz')?.value || 'Etc/GMT-8');
  fillLanguageSelects();
  modal.hidden = false;
  document.body.classList.add('modal-open');
  showLevel('home');
  refresh(onSaved);
}

export function closeSettings() {
  const modal = $('modal-settings');
  if (!modal) return;
  modal.hidden = true;
  document.body.classList.remove('modal-open');
  // A staged rotation secret must not linger in the DOM after closing.
  stagedSecret = null;
  const secretEl = $('rotate-secret');
  if (secretEl) secretEl.textContent = '';
  $('rotate-qr')?.replaceChildren();
  $('rotate-result')?.setAttribute('hidden', '');
}

async function refresh(onSaved) {
  try {
    const res = await api.get('/api/settings');
    account = res.account;
    paintAccount();
    setNicknameEditing(false);
    const avatar = $('set-avatar');
    if (res.account.avatar_url) {
      avatar.src = '/api/avatar';
      avatar.hidden = false;
    } else {
      avatar.hidden = true;
    }
    $('set-title').value = res.settings.site_name ?? 'Tsutae';
    siteTheme = res.settings.theme;
    siteTimezone = res.settings.timezone;
    fillTimezoneSelect($('set-tz'), res.settings.timezone);
    $('set-theme').value = res.settings.theme;
    $('set-own-theme').value = res.account.pref_theme ?? '';
    fillTimezoneSelect($('set-own-tz'), res.account.pref_timezone, true);
    siteLanguage = res.settings.language ?? 'zh-Hans';
    fillLanguageSelects();
    $('set-language').value = siteLanguage;
    $('set-own-language').value = res.account.pref_language ?? '';
    paintSwitch('set-public-access', res.settings.public_access);
    paintSwitch('set-allow-registration', res.settings.allow_registration);
    paintSwitch('set-interactions', res.settings.interactions_enabled);
    const tempLinks = res.settings.temp_links ?? { enabled: false, allow_permanent: false, max_hours: 720 };
    paintSwitch('set-temp-links', tempLinks.enabled);
    paintSwitch('set-temp-permanent', tempLinks.allow_permanent);
    const maxSelect = $('set-temp-max');
    if (maxSelect) {
      maxSelect.replaceChildren(
        ...[
          [1, '1 小时'], [6, '6 小时'], [24, '1 天'], [72, '3 天'],
          [168, '7 天'], [720, '30 天'], [2160, '90 天'], [8760, '365 天'],
        ].map(([hours, label]) => {
          const option = document.createElement('option');
          option.value = String(hours);
          option.textContent = label;
          return option;
        })
      );
      maxSelect.value = String(tempLinks.max_hours);
    }
    isAdmin = Boolean(res.is_admin);
    // Site-wide controls and management are the administrator's alone.
    $('site-settings-block').hidden = !isAdmin;
    $('admin-section').hidden = !isAdmin;
    $('publish-key-block').hidden = !isAdmin;
    $('btn-signout-all').hidden = !isAdmin;
    // User management appears once registration is open — and stays while
    // registered accounts exist, so bans can still be lifted afterwards.
    $('row-user-management').hidden = !(res.settings.allow_registration || res.user_count > 1);
    $('publish-key-block').hidden = !res.totp;
    if (res.totp) {
      $('rotate-idle').hidden = Boolean(res.totp.rotation_pending);
      $('rotate-flow').hidden = !res.totp.rotation_pending;
      if (!res.totp.rotation_pending) resetRotationUi();
    }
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
    if (event.key !== 'Escape' || $('modal-settings').hidden) return;
    if (level !== 'home' && backTo) showLevel(backTo);
    else closeSettings();
  });
  $('btn-settings-back')?.addEventListener('click', () => {
    if (backTo) showLevel(backTo);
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
      notify('标题不能为空', 'error');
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
    siteTheme = event.target.value;
    if (!account?.pref_theme) applyTheme(event.target.value);
    patchPreferences({ theme: event.target.value });
  });
  // Own theme/timezone: only this account, null follows the site.
  async function patchOwnPreferences(patch) {
    try {
      const res = await api.patch('/api/me', patch);
      account = { ...account, ...res.user };
      applyTheme(account.pref_theme ?? siteTheme);
      onSaved?.({ timezone: account.pref_timezone ?? siteTimezone });
    } catch (error) {
      notify(error.message, 'error');
      refresh(onSaved);
    }
  }
  $('set-own-theme')?.addEventListener('change', (event) =>
    patchOwnPreferences({ theme: event.target.value || null }));
  $('set-own-tz')?.addEventListener('change', (event) =>
    patchOwnPreferences({ timezone: event.target.value || null }));
  $('set-own-language')?.addEventListener('change', async (event) => {
    const chosen = event.target.value || null;
    applyLanguage(chosen ?? siteLanguage);
    try {
      const res = await api.patch('/api/me', { language: chosen });
      account = { ...account, ...res.user };
    } catch (error) {
      notify(error.message, 'error');
      refresh(onSaved);
    }
  });
  $('set-language')?.addEventListener('change', (event) => {
    siteLanguage = event.target.value;
    if (!account?.pref_language) applyLanguage(siteLanguage);
    patchPreferences({ language: siteLanguage });
  });

  // 评论足迹： own comments, click through to the article.
  async function loadCommentHistory(reset) {
    if (reset) {
      commentOffset = 0;
      $('comment-history-list').replaceChildren();
    }
    const res = await api.get(`/api/me/comments?offset=${commentOffset}`);
    const list = $('comment-history-list');
    for (const comment of res.comments ?? []) {
      const row = el('button', 'nav-row comment-history-row');
      row.type = 'button';
      const main = el('span', 'comment-history-main');
      main.append(el('span', 'comment-history-content', comment.content));
      main.append(el('span', 'comment-history-meta',
        `${comment.parent_id ? '回复 · ' : ''}${comment.article_title} · ${formatDate(comment.created_at)}`));
      row.append(main);
      row.insertAdjacentHTML('beforeend', CHEVRON_SVG);
      row.addEventListener('click', () => {
        closeSettings();
        sessionStorage.setItem('tsutae.focusComment', JSON.stringify({
          article_id: comment.article_id,
          comment_id: comment.id,
          parent_id: comment.parent_id,
        }));
        if (location.pathname === `/a/${comment.article_id}`) {
          window.dispatchEvent(new Event('tsutae:focus-comment'));
        } else {
          history.pushState(null, '', `/a/${comment.article_id}`);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }
      });
      list.append(row);
    }
    commentOffset = res.next_offset ?? commentOffset;
    $('comment-history-empty').hidden = list.children.length > 0;
    list.hidden = list.children.length === 0;
    $('btn-more-comments').hidden = !res.has_more;
  }
  async function loadShareLinks() {
    const list = $('share-link-list');
    if (!list) return;
    try {
      const res = await api.get('/api/admin/share-links');
      list.replaceChildren();
      for (const link of res.links ?? []) {
        const row = el('div', 'nav-row share-link-row');
        const main = el('span', 'comment-history-main');
        main.append(el('span', 'comment-history-content', link.article_title));
        const expiry = link.expires_at === null
          ? '永久有效'
          : `${formatDate(link.expires_at)} 到期`;
        main.append(el('span', 'comment-history-meta',
          `@${link.creator_username} · ${expiry}`));
        const del = el('button', 'text-btn danger-text', '删除');
        del.type = 'button';
        del.addEventListener('click', async () => {
          try {
            await api.delete(`/api/admin/share-links/${link.token_hash}`);
            row.remove();
            $('share-link-empty').hidden = list.children.length > 0;
            list.hidden = list.children.length === 0;
            notify('链接已删除', 'ok');
          } catch (error) {
            notify(error.message, 'error');
          }
        });
        row.append(main, del);
        list.append(row);
      }
      $('share-link-empty').hidden = list.children.length > 0;
      list.hidden = list.children.length === 0;
    } catch (error) {
      notify(error.message, 'error');
    }
  }
  $('row-temp-links')?.addEventListener('click', () => {
    showLevel('tempLinks');
    loadShareLinks();
  });
  $('set-temp-max')?.addEventListener('change', async (event) => {
    try {
      await api.patch('/api/settings', { temp_links_max_hours: Number(event.target.value) });
      notify('已保存', 'ok');
      savedCallback?.({});
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  // Content display: which tags show for me
  $('row-content-display')?.addEventListener('click', async () => {
    showLevel('contentDisplay');
    try {
      const res = await api.get('/api/me/tags');
      const list = $('content-display-list');
      list.replaceChildren();
      for (const tag of res.tags ?? []) {
        const row = el('button', `list-row${tag.visible ? ' selected' : ''}`);
        row.type = 'button';
        const main = el('span', 'list-main');
        main.append(el('span', 'list-title', tag.name));
        const check = el('span', 'acl-check');
        check.innerHTML = ACL_CHECK_SVG;
        row.append(main, check);
        row.addEventListener('click', async () => {
          const next = !row.classList.contains('selected');
          row.classList.toggle('selected', next);
          try {
            await api.patch(`/api/me/tags/${tag.id}`, { visible: next });
            savedCallback?.({ articles_changed: true });
          } catch (error) {
            row.classList.toggle('selected', !next);
            notify(error.message, 'error');
          }
        });
        list.append(row);
      }
      $('content-display-empty').hidden = list.children.length > 0;
      $('content-display-hint').hidden = list.children.length === 0;
      list.hidden = list.children.length === 0;
    } catch (error) {
      notify(error.message, 'error');
    }
  });

  // Tag management: rename / delete
  async function loadTagManagement() {
    const res = await api.get('/api/admin/tags');
    const list = $('tag-list');
    list.replaceChildren();
    const addRow = el('button', 'nav-row');
    addRow.type = 'button';
    addRow.append(el('span', null, '新增标签'));
    addRow.addEventListener('click', async () => {
      const name = window.prompt('标签名称');
      if (!name?.trim()) return;
      try {
        await api.post('/api/admin/tags', { name: name.trim() });
        notify('已保存', 'ok');
        loadTagManagement();
      } catch (error) {
        notify(error.message, 'error');
      }
    });
    list.append(addRow);
    for (const tag of res.tags ?? []) {
      const row = el('div', 'nav-row share-link-row');
      const main = el('span', 'comment-history-main');
      main.append(el('span', 'comment-history-content', tag.name));
      main.append(el('span', 'comment-history-meta', `${tag.article_count} 篇文章`));
      const rename = el('button', 'text-btn', '修改');
      rename.type = 'button';
      rename.addEventListener('click', async () => {
        const name = window.prompt('标签名称', tag.name);
        if (!name || name.trim() === tag.name) return;
        try {
          await api.patch(`/api/admin/tags/${tag.id}`, { name: name.trim() });
          notify('已保存', 'ok');
          savedCallback?.({ articles_changed: true });
          loadTagManagement();
        } catch (error) {
          notify(error.message, 'error');
        }
      });
      const del = el('button', 'text-btn danger-text', '删除');
      del.type = 'button';
      del.addEventListener('click', async () => {
        if (!window.confirm(`删除标签「${tag.name}」？文章本身不会被删除`)) return;
        try {
          await api.delete(`/api/admin/tags/${tag.id}`);
          notify('标签已删除', 'ok');
          savedCallback?.({ articles_changed: true });
          loadTagManagement();
        } catch (error) {
          notify(error.message, 'error');
        }
      });
      if (tag.name === '未分类') row.append(main); else row.append(main, rename, del);
      list.append(row);
    }
    $('tag-list-empty').hidden = (res.tags ?? []).length > 0;
  }
  $('row-tag-management')?.addEventListener('click', async () => {
    showLevel('tags');
    try { await loadTagManagement(); } catch (error) { notify(error.message, 'error'); }
  });

  // Tag default readers: one entry per tag plus the new-tag template
  async function openReaders(endpoint, hint) {
    readersContext = { endpoint, hint };
    showLevel('tagReader');
    await Promise.all([
      loadDefaultReaders(),
      api.get('/api/admin/users?limit=200').then((res) => { usersCache = res.users ?? []; }),
      loadLevels().catch(() => {}),
    ]);
    paintDefaultReaders();
  }
  $('row-tag-readers')?.addEventListener('click', async () => {
    showLevel('tagReaders');
    try {
      const res = await api.get('/api/admin/tags');
      const list = $('tag-readers-list');
      list.replaceChildren();
      const newRow = el('button', 'nav-row');
      newRow.type = 'button';
      newRow.append(el('span', null, '新标签创建后默认允许的读者'));
      newRow.insertAdjacentHTML('beforeend', CHEVRON_SVG);
      newRow.addEventListener('click', () =>
        openReaders('/api/admin/new-tag-readers', '新标签创建时按这里决定谁可以看').catch((e) => notify(e.message, 'error')));
      list.append(newRow);
      for (const tag of res.tags ?? []) {
        const row = el('button', 'nav-row');
        row.type = 'button';
        const label = el('span', 'nav-row-label', tag.name);
        const value = el('span', 'nav-row-value', MODE_LABELS[tag.default_mode] ?? '');
        row.append(label, value);
        row.insertAdjacentHTML('beforeend', CHEVRON_SVG);
        row.addEventListener('click', () =>
          openReaders(`/api/admin/tags/${tag.id}/readers`, `带「${tag.name}」标签的文章，按这里决定谁可以看`).catch((e) => notify(e.message, 'error')));
        list.append(row);
      }
      $('tag-readers-empty').hidden = (res.tags ?? []).length > 0;
    } catch (error) {
      notify(error.message, 'error');
    }
  });

  $('row-comment-history')?.addEventListener('click', async () => {
    showLevel('comments');
    try {
      await loadCommentHistory(true);
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  $('btn-more-comments')?.addEventListener('click', () =>
    loadCommentHistory(false).catch((error) => notify(error.message, 'error')));
  for (const [id, key] of [
    ['set-public-access', 'public_access'],
    ['set-allow-registration', 'allow_registration'],
    ['set-interactions', 'interactions_enabled'],
    ['set-temp-links', 'temp_links_enabled'],
    ['set-temp-permanent', 'temp_links_allow_permanent'],
  ]) {
    $(id)?.addEventListener('click', (event) => {
      const next = event.currentTarget.getAttribute('aria-checked') !== 'true';
      paintSwitch(id, next);
      patchPreferences({ [key]: next });
      if (key === 'allow_registration' && next) $('row-user-management').hidden = false;
    });
  }

  // Article management level
  $('row-article-management')?.addEventListener('click', async () => {
    showLevel('articles');
    try {
      await Promise.all([loadArticles(), loadDefaultReaders().catch(() => {})]);
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  let aclSearchTimer = null;
  $('acl-user-search')?.addEventListener('input', () => {
    clearTimeout(aclSearchTimer);
    aclSearchTimer = setTimeout(async () => {
      try {
        const q = encodeURIComponent($('acl-user-search').value.trim());
        const res = await api.get(`/api/admin/users?limit=200&q=${q}`);
        usersCache = res.users ?? [];
        paintArticleDetail();
      } catch { /* keep current list */ }
    }, 250);
  });
  $('article-search')?.addEventListener('input', () => {
    paintArticles();
    clearTimeout(articleSearchTimer);
    articleSearchTimer = setTimeout(() => loadArticles().catch(() => {}), 250);
  });
  for (const btn of document.querySelectorAll('#visibility-options .check-row')) {
    btn.addEventListener('click', () => {
      if (!currentArticle || btn.dataset.mode === articleMode(currentArticle)) return;
      saveArticleAccess(btn.dataset.mode);
    });
  }
  $('row-default-readers')?.addEventListener('click', async () => {
    readersContext = { endpoint: '/api/admin/default-readers', hint: '没有单独设置黑白名单的文章，按这里决定谁可以看' };
    showLevel('readers');
    try {
      await Promise.all([
        loadDefaultReaders(),
        api.get('/api/admin/users?limit=200').then((res) => { usersCache = res.users ?? []; }),
        loadLevels().catch(() => {}),
      ]);
      paintDefaultReaders();
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  for (const btn of document.querySelectorAll('#default-readers-options .check-row')) {
    btn.addEventListener('click', () => {
      if (btn.dataset.mode === defaultReaders.mode) return;
      saveDefaultReaders(btn.dataset.mode);
    });
  }
  let readersSearchTimer = null;
  $('default-readers-search')?.addEventListener('input', () => {
    clearTimeout(readersSearchTimer);
    readersSearchTimer = setTimeout(async () => {
      try {
        const q = encodeURIComponent($('default-readers-search').value.trim());
        const res = await api.get(`/api/admin/users?limit=200&q=${q}`);
        usersCache = res.users ?? [];
        paintDefaultReaders();
      } catch { /* keep current list */ }
    }, 250);
  });
  $('article-comments-switch')?.addEventListener('click', async (event) => {
    if (!currentArticle) return;
    const next = event.currentTarget.getAttribute('aria-checked') !== 'true';
    paintSwitch('article-comments-switch', next);
    try {
      const res = await api.patch(`/api/admin/articles/${encodeURIComponent(currentArticle.id)}`, {
        comments_enabled: next,
      });
      currentArticle.comments_enabled = res.article.comments_enabled;
      notify(next ? '评论区已开启' : '评论区已关闭', 'ok');
      savedCallback?.({ articles_changed: true });
    } catch (error) {
      paintSwitch('article-comments-switch', !next);
      notify(error.message, 'error');
    }
  });
  $('btn-delete-article')?.addEventListener('click', () => {
    $('btn-delete-article').hidden = true;
    $('delete-article-confirm').hidden = false;
  });
  $('btn-cancel-delete-article')?.addEventListener('click', () => {
    $('delete-article-confirm').hidden = true;
    $('btn-delete-article').hidden = false;
  });
  $('btn-confirm-delete-article')?.addEventListener('click', async () => {
    try {
      await api.delete(`/api/admin/articles/${encodeURIComponent(currentArticle.id)}`);
      notify('文章已删除', 'ok');
      savedCallback?.({ articles_changed: true });
      showLevel('articles');
      await loadArticles();
    } catch (error) {
      notify(error.message, 'error');
    }
  });

  // User management level
  $('row-user-management')?.addEventListener('click', async () => {
    showLevel('users');
    try {
      await loadUsers();
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  $('row-level-management')?.addEventListener('click', async () => {
    showLevel('levels');
    try {
      await loadLevels();
      paintLevels();
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  $('btn-new-level')?.addEventListener('click', () => openLevel(null));
  $('btn-save-level')?.addEventListener('click', async () => {
    const name = $('level-name-input').value.trim();
    if (!name) {
      notify('先给层级起个名字', 'error');
      return;
    }
    try {
      if (currentLevel) {
        await api.patch(`/api/admin/levels/${currentLevel.id}`, { name, color: levelColor });
        notify('层级已保存', 'ok');
      } else {
        await api.post('/api/admin/levels', { name, color: levelColor });
        notify('层级已新增', 'ok');
      }
      await loadLevels();
      paintLevels();
      showLevel('levels');
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  $('btn-delete-level')?.addEventListener('click', () => {
    $('btn-delete-level').hidden = true;
    $('delete-level-confirm').hidden = false;
  });
  $('btn-cancel-delete-level')?.addEventListener('click', () => {
    $('delete-level-confirm').hidden = true;
    $('btn-delete-level').hidden = false;
  });
  $('btn-confirm-delete-level')?.addEventListener('click', async () => {
    try {
      await api.delete(`/api/admin/levels/${currentLevel.id}`);
      notify('层级已删除，成员变回普通用户', 'ok');
      await loadLevels();
      paintLevels();
      showLevel('levels');
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  let userSearchTimer = null;
  $('user-search')?.addEventListener('input', () => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(() => loadUsers().catch((e) => notify(e.message, 'error')), 250);
  });
  for (const btn of document.querySelectorAll('#ban-options [data-ban-days]')) {
    btn.addEventListener('click', async () => {
      for (const other of document.querySelectorAll('#ban-options [data-ban-days]')) {
        other.classList.toggle('selected', other === btn);
      }
      const raw = btn.dataset.banDays;
      const days = raw === 'permanent' ? null : Number.parseInt(raw, 10);
      if (days === null && !window.confirm(`永久封锁 @${currentUser.username}？`)) return;
      try {
        const res = await api.post(`/api/admin/users/${currentUser.id}/ban`, { days });
        currentUser = res.user;
        paintUserDetail();
        notify(days === null ? '已永久封锁' : `已封锁 ${days} 天`, 'ok');
      } catch (error) {
        notify(error.message, 'error');
      }
    });
  }
  $('btn-unban-user')?.addEventListener('click', async () => {
    try {
      const res = await api.post(`/api/admin/users/${currentUser.id}/unban`, {});
      currentUser = res.user;
      paintUserDetail();
      notify('已解除封锁', 'ok');
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  $('btn-delete-user')?.addEventListener('click', () => {
    $('btn-delete-user').hidden = true;
    $('delete-user-confirm').hidden = false;
  });
  $('btn-cancel-delete-user')?.addEventListener('click', () => {
    $('delete-user-confirm').hidden = true;
    $('btn-delete-user').hidden = false;
  });
  $('btn-confirm-delete-user')?.addEventListener('click', async () => {
    try {
      await api.delete(`/api/admin/users/${currentUser.id}`);
      notify('用户已删除', 'ok');
      showLevel('users');
      await loadUsers();
    } catch (error) {
      notify(error.message, 'error');
    }
  });

  // Nickname editing happens in place, on the name line itself.
  async function saveNickname() {
    const nickname = $('set-nickname-input').value.trim();
    if (!nickname) {
      notify('昵称不能为空', 'error');
      return;
    }
    try {
      const res = await api.patch('/api/me', { nickname });
      account = { ...account, nickname: res.user.nickname, role: res.user.role };
      paintAccount();
      setNicknameEditing(false);
      notify('昵称已更新', 'ok');
    } catch (error) {
      notify(error.message, 'error');
    }
  }
  $('btn-edit-nickname')?.addEventListener('click', () => setNicknameEditing(true));
  $('btn-cancel-nickname')?.addEventListener('click', () => setNicknameEditing(false));
  $('btn-save-nickname')?.addEventListener('click', saveNickname);
  $('nickname-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    saveNickname();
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
    notify((await copyText(stagedSecret.secret)) ? '新密钥已复制' : '复制失败，请手动选择', 'ok');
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
      notify('已取消轮换，原密钥继续有效', 'ok');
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
    if (!window.confirm('注销所有设备？当前登录也会失效')) return;
    try {
      const res = await api.post('/api/logout-all', {});
      notify(`已注销 ${res.revoked} 个会话`, 'ok');
      onSignedOut?.();
    } catch (error) {
      notify(error.message, 'error');
    }
  });
}
