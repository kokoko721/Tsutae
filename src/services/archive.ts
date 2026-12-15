/**
 * Archive tree builder (pure function — easy to unit test).
 *
 * Articles are persisted with UTC timestamps; grouping happens in the reader's
 * configured IANA time zone, newest first at every level.
 */

import type { ArticleMeta, ArchiveItem, ArchiveYear } from '../types';
import { formatClock, zonedParts } from '../utils/time';
import { TITLE_MAX_LENGTH } from '../utils/validation';

export function buildArchiveTree(rows: ArticleMeta[], timezone: string): ArchiveYear[] {
  const years: ArchiveYear[] = [];
  let year: ArchiveYear | null = null;
  let month: ArchiveMonthShaped | null = null;
  let day: ArchiveDayShaped | null = null;

  for (const row of rows) {
    const p = zonedParts(row.created_at, timezone);
    if (!year || year.year !== p.year) {
      year = { year: p.year, months: [] };
      years.push(year);
      month = null;
      day = null;
    }
    if (!month || month.month !== p.month) {
      month = { month: p.month, days: [] };
      year.months.push(month);
      day = null;
    }
    if (!day || day.day !== p.day) {
      day = { day: p.day, items: [] };
      month.days.push(day);
    }
    const item: ArchiveItem = {
      id: row.id,
      time: formatClock(row.created_at, timezone),
      title: row.title.slice(0, TITLE_MAX_LENGTH),
      created_at: row.created_at,
    };
    day.items.push(item);
  }
  return years;
}

type ArchiveMonthShaped = ArchiveYear['months'][number];
type ArchiveDayShaped = ArchiveMonthShaped['days'][number];
