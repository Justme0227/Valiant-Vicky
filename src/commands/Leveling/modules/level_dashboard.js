import { getColor } from '../../../config/bot.js';
import {
    ActionRowBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ChannelSelectMenuBuilder,
    RoleSelectMenuBuilder,
    LabelBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    MessageFlags,
    ComponentType,
    EmbedBuilder,
} from 'discord.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { successEmbed } from '../../../utils/embeds.js';
import { logger } from '../../../utils/logger.js';
import { TitanBotError, ErrorTypes, replyUserError } from '../../../utils/errorHandler.js';
import { getLevelingConfig, saveLevelingConfig, applyCurve, curveOf, getXpForLevel, calculateTotalXp, levelTableChunks, DEFAULT_CURVE } from '../../../services/leveling/leveling.js';
import { botHasPermission } from '../../../utils/permissionGuard.js';
import { startDashboardSession } from '../../../utils/dashboardSession.js';

function buildDashboardEmbed(cfg, guild) {
    const channel = cfg.levelUpChannel ? `<#${cfg.levelUpChannel}>` : '`Not set`';
    const xpMin = cfg.xpRange?.min ?? cfg.xpPerMessage?.min ?? 15;
    const xpMax = cfg.xpRange?.max ?? cfg.xpPerMessage?.max ?? 25;
    const cooldown = cfg.xpCooldown ?? 60;
    const rawMsg = cfg.levelUpMessage || '{user} has leveled up to level {level}!';
    const msgPreview = `\`${rawMsg.length > 60 ? rawMsg.substring(0, 60) + '…' : rawMsg}\``;

    const rewards = cfg.roleRewards ?? {};
    const rewardEntries = Object.entries(rewards).sort(([a], [b]) => Number(a) - Number(b));
    const rewardsValue = rewardEntries.length > 0
        ? rewardEntries.map(([lvl, roleId]) => `Level **${lvl}** → <@&${roleId}>`).join('\n')
        : '`None configured`';

    const ignoredChannels = cfg.ignoredChannels ?? [];
    const ignoredRoles = cfg.ignoredRoles ?? [];
    const ignoredChValue = ignoredChannels.length > 0 ? ignoredChannels.map(id => `<#${id}>`).join(',') : '`None`';
    const ignoredRoValue = ignoredRoles.length > 0 ? ignoredRoles.map(id => `<@&${id}>`).join(',') : '`None`';

    const curve = curveOf(cfg);
    const sample = [1, 10, 25, curve.maxLevel].filter((l, i, a) => l <= curve.maxLevel && a.indexOf(l) === i);
    const curveValue = [
        `Max level **${curve.maxLevel}** · Level 1 costs **${curve.baseXp} XP** · each level costs **${Math.round((curve.xpGrowth - 1) * 1000) / 10}%** more`,
        sample.map((l) => `Lv ${l}: ${getXpForLevel(l - 1, curve).toLocaleString('en-US')} XP`).join(' · '),
        `All the way to max: **${calculateTotalXp(curve.maxLevel, 0, curve).toLocaleString('en-US')} XP** (press **Level table** for every level)`,
    ].join('\n');
    const boosts = Object.entries(cfg.roleBoosts ?? {});
    const boostValue = boosts.length ? boosts.map(([id, m]) => `<@&${id}> ×${m}`).join('\n') : '`None`';
    const mult = cfg.xpMultiplier && cfg.xpMultiplier !== 1 ? `×${cfg.xpMultiplier}` : '×1 (normal)';

    return new EmbedBuilder()
        .setTitle('⚡ Leveling System Dashboard')
        .setDescription(`Manage leveling settings for **${guild.name}**.\nSelect an option below to modify a setting.`)
        .setColor(getColor('info'))
        .addFields(
            { name: 'Level-up Channel', value: channel, inline: true },
            { name: 'System Status', value: cfg.enabled ? '**Enabled**' : '**Disabled**', inline: true },
            { name: 'Announcements', value: cfg.announceLevelUp !== false ? '**Enabled**' : '**Disabled**', inline: true },
            { name: 'XP per Message', value: `\`${xpMin} – ${xpMax}\``, inline: true },
            { name: 'XP Cooldown', value: `\`${cooldown}s\``, inline: true },
            { name: 'XP Multiplier', value: `\`${mult}\``, inline: true },
            { name: 'XP Curve (max level and level costs)', value: curveValue.slice(0, 1024), inline: false },
            { name: 'Booster Roles', value: boostValue.slice(0, 1024), inline: false },
            { name: 'Level-up Message', value: msgPreview, inline: false },
            { name: 'Role Rewards', value: rewardsValue, inline: false },
            { name: 'Ignored Channels', value: ignoredChValue, inline: true },
            { name: 'Ignored Roles', value: ignoredRoValue, inline: true },
        )
        .setFooter({ text: 'Dashboard closes after 10 minutes of inactivity' })
        .setTimestamp();
}

function buildSelectMenu(guildId) {
    return new StringSelectMenuBuilder()
        .setCustomId(`level_cfg_${guildId}`)
        .setPlaceholder('Select a setting to configure...')
        .addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel('XP Curve and Max Level')
                .setDescription('Max level, XP for level 1 and how fast it grows')
                .setValue('curve')
                .setEmoji('📈'),
            new StringSelectMenuOptionBuilder()
                .setLabel('XP Multiplier')
                .setDescription('Double XP events: change how much XP everyone earns')
                .setValue('multiplier')
                .setEmoji('✖️'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Add Booster Role')
                .setDescription('A role that earns extra XP (e.g. boosters get x1.5)')
                .setValue('boost_add')
                .setEmoji('🚀'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Remove Booster Role')
                .setDescription('Take a booster role away')
                .setValue('boost_remove')
                .setEmoji('➖'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Change Level-up Channel')
                .setDescription('Set the channel where level-up notifications are sent')
                .setValue('channel')
                .setEmoji('📢'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Level-up Message')
                .setDescription('Customise the message shown when a user levels up')
                .setValue('message')
                .setEmoji('💬'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Set XP Range')
                .setDescription('Set the minimum and maximum XP rewarded per message')
                .setValue('xp_range')
                .setEmoji('🎲'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Set XP Cooldown')
                .setDescription('Seconds between XP grants for the same user')
                .setValue('xp_cooldown')
                .setEmoji('⏱️'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Add Role Reward')
                .setDescription('Award a role when a user reaches a specific level')
                .setValue('role_reward_add')
                .setEmoji('🏆'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Remove Role Reward')
                .setDescription('Remove a role reward from a specific level')
                .setValue('role_reward_remove')
                .setEmoji('\ud83d\uddd1\ufe0f'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Ignored Channels')
                .setDescription('Toggle channels where XP will not be awarded')
                .setValue('ignore_channels')
                .setEmoji('\ud83d\udeab'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Ignored Roles')
                .setDescription('Toggle roles that will not receive XP')
                .setValue('ignore_roles')
                .setEmoji('\ud83d\udeab'),
        );
}

function buildToolsRow(guildId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`level_cfg_table_${guildId}`).setLabel('Level table').setStyle(ButtonStyle.Primary).setEmoji('📊'),
        new ButtonBuilder().setCustomId(`level_cfg_reset_curve_${guildId}`).setLabel('Reset curve to default').setStyle(ButtonStyle.Secondary).setEmoji('↩️'),
    );
}

function buildButtonRow(cfg, guildId, disabled = false) {
    const announceOn = cfg.announceLevelUp !== false;
    const systemOn = cfg.enabled !== false;
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`level_cfg_toggle_announce_${guildId}`)
            .setLabel('Announcements')
            .setStyle(announceOn ? ButtonStyle.Success : ButtonStyle.Danger)
            .setEmoji('📣')
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId(`level_cfg_toggle_system_${guildId}`)
            .setLabel('Leveling')
            .setStyle(systemOn ? ButtonStyle.Success : ButtonStyle.Danger)
            .setEmoji('⚡')
            .setDisabled(disabled),
    );
}

async function refreshDashboard(rootInteraction, cfg, guildId) {
    const selectMenu = buildSelectMenu(guildId);
    await InteractionHelper.safeEditReply(rootInteraction, {
        embeds: [buildDashboardEmbed(cfg, rootInteraction.guild)],
        components: [
            buildButtonRow(cfg, guildId),
            buildToolsRow(guildId),
            new ActionRowBuilder().addComponents(selectMenu),
        ],
    }).catch(() => {});
}

export default {
    prefixOnly: false,
    async execute(interaction, config, client) {
        try {
            const guildId = interaction.guild.id;
            const cfg = await getLevelingConfig(client, guildId);

            if (!cfg.configured) {
                throw new TitanBotError(
                    'Leveling system not configured',
                    ErrorTypes.CONFIGURATION,
                    'The leveling system has not been set up yet. Run `/levelconfig setup` first to configure it.',
                );
            }

            await startDashboardSession({
                interaction,
                embeds: [buildDashboardEmbed(cfg, interaction.guild)],
                components: [
                    buildButtonRow(cfg, guildId),
                    buildToolsRow(guildId),
                    new ActionRowBuilder().addComponents(buildSelectMenu(guildId)),
                ],
                selectMenuId: `level_cfg_${guildId}`,
                buttonMatcher: (customId) =>
                    customId === `level_cfg_toggle_announce_${guildId}` ||
                    customId === `level_cfg_toggle_system_${guildId}` ||
                    customId === `level_cfg_table_${guildId}` ||
                    customId === `level_cfg_reset_curve_${guildId}`,
                onSelect: async (selectInteraction) => {
                    const selectedOption = selectInteraction.values[0];
                    switch (selectedOption) {
                        case 'curve':
                            await handleCurve(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'multiplier':
                            await handleMultiplier(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'boost_add':
                            await handleBoostAdd(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'boost_remove':
                            await handleBoostRemove(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'channel':
                            await handleChannel(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'message':
                            await handleMessage(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'xp_range':
                            await handleXpRange(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'xp_cooldown':
                            await handleXpCooldown(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'role_reward_add':
                            await handleRoleRewardAdd(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'role_reward_remove':
                            await handleRoleRewardRemove(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'ignore_channels':
                            await handleIgnoreChannels(selectInteraction, interaction, cfg, guildId, client);
                            break;
                        case 'ignore_roles':
                            await handleIgnoreRoles(selectInteraction, interaction, cfg, guildId, client);
                            break;
                    }
                },
                onButton: async (btnInteraction) => {
                    await btnInteraction.deferUpdate().catch(() => null);

                    if (btnInteraction.customId === `level_cfg_table_${guildId}`) {
                        const { chunks, totalXp, maxLevel } = levelTableChunks(cfg);
                        for (let k = 0; k < chunks.length; k++) {
                            await btnInteraction.followUp({
                                content: `${k === 0 ? `📊 **Level table** (max level ${maxLevel}, ${totalXp.toLocaleString('en-US')} XP in total)\n\`+XP\` is what that level costs, \`total\` is all the XP needed to reach it.\n` : ''}\`\`\`\n${chunks[k]}\n\`\`\``,
                                flags: MessageFlags.Ephemeral,
                            });
                        }
                        return;
                    }
                    if (btnInteraction.customId === `level_cfg_reset_curve_${guildId}`) {
                        const moved = await applyCurve(client, guildId, cfg, { maxLevel: DEFAULT_CURVE.maxLevel, baseXp: DEFAULT_CURVE.baseXp, xpGrowth: DEFAULT_CURVE.xpGrowth });
                        await btnInteraction.followUp({
                            embeds: [successEmbed('✅ Curve Reset', `Back to max level **${DEFAULT_CURVE.maxLevel}**, level 1 costs **${DEFAULT_CURVE.baseXp} XP**, +${Math.round((DEFAULT_CURVE.xpGrowth - 1) * 100)}% per level. ${moved} member${moved === 1 ? '' : 's'} moved to their new level.`)],
                            flags: MessageFlags.Ephemeral,
                        });
                        await refreshDashboard(interaction, cfg, guildId);
                        return;
                    }

                    const isAnnounce = btnInteraction.customId === `level_cfg_toggle_announce_${guildId}`;

                    if (isAnnounce) {
                        cfg.announceLevelUp = cfg.announceLevelUp === false;
                        await saveLevelingConfig(client, guildId, cfg);
                        await btnInteraction.followUp({
                            embeds: [
                                successEmbed(
                                    '✅ Announcements Updated',
                                    `Level-up announcements are now **${cfg.announceLevelUp ? 'enabled' : 'disabled'}**.`,
                                ),
                            ],
                            flags: MessageFlags.Ephemeral,
                        });
                    } else {
                        const wasEnabled = cfg.enabled !== false;
                        cfg.enabled = !wasEnabled;
                        await saveLevelingConfig(client, guildId, cfg);
                        await btnInteraction.followUp({
                            embeds: [
                                successEmbed(
                                    '✅ System Updated',
                                    `The leveling system is now **${cfg.enabled ? 'enabled' : 'disabled'}**.${!cfg.enabled ? '\nUsers will not earn XP until the system is re-enabled.' : ''}`,
                                ),
                            ],
                            flags: MessageFlags.Ephemeral,
                        });
                    }

                    await refreshDashboard(interaction, cfg, guildId);
                },
            });
        } catch (error) {
            if (error instanceof TitanBotError) throw error;
            logger.error('Unexpected error in level_dashboard:', error);
            throw new TitanBotError(
                `Level dashboard failed: ${error.message}`,
                ErrorTypes.UNKNOWN,
                'Failed to open the leveling dashboard.',
            );
        }
    },
};

async function handleRoleRewardAdd(selectInteraction, rootInteraction, cfg, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId(`level_cfg_role_reward_add_${guildId}`)
        .setTitle('🏆 Add Role Reward');

    const roleSelect = new RoleSelectMenuBuilder()
        .setCustomId('reward_role')
        .setPlaceholder('Select a role to award...')
        .setMinValues(1)
        .setMaxValues(1)
        .setRequired(true);

    const roleLabel = new LabelBuilder()
        .setLabel('Role to Award')
        .setDescription('This role will be given when the user reaches the level')
        .setRoleSelectMenuComponent(roleSelect);

    const levelInput = new TextInputBuilder()
        .setCustomId('reward_level')
        .setLabel('Level required (1–500)')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('10')
        .setMaxLength(3)
        .setMinLength(1)
        .setRequired(true);

    modal.addLabelComponents(roleLabel);
    modal.addComponents(new ActionRowBuilder().addComponents(levelInput));

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === `level_cfg_role_reward_add_${guildId}` && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const rawLevel = submitted.fields.getTextInputValue('reward_level').trim();
    const level = parseInt(rawLevel, 10);

    if (isNaN(level) || level < 1 || level > 500) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'Level must be a whole number between **1** and **500**.' });
        return;
    }

    const roleId = submitted.fields.getField('reward_role').values[0];

    cfg.roleRewards = cfg.roleRewards ?? {};
    cfg.roleRewards[level] = roleId;
    await saveLevelingConfig(client, guildId, cfg);

    await submitted.reply({
        embeds: [successEmbed('Role Reward Added', `<@&${roleId}> will now be awarded at level **${level}**.`)],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleRoleRewardRemove(selectInteraction, rootInteraction, cfg, guildId, client) {
    const rewards = cfg.roleRewards ?? {};
    const entries = Object.entries(rewards).sort(([a], [b]) => Number(a) - Number(b));

    if (entries.length === 0) {
        await selectInteraction.deferUpdate();
        await replyUserError(selectInteraction, {
            type: ErrorTypes.USER_INPUT,
            message: 'There are no role rewards configured to remove.',
        });
        return;
    }

    const modal = new ModalBuilder()
        .setCustomId(`level_cfg_role_reward_remove_${guildId}`)
        .setTitle('🗑️ Remove Role Reward');

    const infoInput = new TextInputBuilder()
        .setCustomId('current_rewards')
        .setLabel('Current rewards (read-only)')
        .setStyle(TextInputStyle.Paragraph)
        .setValue(entries.map(([lvl, roleId]) => `Level ${lvl}: <@&${roleId}>`).join('\n'))
        .setRequired(false);

    const levelInput = new TextInputBuilder()
        .setCustomId('remove_level')
        .setLabel('Level to remove reward from')
        .setStyle(TextInputStyle.Short)
        .setValue(entries[0][0])
        .setMaxLength(3)
        .setMinLength(1)
        .setRequired(true);

    modal.addComponents(
        new ActionRowBuilder().addComponents(infoInput),
        new ActionRowBuilder().addComponents(levelInput),
    );

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === `level_cfg_role_reward_remove_${guildId}` && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const rawLevel = submitted.fields.getTextInputValue('remove_level').trim();
    const level = parseInt(rawLevel, 10);

    if (isNaN(level) || !cfg.roleRewards?.[level]) {
        await replyUserError(submitted, { type: ErrorTypes.USER_INPUT, message: `No role reward is configured for level **${rawLevel}**.` });
        return;
    }

    delete cfg.roleRewards[level];
    await saveLevelingConfig(client, guildId, cfg);

    await submitted.reply({
        embeds: [successEmbed('Role Reward Removed', `The role reward for level **${level}** has been removed.`)],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleChannel(selectInteraction, rootInteraction, cfg, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId(`level_cfg_channel_modal_${guildId}`)
        .setTitle('\ud83d\udce2 Change Level-up Channel');

    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('levelup_channel')
        .setPlaceholder('Select a text channel...')
        .setMinValues(1)
        .setMaxValues(1)
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true);

    const channelLabel = new LabelBuilder()
        .setLabel('Level-up Channel')
        .setDescription('Channel where level-up notifications will be sent')
        .setChannelSelectMenuComponent(channelSelect);

    modal.addLabelComponents(channelLabel);

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === `level_cfg_channel_modal_${guildId}` && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const channelId = submitted.fields.getField('levelup_channel').values[0];
    const channel = selectInteraction.guild.channels.cache.get(channelId);

    if (channel && !botHasPermission(channel, ['SendMessages', 'EmbedLinks'])) {
        await replyUserError(submitted, { type: ErrorTypes.PERMISSION, message: `I need **SendMessages** and **EmbedLinks** permissions in ${channel} to send level-up notifications.` });
        return;
    }

    cfg.levelUpChannel = channelId;
    await saveLevelingConfig(client, guildId, cfg);

    await submitted.reply({
        embeds: [successEmbed('\u2705 Channel Updated', `Level-up notifications will now be sent in ${channel ??`<#${channelId}>`}.`)],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleIgnoreChannels(selectInteraction, rootInteraction, cfg, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId(`level_cfg_ignore_channels_${guildId}`)
        .setTitle('\ud83d\udeab Ignored Channels');

    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('ignore_channel')
        .setPlaceholder('Select channels to toggle...')
        .setMinValues(1)
        .setMaxValues(10)
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true);

    const channelLabel = new LabelBuilder()
        .setLabel('Toggle Ignored Channels')
        .setDescription('Selected channels will be toggled — XP will not be awarded in them')
        .setChannelSelectMenuComponent(channelSelect);

    modal.addLabelComponents(channelLabel);

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === `level_cfg_ignore_channels_${guildId}` && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const selectedIds = submitted.fields.getField('ignore_channel').values;
    const ignoreSet = new Set(cfg.ignoredChannels ?? []);

    for (const id of selectedIds) {
        if (ignoreSet.has(id)) {
            ignoreSet.delete(id);
        } else {
            ignoreSet.add(id);
        }
    }

    cfg.ignoredChannels = Array.from(ignoreSet);
    await saveLevelingConfig(client, guildId, cfg);

    const list = cfg.ignoredChannels.length > 0
        ? cfg.ignoredChannels.map(id => `<#${id}>`).join(',')
        : '`None`';

    await submitted.reply({
        embeds: [successEmbed('\u2705 Ignored Channels Updated', `XP will not be awarded in: ${list}`)],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleIgnoreRoles(selectInteraction, rootInteraction, cfg, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId(`level_cfg_ignore_roles_${guildId}`)
        .setTitle('\ud83d\udeab Ignored Roles');

    const roleSelect = new RoleSelectMenuBuilder()
        .setCustomId('ignore_role')
        .setPlaceholder('Select roles to toggle...')
        .setMinValues(1)
        .setMaxValues(10)
        .setRequired(true);

    const roleLabel = new LabelBuilder()
        .setLabel('Toggle Ignored Roles')
        .setDescription('Selected roles will be toggled — members with them will not earn XP')
        .setRoleSelectMenuComponent(roleSelect);

    modal.addLabelComponents(roleLabel);

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === `level_cfg_ignore_roles_${guildId}` && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const selectedIds = submitted.fields.getField('ignore_role').values;
    const ignoreSet = new Set(cfg.ignoredRoles ?? []);

    for (const id of selectedIds) {
        if (ignoreSet.has(id)) {
            ignoreSet.delete(id);
        } else {
            ignoreSet.add(id);
        }
    }

    cfg.ignoredRoles = Array.from(ignoreSet);
    await saveLevelingConfig(client, guildId, cfg);

    const list = cfg.ignoredRoles.length > 0
        ? cfg.ignoredRoles.map(id => `<@&${id}>`).join(',')
        : '`None`';

    await submitted.reply({
        embeds: [successEmbed('\u2705 Ignored Roles Updated', `These roles will not earn XP: ${list}`)],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleMessage(selectInteraction, rootInteraction, cfg, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('level_cfg_message')
        .setTitle('💬 Edit Level-up Message')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('message_input')
                    .setLabel('Message ({user} and {level} are available)')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(cfg.levelUpMessage || '{user} has leveled up to level {level}!')
                    .setMaxLength(500)
                    .setMinLength(1)
                    .setRequired(true)
                    .setPlaceholder('{user} has leveled up to level {level}!'),
            ),
        );

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i =>
                i.customId === 'level_cfg_message' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newMessage = submitted.fields.getTextInputValue('message_input').trim();

    if (!newMessage.includes('{user}') && !newMessage.includes('{level}')) {
        logger.warn(
            `Level-up message set without {user} or {level} placeholders in guild ${guildId}`,
        );
    }

    cfg.levelUpMessage = newMessage;
    await saveLevelingConfig(client, guildId, cfg);

    const preview = newMessage.replace('{user}', '@User').replace('{level}', '5');

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Message Updated',
                `Level-up message saved.\n**Preview:** ${preview}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleXpRange(selectInteraction, rootInteraction, cfg, guildId, client) {
    const currentMin = cfg.xpRange?.min ?? cfg.xpPerMessage?.min ?? 15;
    const currentMax = cfg.xpRange?.max ?? cfg.xpPerMessage?.max ?? 25;

    const modal = new ModalBuilder()
        .setCustomId('level_cfg_xp_range')
        .setTitle('Set XP Range per Message')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('xp_min_input')
                    .setLabel('Minimum XP (1–500)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(String(currentMin))
                    .setMaxLength(3)
                    .setMinLength(1)
                    .setRequired(true)
                    .setPlaceholder('15'),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('xp_max_input')
                    .setLabel('Maximum XP (1–500)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(String(currentMax))
                    .setMaxLength(3)
                    .setMinLength(1)
                    .setRequired(true)
                    .setPlaceholder('25'),
            ),
        );

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i =>
                i.customId === 'level_cfg_xp_range' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const rawMin = submitted.fields.getTextInputValue('xp_min_input').trim();
    const rawMax = submitted.fields.getTextInputValue('xp_max_input').trim();
    const newMin = parseInt(rawMin, 10);
    const newMax = parseInt(rawMax, 10);

    if (isNaN(newMin) || isNaN(newMax) || newMin < 1 || newMax < 1 || newMin > 500 || newMax > 500) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'Both XP values must be whole numbers between **1** and **500**.' });
        return;
    }

    if (newMin > newMax) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'Minimum XP cannot be greater than maximum XP.' });
        return;
    }

    cfg.xpRange = { min: newMin, max: newMax };
    await saveLevelingConfig(client, guildId, cfg);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ XP Range Updated',
                `Users will now earn between **${newMin}** and **${newMax}** XP per message.`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleXpCooldown(selectInteraction, rootInteraction, cfg, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('level_cfg_cooldown')
        .setTitle('⏱️ Set XP Cooldown')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('cooldown_input')
                    .setLabel('Cooldown in seconds (0–3600)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(String(cfg.xpCooldown ?? 60))
                    .setMaxLength(4)
                    .setMinLength(1)
                    .setRequired(true)
                    .setPlaceholder('60'),
            ),
        );

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i =>
                i.customId === 'level_cfg_cooldown' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const raw = submitted.fields.getTextInputValue('cooldown_input').trim();
    const newCooldown = parseInt(raw, 10);

    if (isNaN(newCooldown) || newCooldown < 0 || newCooldown > 3600) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'Cooldown must be a whole number between **0** and **3600** seconds.' });
        return;
    }

    cfg.xpCooldown = newCooldown;
    await saveLevelingConfig(client, guildId, cfg);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Cooldown Updated',
                `XP cooldown set to **${newCooldown} second${newCooldown !== 1 ? 's' : ''}**.${newCooldown === 0 ? '\n> ⚠️ A cooldown of 0 means XP is granted on every message.' : ''}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleCurve(selectInteraction, rootInteraction, cfg, guildId, client) {
    const c = curveOf(cfg);
    const id = `level_cfg_curve_${guildId}`;
    const field = (cid, label, value, ph) => new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId(cid).setLabel(label).setStyle(TextInputStyle.Short).setValue(String(value)).setMaxLength(6).setRequired(true).setPlaceholder(ph),
    );
    await selectInteraction.showModal(new ModalBuilder().setCustomId(id).setTitle('📈 XP Curve and Max Level').addComponents(
        field('max_level', 'Max level (1–1000)', c.maxLevel, '60'),
        field('base_xp', 'XP needed for level 1', c.baseXp, '50'),
        field('growth', 'Each level costs this % more (0–50)', Math.round((c.xpGrowth - 1) * 1000) / 10, '7'),
    ));
    const submitted = await selectInteraction.awaitModalSubmit({ filter: (i) => i.customId === id && i.user.id === selectInteraction.user.id, time: 120_000 }).catch(() => null);
    if (!submitted) return;

    const num = (k) => Number(String(submitted.fields.getTextInputValue(k)).replace(',', '.').trim());
    const maxLevel = Math.floor(num('max_level')), baseXp = Math.floor(num('base_xp')), growth = num('growth');
    if (!(maxLevel >= 1 && maxLevel <= 1000) || !(baseXp >= 1 && baseXp <= 100000) || !(growth >= 0 && growth <= 50)) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'Max level must be 1–1000, level 1 cost 1–100000 and growth 0–50 (%).' });
        return;
    }
    await submitted.deferReply({ flags: MessageFlags.Ephemeral });
    const moved = await applyCurve(client, guildId, cfg, { maxLevel, baseXp, xpGrowth: 1 + growth / 100 });
    await submitted.editReply({
        embeds: [successEmbed('✅ XP Curve Updated', `Max level **${maxLevel}** · level 1 costs **${baseXp} XP** · each level costs **${growth}%** more.\n${moved} member${moved === 1 ? '' : 's'} moved to their new level (total XP is kept). Press **Level table** to see every level.`)],
    });
    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleMultiplier(selectInteraction, rootInteraction, cfg, guildId, client) {
    const id = `level_cfg_mult_${guildId}`;
    await selectInteraction.showModal(new ModalBuilder().setCustomId(id).setTitle('✖️ XP Multiplier').addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('mult').setLabel('Multiplier (0.1–10, 1 = normal, 2 = double)').setStyle(TextInputStyle.Short)
                .setValue(String(cfg.xpMultiplier ?? 1)).setMaxLength(5).setRequired(true).setPlaceholder('2'),
        ),
    ));
    const submitted = await selectInteraction.awaitModalSubmit({ filter: (i) => i.customId === id && i.user.id === selectInteraction.user.id, time: 120_000 }).catch(() => null);
    if (!submitted) return;
    const m = Number(String(submitted.fields.getTextInputValue('mult')).replace(',', '.').trim());
    if (!(m >= 0.1 && m <= 10)) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'The multiplier must be a number from **0.1** to **10**.' });
        return;
    }
    cfg.xpMultiplier = Math.round(m * 100) / 100;
    await saveLevelingConfig(client, guildId, cfg);
    await submitted.reply({ embeds: [successEmbed('✅ Multiplier Updated', cfg.xpMultiplier === 1 ? 'XP is back to normal.' : `Everyone now earns **×${cfg.xpMultiplier}** XP per message.`)], flags: MessageFlags.Ephemeral });
    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleBoostAdd(selectInteraction, rootInteraction, cfg, guildId, client) {
    const id = `level_cfg_boost_add_${guildId}`;
    const roleSelect = new RoleSelectMenuBuilder().setCustomId('boost_role').setPlaceholder('Select a role...').setMinValues(1).setMaxValues(1).setRequired(true);
    await selectInteraction.showModal(new ModalBuilder().setCustomId(id).setTitle('🚀 Add Booster Role')
        .addLabelComponents(new LabelBuilder().setLabel('Role').setDescription('Members with this role earn extra XP').setRoleSelectMenuComponent(roleSelect))
        .addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('boost_mult').setLabel('Multiplier (1.1–10, 1.5 = 50% more)').setStyle(TextInputStyle.Short).setMaxLength(5).setRequired(true).setPlaceholder('1.5'),
        )));
    const submitted = await selectInteraction.awaitModalSubmit({ filter: (i) => i.customId === id && i.user.id === selectInteraction.user.id, time: 120_000 }).catch(() => null);
    if (!submitted) return;
    const m = Number(String(submitted.fields.getTextInputValue('boost_mult')).replace(',', '.').trim());
    if (!(m > 1 && m <= 10)) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'The booster multiplier must be above **1** and at most **10** (like 1.5).' });
        return;
    }
    const roleId = submitted.fields.getField('boost_role').values[0];
    if (Object.keys(cfg.roleBoosts ?? {}).length >= 10 && !cfg.roleBoosts?.[roleId]) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'You can have up to **10** booster roles.' });
        return;
    }
    cfg.roleBoosts = { ...(cfg.roleBoosts ?? {}), [roleId]: Math.round(m * 100) / 100 };
    await saveLevelingConfig(client, guildId, cfg);
    await submitted.reply({ embeds: [successEmbed('✅ Booster Role Added', `Members with <@&${roleId}> now earn **×${cfg.roleBoosts[roleId]}** XP. If someone has several booster roles, only the best one counts.`)], flags: MessageFlags.Ephemeral });
    await refreshDashboard(rootInteraction, cfg, guildId);
}

async function handleBoostRemove(selectInteraction, rootInteraction, cfg, guildId, client) {
    if (!Object.keys(cfg.roleBoosts ?? {}).length) {
        await selectInteraction.deferUpdate();
        await replyUserError(selectInteraction, { type: ErrorTypes.USER_INPUT, message: 'There are no booster roles to remove.' });
        return;
    }
    const id = `level_cfg_boost_rm_${guildId}`;
    const roleSelect = new RoleSelectMenuBuilder().setCustomId('boost_role').setPlaceholder('Select booster roles to remove...').setMinValues(1).setMaxValues(10).setRequired(true);
    await selectInteraction.showModal(new ModalBuilder().setCustomId(id).setTitle('➖ Remove Booster Role')
        .addLabelComponents(new LabelBuilder().setLabel('Booster roles').setDescription('Pick the booster roles to remove').setRoleSelectMenuComponent(roleSelect)));
    const submitted = await selectInteraction.awaitModalSubmit({ filter: (i) => i.customId === id && i.user.id === selectInteraction.user.id, time: 120_000 }).catch(() => null);
    if (!submitted) return;
    const ids = submitted.fields.getField('boost_role').values;
    const removed = ids.filter((r) => cfg.roleBoosts?.[r]);
    for (const r of removed) delete cfg.roleBoosts[r];
    await saveLevelingConfig(client, guildId, cfg);
    await submitted.reply({ embeds: [successEmbed(removed.length ? '✅ Booster Roles Removed' : 'Nothing removed', removed.length ? removed.map((r) => `<@&${r}>`).join(', ') : 'None of the roles you picked were booster roles.')], flags: MessageFlags.Ephemeral });
    await refreshDashboard(rootInteraction, cfg, guildId);
}
