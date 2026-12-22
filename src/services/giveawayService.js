// giveawayService.js

import { drawWinners, luckPanelText } from '../utils/giveawayLuck.js';
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, escapeMarkdown } from 'discord.js';
import { logger } from '../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../utils/errorHandler.js';
import { getColor, botConfig } from '../config/bot.js';
import { getEndedGiveaways, markGiveawayEnded } from '../utils/database.js';
import { checkRateLimit, getRateLimitStatus } from '../utils/rateLimiter.js';
import { logEvent, EVENT_TYPES } from './loggingService.js';
import { Mutex } from '../utils/mutex.js';
import { getTemplate, renderGiveawayEmbed } from '../utils/giveawayTemplate.js';

const GIVEAWAY_CONFIG = botConfig.giveaways || {};
const GIVEAWAY_INTERACTION_COOLDOWN = 1000;

function getGiveawayInteractionKey(userId, giveawayId) {
    return `giveaway:${userId}:${giveawayId}`;
}

export function parseDuration(durationString) {
    if (!durationString || typeof durationString !== 'string') {
        throw new TitanBotError(
            'Invalid duration format provided',
            ErrorTypes.VALIDATION,
            'Please provide a valid duration (e.g., 1h, 30m, 5d, 10s).',
            { durationString }
        );
    }

    const regex = /^(\d+)([hmds])$/i;
    const match = durationString.trim().match(regex);

    if (!match) {
        throw new TitanBotError(
            `Invalid duration format: ${durationString}`,
            ErrorTypes.VALIDATION,
            'Invalid duration format. Use: 1h, 30m, 5d, 10s (min: 10s, max: 30d)',
            { input: durationString }
        );
    }

    const amount = parseInt(match[1], 10);
    const unit = match[2].toLowerCase();

    if (amount <= 0 || amount > 999) {
        throw new TitanBotError(
            `Duration amount out of range: ${amount}`,
            ErrorTypes.VALIDATION,
            'Duration amount must be between 1 and 999.',
            { amount, unit }
        );
    }

    let ms = 0;
    switch (unit) {
        case 's':
            ms = amount * 1000;
            break;
        case 'm':
            ms = amount * 60 * 1000;
            break;
        case 'h':
            ms = amount * 60 * 60 * 1000;
            break;
        case 'd':
            ms = amount * 24 * 60 * 60 * 1000;
            break;
        default:
            throw new TitanBotError(
                `Unknown duration unit: ${unit}`,
                ErrorTypes.VALIDATION,
                'Please use s (seconds), m (minutes), h (hours), or d (days).',
                { unit }
            );
    }

    const maxDuration = GIVEAWAY_CONFIG.maximumDuration ?? 30 * 24 * 60 * 60 * 1000;
    if (ms > maxDuration) {
        throw new TitanBotError(
            `Duration exceeds maximum: ${ms}ms > ${maxDuration}ms`,
            ErrorTypes.VALIDATION,
            `Maximum duration is ${Math.floor(maxDuration / (24 * 60 * 60 * 1000))} days.`,
            { requestedMs: ms, maxMs: maxDuration }
        );
    }

    const minDuration = GIVEAWAY_CONFIG.minimumDuration ?? 10 * 1000;
    if (ms < minDuration) {
        throw new TitanBotError(
            `Duration below minimum: ${ms}ms < ${minDuration}ms`,
            ErrorTypes.VALIDATION,
            `Minimum duration is ${Math.ceil(minDuration / 1000)} seconds.`,
            { requestedMs: ms, minMs: minDuration }
        );
    }

    return ms;
}

export function validatePrize(prize) {
    if (!prize || typeof prize !== 'string') {
        throw new TitanBotError(
            'Prize must be a non-empty string',
            ErrorTypes.VALIDATION,
            'Please provide a valid prize description.',
            { prize }
        );
    }

    const trimmed = prize.trim();
    if (trimmed.length === 0 || trimmed.length > 256) {
        throw new TitanBotError(
            `Prize length out of range: ${trimmed.length}`,
            ErrorTypes.VALIDATION,
            'Prize must be between 1 and 256 characters.',
            { length: trimmed.length }
        );
    }

    return trimmed;
}

export function validateWinnerCount(winnerCount) {
    const minimumWinners = GIVEAWAY_CONFIG.minimumWinners ?? 1;
    const maximumWinners = GIVEAWAY_CONFIG.maximumWinners ?? 10;

    if (!Number.isInteger(winnerCount) || winnerCount < minimumWinners || winnerCount > maximumWinners) {
        throw new TitanBotError(
            `Invalid winner count: ${winnerCount}`,
            ErrorTypes.VALIDATION,
            `Winner count must be between ${minimumWinners} and ${maximumWinners}.`,
            { winnerCount, minimumWinners, maximumWinners }
        );
    }
}

export function createGiveawayEmbed(giveaway, status, winners = []) {
    const embed = baseGiveawayEmbed(giveaway, status, winners);
    const luckText = status === 'active' ? luckPanelText(giveaway?.guildId) : '';
    if (luckText) {
        const data = embed.data ?? {};
        embed.data.description = `${data.description ? `${data.description}\n\n` : ''}${luckText}`.slice(0, 4096); // set directly so the emoji is kept
    }
    const ids = giveaway?.blacklist ?? [];
    if (ids.length) {
        const block = `-# Blacklisted\n${ids.slice(0, 15).map((id) => `* <@${id}>`).join('\n')}${ids.length > 15 ? `\n* …and ${ids.length - 15} more` : ''}`;
        const data = embed.data ?? {};
        const desc = data.description ? `${data.description}\n\n${block}` : block;
        embed.data.description = desc.slice(0, 4096); // set directly so the emoji is kept
    }
    return embed;
}

function baseGiveawayEmbed(giveaway, status, winners = []) {
    try {
        if (giveaway.look) return renderGiveawayEmbed(giveaway, status, winners);
        const statusEmoji = status === 'ended' ? '🎉' : status === 'reroll' ? '🔄' : '🎉';
        const isEnded = status === 'ended' || status === 'reroll';
        const color = isEnded ? getColor('giveaway.ended') : getColor('giveaway.active');
        
        const embed = new EmbedBuilder()
            .setTitle(`${statusEmoji} ${giveaway.prize}`)
            .setDescription('React with the button below to enter!')
            .setColor(color)
            .addFields(
                { name: '👤 Hosted by', value: `<@${giveaway.hostId}>`, inline: true },
                { name: '🏆 Winners', value: giveaway.winnerCount.toString(), inline: true },
                { name: '👥 Entries', value: giveaway.participants?.length?.toString() || '0', inline: true }
            );

        if (isEnded) {
            const winnerDisplay = winners.length > 0 
                ? winners.map(id => `<@${id}>`).join(', ')
                : 'No valid entries';
            embed.addFields({ name: '🎯 Winners', value: winnerDisplay, inline: false });
        } else {
            const endTime = giveaway.endsAt || giveaway.endTime;
            embed.addFields({ name: '⏰ Ends', value: `<t:${Math.floor(endTime / 1000)}:R>`, inline: false });
        }

        embed.setTimestamp();
        
        return embed;
    } catch (error) {
        logger.error('Error creating giveaway embed:', error);
        throw new TitanBotError(
            'Failed to create giveaway embed',
            ErrorTypes.UNKNOWN,
            'An internal error occurred while formatting the giveaway.',
            { error: error.message }
        );
    }
}

export function createGiveawayButtons(ended = false, giveaway = null) {
    try {
        const row = new ActionRowBuilder();
        const look = giveaway?.look ?? null;

        if (ended) {
            row.addComponents(
                new ButtonBuilder()
                    .setCustomId('giveaway_claim')
                    .setLabel((look?.claimLabel || 'Claim Prize').slice(0, 80))
                    .setEmoji('🏆')
                    .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                    .setCustomId('giveaway_view')
                    .setLabel('View Winners')
                    .setEmoji('👑')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId('giveaway_entrants')
                    .setLabel('Entrants')
                    .setEmoji('👥')
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId('giveaway_reroll')
                    .setLabel('Reroll')
                    .setEmoji('🔄')
                    .setStyle(ButtonStyle.Secondary),
            );
        } else {
            row.addComponents(
                (() => {
                    const join = new ButtonBuilder()
                        .setCustomId('giveaway_join')
                        .setLabel(look ? (look.buttonLabel || 'Enter').slice(0, 80) : '🎉 Join')
                        .setStyle(ButtonStyle.Primary);
                    return look ? join.setEmoji('🎉') : join;
                })(),
                new ButtonBuilder()
                    .setCustomId('giveaway_entrants')
                    .setLabel('Entrants')
                    .setEmoji('👥')
                    .setStyle(ButtonStyle.Secondary),
                (() => {
                    const end = new ButtonBuilder()
                        .setCustomId('giveaway_end')
                        .setLabel(look ? 'End' : '🛑 End')
                        .setStyle(ButtonStyle.Danger);
                    return look ? end.setEmoji('🛑') : end;
                })(),
            );
        }

        return row;
    } catch (error) {
        logger.error('Error creating giveaway buttons:', error);
        throw new TitanBotError(
            'Failed to create giveaway buttons',
            ErrorTypes.UNKNOWN,
            'An internal error occurred while creating interactive buttons.',
            { error: error.message }
        );
    }
}

export function selectWinners(participants, winnerCount) {
    if (!Array.isArray(participants) || participants.length === 0) {
        return [];
    }

    const uniqueParticipants = [...new Set(participants)];

    if (!Number.isInteger(winnerCount) || winnerCount < 1) {
        throw new TitanBotError(
            'Invalid winner count for selection',
            ErrorTypes.VALIDATION,
            'Winner count must be at least 1.',
            { winnerCount }
        );
    }

    const requested = Math.min(winnerCount, uniqueParticipants.length);
    
    try {
        
        const shuffled = [...uniqueParticipants];
        for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        return shuffled.slice(0, requested);
    } catch (error) {
        logger.error('Error selecting winners:', error);
        throw new TitanBotError(
            'Failed to select winners',
            ErrorTypes.UNKNOWN,
            'An error occurred while selecting winners.',
            { error: error.message, participantCount: participants.length }
        );
    }
}

export function isUserRateLimited(userId, giveawayId) {
    const status = getRateLimitStatus(
        getGiveawayInteractionKey(userId, giveawayId),
        GIVEAWAY_INTERACTION_COOLDOWN,
    );
    return status.attempts >= 1 && status.remaining > 0;
}

export async function recordUserInteraction(userId, giveawayId) {
    await checkRateLimit(
        getGiveawayInteractionKey(userId, giveawayId),
        1,
        GIVEAWAY_INTERACTION_COOLDOWN,
    );
}

export async function endGiveaway(client, giveaway, guildId, endedBy) {
    try {
        if (!giveaway) {
            throw new TitanBotError(
                'Giveaway object is null or undefined',
                ErrorTypes.VALIDATION,
                'Cannot end a non-existent giveaway.',
                { giveaway }
            );
        }

        if (giveaway.ended === true || giveaway.isEnded === true) {
            throw new TitanBotError(
                `Giveaway ${giveaway.messageId} is already ended`,
                ErrorTypes.VALIDATION,
                'This giveaway has already ended.',
                { giveawayId: giveaway.messageId, status: 'already_ended' }
            );
        }

        const participants = giveaway.participants || [];
        const luckGuild = await client.guilds.fetch(giveaway.guildId).catch(() => null);
        const winners = await drawWinners(client, luckGuild, participants, giveaway.winnerCount || 1);

        const updatedGiveaway = {
            ...giveaway,
            ended: true,
            isEnded: true,
            winnerIds: winners,
            endedAt: new Date().toISOString(),
            endedBy: endedBy,
            participantCount: participants.length
        };

        logger.info(`Ending giveaway ${giveaway.messageId}: selected ${winners.length} winners from ${participants.length} entries`);

        return {
            giveaway: updatedGiveaway,
            winners: winners,
            participantCount: participants.length
        };
    } catch (error) {
        if (error instanceof TitanBotError) {
            logger.debug(`Giveaway end validation error: ${error.message}`, error.context || {});
            throw error;
        }
        logger.error('Error ending giveaway:', error);
        throw new TitanBotError(
            'Failed to end giveaway',
            ErrorTypes.UNKNOWN,
            'An error occurred while ending the giveaway.',
            { error: error.message, giveawayId: giveaway?.messageId }
        );
    }
}


// ---------------------------------------------------------------------------
// Ending a giveaway: pick winners, spin through the entrants' profiles, reveal the winners
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const runningSequences = new Set(); // message ids whose end sequence is in progress
const ENDED_CONTENT = '🎊 **GIVEAWAY ENDED** 🎊';

async function giveawayStore() {
    const { saveGiveaway, getGuildGiveaways } = await import('../utils/giveaways.js');
    return { saveGiveaway, getGuildGiveaways };
}

/** Reads the giveaway fresh, lets `change` edit it, and saves it (so nothing a user did in between is lost). */
export async function updateGiveaway(client, guildId, messageId, change) {
    return Mutex.runExclusive(`giveaway:${messageId}`, async () => {
        const { saveGiveaway, getGuildGiveaways } = await giveawayStore();
        const list = await getGuildGiveaways(client, guildId);
        const giveaway = list.find((g) => g.messageId === messageId);
        if (!giveaway) return null;
        const result = await change(giveaway);
        if (result === false) return giveaway;
        await saveGiveaway(client, guildId, giveaway);
        return giveaway;
    });
}

async function loadProfiles(client, guild, ids) {
    const found = new Map();
    try {
        const members = await guild.members.fetch({ user: ids });
        for (const m of members.values()) found.set(m.id, { id: m.id, name: m.displayName, avatar: m.displayAvatarURL({ extension: 'png', size: 256, forceStatic: true }) });
    } catch (error) {
        logger.debug(`Giveaway: bulk member fetch failed: ${error.message}`);
    }
    for (const id of ids) {
        if (found.has(id)) continue;
        const user = await client.users.fetch(id).catch(() => null);
        if (user) found.set(id, { id, name: user.globalName ?? user.username, avatar: user.displayAvatarURL({ extension: 'png', size: 256, forceStatic: true }) });
    }
    return ids.map((id) => found.get(id)).filter(Boolean);
}

async function fetchGiveawayMessage(client, giveaway) {
    const guild = client.guilds.cache.get(giveaway.guildId);
    const channel = guild ? await guild.channels.fetch(giveaway.channelId).catch(() => null) : null;
    const message = channel ? await channel.messages.fetch(giveaway.messageId).catch(() => null) : null;
    return { guild, channel, message };
}

/** The animation: profile pictures and names flick past until the time is up. */
async function spin(client, giveaway, message, guild) {
    const template = await getTemplate(client, giveaway.guildId);
    const seconds = Math.min(600, Math.max(5, Number(template.animationSeconds) || 60));
    const winners = giveaway.winnerIds ?? [];

    const entrants = [...new Set(giveaway.participants ?? [])];
    const sample = [...new Set([...winners, ...entrants.sort(() => Math.random() - 0.5).slice(0, 40)])];
    const profiles = await loadProfiles(client, guild, sample);
    if (!profiles.length) return true;

    const total = seconds * 1000;
    const start = Date.now();
    let lastId = null;
    while (Date.now() - start < total) {
        const elapsed = Date.now() - start;
        let pick;
        do { pick = profiles[Math.floor(Math.random() * profiles.length)]; } while (profiles.length > 1 && pick.id === lastId);
        lastId = pick.id;

        const embed = renderGiveawayEmbed(giveaway, 'drawing', [], {
            description: `🎰 Drawing the winner${(giveaway.winnerCount ?? 1) > 1 ? 's' : ''}...\n\n## ${escapeMarkdown(pick.name).slice(0, 60)}`,
            thumbnail: pick.avatar,
        });
        try {
            await message.edit({ content: ENDED_CONTENT, embeds: [embed], components: [] });
        } catch (error) {
            if (error?.code === 10008) return false; // the giveaway message was deleted
            logger.debug(`Giveaway animation frame failed: ${error.message}`);
        }
        // Starts quick, slows down for the last 30%
        const slow = Math.max(0, (elapsed / total - 0.7) / 0.3);
        await sleep(1500 + slow * 1500);
    }
    return true;
}

/** Shows the winners, adds the Claim button and announces them in the channel. */
async function finalize(client, giveaway) {
    const { guild, channel, message } = await fetchGiveawayMessage(client, giveaway);
    const winners = giveaway.winnerIds ?? [];

    const first = winners[0] ? await client.users.fetch(winners[0]).catch(() => null) : null;
    const winnerAvatar = first?.displayAvatarURL({ extension: 'png', size: 256, forceStatic: true }) ?? null;

    const updated = (await updateGiveaway(client, giveaway.guildId, giveaway.messageId, (g) => {
        g.animating = false;
        g.winnerAvatar = winnerAvatar;
    })) ?? giveaway;

    if (message) {
        await message.edit({
            content: ENDED_CONTENT,
            embeds: [createGiveawayEmbed(updated, 'ended', winners)],
            components: [createGiveawayButtons(true, updated)],
        }).catch((error) => logger.warn(`Giveaway final edit failed: ${error.message}`));
    }
    if (!channel) return;

    if (winners.length > 0) {
        const template = await getTemplate(client, giveaway.guildId);
        const mentions = winners.map((id) => `<@${id}>`).join(', ');
        const where = template.ticketChannelId ? ` or go to <#${template.ticketChannelId}>` : '';
        const send = (payload) => (message ? message.reply({ ...payload, failIfNotExists: false }) : channel.send(payload));
        const announce = await send({
            content: `🎉 Congratulations ${mentions}! You won **${giveaway.prize || 'the giveaway'}** 🏆\n🎁 Press **${updated.look?.claimLabel || 'Claim Prize'}** on the giveaway${where} to get your prize.`,
            allowedMentions: { users: winners },
        }).catch(() => null);
        if (announce) await updateGiveaway(client, giveaway.guildId, giveaway.messageId, (g) => { g.winnerPingMessageId = announce.id; });

        try {
            await logEvent({
                client,
                guildId: giveaway.guildId,
                eventType: EVENT_TYPES.GIVEAWAY_WINNER,
                data: {
                    description: `Giveaway ended with ${winners.length} winner(s)`,
                    channelId: channel.id,
                    fields: [
                        { name: 'Prize', value: giveaway.prize || 'Mystery Prize!', inline: true },
                        { name: 'Winners', value: mentions, inline: false },
                        { name: 'Entries', value: String(giveaway.participants?.length ?? 0), inline: true },
                    ],
                },
            });
        } catch (error) {
            logger.debug('Error logging giveaway winner:', error);
        }
    } else {
        const payload = { content: `😢 The giveaway for **${giveaway.prize}** has ended with no valid entries.` };
        await (message ? message.reply({ ...payload, failIfNotExists: false }) : channel.send(payload)).catch(() => channel.send(payload).catch(() => {}));
    }
    logger.info(`Finished giveaway ${giveaway.messageId} in guild ${guild?.id}`);
}

async function runEndSequence(client, giveaway, { animate = true } = {}) {
    if (runningSequences.has(giveaway.messageId)) return;
    runningSequences.add(giveaway.messageId);
    try {
        const { guild, message } = await fetchGiveawayMessage(client, giveaway);
        if (animate && message && guild && (giveaway.winnerIds ?? []).length > 0) {
            const alive = await spin(client, giveaway, message, guild);
            if (!alive) {
                await updateGiveaway(client, giveaway.guildId, giveaway.messageId, (g) => { g.animating = false; });
                return;
            }
        }
        await finalize(client, giveaway);
    } catch (error) {
        logger.error(`Giveaway end sequence failed for ${giveaway.messageId}:`, error);
        await updateGiveaway(client, giveaway.guildId, giveaway.messageId, (g) => { g.animating = false; }).catch(() => {});
    } finally {
        runningSequences.delete(giveaway.messageId);
    }
}

/**
 * Ends a giveaway: picks the winners, saves it as ended, then plays the animation in the background.
 * Returns straight away with the winners (the animation keeps running by itself).
 */
export async function concludeGiveaway(client, giveaway, endedBy = 'auto', { rowId = null } = {}) {
    if (!giveaway) {
        throw new TitanBotError('Giveaway object is null or undefined', ErrorTypes.VALIDATION, 'Cannot end a non-existent giveaway.', { giveaway });
    }
    if (giveaway.ended === true || giveaway.isEnded === true) {
        throw new TitanBotError(`Giveaway ${giveaway.messageId} is already ended`, ErrorTypes.VALIDATION, 'This giveaway has already ended.', { giveawayId: giveaway.messageId, status: 'already_ended' });
    }

    const participants = giveaway.participants || [];
    const luckGuild = await client.guilds.fetch(giveaway.guildId).catch(() => null);
    const winners = await drawWinners(client, luckGuild, participants, giveaway.winnerCount || 1);
    const updated = {
        ...giveaway,
        ended: true,
        isEnded: true,
        winnerIds: winners,
        endedAt: new Date().toISOString(),
        endedBy,
        participantCount: participants.length,
        animating: winners.length > 0,
        claims: {},
    };

    if (rowId) {
        await markGiveawayEnded(client, rowId, updated);
    } else {
        const { saveGiveaway } = await giveawayStore();
        await saveGiveaway(client, giveaway.guildId, updated);
    }
    logger.info(`Ending giveaway ${giveaway.messageId}: ${winners.length} winner(s) from ${participants.length} entries`);
    import('../utils/giveawayMessages.js').then((m) => m.clearMessageCounts(client, giveaway.guildId, giveaway.messageId)).catch(() => {});

    runEndSequence(client, updated).catch((error) => logger.error('Giveaway sequence error:', error));
    return { giveaway: updated, winners, participantCount: participants.length };
}

/** After a restart: any giveaway that was mid-animation is finished right away. */
export async function recoverGiveawayAnimations(client) {
    const { getGuildGiveaways } = await giveawayStore();
    let recovered = 0;
    for (const guild of client.guilds.cache.values()) {
        const list = await getGuildGiveaways(client, guild.id).catch(() => []);
        for (const giveaway of list) {
            if (giveaway?.animating && !runningSequences.has(giveaway.messageId)) {
                recovered += 1;
                runEndSequence(client, giveaway, { animate: false }).catch(() => {});
            }
        }
    }
    return recovered;
}

export async function checkGiveaways(client) {
    try {
        if (!client.db) {
            logger.warn('Database not available for giveaway check');
            return;
        }

        const endedGiveaways = await getEndedGiveaways(client);
        if (endedGiveaways.length === 0) return;
        logger.info(`Processing ${endedGiveaways.length} ended giveaways`);

        for (const record of endedGiveaways) {
            try {
                const { id: rowId, message_id: messageId, data } = record;
                const giveaway = typeof data === 'string' ? JSON.parse(data) : data;
                if (!giveaway || runningSequences.has(giveaway.messageId ?? messageId)) continue;
                await concludeGiveaway(client, giveaway, 'auto', { rowId });
            } catch (error) {
                if (error instanceof TitanBotError && error.context?.status === 'already_ended') continue;
                logger.error('Error processing giveaway:', error);
            }
        }
    } catch (error) {
        logger.error('Error checking giveaways:', error);
    }
}
