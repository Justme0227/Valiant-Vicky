import { logger } from './logger.js';

/*
 * Message requirement for giveaways ("send N messages while the giveaway is running").
 *
 * Counts are kept in memory and saved to the database every few seconds, so a busy server does not
 * cause a database write for every message. Only people who are still below the target are counted, and a
 * short gap between counted messages stops people from spamming their way in.
 */

const TRACKER_TTL_MS = 60_000;
const FLUSH_MS = 20_000;
const MIN_GAP_MS = 3_000;

const trackers = new Map(); // guildId -> { at, list: [{ messageId, channelId, min, endsAt }] }
const states = new Map();   // `${guildId}:${messageId}` -> { ready: Promise, data: {userId: n}, last: Map, dirty: boolean }
let timer = null;

const dbKey = (guildId, messageId) => `gwcount:${guildId}:${messageId}`;
const stateKey = (guildId, messageId) => `${guildId}:${messageId}`;

async function loadTracked(client, guildId) {
    const entry = trackers.get(guildId);
    if (entry && Date.now() - entry.at < TRACKER_TTL_MS) return entry.list;
    const { getGuildGiveaways } = await import('./giveaways.js');
    const all = await getGuildGiveaways(client, guildId).catch(() => []);
    const list = all
        .filter((g) => !g.ended && !g.isEnded && Number(g.requirements?.minMessages) > 0)
        .map((g) => ({
            messageId: g.messageId,
            channelId: g.requirements.messageChannelId ?? null,
            min: Number(g.requirements.minMessages),
            endsAt: g.endsAt || g.endTime,
        }));
    trackers.set(guildId, { at: Date.now(), list });
    return list;
}

function stateFor(client, guildId, messageId) {
    const key = stateKey(guildId, messageId);
    let state = states.get(key);
    if (!state) {
        state = { data: {}, last: new Map(), dirty: false, ready: null };
        state.ready = Promise.resolve(client.db.get(dbKey(guildId, messageId), {}))
            .then((stored) => { if (stored && typeof stored === 'object') state.data = { ...stored, ...state.data }; })
            .catch(() => {});
        states.set(key, state);
    }
    return state;
}

async function flush(client) {
    for (const [key, state] of states) {
        if (!state.dirty) continue;
        state.dirty = false;
        const [guildId, messageId] = key.split(':');
        try {
            await client.db.set(dbKey(guildId, messageId), state.data);
        } catch (error) {
            state.dirty = true;
            logger.debug(`Giveaway message counts could not be saved: ${error.message}`);
        }
    }
}

function ensureTimer(client) {
    if (timer) return;
    timer = setInterval(() => { flush(client).catch(() => {}); }, FLUSH_MS);
    timer.unref?.();
}

/** Tell the counter about a giveaway that was just created (so it counts from the first message). */
export function trackGiveaway(giveaway) {
    if (!(Number(giveaway.requirements?.minMessages) > 0)) return;
    const entry = trackers.get(giveaway.guildId) ?? { at: Date.now(), list: [] };
    entry.list = entry.list.filter((g) => g.messageId !== giveaway.messageId);
    entry.list.push({
        messageId: giveaway.messageId,
        channelId: giveaway.requirements.messageChannelId ?? null,
        min: Number(giveaway.requirements.minMessages),
        endsAt: giveaway.endsAt || giveaway.endTime,
    });
    trackers.set(giveaway.guildId, entry);
}

/** Call for every message people send in a server. */
export async function countGiveawayMessage(message, client) {
    if (!message.guildId || message.author?.bot) return;
    const list = await loadTracked(client, message.guildId);
    if (!list.length) return;

    const now = Date.now();
    const userId = message.author.id;
    for (const giveaway of list) {
        if (now > giveaway.endsAt) continue;
        if (giveaway.channelId && message.channelId !== giveaway.channelId && message.channel?.parentId !== giveaway.channelId) continue;

        const state = stateFor(client, message.guildId, giveaway.messageId);
        await state.ready;
        if (now - (state.last.get(userId) ?? 0) < MIN_GAP_MS) continue;
        state.last.set(userId, now);

        const have = state.data[userId] ?? 0;
        if (have >= giveaway.min) continue;
        state.data[userId] = have + 1;
        state.dirty = true;
    }
    ensureTimer(client);
}

/** How many counted messages this person has for a giveaway. */
export async function getMessageCount(client, guildId, messageId, userId) {
    const state = stateFor(client, guildId, messageId);
    await state.ready;
    return state.data[userId] ?? 0;
}

/** Forget a giveaway's counts once it has ended. */
export async function clearMessageCounts(client, guildId, messageId) {
    states.delete(stateKey(guildId, messageId));
    const entry = trackers.get(guildId);
    if (entry) entry.list = entry.list.filter((g) => g.messageId !== messageId);
    try { await client.db.delete(dbKey(guildId, messageId)); } catch { /* nothing saved */ }
}
