/**
 * UI localization. Simplified Chinese is the source language; every other
 * language maps those exact strings (and ${...} templates) to its own.
 * Text nodes and hint attributes are translated in place, remembering the
 * original so switching back is lossless. Reader content (article bodies,
 * comments, nicknames, titles) is never touched.
 */

import { LOCALES } from './locales.js?v=20261217p';

export const LANGUAGES = [
  { code: 'zh-Hans', name: '简体中文' },
  { code: 'zh-Hant', name: '繁體中文' },
  { code: 'ja', name: '日本語' },
  { code: 'ko', name: '한국어' },
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
];

const SKIP_SELECTOR =
  '.markdown-body, .comment-body, .comment-author, .account-nickname, ' +
  '.account-username, .sidebar-title, .detail-title, .comment-history-content, ' +
  '.comment-history-meta, script, style, code, pre, textarea, [data-i18n-skip]';

let current = 'zh-Hans';
let patterns = [];
const originals = new WeakMap(); // node -> original text
const lastApplied = new WeakMap(); // node -> text we last wrote
const attrOriginals = new WeakMap(); // element -> {attr: original}
let observer = null;
let applying = false;

export function currentLanguage() {
  return current;
}

/** Map a browser language tag to one of ours, or null. */
export function browserLanguage() {
  for (const tag of navigator.languages ?? [navigator.language]) {
    const lower = String(tag).toLowerCase();
    if (lower.startsWith('zh')) {
      return /hant|tw|hk|mo/.test(lower) ? 'zh-Hant' : 'zh-Hans';
    }
    const base = lower.split('-')[0];
    if (['ja', 'ko', 'en', 'es'].includes(base)) return base;
  }
  return null;
}

function buildPatterns(dict) {
  patterns = [];
  for (const [source, translated] of Object.entries(dict)) {
    if (!source.includes('${')) continue;
    const parts = source.split(/\$\{[^}]*\}/);
    if (parts.every((part) => !part.trim())) continue;
    const regex = new RegExp(
      '^' + parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.+?)') + '$'
    );
    const translatedParts = translated.split(/\$\{[^}]*\}/);
    patterns.push({ regex, translatedParts });
  }
  // Longest literal first so specific templates win over loose ones.
  patterns.sort((a, b) => b.regex.source.length - a.regex.source.length);
}

export function translateString(text) {
  if (current === 'zh-Hans' || !text) return text;
  const dict = LOCALES[current];
  if (!dict) return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  let result = dict[trimmed];
  if (result === undefined) {
    for (const { regex, translatedParts } of patterns) {
      const match = trimmed.match(regex);
      if (!match) continue;
      result = translatedParts[0];
      for (let i = 1; i < match.length; i += 1) {
        result += match[i] + (translatedParts[i] ?? '');
      }
      break;
    }
  }
  if (result === undefined) return text;
  const lead = text.slice(0, text.length - text.trimStart().length);
  const trail = text.slice(text.trimEnd().length);
  return lead + result + trail;
}

function translateNode(node) {
  const parent = node.parentElement;
  if (!parent || parent.closest(SKIP_SELECTOR)) return;
  if (!originals.has(node)) originals.set(node, node.nodeValue);
  let original = originals.get(node);
  // The app wrote fresh (source-language) text into this node: adopt it.
  // Text we wrote ourselves (a previous translation) is not fresh input.
  if (node.nodeValue !== original && node.nodeValue !== lastApplied.get(node)) {
    original = node.nodeValue;
    originals.set(node, original);
  }
  const next = current === 'zh-Hans' ? original : translateString(original);
  lastApplied.set(node, next);
  if (node.nodeValue !== next) node.nodeValue = next;
}

function translateElement(element) {
  if (element.closest(SKIP_SELECTOR)) return;
  for (const attr of ['placeholder', 'title', 'aria-label']) {
    const value = element.getAttribute?.(attr);
    if (!value) continue;
    let saved = attrOriginals.get(element);
    if (!saved) {
      saved = {};
      attrOriginals.set(element, saved);
    }
    if (!(attr in saved)) saved[attr] = value;
    const next = current === 'zh-Hans' ? saved[attr] : translateString(saved[attr]);
    if (value !== next) element.setAttribute(attr, next);
  }
}

function translateTree(root) {
  if (!root) return;
  if (root.nodeType === Node.TEXT_NODE) {
    translateNode(root);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  translateElement(root);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let node = walker.nextNode();
  while (node) {
    if (node.nodeType === Node.TEXT_NODE) translateNode(node);
    else translateElement(node);
    node = walker.nextNode();
  }
}

export function applyLanguage(language) {
  current = LANGUAGES.some((item) => item.code === language) ? language : 'zh-Hans';
  document.documentElement.lang = current;
  buildPatterns(LOCALES[current] ?? {});
  applying = true;
  translateTree(document.body);
  applying = false;
  if (!observer) {
    observer = new MutationObserver((mutations) => {
      if (applying || current === 'zh-Hans') return;
      applying = true;
      for (const mutation of mutations) {
        if (mutation.type === 'characterData') translateNode(mutation.target);
        for (const added of mutation.addedNodes) translateTree(added);
      }
      applying = false;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }
}

/** Banner copy, shown in the visitor's own browser language. */
export const BANNER_TEXT = {
  'zh-Hans': { message: '选择另一种语言，以使用更适合你的语言浏览本站', continue: '继续' },
  'zh-Hant': { message: '選擇另一種語言，以使用更適合你的語言瀏覽本站', continue: '繼續' },
  ja: { message: '別の言語を選択して、あなたに合った言語でこのサイトをご覧ください', continue: '続ける' },
  ko: { message: '다른 언어를 선택하여 더 편한 언어로 이 사이트를 둘러보세요', continue: '계속' },
  en: { message: 'Choose another language to browse this site in the language that suits you best', continue: 'Continue' },
  es: { message: 'Elige otro idioma para navegar por este sitio en el idioma que prefieras', continue: 'Continuar' },
};
