import { AttachmentBuilder } from 'discord.js';
import { logger } from './logger.js';

/*
 * Makes images permanent.
 *
 * An embed that only LINKS to an image breaks as soon as the original is deleted (or its Discord link
 * expires). So when the bot posts something, it downloads each image and attaches its own copy to the
 * message. The message then shows the image even if the original is deleted later.
 */

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 10;
const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

export const isAttachmentUrl = (url) => typeof url === 'string' && url.startsWith('attachment://');

/** Refuses links that point at the bot's own machine or a private network. */
function isSafeUrl(url) {
    let u;
    try { u = new URL(url); } catch { return false; }
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host === '::1' || host === '[::1]') return false;
    if (/^(127|10|0)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
    return true;
}

/** Downloads one image. `cache` (a Map url → { buffer, ext }) lets callers reuse downloads. */
export async function downloadImage(url, cache = null) {
    if (cache?.has(url)) return cache.get(url);
    if (!isSafeUrl(url)) throw new Error('not a public link');
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'follow' });
    if (!res.ok) throw new Error(`the link answered ${res.status}`);
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/')) throw new Error('the link is not an image');
    const length = Number(res.headers.get('content-length') ?? 0);
    if (length > MAX_FILE_BYTES) throw new Error('the image is bigger than 8 MB');
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_FILE_BYTES) throw new Error('the image is bigger than 8 MB');
    const ext = EXTENSIONS[type] ?? (url.split('?')[0].split('.').pop() || 'png').replace(/[^a-z0-9]/gi, '').slice(0, 4).toLowerCase() ?? 'png';
    const out = { buffer, ext: ext || 'png' };
    cache?.set(url, out);
    return out;
}

/**
 * Downloads every link and returns the files to attach plus a map url → attachment://name.
 * Links that can't be downloaded are returned in `failed` (and keep working as plain links for now).
 */
export async function rehostImages(urls, { cache = null, base = 'image' } = {}) {
    const unique = [...new Set(urls.filter((u) => u && !isAttachmentUrl(u)))];
    const files = [];
    const map = new Map();
    const failed = [];
    let total = 0;
    for (const url of unique) {
        if (files.length >= MAX_FILES) { failed.push({ url, reason: 'a message can only hold 10 files' }); continue; }
        try {
            const { buffer, ext } = await downloadImage(url, cache);
            if (total + buffer.length > MAX_TOTAL_BYTES) { failed.push({ url, reason: 'too many big images in one message' }); continue; }
            total += buffer.length;
            const name = `${base}-${files.length + 1}.${ext}`;
            files.push(new AttachmentBuilder(buffer, { name }));
            map.set(url, `attachment://${name}`);
        } catch (error) {
            logger.warn(`[ImageHost] could not copy ${url.slice(0, 80)}: ${error.message}`);
            failed.push({ url, reason: error.message });
        }
    }
    return { files, map, failed };
}
