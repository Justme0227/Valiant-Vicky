/**
 * coins.js
 * Shared helpers for the coin economy: balances, shop settings, the short
 * "too fast" guard and the embeds that give every game the same look.
 *
 * Change the numbers in the SETTINGS block to tune the economy.
 */
import { EmbedBuilder, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { RichEmbed } from './richEmbed.js';

// ---------------------------------------------------------------------------
// SETTINGS (edit these)
// ---------------------------------------------------------------------------

export const FOOTER_COIN = '🪙';          // footers can't show custom emojis, so this one is always the plain emoji
export const COIN_NAME = 'coin';          // name of a custom emoji to use instead of 🪙 (any server the bot is in)
// Shown in titles and text. Becomes your custom emoji (named COIN_NAME) once the bot finds it.
export let COIN = '🪙';

let coinCheckedAt = 0;
/** Looks for a custom emoji called "coin" (server or bot emoji) and uses it as COIN. Checked every 10 minutes. */
export async function ensureCoinEmoji(client) {
    if (Date.now() - coinCheckedAt < 10 * 60_000) return COIN;
    coinCheckedAt = Date.now();
    try {
        const wanted = COIN_NAME.toLowerCase();
        const usable = (e) => e?.name && e.available !== false;
        let found = client.emojis?.cache?.find((e) => usable(e) && e.name.toLowerCase() === wanted);
        if (!found) {
            const appEmojis = await Promise.race([
                client.application?.emojis?.fetch?.(),
                new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
            ]).catch(() => null);
            found = appEmojis?.find?.((e) => e.name?.toLowerCase() === wanted) ?? null;
        }
        if (!found) found = client.emojis?.cache?.find((e) => usable(e) && e.name.toLowerCase().includes(wanted));
        COIN = found ? `<${found.animated ? 'a' : ''}:${found.name}:${found.id}>` : '🪙';
    } catch {
        COIN = '🪙';
    }
    return COIN;
}
export const STARTING_COINS = 100;        // what a brand-new player starts with
export const COMMAND_GAP_SECONDS = 3;     // "too fast" guard between game commands (match your channel slowmode)
export const DEFAULT_NICK_PRICE = 500;    // price of the nickname pass (admins can change it with /ecoadmin nickprice)

export const ECONOMY_CHANNEL_ID = '1582343806135836753'; // economy commands and games only work here

/** Returns the "wrong channel" message, or null when the command is allowed in this channel. */
export function economyChannelBlock(channel) {
    if (!channel) return null;
    if (channel.id === ECONOMY_CHANNEL_ID || channel.parentId === ECONOMY_CHANNEL_ID) return null;
    return `🎮 Economy commands and games only work in <#${ECONOMY_CHANNEL_ID}>. Head over there to play!`;
}

export const COLORS = { win: 0x57f287, lose: 0xed4245, info: 0xf1c40f, neutral: 0x5865f2 };

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export const fmt = (n) => Math.trunc(Number(n) || 0).toLocaleString('en-US');
export const coins = (n) => `${COIN} **${fmt(n)}** coins`;

/** "250", "1,000", "2k", "1.5m", "all", "half" -> whole number (or null if it isn't one). */
export function parseAmount(input, balance) {
    const text = String(input ?? '').trim().toLowerCase().replace(/,/g, '');
    if (text === 'all' || text === 'max') return balance;
    if (text === 'half') return Math.floor(balance / 2);
    const match = text.match(/^(\d+(?:\.\d+)?)([km])?$/);
    if (!match) return null;
    const mult = match[2] === 'k' ? 1_000 : match[2] === 'm' ? 1_000_000 : 1;
    const value = Math.floor(Number(match[1]) * mult);
    return Number.isSafeInteger(value) ? value : null;
}

/** Embed in the same style for every game: colored side bar, balance in the footer. */
export function coinEmbed({ title, description, color = COLORS.info, balance = null, fields = [] }) {
    const embed = new RichEmbed().setColor(color).setTimestamp();
    if (title) embed.setTitle(title);
    if (description) embed.setDescription(description);
    if (fields.length) embed.addFields(fields);
    if (balance !== null) embed.setFooter({ text: `${FOOTER_COIN} Balance: ${fmt(balance)} coins` });
    return embed;
}

export const isAdmin = (interaction) => Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));

export const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

const userKey = (guildId, userId) => `coins:${guildId}:${userId}`;
export const userPrefix = (guildId) => `coins:${guildId}:`;
const settingsKey = (guildId) => `coins_settings:${guildId}`;

function normaliseUser(raw) {
    const data = raw && typeof raw === 'object' ? raw : null;
    const stats = data?.stats ?? {};
    return {
        coins: data ? Math.max(0, Math.trunc(Number(data.coins) || 0)) : STARTING_COINS,
        nickPass: Boolean(data?.nickPass),
        lastDaily: Number(data?.lastDaily) || 0,   // when /daily was last claimed
        lastWork: Number(data?.lastWork) || 0,     // when /work was last used
        workDay: data?.workDay && typeof data.workDay === 'object' ? { earned: Number(data.workDay.earned) || 0, start: Number(data.workDay.start) || 0 } : { earned: 0, start: 0 }, // coins earned from /work in the current 24h window
        triviaDay: data?.triviaDay && typeof data.triviaDay === 'object' ? { earned: Number(data.triviaDay.earned) || 0, start: Number(data.triviaDay.start) || 0 } : { earned: 0, start: 0 }, // coins earned from trivia in the current 24h window
        roles: Array.isArray(data?.roles) ? data.roles : [],
        rolls: {
            total: Number(data?.rolls?.total) || 0,   // shop rolls bought
            byRarity: data?.rolls?.byRarity && typeof data.rolls.byRarity === 'object' ? { ...data.rolls.byRarity } : {},
            recent: Array.isArray(data?.rolls?.recent) ? data.rolls.recent.slice(0, 20) : [], // newest first: { roleId, rarity, roll, at }
        },
        chess: {
            elo: Math.max(100, Math.trunc(Number(data?.chess?.elo) || 1000)), // chess rating (Elo), everyone starts at 1000
            games: Number(data?.chess?.games) || 0,
            wins: Number(data?.chess?.wins) || 0,
            losses: Number(data?.chess?.losses) || 0,
            draws: Number(data?.chess?.draws) || 0,
            peak: Math.trunc(Number(data?.chess?.peak) || 1000),
        },
        stats: {
            flipsWon: stats.flipsWon || 0,
            flipsLost: stats.flipsLost || 0,
            triviaCorrect: stats.triviaCorrect || 0,
            triviaWrong: stats.triviaWrong || 0,
            memoryWins: stats.memoryWins || 0,
            memoryLosses: stats.memoryLosses || 0,
            minesWon: stats.minesWon || 0,
            minesLost: stats.minesLost || 0,
            bjWon: stats.bjWon || 0,
            bjLost: stats.bjLost || 0,
            bjPush: stats.bjPush || 0,
            wagered: stats.wagered || 0,   // total coins put down on gambling games
            profit: stats.profit || 0,     // net coins won (negative = lost)
            biggestWin: stats.biggestWin || 0,
        },
    };
}

/** Records a finished gambling round in a player's stats. `net` = coins won (negative = lost). */
export function trackGamble(data, bet, net) {
    data.stats.wagered += bet;
    data.stats.profit += net;
    if (net > data.stats.biggestWin) data.stats.biggestWin = net;
}

export async function getUser(client, guildId, userId) {
    await ensureCoinEmoji(client);
    const raw = await client.db.get(userKey(guildId, userId)).catch(() => null);
    return normaliseUser(raw);
}

// One lock per player so two quick commands can never overwrite each other's coins.
const locks = new Map();
async function withLock(key, fn) {
    const previous = locks.get(key) ?? Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const chain = previous.then(() => mine);
    locks.set(key, chain);
    await previous;
    try {
        return await fn();
    } finally {
        release();
        if (locks.get(key) === chain) locks.delete(key);
    }
}

/**
 * Read -> change -> save, safely.
 * `change(data)` edits the player's data. Return `{ noSave: true }` to cancel without saving.
 * Returns whatever `change` returned plus `data` (the player's data afterwards).
 */
export async function updateUser(client, guildId, userId, change) {
    return withLock(userKey(guildId, userId), async () => {
        const data = await getUser(client, guildId, userId);
        const result = (await change(data)) ?? {};
        if (!result.noSave) await client.db.set(userKey(guildId, userId), data);
        return { ...result, data };
    });
}

/** Adds (or removes, if negative) coins. Never goes below 0. */
export async function addCoins(client, guildId, userId, amount, statChange = null) {
    const { data } = await updateUser(client, guildId, userId, (d) => {
        d.coins = Math.max(0, d.coins + Math.trunc(amount));
        statChange?.(d);
    });
    return data.coins;
}

export async function getLeaderboard(client, guildId) {
    await ensureCoinEmoji(client);
    const prefix = userPrefix(guildId);
    let keys = await client.db.list(prefix);
    if (!Array.isArray(keys)) keys = keys && typeof keys === 'object' ? Object.keys(keys) : [];
    keys = keys.filter((k) => typeof k === 'string' && k.startsWith(prefix));

    const rows = [];
    for (let i = 0; i < keys.length; i += 25) {
        const chunk = await Promise.all(keys.slice(i, i + 25).map(async (key) => {
            const raw = await client.db.get(key).catch(() => null);
            return raw ? { userId: key.slice(prefix.length), coins: normaliseUser(raw).coins } : null;
        }));
        rows.push(...chunk.filter(Boolean));
    }
    return rows.sort((a, b) => b.coins - a.coins);
}

export async function getSettings(client, guildId) {
    await ensureCoinEmoji(client);
    const raw = await client.db.get(settingsKey(guildId)).catch(() => null);
    return {
        nickPrice: Number.isFinite(raw?.nickPrice) ? raw.nickPrice : DEFAULT_NICK_PRICE,
        roles: Array.isArray(raw?.roles) ? raw.roles : [],
        rolls: Array.isArray(raw?.rolls) ? raw.rolls : [], // shop rolls (see utils/shopRolls.js), up to 5
    };
}

export async function saveSettings(client, guildId, settings) {
    await client.db.set(settingsKey(guildId), settings);
}

// ---------------------------------------------------------------------------
// "Too fast" guard + one game at a time
// ---------------------------------------------------------------------------

const lastUse = new Map();
const activeGames = new Set();

/**
 * Returns 0 when the player may go, otherwise how many seconds they must wait.
 * Games are not on a cooldown: this only stops spam clicking.
 */
export function checkGap(userId) {
    const now = Date.now();
    const wait = COMMAND_GAP_SECONDS * 1000 - (now - (lastUse.get(userId) ?? 0));
    if (wait > 0) return Math.ceil(wait / 100) / 10;
    lastUse.set(userId, now);
    if (lastUse.size > 5000) {
        for (const [id, at] of lastUse) if (now - at > 60_000) lastUse.delete(id);
    }
    return 0;
}

export const tooFastMessage = (seconds) => `⏳ Too fast! Try again in **${seconds}s**.`;

export const hasActiveGame = (userId) => activeGames.has(userId);
export const startGame = (userId) => activeGames.add(userId);
export const endGame = (userId) => activeGames.delete(userId);

/** Run at the start of a game command. Returns an ephemeral reply payload if the player must wait, else null. */
export function gameBlocker(interaction) {
    const wait = checkGap(interaction.user.id);
    if (wait) return ephemeral(tooFastMessage(wait));
    if (hasActiveGame(interaction.user.id)) return ephemeral('🎮 You already have a game running. Finish it first!');
    return null;
}

// ---------------------------------------------------------------------------
// Inventory view (used by /inventory)
// ---------------------------------------------------------------------------

export async function buildInventoryEmbed(interaction) {
    const client = interaction.client;
    const user = await getUser(client, interaction.guildId, interaction.user.id);
    const roles = user.roles
        .filter((id) => interaction.guild.roles.cache.has(id))
        .map((id) => `<@&${id}>`);
    const s = user.stats;

    return coinEmbed({
        title: `🎒 ${interaction.user.username}'s Inventory`,
        description: `${coins(user.coins)}`,
        color: COLORS.info,
        balance: user.coins,
        fields: [
            { name: 'Roles', value: roles.length ? roles.join(', ') : 'None yet. Buy some in `/shop view`.', inline: false },
            { name: 'Nickname pass', value: user.nickPass ? '✅ Owned (use `/shop nickname`)' : '❌ Not owned', inline: true },
            { name: 'Coinflips', value: `${fmt(s.flipsWon)} won / ${fmt(s.flipsLost)} lost`, inline: true },
            { name: 'Trivia', value: `${fmt(s.triviaCorrect)} correct / ${fmt(s.triviaWrong)} wrong`, inline: true },
            { name: 'Memory', value: `${fmt(s.memoryWins)} won / ${fmt(s.memoryLosses)} lost`, inline: true },
        ],
    }).setThumbnail(interaction.user.displayAvatarURL());
}
