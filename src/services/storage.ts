/**
 * R2 storage of raw Markdown. The bucket stays private: every byte reaches the
 * browser through an authenticated Worker route, never through a public URL.
 */

import type { Env } from '../types';
import { errors } from '../utils/response';
import { pad2, utcParts } from '../utils/time';
import { randomId } from '../utils/crypto';

export interface StoredObject {
  objectKey: string;
  /** Random suffix used in the file name, also handy for debugging. */
  slug: string;
}

/** articles/2026/12/14/221530-a8f31.md  (UTC, time + random id) */
export function buildObjectKey(createdUnixSeconds: number, slug: string): string {
  const p = utcParts(createdUnixSeconds);
  return `articles/${p.year}/${pad2(p.month)}/${pad2(p.day)}/${pad2(p.hour)}${pad2(p.minute)}${pad2(p.second)}-${slug}.md`;
}

export async function putMarkdown(env: Env, objectKey: string, markdown: string): Promise<void> {
  if (!env.ARTICLES_BUCKET) throw errors.internal('R2 binding ARTICLES_BUCKET is missing');
  try {
    await env.ARTICLES_BUCKET.put(objectKey, new TextEncoder().encode(markdown), {
      httpMetadata: { contentType: 'text/markdown; charset=utf-8', cacheControl: 'private, no-store' },
    });
  } catch {
    throw errors.internal('Could not write the article to storage');
  }
}

export async function getMarkdown(env: Env, objectKey: string): Promise<string | null> {
  if (!env.ARTICLES_BUCKET) throw errors.internal('R2 binding ARTICLES_BUCKET is missing');
  const obj = await env.ARTICLES_BUCKET.get(objectKey);
  if (!obj) return null;
  return await obj.text();
}

export async function deleteMarkdown(env: Env, objectKey: string): Promise<void> {
  try {
    await env.ARTICLES_BUCKET.delete(objectKey);
  } catch {
    /* best effort cleanup */
  }
}

export function newObjectSlug(): string {
  return randomId(5);
}
