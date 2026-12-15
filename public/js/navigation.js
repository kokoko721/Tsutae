/**
 * Collapsible time archive (year -> month -> day -> time).
 *
 * The tree comes from GET /api/archive (index only). Bodies are fetched lazily
 * when a time entry is clicked, so opening the site never downloads every
 * historical article.
 */

export function createNavigation(root, onSelect) {
  const state = { data: null, selected: null, open: new Set() };

  function key(kind, ...parts) {
    return [kind, ...parts].join('/');
  }

  async function load() {
    const res = await fetch('/api/archive', { credentials: 'same-origin' });
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.error?.message || `归档加载失败 (HTTP ${res.status})`);
    }
    state.data = await res.json();
    render();
    return state.data;
  }

  function ordered(items) {
    // Newest first at every level; the API already sorts, this is defensive.
    return [...items].sort((a, b) => b - a);
  }

  function render() {
    root.replaceChildren();
    const data = state.data;
    if (!data || data.years.length === 0) {
      const empty = el('p', 'muted pad', '还没有文章。上传第一篇后这里会出现时间归档。');
      root.appendChild(empty);
      return;
    }

    data.years.forEach((yearNode, yearIndex) => {
      const year = yearNode.year;
      const yearItem = branch(
        `${year}`,
        key('y', year),
        () => {
          // auto-expand the most recent year on first paint
        },
        yearIndex === 0
      );

      ordered(yearNode.months.map((m) => m.month)).forEach((monthNumber, monthIndex) => {
        const monthNode = yearNode.months.find((m) => m.month === monthNumber);
        if (!monthNode) return;
        const monthItem = branch(monthLabel(monthNumber), key('m', year, monthNumber), null, yearIndex === 0 && monthIndex === 0);

        ordered(monthNode.days.map((d) => d.day)).forEach((dayNumber, dayIndex) => {
          const dayNode = monthNode.days.find((d) => d.day === dayNumber);
          if (!dayNode) return;
          const dayItem = branch(dayLabel(dayNumber), key('d', year, monthNumber, dayNumber), null, yearIndex === 0 && monthIndex === 0 && dayIndex === 0);

          // items are already newest-first from the API
          dayNode.items.forEach((item) => {
            const leaf = el('li', 'tree-leaf');
            const button = el('button', 'tree-time');
            button.type = 'button';
            button.dataset.id = item.id;
            button.textContent = item.time;
            button.title = item.title;
            if (state.selected === item.id) button.classList.add('active');
            button.addEventListener('click', () => {
              state.selected = item.id;
              root.querySelectorAll('.tree-time.active').forEach((n) => n.classList.remove('active'));
              button.classList.add('active');
              onSelect(item);
            });
            leaf.appendChild(button);
            const label = el('span', 'tree-title', item.title);
            leaf.appendChild(label);
            dayItem.list.appendChild(leaf);
          });

          monthItem.list.appendChild(dayItem.node);
        });

        yearItem.list.appendChild(monthItem.node);
      });

      root.appendChild(yearItem.node);
    });
  }

  function branch(labelText, openKey, _onExpand, defaultOpen) {
    const node = el('li', 'tree-branch');
    const head = el('button', 'tree-branch-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(Boolean(defaultOpen) || state.open.has(openKey)));
    head.textContent = labelText;
    const list = el('ul', 'tree-list');
    list.hidden = head.getAttribute('aria-expanded') !== 'true';
    head.addEventListener('click', () => {
      const next = head.getAttribute('aria-expanded') !== 'true';
      head.setAttribute('aria-expanded', String(next));
      list.hidden = !next;
      if (next) state.open.add(openKey);
      else state.open.delete(openKey);
    });
    node.appendChild(head);
    node.appendChild(list);
    return { node, list, head };
  }

  function markSelected(id) {
    state.selected = id;
    root.querySelectorAll('.tree-time').forEach((n) => {
      n.classList.toggle('active', n.dataset.id === id);
    });
  }

  return { load, render, markSelected, getState: () => state };
}

function monthLabel(month) {
  return `${String(month).padStart(2, '0')} 月`;
}

function dayLabel(day) {
  return `${String(day).padStart(2, '0')} 日`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
