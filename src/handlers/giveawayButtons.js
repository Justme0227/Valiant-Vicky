import { drawWinners } from '../utils/giveawayLuck.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { successEmbed } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';
import { TitanBotError, ErrorTypes, handleInteractionError, replyUserError } from '../utils/errorHandler.js';
import { 
    getGuildGiveaways, 
    saveGiveaway, 
    isGiveawayEnded 
} from '../utils/giveaways.js';
import { Mutex } from '../utils/mutex.js';
import { 
    selectWinners,
    isUserRateLimited,
    recordUserInteraction,
    createGiveawayEmbed,
    createGiveawayButtons,
    concludeGiveaway,
    updateGiveaway
} from '../services/giveawayService.js';
import { getTemplate } from '../utils/giveawayTemplate.js';
import { getMessageCount } from '../utils/giveawayMessages.js';
import { RichEmbed } from '../utils/richEmbed.js';
import { logEvent, EVENT_TYPES } from '../services/loggingService.js';

export const giveawayJoinHandler = {
    customId: 'giveaway_join',
    async execute(interaction, client) {
        try {
            
            if (isUserRateLimited(interaction.user.id, interaction.message.id)) {
                return replyUserError(interaction, { type: ErrorTypes.RATE_LIMIT, message: 'Please wait a moment before interacting with this giveaway again.' });
            }

            await recordUserInteraction(interaction.user.id, interaction.message.id);

            const lockKey = `giveaway:${interaction.message.id}`;
            await Mutex.runExclusive(lockKey, async () => {
                const guildGiveaways = await getGuildGiveaways(client, interaction.guildId);
                const giveaway = guildGiveaways.find(g => g.messageId === interaction.message.id);

                if (!giveaway) {
                    throw new TitanBotError(
                        'Giveaway not found in database',
                        ErrorTypes.VALIDATION,
                        'This giveaway is no longer active.',
                        { messageId: interaction.message.id, guildId: interaction.guildId }
                    );
                }

                const endedByTime = isGiveawayEnded(giveaway);
                const endedByFlag = giveaway.ended || giveaway.isEnded;

                if (endedByTime || endedByFlag) {
                    return replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This giveaway has already ended.' });
                }

                const participants = giveaway.participants || [];
                const userId = interaction.user.id;

                if ((giveaway.blacklist ?? []).includes(userId)) {
                    return replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'You are not allowed to enter this giveaway.' });
                }

                if (participants.includes(userId)) {
                    return replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'You have already entered this giveaway! 🎉' });
                }

                // Requirements the bot can check
                const req = giveaway.requirements ?? {};
                const member = interaction.member;
                if (req.roleIds?.length && !member.roles.cache.some((r) => req.roleIds.includes(r.id))) {
                    return replyUserError(interaction, {
                        type: ErrorTypes.PERMISSION,
                        message: `You need ${req.roleIds.length > 1 ? 'one of these roles' : 'this role'} to enter: ${req.roleIds.map((id) => `<@&${id}>`).join(' ')}`,
                    });
                }
                if (req.minDays > 0 && member.joinedTimestamp && Date.now() - member.joinedTimestamp < req.minDays * 86_400_000) {
                    return replyUserError(interaction, {
                        type: ErrorTypes.PERMISSION,
                        message: `You need to be in the server for at least ${req.minDays} day${req.minDays === 1 ? '' : 's'} to enter.`,
                    });
                }

                if (req.minMessages > 0) {
                    const have = await getMessageCount(client, interaction.guildId, giveaway.messageId, userId);
                    if (have < req.minMessages) {
                        return replyUserError(interaction, {
                            type: ErrorTypes.PERMISSION,
                            message: `You need to send ${req.minMessages} message${req.minMessages === 1 ? '' : 's'}${req.messageChannelId ? ` in <#${req.messageChannelId}>` : ' in the server'} while this giveaway runs before you can enter. You have ${have}/${req.minMessages}.`,
                        });
                    }
                }

                participants.push(userId);
                giveaway.participants = participants;

                await saveGiveaway(client, interaction.guildId, giveaway);

                logger.debug(`User ${interaction.user.tag} joined giveaway ${interaction.message.id}`);

                const updatedEmbed = createGiveawayEmbed(giveaway, 'active');
                const updatedRow = createGiveawayButtons(false, giveaway);

                await interaction.message.edit({
                    embeds: [updatedEmbed],
                    components: [updatedRow]
                });

                await interaction.reply({
                    embeds: [
                        successEmbed(
                            'Success! You have entered the giveaway! 🎉',
                            `Good luck! There are now ${participants.length} entry/entries.`
                        )
                    ],
                    flags: MessageFlags.Ephemeral
                });
            });
        } catch (error) {
            logger.error('Error in giveaway join handler:', error);
            await handleInteractionError(interaction, error, {
                type: 'button',
                customId: 'giveaway_join',
                handler: 'giveaway'
            });
        }
    }
};

export const giveawayEndHandler = {
    customId: 'giveaway_end',
    async execute(interaction, client) {
        try {
            
            if (!interaction.inGuild()) {
                throw new TitanBotError(
                    'Button used outside guild',
                    ErrorTypes.VALIDATION,
                    'This button can only be used in a server.',
                    { userId: interaction.user.id }
                );
            }

            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
                return replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'You need the \'Manage Server\' permission to end a giveaway.' });
            }

            const guildGiveaways = await getGuildGiveaways(client, interaction.guildId);
            const giveaway = guildGiveaways.find(g => g.messageId === interaction.message.id);

            if (!giveaway) {
                throw new TitanBotError(
                    'Giveaway not found in database',
                    ErrorTypes.VALIDATION,
                    'This giveaway is no longer active.',
                    { messageId: interaction.message.id, guildId: interaction.guildId }
                );
            }

            if (giveaway.ended || giveaway.isEnded || isGiveawayEnded(giveaway)) {
                throw new TitanBotError(
                    'Giveaway already ended',
                    ErrorTypes.VALIDATION,
                    'This giveaway has already ended.',
                    { messageId: interaction.message.id }
                );
            }

            const { winners, participantCount } = await concludeGiveaway(client, giveaway, interaction.user.id);
            const participants = { length: participantCount };

            logger.info(`Giveaway ended via button by ${interaction.user.tag}: ${interaction.message.id}`);

            await interaction.reply({
                embeds: [
                    successEmbed(
                        `Giveaway Ended ✅`,
                        `The giveaway has ended and ${winners.length} winner(s) were selected. The winner animation is playing on the giveaway message.`
                    )
                ],
                flags: MessageFlags.Ephemeral
            });

        } catch (error) {
            logger.error('Error in giveaway end handler:', error);
            await handleInteractionError(interaction, error, {
                type: 'button',
                customId: 'giveaway_end',
                handler: 'giveaway'
            });
        }
    }
};

export const giveawayRerollHandler = {
    customId: 'giveaway_reroll',
    async execute(interaction, client) {
        try {
            
            if (!interaction.inGuild()) {
                throw new TitanBotError(
                    'Button used outside guild',
                    ErrorTypes.VALIDATION,
                    'This button can only be used in a server.',
                    { userId: interaction.user.id }
                );
            }

            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
                return replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'You need the \'Manage Server\' permission to reroll a giveaway.' });
            }

            const guildGiveaways = await getGuildGiveaways(client, interaction.guildId);
            const giveaway = guildGiveaways.find(g => g.messageId === interaction.message.id);

            if (!giveaway) {
                throw new TitanBotError(
                    'Giveaway not found in database',
                    ErrorTypes.VALIDATION,
                    'This giveaway is no longer active.',
                    { messageId: interaction.message.id, guildId: interaction.guildId }
                );
            }

            if (!giveaway.ended && !giveaway.isEnded) {
                throw new TitanBotError(
                    'Giveaway still active',
                    ErrorTypes.VALIDATION,
                    'This giveaway has not ended yet. Please end it first.',
                    { messageId: interaction.message.id }
                );
            }

            const participants = giveaway.participants || [];
            
            if (participants.length === 0) {
                throw new TitanBotError(
                    'No participants to reroll',
                    ErrorTypes.VALIDATION,
                    'There are no entries to reroll from.',
                    { messageId: interaction.message.id }
                );
            }

            const newWinners = await drawWinners(client, interaction.guild, participants, giveaway.winnerCount);

            giveaway.winnerIds = newWinners;
            giveaway.claims = {};
            giveaway.rerolledAt = new Date().toISOString();
            giveaway.rerolledBy = interaction.user.id;

            await saveGiveaway(client, interaction.guildId, giveaway);

            logger.info(`Giveaway rerolled via button by ${interaction.user.tag}: ${interaction.message.id}`);

            const updatedEmbed = createGiveawayEmbed(giveaway, 'reroll', newWinners);
            const updatedRow = createGiveawayButtons(true, giveaway);

            await interaction.message.edit({
                content: '🔄 **GIVEAWAY REROLLED** 🔄',
                embeds: [updatedEmbed],
                components: [updatedRow]
            });

            try {
                await logEvent({
                    client,
                    guildId: interaction.guildId,
                    eventType: EVENT_TYPES.GIVEAWAY_REROLL,
                    data: {
                        description: `Giveaway rerolled`,
                        channelId: interaction.channelId,
                        userId: interaction.user.id,
                        fields: [
                            {
                                name: '🎁 Prize',
                                value: giveaway.prize || 'Mystery Prize!',
                                inline: true
                            },
                            {
                                name: '🏆 New Winners',
                                value: newWinners.map(id => `<@${id}>`).join(', '),
                                inline: false
                            },
                            {
                                name: '👥 Total Entries',
                                value: participants.length.toString(),
                                inline: true
                            }
                        ]
                    }
                });
            } catch (logError) {
                logger.debug('Error logging giveaway reroll event:', logError);
            }

            await interaction.reply({
                embeds: [
                    successEmbed(
                        'Giveaway Rerolled ✅',
                        `New winner(s) have been selected!`
                    )
                ],
                flags: MessageFlags.Ephemeral
            });

        } catch (error) {
            logger.error('Error in giveaway reroll handler:', error);
            await handleInteractionError(interaction, error, {
                type: 'button',
                customId: 'giveaway_reroll',
                handler: 'giveaway'
            });
        }
    }
};

export const giveawayViewHandler = {
    customId: 'giveaway_view',
    async execute(interaction, client) {
        try {
            if (!interaction.inGuild()) {
                throw new TitanBotError(
                    'Button used outside guild',
                    ErrorTypes.VALIDATION,
                    'This button can only be used in a server.',
                    { userId: interaction.user.id }
                );
            }

            const guildGiveaways = await getGuildGiveaways(client, interaction.guildId);
            const giveaway = guildGiveaways.find(g => g.messageId === interaction.message.id);

            if (!giveaway) {
                throw new TitanBotError(
                    'Giveaway not found in database',
                    ErrorTypes.VALIDATION,
                    'This giveaway could not be found.',
                    { messageId: interaction.message.id, guildId: interaction.guildId }
                );
            }

            if (!giveaway.ended && !giveaway.isEnded && !isGiveawayEnded(giveaway)) {
                return replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This giveaway has not ended yet, so winners are not available.' });
            }

            const winnerIds = Array.isArray(giveaway.winnerIds) ? giveaway.winnerIds : [];
            const winnerMentions = winnerIds.length > 0
                ? winnerIds.map(id => `<@${id}>`).join(', ')
                : 'No valid winners were selected for this giveaway.';

            await interaction.reply({
                embeds: [
                    successEmbed(
                        `Winners for ${giveaway.prize || 'this giveaway'} 🎉`,
                        winnerMentions
                    )
                ],
                flags: MessageFlags.Ephemeral
            });
        } catch (error) {
            logger.error('Error in giveaway view handler:', error);
            await handleInteractionError(interaction, error, {
                type: 'button',
                customId: 'giveaway_view',
                handler: 'giveaway'
            });
        }
    }
};

export const giveawayClaimHandler = {
    customId: 'giveaway_claim',
    async execute(interaction, client) {
        try {
            if (!interaction.inGuild()) return;

            const list = await getGuildGiveaways(client, interaction.guildId);
            const giveaway = list.find((g) => g.messageId === interaction.message.id);
            if (!giveaway) {
                return replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'This giveaway could not be found.' });
            }
            if (giveaway.animating) {
                return replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'The winner is still being drawn. Try again in a moment.' });
            }
            const winnerIds = giveaway.winnerIds ?? [];
            if (!winnerIds.includes(interaction.user.id)) {
                return replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'Only the winners of this giveaway can claim the prize.' });
            }

            const template = await getTemplate(client, interaction.guildId);
            const where = template.ticketChannelId ? `<#${template.ticketChannelId}>` : null;
            const embed = new RichEmbed()
                .setColor(0xf1c40f)
                .setTitle('🏆 You won! Claim your prize')
                .setDescription([
                    `🎁 Prize: **${giveaway.prize}**`,
                    '',
                    where ? template.claimMessage.replace(/\{tickets\}/g, where) : 'Contact the host to claim your prize.',
                    where ? `\n🎫 Tickets channel: ${where}` : `\nHost: <@${giveaway.hostId}>`,
                ].join('\n').slice(0, 4000));

            const payload = { embeds: [embed], flags: MessageFlags.Ephemeral };
            if (where) {
                payload.components = [new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setStyle(ButtonStyle.Link)
                        .setLabel('Go to the tickets channel').setEmoji('🎫')
                        .setURL(`https://discord.com/channels/${interaction.guildId}/${template.ticketChannelId}`),
                )];
            }
            await interaction.reply(payload);

            // Remember who claimed and show it on the giveaway message
            const first = !giveaway.claims?.[interaction.user.id];
            if (first) {
                const updated = await updateGiveaway(client, interaction.guildId, giveaway.messageId, (g) => {
                    g.claims = { ...(g.claims ?? {}), [interaction.user.id]: Date.now() };
                });
                if (updated) {
                    await interaction.message.edit({
                        embeds: [createGiveawayEmbed(updated, 'ended', winnerIds)],
                        components: [createGiveawayButtons(true, updated)],
                    }).catch(() => {});
                }
            }
        } catch (error) {
            logger.error('Error in giveaway claim handler:', error);
            await handleInteractionError(interaction, error, { type: 'button', customId: 'giveaway_claim', handler: 'giveaway' });
        }
    }
};


const ENTRANTS_PER_PAGE = 40;

export const giveawayEntrantsHandler = {
    customId: 'giveaway_entrants',
    async execute(interaction, client) {
        try {
            if (!interaction.inGuild()) return;
            const list = await getGuildGiveaways(client, interaction.guildId);
            const giveaway = list.find((g) => g.messageId === interaction.message.id);
            if (!giveaway) {
                return replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'This giveaway could not be found.' });
            }

            const entrants = giveaway.participants ?? [];
            const winners = new Set(giveaway.ended ? (giveaway.winnerIds ?? []) : []);
            const pages = Math.max(1, Math.ceil(entrants.length / ENTRANTS_PER_PAGE));
            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
            let page = 0;

            const render = () => {
                const slice = entrants.slice(page * ENTRANTS_PER_PAGE, (page + 1) * ENTRANTS_PER_PAGE);
                const lines = slice.map((id, i) => `${page * ENTRANTS_PER_PAGE + i + 1}. <@${id}>${winners.has(id) ? ' 🏆' : ''}`);
                const embed = new RichEmbed()
                    .setColor(0xf1c40f)
                    .setTitle(`👥 Entrants (${entrants.length})`)
                    .setDescription(lines.length ? lines.join('\n') : 'Nobody has entered yet.')
                    .setFooter({ text: `${giveaway.prize} • page ${page + 1} of ${pages}` });
                const payload = { embeds: [embed], allowedMentions: { parse: [] } };
                payload.components = pages > 1 ? [new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`gwe-${sid}-prev`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
                    new ButtonBuilder().setCustomId(`gwe-${sid}-next`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1),
                )] : [];
                return payload;
            };

            const response = await interaction.reply({ ...render(), flags: MessageFlags.Ephemeral, withResponse: true });
            if (pages <= 1) return;
            const message = response?.resource?.message ?? (await interaction.fetchReply());
            const collector = message.createMessageComponentCollector({
                filter: (i) => i.user.id === interaction.user.id && i.customId.startsWith(`gwe-${sid}-`),
                idle: 120_000,
            });
            collector.on('collect', async (i) => {
                page = Math.min(pages - 1, Math.max(0, page + (i.customId.endsWith('-next') ? 1 : -1)));
                await i.update(render()).catch(() => {});
            });
            collector.on('end', () => { interaction.editReply({ components: [] }).catch(() => {}); });
        } catch (error) {
            logger.error('Error in giveaway entrants handler:', error);
            await handleInteractionError(interaction, error, { type: 'button', customId: 'giveaway_entrants', handler: 'giveaway' });
        }
    }
};
