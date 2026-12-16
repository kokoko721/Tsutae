/**
 * Markdown rendering pipeline.
 *
 * marked -> HTML string -> DOMPurify.sanitize -> DOM. Raw HTML is never
 * injected. External links are forced to a new tab with noopener/noreferrer so a
 * source link can be clicked straight through to the original page.
 */

const SANITIZE_CONFIG = {
  USE_PROFILES: { html: true },
  ADD_ATTR: ['target', 'rel'],
  FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'button', 'object', 'iframe', 'link', 'meta', 'base'],
  // id/name/class/style would let article HTML impersonate site UI
  // (DOM clobbering / fake controls); articles never need them.
  FORBID_ATTR: ['srcset', 'formaction', 'background', 'dynsrc', 'lowsrc', 'id', 'name', 'class', 'style'],
  SANITIZE_NAMED_PROPS: true,
  ALLOW_DATA_ATTR: false,
};

let configured = false;

function ensureConfigured() {
  if (configured || typeof window.marked === 'undefined') return;
  window.marked.setOptions({ gfm: true, breaks: false });
  configured = true;
}

export function renderMarkdown(container, markdown) {
  ensureConfigured();

  if (typeof window.marked === 'undefined' || typeof window.DOMPurify === 'undefined') {
    // Fail closed: show the source as plain text rather than injecting HTML.
    const pre = document.createElement('pre');
    pre.className = 'plain-fallback';
    pre.textContent = markdown ?? '';
    container.replaceChildren(pre);
    return;
  }

  const rawHtml = window.marked.parse(String(markdown ?? ''));
  const clean = window.DOMPurify.sanitize(rawHtml, SANITIZE_CONFIG);
  container.innerHTML = clean;

  enhance(container);
}

function enhance(container) {
  for (const link of container.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href') ?? '';
    if (/^javascript:/i.test(href) || /^data:/i.test(href)) {
      link.setAttribute('href', '#');
      continue;
    }
    if (/^https?:\/\//i.test(href)) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer nofollow';
      link.classList.add('external');
    }
  }

  for (const block of container.querySelectorAll('pre > code')) {
    block.classList.add('code-block');
    if (typeof window.hljs?.highlightElement === 'function') {
      try {
        window.hljs.highlightElement(block);
      } catch {
        /* highlighting is cosmetic */
      }
    }
    const pre = block.parentElement;
    const lang = [...block.classList].find((c) => c.startsWith('language-'))?.slice(9);
    if (pre && lang) pre.dataset.language = lang;
  }

  for (const img of container.querySelectorAll('img')) {
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => img.classList.add('broken'), { once: true });
  }

  // Long article niceties
  const firstHeading = container.querySelector('h1, h2');
  if (firstHeading) firstHeading.classList.add('article-first-heading');

  const headings = [...container.querySelectorAll('h1, h2, h3')];
  if (headings.length >= 4) {
    container.parentElement?.classList.add('has-toc');
    headings.forEach((h, i) => (h.id = `sec-${i + 1}`));
  }
}
