// Keeps a permanent copy of panel images in the database, so they survive dead or expired links.
import { createHash } from 'node:crypto';
import { AttachmentBuilder } from 'discord.js';
import { downloadImage } from './imageHost.js';
import { logger } from './logger.js';

const DISCORD_CDN = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\/(attachments|ephemeral-attachments)\//i;
const isLink = (url) => typeof url === 'string' && /^https?:\/\//i.test(url);
// Discord adds expiring parts after "?", so they are left out of the key
const keyOf = (url) => `imgstore:${createHash('sha1').update(DISCORD_CDN.test(url) ? url.split('?')[0] : url).digest('hex')}`;

/** Asks Discord for a fresh link to an expired attachment (works while the original still exists). */
async function refreshDiscordUrl(client, url) {
    const res = await client.rest.post('/attachments/refresh-urls', { body: { attachment_urls: [url.replace('media.discordapp.net', 'cdn.discordapp.com')] } });
    return res?.refreshed_urls?.[0]?.refreshed ?? null;
}

/** Returns { buffer, ext } from the saved copy, saving one first if needed. Null when the image is gone. */
export async function keepImage(client, url) {
    if (!isLink(url)) return null;
    const saved = await client.db.get(keyOf(url)).catch(() => null);
    if (saved?.b64) return { buffer: Buffer.from(saved.b64, 'base64'), ext: saved.ext };
    let image = null;
    try {
        image = await downloadImage(url);
    } catch (error) {
        if (DISCORD_CDN.test(url)) {
            try {
                const fresh = await refreshDiscordUrl(client, url);
                if (fresh) image = await downloadImage(fresh);
            } catch { /* gone for good */ }
        }
        if (!image) logger.warn(`[ImageStore] could not copy ${url.slice(0, 90)}: ${error.message}`);
    }
    if (image) await client.db.set(keyOf(url), { b64: image.buffer.toString('base64'), ext: image.ext }).catch(() => {});
    return image;
}

/**
 * Swaps link images in the embeds for attached copies.
 * Returns { files, missing } – missing links are left as they were.
 */
export async function pinImages(client, embeds, { maxFiles = 10 } = {}) {
    const files = [];
    const names = new Map();
    const missing = [];
    let total = 0;
    for (const embed of embeds) {
        for (const slot of ['thumbnail', 'image']) {
            const url = embed.data?.[slot]?.url;
            if (!isLink(url)) continue;
            if (!names.has(url)) {
                const image = files.length < maxFiles ? await keepImage(client, url) : null;
                if (!image || total + image.buffer.length > 9 * 1024 * 1024) { missing.push(url); continue; }
                total += image.buffer.length;
                const name = `kept-${files.length + 1}.${image.ext}`;
                files.push(new AttachmentBuilder(image.buffer, { name }));
                names.set(url, `attachment://${name}`);
            }
            embed.data[slot] = { url: names.get(url) };
        }
    }
    return { files, missing };
}

/**
 * For editing a message that already shows uploaded images: attaches them again, so Discord keeps them
 * inside the embed instead of showing them loose above it.
 */
export async function keepInside(payload) {
    const embeds = payload.embeds.map((e) => structuredClone(e.toJSON ? e.toJSON() : e));
    const files = [];
    for (const embed of embeds) {
        for (const slot of ['thumbnail', 'image']) {
            const url = embed[slot]?.url;
            if (!url || !DISCORD_CDN.test(url)) continue;
            try {
                const image = await downloadImage(url);
                const name = `ticket-${slot}-${files.length + 1}.${image.ext}`;
                files.push(new AttachmentBuilder(image.buffer, { name }));
                embed[slot] = { url: `attachment://${name}` };
            } catch (error) {
                logger.warn(`[ImageStore] could not re-attach a ticket image: ${error.message}`);
                return payload; // leave the message's images as they are
            }
        }
    }
    return files.length ? { ...payload, embeds, files, attachments: [] } : { ...payload, embeds };
}
