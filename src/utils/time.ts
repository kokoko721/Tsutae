/**
 * Time handling.
 *
 * Storage rule: everything is persisted as a UTC Unix timestamp (seconds).
 * Display rule: converted to the user's IANA time zone at render time.
 */

import type { Env } from '../types';

export const DEFAULT_TIMEZONE = 'UTC';
export const DEFAULT_THEME = 'system';
export const THEMES = ['light', 'dark', 'system'] as const;

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

// ---------------------------------------------------------------------------
// IANA time zone validation
// ---------------------------------------------------------------------------

/**
 * ECMA-402 accepts fixed-offset identifiers such as "+08:00", "UTC+8" and "Z".
 * The project requires real IANA zone names, so those shapes are refused before
 * Intl is consulted.
 */
const OFFSET_STYLE =
  /^(?:[+-]\d{2}(?::?[0-5]\d)?|(?:utc|gmt)[+-]\d{1,2}(?::?[+-]\d{2}(?::?[0-5]\d)?)?|z)$/i;

/** Zone names Intl may resolve to without a "/" separator. */
const BARE_ZONES = new Set(['UTC', 'GMT']);

let ianaZoneCache: Set<string> | null = null;

/** Canonical zone list, when the runtime exposes it (Workers and Node 18+ do). */
function ianaZones(): Set<string> | null {
  if (ianaZoneCache) return ianaZoneCache;
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] })
    .supportedValuesOf;
  if (typeof supported !== 'function') return null;
  try {
    ianaZoneCache = new Set(supported('timeZone').map((z) => z.toLowerCase()));
    return ianaZoneCache;
  } catch {
    return null;
  }
}

/**
 * True when `tz` is a genuine IANA zone name Intl can use.
 *
 * Accepts aliases (Asia/Kolkata -> Asia/Calcutta) and Etc/* zones, rejects
 * numeric offsets and anything Intl cannot resolve.
 */
export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string') return false;
  const name = tz.trim();
  if (name.length === 0 || name.length > 64) return false;
  if (OFFSET_STYLE.test(name)) return false;
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(name)) return false;

  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat('en-US', {
      timeZone: name,
      hourCycle: 'h23',
    }).resolvedOptions().timeZone;
  } catch {
    return false;
  }
  if (!resolved || OFFSET_STYLE.test(resolved)) return false;

  const upper = resolved.toUpperCase();
  if (resolved.includes('/') || BARE_ZONES.has(upper) || BARE_ZONES.has(name.toUpperCase())) {
    return true;
  }
  const list = ianaZones();
  return list ? list.has(resolved.toLowerCase()) : false;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  formatterCache.set(timeZone, fmt);
  return fmt;
}

/** Break a UTC timestamp into calendar fields as seen in `timeZone`. */
export function zonedParts(unixSeconds: number, timeZone: string): ZonedParts {
  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_TIMEZONE;
  const parts = getFormatter(safeTz).formatToParts(new Date(unixSeconds * 1000));
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '0';
  return {
    year: Number(pick('year')),
    month: Number(pick('month')),
    day: Number(pick('day')),
    // Intl can report "24" for midnight in some configurations despite h23.
    hour: Number(pick('hour')) % 24,
    minute: Number(pick('minute')),
    second: Number(pick('second')),
  };
}

/** `HH:mm` in the user's zone — used by the archive tree. */
export function formatClock(unixSeconds: number, timeZone: string): string {
  const p = zonedParts(unixSeconds, timeZone);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** `YYYY-MM-DD HH:mm` in the user's zone. */
export function formatDateTime(unixSeconds: number, timeZone: string): string {
  const p = zonedParts(unixSeconds, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Calendar fields in UTC — used to build R2 object keys (spec 8: UTC). */
export function utcParts(unixSeconds: number): ZonedParts {
  const d = new Date(unixSeconds * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

export function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value);
}

export type Theme = 'light' | 'dark' | 'system';

/** Configured time zone (falls back to UTC when unset or invalid). */
export async function getTimezone(env: Env): Promise<string> {
  const row = await env.DB.prepare('SELECT value FROM system_config WHERE key = ?')
    .bind('timezone')
    .first<{ value: string }>();
  return row && isValidTimezone(row.value) ? row.value : DEFAULT_TIMEZONE;
}
