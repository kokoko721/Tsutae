/**
 * Reader application: bootstrap, hash routing, article loading, archive panel.
 *
 * The page is a single reading surface: newest article on the home view, a
 * collapsible time archive on the left, and a settings entry at the bottom of
 * that navigation. No categories, no tags, no multi-level sections.
 */

import { api } from './api.js?v=20261218a';
import { renderMarkdown } from './markdown.js?v=20261218a';
import { createNavigation } from './navigation.js?v=20261218a';
import { applySiteTitle, applyTheme, fatal, notify, show, timezoneLabel } from './ui.js?v=20261218a';
import { bindSettingsEvents, closeSettings, openSettings } from './settings.js?v=20261218a';
import { BANNER_TEXT, LANGUAGES, applyLanguage, browserLanguage } from './i18n.js?v=20261218a';

const $ = (id) => document.getElementById(id);

// A share link must never flash the navigation, not even for one frame:
// hide it before bootstrap paints anything.
if (/^#\/share\//.test(location.hash)) document.body.classList.add('share-mode');

const state = {
  timezone: 'UTC',
  list: [],
  total: null,
  index: -1,
  latestId: null,
  authenticated: false,
  user: null,
  articleId: null,
  interactions: null,
  commentsOpen: false,
  tempLinks: { enabled: false, allow_permanent: false, max_hours: 0 },
  shareMode: false,
  expandedReplies: new Set(),
  openReplies: new Set(),
  replyTarget: null,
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
  // Articles often repeat the title as a leading H1 in the Markdown; the
  // page already shows the title, so drop an identical one.
  const body = String(article.content ?? '').replace(
    /^\s*#\s+(.+?)\s*(?:\r?\n|$)/,
    (line, heading) => (heading.trim() === String(article.title ?? '').trim() ? '' : line)
  );
  renderMarkdown($('article-body'), body);
  window.scrollTo(0, 0);
  state.articleId = article.id;
  loadInteractions(article.id);
}

// --------------------------------------------------------------------------
// article interactions: comment / like row above the pager, then comments
// --------------------------------------------------------------------------
const SEAL_SVG =
  '<svg class="role-seal" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path d="M12 1.6l2.4 1.9 3-.6 1.2 2.8 2.8 1.2-.6 3 1.9 2.4-1.9 2.4.6 3-2.8 1.2-1.2 2.8-3-.6-2.4 1.9-2.4-1.9-3 .6-1.2-2.8-2.8-1.2.6-3L1.3 12l1.9-2.4-.6-3 2.8-1.2 1.2-2.8 3 .6z" fill="currentColor"/>' +
  '<path d="M8.6 12.4l2.3 2.3 4.5-4.9" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';


function relativeTime(unixSeconds) {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSeconds);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  return formatWhen(unixSeconds);
}

// Interactions + already-loaded comment pages are cached per article for
// 30 minutes: revisiting an article (or scrolling back) never refetches
// what is already on screen. Likes/comments mutate the cached copy.
const INTERACTIONS_CACHE_TTL = 30 * 60 * 1000;
const interactionsCache = new Map();
let loadingMoreComments = false;

async function loadInteractions(articleId) {
  if (state.shareMode) return;
  const bar = $('interaction-bar');
  const section = $('comment-section');
  if (!bar || !section) return;
  bar.hidden = true;
  section.hidden = true;
  state.interactions = null;
  state.commentsOpen = false;
  state.expandedReplies = new Set();
  state.replyTarget = null;
  const cached = interactionsCache.get(articleId);
  if (cached && Date.now() - cached.at < INTERACTIONS_CACHE_TTL) {
    state.interactions = cached.data;
    if (cached.data.enabled) paintInteractions();
    focusPendingComment();
    return;
  }
  try {
    const res = await api.get(`/api/articles/${encodeURIComponent(articleId)}/interactions`);
    interactionsCache.set(articleId, { at: Date.now(), data: res });
    if (state.articleId !== articleId) return; // reader moved on
    if (!res.enabled) return;
    state.interactions = res;
    paintInteractions();
    focusPendingComment();
  } catch (error) {
    // Interactions are an enhancement; the article still reads fine.
    console.error('interactions failed to load', error);
  }
}

/** Next page of comments when the reader scrolls near the bottom.
 *  Pages already loaded stay in the cache above; only the next
 *  20 top-level comments are fetched. */
async function loadMoreComments() {
  const data = state.interactions;
  if (!data?.comments_has_more || loadingMoreComments || !state.commentsOpen) return;
  loadingMoreComments = true;
  const articleId = state.articleId;
  try {
    const res = await api.get(
      `/api/articles/${encodeURIComponent(articleId)}/comments?offset=${data.comments_next_offset}`
    );
    if (state.articleId !== articleId) return;
    const known = new Set(data.comments.map((c) => c.id));
    for (const comment of res.comments) {
      if (!known.has(comment.id)) data.comments.push(comment);
    }
    data.comment_count = res.comment_count;
    data.comments_has_more = res.has_more;
    data.comments_next_offset = res.next_offset;
    const cached = interactionsCache.get(articleId);
    if (cached) cached.at = Date.now();
    paintInteractions();
  } catch (error) {
    console.error('more comments failed to load', error);
  } finally {
    loadingMoreComments = false;
  }
}

async function focusPendingComment() {
  let pending = null;
  try {
    pending = JSON.parse(sessionStorage.getItem('tsutae.focusComment') ?? 'null');
  } catch { /* ignore */ }
  if (!pending || pending.article_id !== state.articleId || !state.interactions) return;
  sessionStorage.removeItem('tsutae.focusComment');
  setArchiveOpen(false, false);
  state.commentsOpen = true;
  if (pending.parent_id) state.openReplies.add(pending.parent_id);
  paintInteractions();
  let node = document.querySelector(`[data-comment-id="${pending.comment_id}"]`);
  let guard = 0;
  while (!node && state.interactions.comments_has_more && guard < 25) {
    guard += 1;
    await loadMoreComments();
    if (pending.parent_id) state.openReplies.add(pending.parent_id);
    paintInteractions();
    node = document.querySelector(`[data-comment-id="${pending.comment_id}"]`);
  }
  $('comment-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (node) {
    setTimeout(() => {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      node.classList.add('comment-highlight');
      setTimeout(() => node.classList.remove('comment-highlight'), 2400);
    }, 350);
  }
}
window.addEventListener('tsutae:focus-comment', () => { focusPendingComment(); });

function paintInteractions() {
  const data = state.interactions;
  if (!data || state.shareMode) return;
  $('interaction-bar').hidden = false;
  // Comments stay folded until the comment icon is tapped.
  $('comment-section').hidden = !state.commentsOpen;
  $('btn-comment').setAttribute('aria-expanded', String(state.commentsOpen));
  $('btn-repost').hidden = !state.tempLinks.enabled;
  $('comment-count').textContent = data.comment_count > 0 ? String(data.comment_count) : '';
  $('like-count').textContent = data.like_count > 0 ? String(data.like_count) : '';
  $('btn-like').setAttribute('aria-pressed', String(Boolean(data.liked)));

  const commentsOpen = data.comments_enabled;
  $('btn-comment').style.opacity = commentsOpen ? '' : '.45';
  $('comment-composer').hidden = !(commentsOpen && state.authenticated);
  $('comment-login-hint').hidden = !(commentsOpen && !state.authenticated);
  $('comment-closed-hint').hidden = commentsOpen;
  if (state.authenticated && state.user?.avatar_url) {
    $('composer-avatar').src = '/api/avatar';
    $('composer-avatar').hidden = false;
  } else {
    $('composer-avatar').hidden = true;
  }

  const list = $('comment-list');
  list.replaceChildren();
  if (commentsOpen && data.comments.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'comment-empty';
    empty.textContent = '暂无评论';
    list.append(empty);
  }
  for (const comment of data.comments) {
    list.append(commentNode(comment, false));
  }
  if (state.replyTarget) {
    document.querySelector('.reply-composer textarea')?.focus();
  }
}

function findComment(id) {
  for (const top of state.interactions?.comments ?? []) {
    if (top.id === id) return { comment: top, top };
    const reply = top.replies.find((r) => r.id === id);
    if (reply) return { comment: reply, top };
  }
  return null;
}

const HEART_SMALL =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="heart-shape" d="M12 19.4 C8.2 16.4 3.5 13.0 3.5 9.4 C3.5 6.5 5.4 4.7 7.8 4.7 C9.6 4.7 11.2 5.8 12 7.4 C12.8 5.8 14.4 4.7 16.2 4.7 C18.6 4.7 20.5 6.5 20.5 9.4 C20.5 13.0 15.8 16.4 12 19.4 Z"/></svg>';
const COMMENT_SMALL =
  '<svg width="16" height="16" viewBox="0 0 511.626 511.627" fill="currentColor" aria-hidden="true"><path d="M477.364,127.481c-22.839-28.072-53.864-50.248-93.072-66.522c-39.208-16.274-82.036-24.41-128.479-24.41c-46.442,0-89.269,8.136-128.478,24.41c-39.209,16.274-70.233,38.446-93.074,66.522C11.419,155.555,0,186.15,0,219.269c0,28.549,8.61,55.299,25.837,80.232c17.227,24.934,40.778,45.874,70.664,62.813c-2.096,7.611-4.57,14.842-7.426,21.7c-2.855,6.851-5.424,12.467-7.708,16.847c-2.286,4.374-5.376,9.23-9.281,14.555c-3.899,5.332-6.849,9.093-8.848,11.283c-1.997,2.19-5.28,5.801-9.851,10.848c-4.565,5.041-7.517,8.33-8.848,9.853c-0.193,0.097-0.953,0.948-2.285,2.574c-1.331,1.615-1.999,2.419-1.999,2.419l-1.713,2.57c-0.953,1.42-1.381,2.327-1.287,2.703c0.096,0.384-0.094,1.335-0.57,2.854c-0.477,1.526-0.428,2.669-0.142,3.429v0.287c0.762,3.234,2.283,5.853,4.567,7.851c2.284,1.992,4.858,2.991,7.71,2.991h1.429c12.375-1.526,23.223-3.613,32.548-6.279c49.87-12.751,93.649-35.782,131.334-69.094c14.274,1.523,28.074,2.283,41.396,2.283c46.442,0,89.271-8.135,128.479-24.414c39.208-16.276,70.233-38.444,93.072-66.517c22.843-28.072,34.263-58.67,34.263-91.789C511.626,186.154,500.207,155.555,477.364,127.481z M445.244,292.075c-19.896,22.456-46.733,40.303-80.517,53.529c-33.784,13.223-70.093,19.842-108.921,19.842c-11.609,0-23.98-0.76-37.113-2.286l-16.274-1.708l-12.277,10.852c-23.408,20.558-49.582,36.829-78.513,48.821c8.754-15.414,15.416-31.785,19.986-49.102l7.708-27.412l-24.838-14.27c-24.744-14.093-43.918-30.793-57.53-50.114c-13.61-19.315-20.412-39.638-20.412-60.954c0-26.077,9.945-50.343,29.834-72.803c19.895-22.458,46.729-40.303,80.515-53.531c33.786-13.229,70.089-19.849,108.92-19.849c38.828,0,75.13,6.617,108.914,19.845c33.783,13.229,60.62,31.073,80.517,53.531c19.89,22.46,29.834,46.727,29.834,72.802S465.133,269.615,445.244,292.075z"/></svg>';

function sortPinned() {
  const comments = state.interactions?.comments ?? [];
  comments.sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) || b.created_at - a.created_at);
}

function commentNode(comment, isReply) {
  const item = document.createElement('div');
  item.className = isReply ? 'comment-item reply-item' : 'comment-item';
  item.dataset.commentId = comment.id;
  if (comment.author.avatar_url) {
    const img = document.createElement('img');
    img.src = comment.author.avatar_url;
    img.alt = '';
    img.loading = 'lazy';
    item.append(img);
  }
  const main = document.createElement('div');
  main.className = 'comment-main';
  const head = document.createElement('div');
  head.className = 'comment-head';
  const author = document.createElement('span');
  author.className = 'comment-author';
  author.textContent = comment.author.nickname || comment.author.username;
  head.append(author);
  if (comment.author.level) {
    const seal = document.createElement('span');
    seal.className = `role-badge ${comment.author.level.color} mini`;
    seal.innerHTML = SEAL_SVG;
    const label = document.createElement('span');
    label.textContent = comment.author.level.name;
    seal.append(label);
    head.append(seal);
  }
  const meta = document.createElement('span');
  meta.className = 'comment-meta';
  meta.textContent = `@${comment.author.username} · ${relativeTime(comment.created_at)}`;
  head.append(meta);
  const body = document.createElement('div');
  body.className = 'comment-body';
  if (comment.reply_to) {
    const prefix = document.createElement('span');
    prefix.className = 'reply-prefix';
    prefix.textContent = `回复 @${comment.reply_to.username} `;
    body.append(prefix);
  }
  body.append(document.createTextNode(comment.content));
  main.append(head, body);

  const actions = document.createElement('div');
  actions.className = 'comment-actions';
  if (!isReply) {
    const repliesBtn = document.createElement('button');
    repliesBtn.className = 'comment-action replies-action';
    repliesBtn.type = 'button';
    repliesBtn.setAttribute('aria-expanded', String(state.openReplies.has(comment.id)));
    repliesBtn.setAttribute('aria-label', '查看回复');
    repliesBtn.innerHTML = COMMENT_SMALL;
    if (comment.replies.length > 0) {
      const count = document.createElement('span');
      count.textContent = String(comment.replies.length);
      repliesBtn.append(count);
    }
    repliesBtn.addEventListener('click', () => {
      if (state.openReplies.has(comment.id)) state.openReplies.delete(comment.id);
      else state.openReplies.add(comment.id);
      paintInteractions();
    });
    actions.append(repliesBtn);
  }
  const likeBtn = document.createElement('button');
  likeBtn.className = 'comment-action like-action';
  likeBtn.type = 'button';
  likeBtn.setAttribute('aria-pressed', String(Boolean(comment.liked)));
  likeBtn.setAttribute('aria-label', '点赞这条评论');
  likeBtn.innerHTML = HEART_SMALL;
  if (comment.like_count > 0) {
    const count = document.createElement('span');
    count.textContent = String(comment.like_count);
    likeBtn.append(count);
  }
  likeBtn.addEventListener('click', async () => {
    if (!state.authenticated) {
      notify('登录后可以点赞', 'info');
      return;
    }
    // Optimistic: flip now, reconcile with the server, revert on failure.
    const prev = { liked: comment.liked, like_count: comment.like_count };
    comment.liked = !comment.liked;
    comment.like_count += comment.liked ? 1 : -1;
    paintInteractions();
    try {
      const res = await api.post(`/api/comments/${encodeURIComponent(comment.id)}/like`, {});
      comment.liked = res.liked;
      comment.like_count = res.like_count;
      paintInteractions();
    } catch (error) {
      Object.assign(comment, prev);
      paintInteractions();
      notify(error.message, 'error');
    }
  });
  actions.append(likeBtn);

  const replyBtn = document.createElement('button');
  replyBtn.className = 'comment-action';
  replyBtn.type = 'button';
  replyBtn.textContent = '回复';
  replyBtn.addEventListener('click', () => {
    if (!state.authenticated) {
      notify('登录后可以回复', 'info');
      return;
    }
    state.replyTarget =
      state.replyTarget?.id === comment.id
        ? null
        : { id: comment.id, username: comment.author.username };
    paintInteractions();
  });
  actions.append(replyBtn);

  if (comment.can_delete) {
    const del = document.createElement('button');
    del.className = 'comment-action delete-action';
    del.type = 'button';
    del.textContent = '删除';
    del.addEventListener('click', async () => {
      const snapshot = JSON.stringify(state.interactions.comments);
      const prevCount = state.interactions.comment_count;
      const found = findComment(comment.id);
      if (found) {
        if (found.top === found.comment) {
          state.interactions.comments = state.interactions.comments.filter((c) => c.id !== comment.id);
        } else {
          found.top.replies = found.top.replies.filter((r) => r.id !== comment.id);
        }
      }
      state.interactions.comment_count = Math.max(0, prevCount - 1);
      paintInteractions();
      try {
        const res = await api.delete(`/api/comments/${encodeURIComponent(comment.id)}`);
        state.interactions.comment_count = res.comment_count;
        paintInteractions();
        notify('评论已删除', 'ok');
      } catch (error) {
        state.interactions.comments = JSON.parse(snapshot);
        state.interactions.comment_count = prevCount;
        paintInteractions();
        notify(error.message, 'error');
      }
    });
    actions.append(del);
  }
  const ownerPinExists = (state.interactions?.comments ?? []).some(
    (c) => c.pinned_by_owner || c.replies?.some((r) => r.pinned_by_owner)
  );
  if (!isReply && state.user?.role === 'admin' && !(state.user.admin_granted && ownerPinExists)) {
    const pinBtn = document.createElement('button');
    pinBtn.className = 'comment-action pin-action';
    pinBtn.type = 'button';
    pinBtn.textContent = comment.pinned ? '取消置顶' : '置顶';
    pinBtn.addEventListener('click', async () => {
      try {
        const res = await api.post(`/api/comments/${encodeURIComponent(comment.id)}/pin`, {});
        comment.pinned = res.pinned;
        if (res.pinned) {
          for (const c of state.interactions.comments) {
            if (c !== comment) c.pinned = false;
            for (const r of c.replies ?? []) if (r !== comment) r.pinned = false;
          }
        }
        sortPinned();
        paintInteractions();
        notify(res.pinned ? '评论已置顶' : '已取消置顶', 'ok');
      } catch (error) {
        notify(error.message, 'error');
      }
    });
    actions.append(pinBtn);
  }
  if (comment.pinned) {
    const badge = document.createElement('span');
    badge.className = 'pinned-badge';
    badge.textContent = '置顶';
    actions.append(badge);
  }
  main.append(actions);

  if (state.replyTarget?.id === comment.id) {
    main.append(replyComposer(comment));
  }

  if (!isReply && comment.replies.length > 0 && state.openReplies.has(comment.id)) {
    const repliesBox = document.createElement('div');
    repliesBox.className = 'reply-list';
    const expanded = state.expandedReplies.has(comment.id);
    const visibleReplies = expanded ? comment.replies : comment.replies.slice(0, 3);
    for (const reply of visibleReplies) {
      repliesBox.append(commentNode(reply, true));
    }
    if (comment.replies.length > 3) {
      const more = document.createElement('button');
      more.className = 'expand-replies';
      more.type = 'button';
      more.textContent = expanded ? '收起回复' : `展开 ${comment.replies.length} 条回复`;
      more.addEventListener('click', () => {
        if (expanded) state.expandedReplies.delete(comment.id);
        else state.expandedReplies.add(comment.id);
        paintInteractions();
      });
      repliesBox.append(more);
    }
    main.append(repliesBox);
  }

  item.append(main);
  return item;
}

function replyComposer(target) {
  const box = document.createElement('div');
  box.className = 'reply-composer';
  const input = document.createElement('textarea');
  input.rows = 1;
  input.maxLength = 1000;
  input.placeholder = `回复 @${target.author.username}`;
  const row = document.createElement('div');
  row.className = 'composer-actions';
  const cancel = document.createElement('button');
  cancel.className = 'btn ghost small';
  cancel.type = 'button';
  cancel.textContent = '取消';
  cancel.addEventListener('click', () => {
    state.replyTarget = null;
    paintInteractions();
  });
  const post = document.createElement('button');
  post.className = 'btn primary small';
  post.type = 'button';
  post.textContent = '发布';
  post.disabled = true;
  input.addEventListener('input', () => {
    post.disabled = input.value.trim().length === 0;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  });
  post.addEventListener('click', async () => {
    const content = input.value.trim();
    if (!content) return;
    post.disabled = true;
    try {
      const res = await api.post(`/api/articles/${encodeURIComponent(state.articleId)}/comments`, {
        content,
        reply_to_comment_id: target.id,
      });
      const found = findComment(target.id);
      if (found) {
        found.top.replies.push(res.comment);
        state.expandedReplies.add(found.top.id);
        state.openReplies.add(found.top.id);
      }
      state.interactions.comment_count = res.comment_count;
      state.replyTarget = null;
      paintInteractions();
    } catch (error) {
      notify(error.message, 'error');
      post.disabled = false;
    }
  });
  row.append(cancel, post);
  box.append(input, row);
  return box;
}

const SHARE_DURATIONS = [
  { hours: 1, label: '1 小时' },
  { hours: 6, label: '6 小时' },
  { hours: 24, label: '1 天' },
  { hours: 72, label: '3 天' },
  { hours: 168, label: '7 天' },
  { hours: 720, label: '30 天' },
  { hours: 2160, label: '90 天' },
  { hours: 8760, label: '365 天' },
];

function wireShare() {
  $('btn-repost')?.addEventListener('click', () => {
    if (!state.authenticated) {
      notify('登录后可以转发', 'info');
      return;
    }
    const box = $('share-durations');
    box.replaceChildren();
    $('share-result').hidden = true;
    const options = SHARE_DURATIONS.filter((d) => d.hours <= state.tempLinks.max_hours);
    if (state.tempLinks.allow_permanent) options.push({ hours: null, label: '永久有效' });
    for (const option of options) {
      const row = document.createElement('button');
      row.className = 'check-row';
      row.type = 'button';
      const label = document.createElement('span');
      label.className = 'check-main';
      label.textContent = option.label;
      row.innerHTML = '<span class="check-mark"><svg class="row-check" width="17" height="13" viewBox="0 0 17 13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 7 6 11.5 15.5 1.5"/></svg></span>';
      row.prepend(label);
      row.addEventListener('click', async () => {
        for (const other of box.querySelectorAll('.check-row')) {
          other.classList.toggle('selected', other === row);
        }
        row.disabled = true;
        try {
          const res = await api.post(
            `/api/articles/${encodeURIComponent(state.articleId)}/share`,
            { duration_hours: option.hours }
          );
          $('share-link').value = `${location.origin}/#/share/${res.token}`;
          $('share-result').hidden = false;
        } catch (error) {
          notify(error.message, 'error');
        } finally {
          row.disabled = false;
        }
      });
      box.append(row);
    }
    $('modal-share').hidden = false;
  });
  $('btn-close-share')?.addEventListener('click', () => {
    $('modal-share').hidden = true;
  });
  $('btn-copy-share')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('share-link').value);
      notify('链接已复制', 'ok');
    } catch {
      $('share-link').select();
    }
  });
}

function wireInteractions() {
  $('comment-scroll')?.addEventListener(
    'scroll',
    (event) => {
      const box = event.currentTarget;
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 300) loadMoreComments();
    },
    { passive: true }
  );
  $('btn-like')?.addEventListener('click', async () => {
    if (!state.authenticated) {
      notify('登录后可以点赞', 'info');
      return;
    }
    const data = state.interactions;
    const prev = { liked: data.liked, like_count: data.like_count };
    data.liked = !data.liked;
    data.like_count += data.liked ? 1 : -1;
    paintInteractions();
    const btn = $('btn-like');
    btn.classList.remove('pop');
    void btn.offsetWidth;
    btn.classList.add('pop');
    try {
      const res = await api.post(`/api/articles/${encodeURIComponent(state.articleId)}/like`, {});
      data.liked = res.liked;
      data.like_count = res.like_count;
      paintInteractions();
    } catch (error) {
      Object.assign(data, prev);
      paintInteractions();
      notify(error.message, 'error');
    }
  });
  $('btn-comment')?.addEventListener('click', () => {
    state.commentsOpen = !state.commentsOpen;
    paintInteractions();
    if (state.commentsOpen) {
      $('comment-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (state.authenticated && state.interactions?.comments_enabled) {
        setTimeout(() => $('comment-input')?.focus({ preventScroll: true }), 350);
      }
    }
  });
  wireShare();
  const input = $('comment-input');
  input?.addEventListener('input', () => {
    $('btn-post-comment').disabled = input.value.trim().length === 0;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  });
  $('btn-post-comment')?.addEventListener('click', async () => {
    const content = input.value.trim();
    if (!content) return;
    $('btn-post-comment').disabled = true;
    const temp = {
      id: `temp-${Date.now()}`,
      content,
      created_at: Math.floor(Date.now() / 1000),
      like_count: 0,
      liked: false,
      can_delete: false,
      reply_to: null,
      replies: [],
      author: {
        username: state.user?.username ?? '',
        nickname: state.user?.nickname ?? null,
        avatar_url: state.user?.avatar_url ?? null,
        level: state.user?.level ?? null,
      },
    };
    state.interactions.comments.unshift(temp);
    state.interactions.comment_count += 1;
    input.value = '';
    input.style.height = 'auto';
    paintInteractions();
    $('comment-scroll').scrollTop = 0;
    try {
      const res = await api.post(`/api/articles/${encodeURIComponent(state.articleId)}/comments`, { content });
      const index = state.interactions.comments.indexOf(temp);
      if (index >= 0) state.interactions.comments[index] = res.comment;
      state.interactions.comments_next_offset += 1;
      state.interactions.comment_count = res.comment_count;
      paintInteractions();
    } catch (error) {
      state.interactions.comments = state.interactions.comments.filter((c) => c !== temp);
      state.interactions.comment_count = Math.max(0, state.interactions.comment_count - 1);
      paintInteractions();
      input.value = content;
      notify(error.message, 'error');
      $('btn-post-comment').disabled = false;
    }
  });
}

/** “最新文章” is a way back, so it only appears when there is somewhere
 *  to go back to: never on the newest article itself. */
function updatePager(articleId) {
  const latest = $('btn-latest');
  if (latest) latest.hidden = Boolean(state.latestId && articleId === state.latestId);
}

const DENY_TEXT = {
  github_error: 'GitHub 授权未完成，请重试',
  missing_params: '授权回调不完整，请重试',
  invalid_state: '授权状态已失效，请重新登录',
  exchange_failed: '与 GitHub 交换授权失败，请重试',
  already_initialized: '站点已经初始化完成',
  setup_expired: '初始化会话已过期，请重新开始',
  already_bound: '已有其他 GitHub 账号绑定了本站',
  bind_failed: '绑定 GitHub 账号失败，请重试',
  not_registered: '该 GitHub 账号尚未注册，且站点未开放注册',
  register_failed: '创建账号失败，请重试',
};
function denyText(code) {
  return DENY_TEXT[code] ?? '登录未完成，请重试';
}

let loadSeq = 0;

/** The reader list loads 100 at a time; page further until it contains
 *  the open article so 上一篇/下一篇 works past the first hundred. */
async function ensureListContains(id) {
  let index = state.list.findIndex((item) => item.id === id);
  let page = Math.floor(state.list.length / 100) + 1;
  while (index < 0 && state.list.length < (state.total ?? Infinity) && page <= 50) {
    const res = await api.get(`/api/articles?limit=100&page=${page}`);
    const items = res.items ?? [];
    if (items.length === 0) break;
    state.list.push(...items);
    state.total = res.total ?? state.total;
    index = state.list.findIndex((item) => item.id === id);
    page += 1;
  }
  return index;
}

async function loadById(id) {
  const seq = ++loadSeq;
  setLoading(true);
  try {
    const res = await api.get(`/api/articles/${encodeURIComponent(id)}`);
    if (seq !== loadSeq) return; // a newer navigation already won
    paint(res.article);
    state.index = await ensureListContains(res.article.id);
    updatePager(res.article.id);
    navigation?.markSelected(res.article.id);
  } catch {
    show('notfound');
  } finally {
    setLoading(false);
  }
}

async function loadLatest() {
  const seq = ++loadSeq;
  setLoading(true);
  try {
    const res = await api.get('/api/articles/latest');
    if (seq !== loadSeq) return;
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

async function step(delta) {
  let target = state.list[state.index + delta];
  if (!target && delta > 0 && state.index >= 0) {
    // At the edge of the loaded pages: fetch the next page first.
    const page = Math.floor(state.list.length / 100) + 1;
    try {
      const res = await api.get(`/api/articles?limit=100&page=${page}`);
      state.list.push(...(res.items ?? []));
      state.total = res.total ?? state.total;
    } catch { /* fall through to the end notice */ }
    target = state.list[state.index + delta];
  }
  if (target) goArticle(target.id);
  else notify(delta > 0 ? '已经是最后一篇了' : '这已经是最新的文章', 'info');
}

// --------------------------------------------------------------------------
// routing (hash based, so static assets stay in charge of the document)
// --------------------------------------------------------------------------
let shareCountdownTimer = null;
function startShareCountdown(expiresAt) {
  const box = $('share-countdown');
  const text = $('share-countdown-text');
  box.hidden = false;
  clearInterval(shareCountdownTimer);
  if (expiresAt === null) {
    text.textContent = '永久有效';
    return;
  }
  const tick = () => {
    const left = expiresAt - Math.floor(Date.now() / 1000);
    if (left <= 0) {
      clearInterval(shareCountdownTimer);
      show('notfound');
      return;
    }
    const days = Math.floor(left / 86400);
    const hours = Math.floor((left % 86400) / 3600);
    const minutes = Math.floor((left % 3600) / 60);
    const seconds = left % 60;
    const pad = (n) => String(n).padStart(2, '0');
    text.textContent =
      days > 0
        ? `${days} 天 ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
        : `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  };
  tick();
  shareCountdownTimer = setInterval(tick, 1000);
}

async function loadShare(token) {
  const seq = ++loadSeq;
  setLoading(true);
  try {
    const res = await api.get(`/api/share/${encodeURIComponent(token)}`);
    if (seq !== loadSeq) return;
    state.shareMode = true;
    document.body.classList.add('share-mode');
    paint(res.article);
    state.index = -1;
    // Only this article: no archive, no pager, no interactions.
    $('btn-toggle-archive').hidden = true;
    $('topbar-meta').hidden = true;
    document.querySelector('.pager').hidden = true;
    $('interaction-bar').hidden = true;
    $('comment-section').hidden = true;
    startShareCountdown(res.expires_at);
  } catch {
    show('notfound');
  } finally {
    setLoading(false);
  }
}

function goArticle(id) {
  history.pushState(null, '', `/a/${id}`);
  route();
}

function goHome() {
  history.pushState(null, '', '/');
  route();
}

function route() {
  const hash = location.hash || '#/';
  if (hash.startsWith('#/setup')) return; // handled by the wizard view
  const share = /^#\/share\/([A-Za-z0-9_-]{16,64})$/.exec(hash);
  if (share) return loadShare(share[1]);
  // Legacy hash article links move to the real URL.
  const legacy = /^#\/article\/([A-Za-z0-9_-]{6,40})$/.exec(hash);
  if (legacy) {
    history.replaceState(null, '', `/a/${legacy[1]}`);
    return loadById(legacy[1]);
  }
  const article = /^\/a\/([A-Za-z0-9_-]{6,40})$/.exec(location.pathname);
  if (article) return loadById(article[1]);
  if (location.pathname === '/' || location.pathname === '/index.html') {
    if (hash === '#/' || hash === '#' || hash === '') return loadLatest();
  }
  show('notfound');
}

window.addEventListener('hashchange', () => {
  if (!$('view-app')?.hidden) route();
});
window.addEventListener('popstate', () => {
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
      localStorage.setItem('tsutae.archive.open', open ? '1' : '0');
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

  // The archive always starts closed; opening it is the reader's choice.
  setArchiveOpen(false, false);

  $('btn-older')?.addEventListener('click', () => step(1));
  $('btn-newer')?.addEventListener('click', () => step(-1));
  $('btn-latest')?.addEventListener('click', () => {
    if (location.pathname === '/' && (location.hash === '#/' || location.hash === '')) loadLatest();
    else goHome();
  });
  $('btn-settings')?.addEventListener('click', () => openSettings(onSettingsSaved));
  wireInteractions();

  bindSettingsEvents({
    onSaved: onSettingsSaved,
    onSignedOut: () => {
      closeSettings();
      history.replaceState(null, '', '/');
      location.reload();
    },
  });
}

async function onSettingsSaved(updated) {
  if (updated?.articles_changed) {
    // An article was deleted or its visibility changed under the reader.
    try {
      const list = await api.get('/api/articles?limit=100&page=1');
      state.list = list.items ?? [];
      state.total = list.total ?? state.list.length;
      state.latestId = state.list[0]?.id ?? null;
      const meta = $('topbar-meta');
      if (meta) meta.textContent = `全站共${list.total ?? state.list.length}篇文章`;
    } catch { /* keep the old list */ }
    if (navigation) await navigation.load().catch(() => {});
    route();
  }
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

/** Anonymous reading (public access on): a GitHub sign-in pill at the foot
 *  of the sidebar, left of where the owner's settings gear sits. The gear
 *  itself is owner-only, so guests do not see it. */
function paintAccountEntry() {
  const gear = $('btn-settings');
  const login = $('btn-login');
  if (gear) gear.hidden = !state.authenticated;
  if (login) login.hidden = state.authenticated;
}

async function startReader() {
  paintAccountEntry();
  // The loading screen stays up until the archive and the first article are
  // in, so the page arrives finished instead of assembling itself in view.
  wireApp();

  try {
    const list = await api.get('/api/articles?limit=100&page=1');
    state.list = list.items ?? [];
    state.total = list.total ?? state.list.length;
    state.latestId = state.list[0]?.id ?? null;
    const meta = $('topbar-meta');
    if (meta) meta.textContent = `全站共${list.total ?? state.list.length}篇文章`;
  } catch {
    state.list = [];
  }

  navigation = createNavigation($('archive-tree'), (item) => {
    goArticle(item.id);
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
// language
// --------------------------------------------------------------------------
function initLanguage(bootstrap) {
  const prefs = bootstrap.preferences ?? {};
  const siteLanguage = prefs.site_language ?? 'zh-Hans';
  const ownLanguage = prefs.own_language ?? null;
  let guestLanguage = null;
  try {
    guestLanguage = localStorage.getItem('tsutae.language');
  } catch { /* storage may be blocked */ }
  const manual = ownLanguage ?? guestLanguage;
  applyLanguage(manual ?? siteLanguage);

  // Apple-style banner: no manual choice yet and the browser language
  // differs from the site language. Copy is in the browser language.
  const browser = browserLanguage();
  if (manual || !browser || browser === siteLanguage || !bootstrap.initialized) return;
  let dismissed = null;
  try {
    dismissed = localStorage.getItem('tsutae.language.banner');
  } catch { /* ignore */ }
  if (dismissed === `${siteLanguage}:${browser}`) return;
  const banner = $('language-banner');
  const text = BANNER_TEXT[browser];
  $('language-banner-message').textContent = text.message;
  $('btn-language-continue').textContent = text.continue;
  const select = $('language-banner-select');
  select.replaceChildren(
    ...LANGUAGES.map((item) => {
      const option = document.createElement('option');
      option.value = item.code;
      option.textContent = item.name;
      return option;
    })
  );
  select.value = browser;
  banner.hidden = false;
  $('btn-dismiss-language').onclick = () => {
    banner.hidden = true;
    try {
      localStorage.setItem('tsutae.language.banner', `${siteLanguage}:${browser}`);
    } catch { /* ignore */ }
  };
  $('btn-language-continue').onclick = async () => {
    const chosen = select.value;
    banner.hidden = true;
    applyLanguage(chosen);
    if (bootstrap.authenticated) {
      try {
        await api.patch('/api/me', { language: chosen });
      } catch { /* the choice still applies on this device */ }
    } else {
      try {
        localStorage.setItem('tsutae.language', chosen);
      } catch { /* ignore */ }
    }
  };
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
  initLanguage(bootstrap);

  // 1. site not initialized yet -> wizard (backend decides, not the browser)
  if (!bootstrap.initialized) {
    show('setup');
    const { initSetup } = await import('./setup.js?v=20261218a');
    const wizard = initSetup({ onDone: () => boot() });
    try {
      await wizard.refresh();
      // The OAuth callback reports failures via #/login-denied?reason=...;
      // during initialization the wizard must surface that reason instead of
      // silently showing the GitHub step again.
      const reason = new URLSearchParams((location.hash.split('?')[1] ?? '')).get('reason');
      const msg = $('setup-msg');
      if (reason && msg) {
        msg.textContent = `GitHub 授权未完成：${denyText(reason)}`;
        msg.className = 'form-msg error';
      }
    } catch (error) {
      fatal('无法进入初始化向导', error.message);
    }
    return;
  }

  state.authenticated = Boolean(bootstrap.authenticated);
  state.user = bootstrap.user ?? null;
  state.tempLinks = bootstrap.temp_links ?? state.tempLinks;

  // 1b. banned account -> lock screen with the ban notice, even when the
  // blog is public. Signing out returns to the guest view.
  if (bootstrap.banned) {
    show('login');
    const message = $('login-message');
    if (bootstrap.banned.ban_permanent) {
      message.textContent = '此账号已被永久封锁';
    } else {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: state.timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date((bootstrap.banned.banned_until ?? 0) * 1000));
      const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
      message.textContent = `此帐号已被封锁，最早在${get('year')}-${get('month')}-${get('day')}可用`;
    }
    $('btn-github-login').hidden = true;
    const signout = $('btn-banned-signout');
    signout.hidden = false;
    signout.addEventListener('click', async () => {
      try { await api.post('/api/logout', {}); } catch { /* reload anyway */ }
      location.reload();
    });
    return;
  }

  // A temporary share link reads its one article even on a private site.
  if (/^#\/share\/[A-Za-z0-9_-]{16,64}$/.test(location.hash)) {
    applySiteTitle(bootstrap.preferences?.site_name);
    paintAccountEntry();
    wireApp();
    show('app');
    await route();
    return;
  }
  if (
    location.pathname !== '/' &&
    location.pathname !== '/index.html' &&
    !/^\/a\/[A-Za-z0-9_-]{6,40}$/.test(location.pathname)
  ) {
    show('notfound');
    return;
  }

  // 2. initialized, anonymous, and the blog is public -> read as a guest
  if (!bootstrap.authenticated && bootstrap.public_access) {
    applySiteTitle(bootstrap.preferences?.site_name);
    await startReader();
    return;
  }

  // 3. initialized but anonymous and private -> GitHub login
  if (!bootstrap.authenticated) {
    show('login');
    const reason = new URLSearchParams((location.hash.split('?')[1] ?? '')).get('reason');
    const denied = $('login-denied');
    if (reason && denied) {
      denied.hidden = false;
      denied.textContent = denyText(reason);
    }
    return;
  }

  // 4. logged in -> read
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
