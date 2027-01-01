/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stores uploaded images once and hands out short URLs for them.
 *
 * The admin panel uploads photos as Base64 data URLs. Keeping those inside the
 * product rows made `/api/products` carry every photo of every product (well
 * over 100 MB), so the storefront waited for the whole catalogue's images
 * before it could show a single card. Images now live in the `media` table
 * (or `data/media/` without MySQL), keyed by a hash of their bytes, and
 * products only reference `/api/media/<hash>.<ext>`.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Request, Response, NextFunction } from 'express';
import { isMysqlConfigured, query } from './mysqlClient.js';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEDIA_DIR = path.join(BACKEND_DIR, 'data', 'media');

export const MEDIA_PATH_PREFIX = '/api/media/';
const MEDIA_FILE_PATTERN = /^([a-f0-9]{40})\.([a-z0-9]{2,5})$/;
// Absolute media URLs sent back by the admin panel are stored in relative form,
// so the database never depends on which host served them.
const ABSOLUTE_MEDIA_URL = /^https?:\/\/[^/]+(\/api\/media\/[a-f0-9]{40}\.[a-z0-9]{2,5})$/;
const DATA_URL_PATTERN = /^data:(image\/[a-z0-9.+-]+);base64,/i;

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg'
};
const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml'
};

export function isDataUrlImage(value: unknown): boolean {
  return typeof value === 'string' && DATA_URL_PATTERN.test(value);
}

/** Saves one data URL and returns its relative `/api/media/...` URL. */
export async function storeDataUrl(dataUrl: string): Promise<string> {
  const match = dataUrl.match(DATA_URL_PATTERN);
  if (!match) throw new Error('Not an image data URL.');
  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const ext = EXTENSIONS[mimeType];
  if (!ext) throw new Error(`Unsupported image type: ${mimeType}`);

  const bytes = Buffer.from(dataUrl.slice(match[0].length), 'base64');
  if (bytes.length === 0) throw new Error('Image data is empty.');
  const id = crypto.createHash('sha1').update(bytes).digest('hex');

  if (isMysqlConfigured()) {
    // Same bytes give the same id, so re-uploading a photo is free.
    await query('INSERT IGNORE INTO media (id, mimeType, data, createdAt) VALUES (?, ?, ?, ?)', [id, mimeType, bytes, new Date().toISOString()]);
  } else {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    const file = path.join(MEDIA_DIR, `${id}.${ext}`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
  }
  return `${MEDIA_PATH_PREFIX}${id}.${ext}`;
}

/**
 * Walks any JSON value and replaces image data URLs with media URLs, and
 * absolute media URLs with relative ones. Returns whether anything changed.
 */
export async function externalizeImages<T>(value: T): Promise<{ value: T; changed: boolean }> {
  let changed = false;
  const walk = async (node: any): Promise<any> => {
    if (typeof node === 'string') {
      if (isDataUrlImage(node)) {
        changed = true;
        return storeDataUrl(node);
      }
      const absolute = node.match(ABSOLUTE_MEDIA_URL);
      if (absolute) {
        changed = true;
        return absolute[1];
      }
      return node;
    }
    if (Array.isArray(node)) {
      const out = [];
      for (const item of node) out.push(await walk(item));
      return out;
    }
    if (node && typeof node === 'object') {
      const out: Record<string, any> = {};
      for (const [key, item] of Object.entries(node)) out[key] = await walk(item);
      return out;
    }
    return node;
  };
  const result = await walk(value);
  return { value: changed ? result : value, changed };
}

/** Express middleware: moves uploaded images out of a write request's body before it is saved. */
export async function externalizeRequestImages(req: Request, res: Response, next: NextFunction) {
  try {
    if (req.body && typeof req.body === 'object') {
      const { value, changed } = await externalizeImages(req.body);
      if (changed) req.body = value;
    }
    next();
  } catch (err: any) {
    console.error('Failed to store uploaded image:', err);
    res.status(400).json({ error: err?.message || 'Could not store the uploaded image.' });
  }
}

// Small in-process cache so popular images are not re-read from MySQL each time.
const CACHE_LIMIT_BYTES = 64 * 1024 * 1024;
const cache = new Map<string, { mimeType: string; data: Buffer }>();
let cachedBytes = 0;

function remember(id: string, entry: { mimeType: string; data: Buffer }) {
  if (entry.data.length > CACHE_LIMIT_BYTES / 4) return;
  cache.set(id, entry);
  cachedBytes += entry.data.length;
  for (const [key, old] of cache) {
    if (cachedBytes <= CACHE_LIMIT_BYTES) break;
    cache.delete(key);
    cachedBytes -= old.data.length;
  }
}

async function loadMedia(id: string, ext: string): Promise<{ mimeType: string; data: Buffer } | null> {
  const hit = cache.get(id);
  if (hit) {
    cache.delete(id);
    cache.set(id, hit);
    return hit;
  }
  let entry: { mimeType: string; data: Buffer } | null = null;
  if (isMysqlConfigured()) {
    const rows = await query('SELECT mimeType, data FROM media WHERE id = ? LIMIT 1', [id]);
    if (rows?.length) entry = { mimeType: rows[0].mimeType, data: Buffer.from(rows[0].data) };
  } else {
    const file = path.join(MEDIA_DIR, `${id}.${ext}`);
    if (fs.existsSync(file)) entry = { mimeType: MIME_BY_EXTENSION[ext] || 'application/octet-stream', data: fs.readFileSync(file) };
  }
  if (entry) remember(id, entry);
  return entry;
}

/** GET /api/media/:file */
export async function serveMedia(req: Request, res: Response) {
  const match = String(req.params.file || '').match(MEDIA_FILE_PATTERN);
  if (!match) return res.status(404).end();
  try {
    const entry = await loadMedia(match[1], match[2]);
    if (!entry) return res.status(404).end();
    res.setHeader('Content-Type', entry.mimeType);
    // The URL is a hash of the bytes, so it can be cached forever.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('ETag', `"${match[1]}"`);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (entry.mimeType === 'image/svg+xml') res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    if (req.headers['if-none-match'] === `"${match[1]}"`) return res.status(304).end();
    res.send(entry.data);
  } catch (err) {
    console.error('Failed to serve media:', err);
    res.status(500).end();
  }
}

function publicBaseUrl(req: Request): string {
  const configured = (process.env.PUBLIC_API_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || (process.env.NODE_ENV === 'production' ? 'https' : req.protocol);
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

/**
 * Express middleware: in JSON responses, turns relative media URLs into
 * absolute ones. The storefront is served from a different host than the API,
 * so `<img src="/api/media/...">` would otherwise point at the storefront.
 */
export function absolutizeMediaUrls(req: Request, res: Response, next: NextFunction) {
  const originalJson = res.json.bind(res);
  res.json = (body: any) => {
    const base = publicBaseUrl(req);
    if (!base) return originalJson(body);
    const walk = (node: any): any => {
      if (typeof node === 'string') return node.startsWith(MEDIA_PATH_PREFIX) ? base + node : node;
      if (Array.isArray(node)) return node.map(walk);
      if (node && typeof node === 'object' && node.constructor === Object) {
        const out: Record<string, any> = {};
        for (const [key, item] of Object.entries(node)) out[key] = walk(item);
        return out;
      }
      return node;
    };
    return originalJson(walk(body));
  };
  next();
}
