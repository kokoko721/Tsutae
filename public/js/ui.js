/**
 * Shared UI helpers: view switching, theme resolution, toast.
 */

const VIEWS = ['boot', 'error', 'login', 'setup', 'app'];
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
