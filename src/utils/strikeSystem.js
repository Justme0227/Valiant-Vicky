/**
 * strikeSystem.js
 * Strike levels, punishments, storage and the slur / discrimination detector.
 *
 * How strikes go up:
 *   - Every offense adds +1 strike, BUT an offense also has a minimum level.
 *     e.g. the n-word puts someone straight to at least Strike 6 (24h mute),
 *     an insult aimed at someone puts them to at least Strike 2.
 *   - Strike 7 = permanent ban.
 *
 * Common swearing (fuck, shit, damn, bitch...) is allowed. Only the words in
 * BANNED_PROFANITY are punished, plus anything aimed AT someone (see INSULTS).
 * To change what's caught, edit the lists below or use /strike word add.
 */
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { logger } from './logger.js';
import { RichEmbed } from './richEmbed.js';

// ---------------------------------------------------------------------------
// Strike levels
// ---------------------------------------------------------------------------

const MIN = 60_000;
const HOUR = 60 * MIN;

export const MAX_STRIKE = 7;

export const STRIKE_LEVELS = {
    1: { name: 'Minor Offense', punishment: 'Official warning', ms: 0 },
    2: { name: 'Repeated Misconduct', punishment: '1-minute mute', ms: 1 * MIN },
    3: { name: 'Serious Misconduct', punishment: '10-minute mute', ms: 10 * MIN },
    4: { name: 'Severe Misconduct', punishment: '1-hour mute', ms: 1 * HOUR },
    5: { name: 'Major Offense', punishment: '8-hour mute', ms: 8 * HOUR },
    6: { name: 'Critical Offense', punishment: '24-hour mute', ms: 24 * HOUR },
    7: { name: 'Permanent Ban', punishment: 'Permanent ban', ms: 0, ban: true },
};

/** Channels where auto-strikes are OFF until you change it with /strike settings ignore_channel. */
const DEFAULT_IGNORED_CHANNELS = ['1576266505094434957'];

/** If someone breaks the rules again within this time, the message is deleted but no extra strike is added (stops instant spam-to-ban). */
const STRIKE_GRACE_MS = 10_000;

// ---------------------------------------------------------------------------
// What gets detected  (minimum strike level for each group)
// ---------------------------------------------------------------------------

export const OFFENSE_LEVELS = {
    nword: 6,           // n-word in any spelling → straight to Strike 6
    discrimination: 4,  // hate speech / discriminatory remarks
    harassment: 4,      // "kys", "kill yourself" etc.
    targeted: 2,        // insults or slurs aimed at someone
    slur: 1,            // any other slur
    profanity: 1,       // banned swear words (common swearing is allowed)
};

// Matched against single words after cleaning (leetspeak, symbols, repeated letters are handled).
const NWORD_TOKEN = [
    /(?:^|[^s])n+i+g{2,}(?:a|e+r|u+h|ah)/, // inside any word, except "snigger"
    /^n+i+g+a+[shz]*$/,
    /^n+i+b{2,}a+[sz]*$/,
    /^n+i+g+l+e+t+s*$/,
];
const NWORD_SQUASHED = /(?:^|[^s])n+i+g{2,}(?:a|e+r|u+h)/; // catches "ni gga", "n-i-g-g-a"

const SLUR_TOKENS = [
    /^f+a+g+(?:o+t+|i+t+|e+t+)?[sz]*$/,
    /^t+r+a+n+(?:n+y+|n+i+e+s*|y+)$/,
    /^r+e+t+a+r+d+(?:s|e+d+|o+s*)?$/,
    /^c+h+i+n+k+s*$/,
    /^g+o{2,}k+s*$/,
    /^s+p+i+c+k*s*$/,
    /^w+e+t+b+a+c+k+s*$/,
    /^k+i+k+e+s*$/,
    /^b+e+a+n+e+r+s*$/,
    /^c+o{2,}n+s*$/,
    /^p+a+k+i+s*$/,
    /^(?:t+o+w+e+l+|r+a+g+)h+e+a+d+s*$/,
    /^j+i+g+a+b+o+s*$/,
    /^d+y+k+e+s*$/,
];
const SLUR_SQUASHED = [/c+h+i+n+g+c+h+o+n+g/, /p+o+r+c+h+m+o+n+k+e+y/];

const BANNED_PROFANITY_TOKENS = [
    /^m+o+t+h+[ae]+r+f+u+c*k+(?:e+r+|a+h*|i+n+g*|e+r+s+)?s*$/,
    /^c+u+n+t+[sy]*$/,
    /^w+h+o+r+e+s*$/,
    /^s+l+u+t+s*$/,
    /^n?b+i+t+c+h+(?:e+s+|y+|i+n+g+)?i*s*$/,
];
const BANNED_PROFANITY_SQUASHED = [/m+o+t+h+[ae]+r+f+u+c*k+/];

const GROUPS = '(?:blacks?|jews?|gays?|lesbians?|muslims?|mexicans?|asians?|chinese|indians?|arabs?|immigrants?|trans(?:gender)?s?|women|whites?|filipinos?|africans?)';
const DISCRIMINATION_PHRASES = [
    new RegExp(`\\b(?:kill|gas|hang|lynch|exterminate|burn|shoot)\\s+(?:all\\s+)?(?:the\\s+|those\\s+)?${GROUPS}\\b`),
    new RegExp(`\\b${GROUPS}\\s+(?:are|r)\\s+(?:all\\s+)?(?:animals|subhuman|inferior|vermin|monkeys|apes|rats|cockroaches|parasites|disgusting)\\b`),
    new RegExp(`\\b${GROUPS}\\s+(?:should|deserve\\s+to)\\s+(?:all\\s+)?(?:die|be\\s+killed|be\\s+gassed|not\\s+exist|be\\s+exterminated)\\b`),
    /\bgo\s+back\s+to\s+(?:your|ur)\s+(?:own\s+)?country\b/,
    /\b(?:heil\s+hitler|sieg\s+heil|white\s+power)\b/,
];

const HARASSMENT_TOKENS = [/^k+y+s+$/];
const HARASSMENT_PHRASES = [
    /\bkill\s+(?:your|ur)\s*self\b/,
    /\bneck\s+(?:your|ur)\s*self\b/,
    /\b(?:i\s+)?hope\s+(?:you|u)\s+die\b/,
    /\bgo\s+die\b/,
];

/** Always counts as aimed at someone. */
const TARGETED_PHRASES = [/\bf+u+c*k+\s*(?:you|u|ur\s*self|your\s*self|off)\b/, /\bstfu\b/];
/** Only counts when aimed at someone (mention, reply, or "you/ur/u" in the message). */
const INSULTS = [
    /^idiots?$/, /^morons?$/, /^dumbass(?:es)?$/, /^dumbfucks?$/, /^stupid$/, /^losers?$/, /^bitch(?:es)?$/,
    /^ugly$/, /^pathetic$/, /^worthless$/, /^bastards?$/, /^dickheads?$/, /^assholes?$/, /^pricks?$/,
    /^twats?$/, /^wankers?$/, /^retards?$/,
];
const SECOND_PERSON = /\b(?:you|u|ur|youre|your|yo|ya)\b/;

// ---------------------------------------------------------------------------
// Text cleaning
// ---------------------------------------------------------------------------

const LOOKALIKE = { а: 'a', е: 'e', о: 'o', і: 'i', с: 'c', р: 'p', х: 'x', у: 'y', к: 'k', т: 't', н: 'h', ı: 'i' };
const LEET = { 0: 'o', 1: 'i', '!': 'i', '|': 'i', 3: 'e', 4: 'a', '@': 'a', $: 's', 5: 's', 7: 't', 9: 'g', 6: 'g' };

export function cleanText(raw) {
    let t = String(raw ?? '')
        .replace(/https?:\/\/\S+/gi, ' ')          // links
        .replace(/<a?:\w+:\d+>/g, ' ')            // custom emojis
        .replace(/<[@#][!&]?\d+>/g, ' ')          // mentions
        .replace(/[​-‏⁠﻿­]/g, '') // invisible characters
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')           // accents
        .toLowerCase();
    t = [...t].map(c => LOOKALIKE[c] ?? LEET[c] ?? c).join('');
    return t.replace(/[^a-z]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function tokensOf(clean) {
    const words = clean ? clean.split(' ') : [];
    const extra = [];
    // "n i g g a" / "n.i.g.g.a" → joined back together
    let run = [];
    for (const w of [...words, '']) {
        if (w.length === 1) run.push(w);
        else {
            if (run.length >= 3) extra.push(run.join(''));
            run = [];
        }
    }
    return [...words, ...extra];
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * @param {string} content       the message text
 * @param {object} opts
 * @param {boolean} opts.targeted the message mentions / replies to someone else
 * @param {{word:string, level:number}[]} [opts.customWords] words added with /strike word add
 * @returns {null | { level: number, reason: string }}
 */
export function detectOffense(content, { targeted = false, customWords = [] } = {}) {
    const clean = cleanText(content);
    if (!clean) return null;
    const tokens = tokensOf(clean);
    const squashed = clean.replace(/ /g, '');
    const aimed = targeted || SECOND_PERSON.test(clean);
    const hits = [];
    const hit = (level, reason) => hits.push({ level, reason });

    if (tokens.some(t => NWORD_TOKEN.some(r => r.test(t))) || NWORD_SQUASHED.test(squashed)) hit(OFFENSE_LEVELS.nword, 'Racial slur (n-word)');
    if (DISCRIMINATION_PHRASES.some(r => r.test(clean))) hit(OFFENSE_LEVELS.discrimination, 'Hate speech / discriminatory remark');
    if (tokens.some(t => HARASSMENT_TOKENS.some(r => r.test(t))) || HARASSMENT_PHRASES.some(r => r.test(clean))) hit(OFFENSE_LEVELS.harassment, 'Telling someone to harm themselves');

    const slur = tokens.some(t => SLUR_TOKENS.some(r => r.test(t))) || SLUR_SQUASHED.some(r => r.test(squashed));
    const profane = tokens.some(t => BANNED_PROFANITY_TOKENS.some(r => r.test(t))) || BANNED_PROFANITY_SQUASHED.some(r => r.test(squashed));
    const insult = TARGETED_PHRASES.some(r => r.test(clean)) || (aimed && tokens.some(t => INSULTS.some(r => r.test(t))));

    if (insult || (aimed && (slur || profane))) hit(OFFENSE_LEVELS.targeted, slur ? 'Slur aimed at a member' : 'Insulting / offending a member');
    if (slur) hit(OFFENSE_LEVELS.slur, 'Slur');
    if (profane) hit(OFFENSE_LEVELS.profanity, 'Banned profanity');

    for (const { word, level } of customWords) {
        const w = cleanText(word);
        if (!w) continue;
        const found = w.includes(' ') ? ` ${clean} `.includes(` ${w} `) : tokens.includes(w);
        if (found) hit(Math.min(MAX_STRIKE, Math.max(1, Number(level) || 1)), `Blocked word (${word})`);
    }

    if (!hits.length) return null;
    hits.sort((a, b) => b.level - a.level);
    return hits[0];
}

// ---------------------------------------------------------------------------
// Storage (uses the same client.db as the rest of the bot)
// ---------------------------------------------------------------------------

const strikeKey = (guildId, userId) => `strikes:${guildId}:${userId}`;
const settingsKey = (guildId) => `strike_settings:${guildId}`;
const settingsCache = new Map();

export async function getStrikes(client, guildId, userId) {
    const data = (await client.db.get(strikeKey(guildId, userId)).catch(() => null)) || {};
    return { level: Number(data.level) || 0, lastAt: data.lastAt || 0, history: Array.isArray(data.history) ? data.history : [] };
}

export async function saveStrikes(client, guildId, userId, data) {
    data.history = data.history.slice(-25);
    await client.db.set(strikeKey(guildId, userId), data);
}

export async function getStrikeSettings(client, guildId) {
    const cached = settingsCache.get(guildId);
    if (cached && Date.now() - cached.at < 60_000) return cached.value;
    const data = (await client.db.get(settingsKey(guildId)).catch(() => null)) || {};
    const value = {
        enabled: data.enabled !== false,
        logChannelId: data.logChannelId || null,
        words: Array.isArray(data.words) ? data.words : [],
        ignoredChannels: Array.isArray(data.ignoredChannels) ? data.ignoredChannels : DEFAULT_IGNORED_CHANNELS,
    };
    settingsCache.set(guildId, { at: Date.now(), value });
    return value;
}

export async function saveStrikeSettings(client, guildId, settings) {
    await client.db.set(settingsKey(guildId), settings);
    settingsCache.set(guildId, { at: Date.now(), value: settings });
}

// ---------------------------------------------------------------------------
// Giving strikes
// ---------------------------------------------------------------------------

export function formatDuration(ms) {
    if (ms >= HOUR) return `${ms / HOUR} hour${ms === HOUR ? '' : 's'}`;
    return `${ms / MIN} minute${ms === MIN ? '' : 's'}`;
}

/**
 * Adds strikes and applies the punishment of the new level.
 * @param {object} p
 * @param {import('discord.js').Guild} p.guild
 * @param {import('discord.js').User} p.user
 * @param {number} [p.add=1]        how many strikes to add
 * @param {number} [p.atLeast=0]    minimum level to jump to (auto-mod)
 * @param {string} p.reason
 * @param {string} p.by             who gave it ("AutoMod" or a moderator tag)
 * @param {boolean} [p.punish=true]
 * @param {boolean} [p.auto=false]  auto-mod strike (uses the grace period)
 * @returns {Promise<{ skipped?: boolean, level: number, previous: number, outcome: string }>}
 */
export async function giveStrike({ guild, user, add = 1, atLeast = 0, reason, by, punish = true, auto = false, content = null, channelId = null }) {
    const client = guild.client;
    const data = await getStrikes(client, guild.id, user.id);
    const previous = data.level;

    if (auto && Date.now() - data.lastAt < STRIKE_GRACE_MS) {
        return { skipped: true, level: previous, previous, outcome: 'Message removed (already struck a moment ago)' };
    }

    const level = Math.min(MAX_STRIKE, Math.max(previous + add, atLeast));
    data.level = level;
    data.lastAt = Date.now();
    data.history.push({ at: Date.now(), from: previous, to: level, reason, by, ...(content ? { content: content.slice(0, 300) } : {}), ...(channelId ? { channelId } : {}) });
    await saveStrikes(client, guild.id, user.id, data);

    const info = STRIKE_LEVELS[level];
    let outcome = punish ? info.punishment : 'No punishment applied';

    // DM first, so banned users still get it.
    await user.send({
        embeds: [new RichEmbed()
            .setColor(level >= 5 ? 0xed4245 : 0xfee75c)
            .setTitle(`⚠️ You received Strike ${level} in ${guild.name}`)
            .addFields(
                { name: '📝 Reason', value: reason.slice(0, 1024) },
                ...(content ? [{ name: '💬 What you said', value: `\`\`\`${content.replace(/`/g, '\'').slice(0, 500)}\`\`\`` }] : []),
                { name: '🔨 Punishment', value: outcome },
                { name: '🔢 Your strikes', value: `${level} / ${MAX_STRIKE}` },
            )
            .setTimestamp()],
    }).catch(() => {});

    if (punish) {
        try {
            if (info.ban) {
                await guild.members.ban(user.id, { reason: `Strike ${level}: ${reason}`.slice(0, 512) });
            } else if (info.ms) {
                const member = await guild.members.fetch(user.id).catch(() => null);
                if (!member) outcome += ' (not applied: user is not in the server)';
                else if (!member.moderatable) outcome += ' (not applied: their role is higher than mine)';
                else await member.timeout(info.ms, `Strike ${level}: ${reason}`.slice(0, 512));
            }
        } catch (error) {
            logger.warn(`[Strikes] Punishment failed for ${user.id}: ${error.message}`);
            outcome += ` (failed: ${error.message})`;
        }
    }

    await logStrike(guild, { user, previous, level, reason, by, outcome, content, channelId });
    return { level, previous, outcome };
}

export async function logStrike(guild, { user, previous, level, reason, by, outcome, title, content = null, channelId = null }) {
    try {
        const settings = await getStrikeSettings(guild.client, guild.id);
        if (!settings.logChannelId) return;
        const channel = guild.channels.cache.get(settings.logChannelId) ?? await guild.channels.fetch(settings.logChannelId).catch(() => null);
        if (!channel?.isTextBased()) return;
        if (!channel.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.SendMessages)) return;
        await channel.send({
            embeds: [new RichEmbed()
                .setColor(level > previous ? (level >= 5 ? 0xed4245 : 0xfee75c) : 0x57f287)
                .setTitle(title ?? `⚠️ Strike ${previous} → ${level}`)
                .addFields(
                    { name: '👤 User', value: `${user} (${user.id})`, inline: true },
                    { name: '🛡️ By', value: String(by).slice(0, 1024), inline: true },
                    { name: '📝 Reason', value: String(reason || 'No reason').slice(0, 1024) },
                    ...(channelId ? [{ name: '📍 Channel', value: `<#${channelId}>`, inline: true }] : []),
                    ...(content ? [{ name: '💬 What they said', value: `\`\`\`${content.replace(/`/g, '\'').slice(0, 900)}\`\`\`` }] : []),
                    ...(outcome ? [{ name: '🔨 Punishment', value: outcome.slice(0, 1024) }] : []),
                )
                .setTimestamp()],
            allowedMentions: { parse: [] },
        });
    } catch (error) {
        logger.warn(`[Strikes] Could not log strike: ${error.message}`);
    }
}
