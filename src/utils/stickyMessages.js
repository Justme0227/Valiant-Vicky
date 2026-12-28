/**
 * stickyMessages.js  (src/utils/stickyMessages.js)
 *
 * "Sticky" messages that step aside while people chat:
 *   - the bot keeps a message in a channel
 *   - the moment a real user sends a message there, the bot deletes its message
 *   - once nobody has talked for `delaySec` seconds, the bot posts it again (at the bottom)
 *
 * Settings live in the guild config under `stickyMessages`, keyed by channel id:
 *   { [channelId]: { style: 'text' | 'embed', title, text, delaySec, messageId } }
 * They are cached in memory, so chatting in a channel never touches the database.
 */
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { getGuildConfig, setGuildConfig } from '../services/config/guildConfig.js';
import { logger } from './logger.js';
import { raidButtons } from './raidAlert.js';

export const DEFAULT_DELAY_SEC = 120;
export const MIN_DELAY_SEC = 10;
export const MAX_DELAY_SEC = 3600;
export const MAX_STICKIES_PER_GUILD = 25;
export const LIMITS = { text: 2000, embed: 4000, title: 256 };

const EMBED_COLOR = 0x5865f2;

/** channelId -> { guildId, channelId, style, title, text, delaySec, messageId } */
const registry = new Map();
/** channelId -> pending "bring it back" timer */
const timers = new Map();
/** channels currently being (re)posted, to avoid duplicates */
const posting = new Set();
const loadedGuilds = new Set();

const clampDelay = (n) => {
    const v = Number(n);
    return Number.isFinite(v) ? Math.min(MAX_DELAY_SEC, Math.max(MIN_DELAY_SEC, v)) : DEFAULT_DELAY_SEC;
};
const readable = (perm) => String(perm).replace(/([a-z])([A-Z])/g, '$1 $2');

export function describeError(err) {
    switch (err?.code) {
        case 50013: return 'Discord says I am missing permissions in that channel.';
        case 50001: return 'I do not have access to that channel.';
        case 10003: return 'That channel no longer exists.';
        case 50035: return `Discord rejected the message: ${String(err.message ?? '').slice(0, 400)}`;
        default: return String(err?.message || err || 'Unknown error').slice(0, 400);
    }
}

async function getChannel(client, channelId) {
    return client.channels.cache.get(channelId) ?? (await client.channels.fetch(channelId).catch(() => null));
}

/* ------------------------------------------------------------------ */
/*  Payloads                                                           */
/* ------------------------------------------------------------------ */

function embedFor(s) {
    const embed = new EmbedBuilder().setColor(EMBED_COLOR).setDescription(s.text.slice(0, 4096));
    if (s.title) embed.setTitle(s.title.slice(0, 256));
    return embed;
}

/** Payload for sending a new message. Mentions never ping. */
export function buildPayload(s) {
    const components = s.raid ? [raidButtons()] : [];
    return s.style === 'embed'
        ? { embeds: [embedFor(s)], components, allowedMentions: { parse: [] } }
        : { content: s.text.slice(0, LIMITS.text), components, allowedMentions: { parse: [] } };
}

/** Payload for editing an existing message (clears whatever the other style used). */
function buildEditPayload(s) {
    const components = s.raid ? [raidButtons()] : [];
    return s.style === 'embed'
        ? { content: '', embeds: [embedFor(s)], components, allowedMentions: { parse: [] } }
        : { content: s.text.slice(0, LIMITS.text), embeds: [], components, allowedMentions: { parse: [] } };
}

/* ------------------------------------------------------------------ */
/*  Storage                                                            */
/* ------------------------------------------------------------------ */

async function persist(client, s, { remove = false } = {}) {
    const config = (await getGuildConfig(client, s.guildId)) || {};
    const all = { ...(config.stickyMessages ?? {}) };
    if (remove) delete all[s.channelId];
    else {
        all[s.channelId] = {
            style: s.style,
            title: s.title ?? null,
            text: s.text,
            delaySec: s.delaySec,
            messageId: s.messageId ?? null,
            raid: s.raid ?? null,
        };
    }
    config.stickyMessages = all;
    await setGuildConfig(client, s.guildId, config);
}

export async function ensureGuildLoaded(client, guildId) {
    if (loadedGuilds.has(guildId)) return;
    loadedGuilds.add(guildId);
    try {
        const config = (await getGuildConfig(client, guildId)) || {};
        for (const [channelId, v] of Object.entries(config.stickyMessages ?? {})) {
            if (!v?.text || registry.has(channelId)) continue; // never replace a live entry
            registry.set(channelId, {
                guildId,
                channelId,
                style: v.style === 'embed' ? 'embed' : 'text',
                title: v.title ?? null,
                text: String(v.text),
                delaySec: clampDelay(v.delaySec),
                messageId: v.messageId ?? null,
                raid: v.raid ?? null,
            });
        }
    } catch (error) {
        loadedGuilds.delete(guildId); // try again on the next message
        logger.warn(`[Sticky] Could not load sticky messages for guild ${guildId}: ${error.message}`);
    }
}

export const getSticky = (channelId) => registry.get(channelId) ?? null;
export const listGuildStickies = (guildId) => [...registry.values()].filter((s) => s.guildId === guildId);

/* ------------------------------------------------------------------ */
/*  Core behaviour                                                     */
/* ------------------------------------------------------------------ */

function cancelTimer(channelId) {
    const t = timers.get(channelId);
    if (t) clearTimeout(t);
    timers.delete(channelId);
}

function schedule(client, s, ms) {
    cancelTimer(s.channelId);
    const t = setTimeout(() => {
        timers.delete(s.channelId);
        postSticky(client, s).then((r) => {
            if (!r.ok) logger.warn(`[Sticky] Could not repost in ${s.channelId}: ${r.reason}`);
        });
    }, ms);
    t.unref?.();
    timers.set(s.channelId, t);
}

/** Deletes the currently posted copy (if any). Safe to call repeatedly. */
async function removeCurrent(client, s) {
    const id = s.messageId;
    if (!id) return;
    s.messageId = null; // claim it synchronously so two fast chat messages don't double-delete
    try {
        const channel = await getChannel(client, s.channelId);
        await channel?.messages?.delete(id);
    } catch (error) {
        if (error?.code !== 10008) logger.warn(`[Sticky] Could not delete the old sticky in ${s.channelId}: ${error.message}`);
    }
}

export async function missingPermissions(channel, style) {
    const me = channel.guild.members.me ?? (await channel.guild.members.fetchMe());
    const perms = channel.permissionsFor(me);
    if (!perms) return ['View Channel'];
    const need = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];
    if (style === 'embed') need.push(PermissionFlagsBits.EmbedLinks);
    return perms.missing(need).map(readable);
}

/** Posts the sticky at the bottom of its channel. Returns { ok, message? } or { ok:false, reason }. */
export async function postSticky(client, s) {
    if (registry.get(s.channelId) !== s) return { ok: false, reason: 'This sticky message was removed.' };
    if (posting.has(s.channelId)) return { ok: false, reason: 'Already posting.' };
    posting.add(s.channelId);
    try {
        const channel = await getChannel(client, s.channelId);
        if (!channel?.isTextBased?.()) return { ok: false, reason: 'That channel no longer exists.' };
        const missing = await missingPermissions(channel, s.style);
        if (missing.length) return { ok: false, reason: `I'm missing **${missing.join(', ')}** in <#${s.channelId}>.` };

        await removeCurrent(client, s); // never leave two copies
        const sent = await channel.send(buildPayload(s));
        s.messageId = sent.id;
        await persist(client, s).catch((e) => logger.warn(`[Sticky] Could not save message id: ${e.message}`));
        return { ok: true, message: sent };
    } catch (error) {
        return { ok: false, reason: describeError(error) };
    } finally {
        posting.delete(s.channelId);
    }
}

/** Called for every guild message. Cheap when the channel has no sticky. */
export async function handleChannelMessage(message) {
    if (!message.guildId || message.author?.bot || message.webhookId || message.system) return;
    const client = message.client;
    if (!loadedGuilds.has(message.guildId)) await ensureGuildLoaded(client, message.guildId);

    const s = registry.get(message.channelId);
    if (!s) return;

    // Raid buttons must stay usable, so those stickies are only moved (not hidden) and move back quickly
    if (s.raid) return schedule(client, s, Math.min(s.delaySec, 10) * 1000);
    await removeCurrent(client, s); // a real user chatted: step aside
    schedule(client, s, s.delaySec * 1000); // (re)start the quiet-time countdown
}

/** Creates or replaces the sticky in a channel and posts it right away. */
export async function upsertSticky(client, data) {
    await ensureGuildLoaded(client, data.guildId);
    let s = registry.get(data.channelId);
    cancelTimer(data.channelId);
    if (s) {
        await removeCurrent(client, s);
        Object.assign(s, data, { messageId: null }); // keep the same object so timers stay valid
    } else {
        s = { ...data, messageId: null };
        registry.set(s.channelId, s);
    }
    await persist(client, s);
    return postSticky(client, s);
}

/** Changes text/title/style/delay. Edits the posted message in place when there is one. */
export async function updateSticky(client, s, patch) {
    Object.assign(s, patch);
    await persist(client, s);

    if (s.messageId) {
        try {
            const channel = await getChannel(client, s.channelId);
            await channel.messages.edit(s.messageId, buildEditPayload(s));
            return { ok: true, how: 'edited' };
        } catch (error) {
            if (error?.code !== 10008) return { ok: false, reason: describeError(error) };
            s.messageId = null; // it was deleted by someone; fall through
        }
    }
    if (timers.has(s.channelId)) {
        schedule(client, s, s.delaySec * 1000); // chat is active: it will return later with the new text
        return { ok: true, how: 'saved' };
    }
    const result = await postSticky(client, s);
    return result.ok ? { ok: true, how: 'posted' } : result;
}

export async function removeSticky(client, channelId) {
    const s = registry.get(channelId);
    if (!s) return false;
    cancelTimer(channelId);
    await removeCurrent(client, s);
    registry.delete(channelId);
    await persist(client, s, { remove: true });
    return true;
}

/** After a restart: bring back any sticky whose message no longer exists. */
export async function reconcileAll(client) {
    for (const guild of client.guilds.cache.values()) {
        await ensureGuildLoaded(client, guild.id);
        for (const s of listGuildStickies(guild.id)) {
            try {
                const channel = await getChannel(client, s.channelId);
                if (!channel?.isTextBased?.()) continue;
                let exists = false;
                if (s.messageId) {
                    try {
                        await channel.messages.fetch(s.messageId);
                        exists = true;
                    } catch (error) {
                        exists = error?.code !== 10008; // unknown error: leave it alone
                    }
                }
                if (!exists) {
                    s.messageId = null;
                    schedule(client, s, Math.min(s.delaySec * 1000, 30_000));
                }
            } catch (error) {
                logger.warn(`[Sticky] Startup check failed for ${s.channelId}: ${error.message}`);
            }
        }
    }
}
