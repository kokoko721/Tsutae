/**
 * Shared UI helpers: view switching, theme resolution, toast.
 */

const VIEWS = ['boot', 'error', 'login', 'setup', 'app', 'notfound'];
const media = window.matchMedia('(prefers-color-scheme: dark)');

let currentTheme = 'system';

export function show(name) {
  for (const key of VIEWS) {
    const node = document.getElementById(`view-${key}`);
    if (node) node.hidden = key !== name;
  }
}

export function fatal(title, text) {
  show('error');
  const t = document.getElementById('error-title');
  const b = document.getElementById('error-text');
  if (t) t.textContent = title;
  if (b) b.textContent = text ?? '';
}

export function applyTheme(theme) {
  currentTheme = theme || 'system';
  const resolved = currentTheme === 'system' ? (media.matches ? 'dark' : 'light') : currentTheme;
  document.documentElement.dataset.theme = currentTheme;
  document.documentElement.dataset.resolvedTheme = resolved;
  const light = document.getElementById('hljs-light');
  const dark = document.getElementById('hljs-dark');
  if (light) light.disabled = resolved !== 'light';
  if (dark) dark.disabled = resolved !== 'dark';
  return resolved;
}

export function applySiteTitle(title) {
  const value = String(title ?? '').trim() || 'Tsutae';
  document.title = value;
  const node = document.querySelector('.sidebar-title');
  if (node) node.textContent = value;
  return value;
}

export function resolvedTheme() {
  return document.documentElement.dataset.resolvedTheme || 'light';
}

export function cycleTheme() {
  return applyTheme(resolvedTheme() === 'dark' ? 'light' : 'dark');
}

media.addEventListener?.('change', () => {
  if (currentTheme === 'system') applyTheme('system');
});

let toastTimer = null;

export function notify(text, kind = 'info') {
  let note = document.querySelector('.toast');
  if (!note) {
    note = document.createElement('div');
    note.className = 'toast';
    note.setAttribute('role', 'status');
    note.setAttribute('aria-live', 'polite');
    document.body.appendChild(note);
  }
  note.textContent = text;
  note.classList.remove('ok', 'error');
  note.classList.add(kind, 'visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => note.classList.remove('visible'), 4500);
}

// ---------------------------------------------------------------------------
// Time zone as a plain UTC offset. Stored as the matching Etc/GMT IANA zone
// (note the inverted sign) so the server and Intl keep working unchanged.
// ---------------------------------------------------------------------------
export function offsetZone(hours) {
  if (hours === 0) return 'UTC';
  return `Etc/GMT${hours > 0 ? '-' : '+'}${Math.abs(hours)}`;
}

export function timezoneOffsetHours(timeZone) {
  const name = String(timeZone ?? 'UTC').trim();
  const etc = /^Etc\/GMT([+-])(\d{1,2})$/.exec(name);
  if (etc) return (etc[1] === '-' ? 1 : -1) * Number(etc[2]);
  if (!name || name === 'UTC' || name === 'GMT') return 0;
  try {
    const now = new Date();
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: name, hourCycle: 'h23', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      }).formatToParts(now).map((p) => [p.type, Number(p.value)])
    );
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second);
    return Math.max(-12, Math.min(14, Math.round((asUtc - Math.floor(now / 1000) * 1000) / 3600000)));
  } catch {
    return 0;
  }
}

export function timezoneLabel(timeZone) {
  const hours = timezoneOffsetHours(timeZone);
  return hours === 0 ? 'UTC' : `UTC${hours > 0 ? '+' : ''}${hours}`;
}

export function fillTimezoneSelect(select, current, allowFollow = false) {
  if (!select) return;
  if (select.options.length === 0) {
    if (allowFollow) {
      const follow = document.createElement('option');
      follow.value = '';
      follow.textContent = '跟随站点';
      select.appendChild(follow);
    }
    for (let hours = -12; hours <= 14; hours += 1) {
      const option = document.createElement('option');
      option.value = offsetZone(hours);
      option.textContent = hours === 0 ? 'UTC' : `UTC${hours > 0 ? '+' : ''}${hours}`;
      select.appendChild(option);
    }
  }
  select.value = allowFollow && !current ? '' : offsetZone(timezoneOffsetHours(current));
}
