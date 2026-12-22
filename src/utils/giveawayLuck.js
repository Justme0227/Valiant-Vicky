// Luck for giveaways: a member's chance to be picked is multiplied by (1 + luck%/100).
// Luck can be given to a user or a role, forever or until a time runs out. All luck a member has adds up.
import { selectWinners, createGiveawayEmbed } from '../services/giveawayService.js';
import { getGuildGiveaways } from './giveaways.js';
import { logger } from './logger.js';

const key = (guildId) => `giveaway_luck:${guildId}`;
export const MAX_LUCK = 1000;

export async function getLuck(client, guildId) {
    const raw = await client.db.get(key(guildId));
    return {
        users: raw?.users && typeof raw.users === 'object' ? raw.users : {},
        roles: raw?.roles && typeof raw.roles === 'object' ? raw.roles : {},
    };
}

// Remembers each server's luck so the giveaway panel can show it without a database read
const cache = new Map();

/** Lines for the giveaway panel, like "<@&role> - 25% more luck 🍀". Empty when nobody has luck. */
export function luckPanelText(guildId) {
    const luck = cache.get(guildId);
    if (!luck) return '';
    const now = Date.now();
    const rows = [
        ...Object.entries(luck.roles).map(([id, e]) => ({ mention: `<@&${id}>`, e })),
        ...Object.entries(luck.users).map(([id, e]) => ({ mention: `<@${id}>`, e })),
    ].filter((r) => !r.e.expiresAt || r.e.expiresAt > now).sort((a, b) => b.e.percent - a.e.percent).slice(0, 12);
    if (!rows.length) return '';
    return `-# Luck\n${rows.map((r) => `* ${r.mention} - ${r.e.percent}% more luck 🍀${r.e.expiresAt ? ` (ends <t:${Math.floor(r.e.expiresAt / 1000)}:R>)` : ''}`).join('\n')}`;
}

const alive = (e, now) => e && (!e.expiresAt || e.expiresAt > now);

/** Drops expired entries and saves if anything was dropped. */
export async function getActiveLuck(client, guildId) {
    const luck = await getLuck(client, guildId);
    const now = Date.now();
    let changed = false;
    for (const bucket of [luck.users, luck.roles]) {
        for (const [id, e] of Object.entries(bucket)) {
            if (!alive(e, now)) { delete bucket[id]; changed = true; }
        }
    }
    if (changed) await client.db.set(key(guildId), luck);
    cache.set(guildId, luck);
    return luck;
}

export async function setLuck(client, guildId, { type, id, percent, expiresAt = null }) {
    const luck = await getActiveLuck(client, guildId);
    luck[type === 'role' ? 'roles' : 'users'][id] = { percent, expiresAt, addedAt: Date.now() };
    await client.db.set(key(guildId), luck);
}

export async function removeLuck(client, guildId, { type, id }) {
    const luck = await getActiveLuck(client, guildId);
    const bucket = luck[type === 'role' ? 'roles' : 'users'];
    const had = Boolean(bucket[id]);
    delete bucket[id];
    await client.db.set(key(guildId), luck);
    return had;
}

/** "30m", "2h", "3d", "1w" (or combined like "1d12h") -> milliseconds, or null if it can't be read. */
export function parseDuration(text) {
    const s = String(text ?? '').trim().toLowerCase().replace(/\s+/g, '');
    if (!s) return null;
    const units = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
    let total = 0; let used = 0;
    for (const m of s.matchAll(/(\d+(?:\.\d+)?)([smhdw])/g)) { total += Number(m[1]) * units[m[2]]; used += m[0].length; }
    return used === s.length && total > 0 ? Math.round(total) : null;
}

/** Map of userId -> weight for these participants (1 = no luck). */
export async function luckWeights(client, guild, participants) {
    const weights = new Map(participants.map((id) => [id, 1]));
    try {
        const luck = await getActiveLuck(client, guild.id);
        for (const [id, e] of Object.entries(luck.users)) {
            if (weights.has(id)) weights.set(id, weights.get(id) + e.percent / 100);
        }
        const roleIds = Object.keys(luck.roles);
        if (roleIds.length) {
            for (let i = 0; i < participants.length; i += 100) {
                const members = await guild.members.fetch({ user: participants.slice(i, i + 100) }).catch(() => null);
                for (const m of members?.values?.() ?? []) {
                    let extra = 0;
                    for (const r of roleIds) if (m.roles.cache.has(r)) extra += luck.roles[r].percent / 100;
                    if (extra) weights.set(m.id, weights.get(m.id) + extra);
                }
            }
        }
    } catch { /* no luck applied if anything fails, the draw still works */ }
    return weights;
}

/** Picks winners with luck applied. */
export async function drawWinners(client, guild, participants, winnerCount) {
    const unique = [...new Set(participants ?? [])];
    if (!guild || !unique.length) return selectWinners(participants, winnerCount);
    const weights = await luckWeights(client, guild, unique);
    if (![...weights.values()].some((w) => w !== 1)) return selectWinners(participants, winnerCount);
    const pool = unique.map((id) => ({ id, w: weights.get(id) ?? 1 }));
    const picked = [];
    const count = Math.min(Math.max(1, winnerCount), pool.length);
    while (picked.length < count) {
        const total = pool.reduce((a, p) => a + p.w, 0);
        let x = Math.random() * total;
        let idx = pool.findIndex((p) => (x -= p.w) < 0);
        if (idx < 0) idx = pool.length - 1;
        picked.push(pool[idx].id);
        pool.splice(idx, 1);
    }
    return picked;
}

/** Re-draws the running giveaways of a server so their panel shows the current luck. */
export async function refreshGiveawayPanels(client, guild) {
    try {
        await getActiveLuck(client, guild.id);
        const list = (await getGuildGiveaways(client, guild.id)).filter((g) => !g.ended && !g.isEnded && !g.animating);
        for (const g of list) {
            const channel = await guild.channels.fetch(g.channelId).catch(() => null);
            const message = await channel?.messages?.fetch(g.messageId).catch(() => null);
            if (message) await message.edit({ embeds: [createGiveawayEmbed(g, 'active')] }).catch(() => {});
        }
    } catch (error) {
        logger.debug(`Could not refresh giveaway panels: ${error.message}`);
    }
}
