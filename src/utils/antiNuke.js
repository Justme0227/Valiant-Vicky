import { AuditLogEvent, EmbedBuilder } from 'discord.js';
import { logger } from './logger.js';
import { RichEmbed } from './richEmbed.js';

// ---- Settings (edit these) ----
export const ACTION_LIMIT = 5;          // an admin may ban this many members...
export const WINDOW_HOURS = 24;         // ...and kick this many, within this many hours
const WINDOW_MS = WINDOW_HOURS * 60 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settingsKey = (guildId) => `antinuke:${guildId}`;

export async function getAntiNuke(client, guildId) {
    const data = (await client.db.get(settingsKey(guildId)).catch(() => null)) || {};
    return {
        logChannelId: data.logChannelId || null,
        whitelist: Array.isArray(data.whitelist) ? data.whitelist : [],
    };
}

export async function saveAntiNuke(client, guildId, settings) {
    await client.db.set(settingsKey(guildId), settings);
}

/** Finds the audit log entry for an action that just happened (the log can lag a moment). */
async function findAuditEntry(guild, type, targetId, maxAgeMs = 15_000) {
    for (let attempt = 0; attempt < 4; attempt++) {
        const logs = await guild.fetchAuditLogs({ type, limit: 8 }).catch(() => null);
        const entry = logs?.entries.find((e) => e.target?.id === targetId && Date.now() - e.createdTimestamp < maxAgeMs);
        if (entry) return entry;
        await sleep(700);
    }
    return null;
}

async function notify(guild, embed) {
    try {
        const settings = await getAntiNuke(guild.client, guild.id);
        const channel = settings.logChannelId
            ? (guild.channels.cache.get(settings.logChannelId) ?? await guild.channels.fetch(settings.logChannelId).catch(() => null))
            : null;
        if (channel?.isTextBased()) {
            await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch((error) => {
                logger.warn(`[AntiNuke] Could not post in the log channel: ${error.message}`);
            });
        }
        // The owner always gets a DM too
        const owner = await guild.fetchOwner().catch(() => null);
        await owner?.send({ embeds: [embed] }).catch(() => {});
    } catch (error) {
        logger.warn(`[AntiNuke] Could not send alert: ${error.message}`);
    }
}

const alertEmbed = (title, description, color = 0xed4245) =>
    new RichEmbed().setColor(color).setTitle(title).setDescription(description).setTimestamp();

// ---------------------------------------------------------------------------
// Bots: only the server owner may add them
// ---------------------------------------------------------------------------

export async function handleBotJoin(member) {
    const { guild, client } = member;
    if (!member.user.bot || member.id === client.user.id) return;

    const entry = await findAuditEntry(guild, AuditLogEvent.BotAdd, member.id, 30_000);
    if (!entry?.executorId) {
        await notify(guild, alertEmbed('🤖 A bot joined and I could not see who added it', `**${member.user.tag}** joined, but the audit log did not show who invited it, so I left it alone.\nMake sure I have the **View Audit Log** permission.`, 0xfee75c));
        return;
    }
    if (entry.executorId === guild.ownerId || entry.executorId === client.user.id) return;

    let outcome = '✅ The bot was kicked.';
    try {
        if (!member.kickable) throw new Error('my role is not above that bot');
        await member.kick('Anti-nuke: only the server owner may add bots');
    } catch (error) {
        outcome = `⚠️ I could not kick it (${error.message}). Please remove it yourself.`;
    }
    await notify(guild, alertEmbed(
        '🚫 Unauthorized bot blocked',
        `<@${entry.executorId}> tried to add the bot **${member.user.tag}**.\nOnly the server owner can add bots.\n\n${outcome}`,
    ));
}

// ---------------------------------------------------------------------------
// Bans and kicks: a limited number per admin
// ---------------------------------------------------------------------------

const history = new Map(); // `${guildId}:${executorId}:${type}` -> [timestamps]

async function recordAction(guild, executor, type, target) {
    const client = guild.client;
    if (!executor || executor.id === guild.ownerId || executor.id === client.user.id || executor.bot) return;

    const settings = await getAntiNuke(client, guild.id);
    if (settings.whitelist.includes(executor.id)) return;

    const key = `${guild.id}:${executor.id}:${type}`;
    const now = Date.now();
    const times = (history.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    times.push(now);
    history.set(key, times);

    const verb = type === 'ban' ? 'banned' : 'kicked';
    if (times.length < ACTION_LIMIT) return;

    if (times.length === ACTION_LIMIT) {
        await notify(guild, alertEmbed(
            '⚠️ Limit reached',
            `<@${executor.id}> has now ${verb} **${ACTION_LIMIT}** members in ${WINDOW_HOURS}h. One more and they get kicked.`,
            0xfee75c,
        ));
        return;
    }

    // Over the limit
    const steps = [];
    if (type === 'ban' && target) {
        await guild.members.unban(target.id, 'Anti-nuke: ban limit exceeded').then(
            () => steps.push(`↩️ Undid the ban on **${target.tag ?? target.id}**.`),
            () => steps.push('⚠️ Could not undo the ban.'),
        );
    }
    const member = await guild.members.fetch(executor.id).catch(() => null);
    if (!member) steps.push('ℹ️ They already left the server.');
    else if (!member.kickable) steps.push('⚠️ I could not kick them (their role is above mine). Remove them yourself!');
    else {
        await member.kick(`Anti-nuke: ${verb} more than ${ACTION_LIMIT} members in ${WINDOW_HOURS}h`).then(
            () => steps.push('🥾 Kicked them from the server.'),
            (error) => steps.push(`⚠️ Could not kick them: ${error.message}`),
        );
    }
    history.delete(key);

    await notify(guild, alertEmbed(
        '🚨 Anti-nuke triggered',
        `<@${executor.id}> (${executor.tag ?? executor.id}) ${verb} more than **${ACTION_LIMIT}** members in ${WINDOW_HOURS}h.\n\n${steps.join('\n')}`,
    ));
}

export async function handleBan(ban) {
    const { guild, user } = ban;
    const entry = await findAuditEntry(guild, AuditLogEvent.MemberBanAdd, user.id, 15_000);
    if (!entry?.executor) return;
    await recordAction(guild, entry.executor, 'ban', user);
}

export async function handleMemberRemove(member) {
    const { guild } = member;
    const entry = await findAuditEntry(guild, AuditLogEvent.MemberKick, member.id, 10_000);
    if (!entry?.executor) return; // they left on their own
    await recordAction(guild, entry.executor, 'kick', member.user ?? { id: member.id });
}
