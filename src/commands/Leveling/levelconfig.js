import { getColor } from '../../config/bot.js';
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { getLevelingConfig, saveLevelingConfig, saveUserLevelData, getLevelFromXp, getXpForLevel, calculateTotalXp, curveOf } from '../../services/leveling/leveling.js';
import { botHasPermission } from '../../utils/permissionGuard.js';
import { TitanBotError, ErrorTypes, replyUserError } from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { Mutex } from '../../utils/mutex.js';
import { getUserLevelKey } from '../../utils/database/keys.js';
import levelDashboard from './modules/level_dashboard.js';

export default {
    data: new SlashCommandBuilder()
        .setName('levelconfig')
        .setDescription('Manage the leveling system (setup, dashboard, XP curve)')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setDMPermission(false)
        .addSubcommand((subcommand) =>
            subcommand
                .setName('setup')
                .setDescription('Set up the leveling system — this also enables it')
                .addChannelOption((option) =>
                    option
                        .setName('channel')
                        .setDescription('Channel to send level-up notifications in')
                        .addChannelTypes(ChannelType.GuildText)
                        .setRequired(true),
                )
                .addIntegerOption((option) =>
                    option
                        .setName('xp_min')
                        .setDescription('Minimum XP awarded per message (default: 15)')
                        .setMinValue(1)
                        .setMaxValue(500)
                        .setRequired(false),
                )
                .addIntegerOption((option) =>
                    option
                        .setName('xp_max')
                        .setDescription('Maximum XP awarded per message (default: 25)')
                        .setMinValue(1)
                        .setMaxValue(500)
                        .setRequired(false),
                )
                .addStringOption((option) =>
                    option
                        .setName('message')
                        .setDescription(
                            'Level-up message. Use {user} and {level} as placeholders (default provided)',
                        )
                        .setMaxLength(500)
                        .setRequired(false),
                )
                .addIntegerOption((option) =>
                    option
                        .setName('xp_cooldown')
                        .setDescription('Seconds between XP grants per user (default: 60)')
                        .setMinValue(0)
                        .setMaxValue(3600)
                        .setRequired(false),
                ),
        )
        .addSubcommand((subcommand) =>
            subcommand
                .setName('curve')
                .setDescription('Set the max level and how much XP each level needs')
                .addIntegerOption((o) => o.setName('max_level').setDescription('Highest level members can reach (default 60)').setMinValue(1).setMaxValue(1000).setRequired(false))
                .addIntegerOption((o) => o.setName('base_xp').setDescription('XP needed for level 1 (default 50)').setMinValue(1).setMaxValue(100000).setRequired(false))
                .addNumberOption((o) => o.setName('growth_percent').setDescription('How much more each level costs than the last, in % (default 7)').setMinValue(0).setMaxValue(50).setRequired(false)),
        )
        .addSubcommand((subcommand) =>
            subcommand
                .setName('dashboard')
                .setDescription('Open the interactive leveling configuration dashboard'),
        ),
    category: 'Leveling',

    async execute(interaction, config, client) {
        const deferred = await InteractionHelper.safeDefer(interaction, {
            flags: MessageFlags.Ephemeral,
        });
        if (!deferred) return;

        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            return await replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'You need the **Manage Server** permission to use this command.' });
        }

        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'dashboard') {
            return levelDashboard.execute(interaction, config, client);
        }

        if (subcommand === 'curve') {
            const existing = await getLevelingConfig(client, interaction.guildId);
            if (!existing.configured) {
                return await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Set the leveling system up first with `/levelconfig setup`.' });
            }
            const cur = curveOf(existing);
            const growthIn = interaction.options.getNumber('growth_percent');
            const next = {
                ...existing,
                maxLevel: interaction.options.getInteger('max_level') ?? cur.maxLevel,
                baseXp: interaction.options.getInteger('base_xp') ?? cur.baseXp,
                xpGrowth: growthIn === null ? cur.xpGrowth : 1 + growthIn / 100,
            };
            await saveLevelingConfig(client, interaction.guildId, next);

            // Everyone keeps their total XP; their level is worked out again on the new curve
            let moved = 0;
            const keys = (await client.db.list(`guild:${interaction.guildId}:leveling:users:`)) ?? [];
            for (const key of keys) {
                const userId = key.split(':').pop();
                await Mutex.runExclusive(`leveling:${interaction.guildId}:${userId}`, async () => {
                    const row = await client.db.get(getUserLevelKey(interaction.guildId, userId));
                    if (!row) return;
                    const total = Math.max(0, Math.floor(row.totalXp || 0));
                    const res = getLevelFromXp(total, next);
                    if (res.level !== row.level || res.currentXp !== row.xp) {
                        await saveUserLevelData(client, interaction.guildId, userId, { ...row, level: res.level, xp: res.currentXp, totalXp: total });
                        moved++;
                    }
                });
            }

            const c = curveOf(next);
            const marks = [...new Set([1, 5, 10, 20, 30, 40, 50, c.maxLevel].filter((l) => l >= 1 && l <= c.maxLevel))];
            const lines = marks.map((l) => `Level ${l}: **${getXpForLevel(l - 1, c).toLocaleString('en-US')}** XP`);
            return await InteractionHelper.safeEditReply(interaction, {
                embeds: [
                    createEmbed({
                        title: 'XP Curve Updated',
                        description:
                            `**Max level:** ${c.maxLevel}\n**Level 1 costs:** ${c.baseXp} XP\n**Each level costs:** ${(Math.round((c.xpGrowth - 1) * 1000) / 10)}% more than the last\n\n` +
                            `${lines.join('\n')}\n\n**Total XP to reach max:** ${calculateTotalXp(c.maxLevel, 0, c).toLocaleString('en-US')}\n` +
                            `${moved} member${moved === 1 ? '' : 's'} moved to their new level (their total XP is kept).`,
                        color: 'success',
                    }),
                ],
            });
        }

        if (subcommand === 'setup') {
            const channel = interaction.options.getChannel('channel');
            const xpMin = interaction.options.getInteger('xp_min') ?? 15;
            const xpMax = interaction.options.getInteger('xp_max') ?? 25;
            const message =
                interaction.options.getString('message') ??
                '{user} has leveled up to level {level}!';
            const xpCooldown = interaction.options.getInteger('xp_cooldown') ?? 60;

            if (xpMin > xpMax) {
                return await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: `Minimum XP (**${xpMin}**) cannot be greater than maximum XP (**${xpMax}**).` });
            }

            if (!botHasPermission(channel, ['SendMessages', 'EmbedLinks'])) {
                throw new TitanBotError(
                    'Bot missing permissions in the specified channel',
                    ErrorTypes.PERMISSION,
                    `I need **SendMessages** and **EmbedLinks** permissions in ${channel} to send level-up notifications.`,
                );
            }

            const existingConfig = await getLevelingConfig(client, interaction.guildId);

            if (existingConfig.configured) {
                return await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: `The leveling system is already set up on this server (level-up notifications go to <#${existingConfig.levelUpChannel}>).\n\nUse \`/levelconfig dashboard\` to adjust any settings.` });
            }

            const newConfig = {
                ...existingConfig,
                configured: true,
                enabled: true,
                levelUpChannel: channel.id,
                xpRange: { min: xpMin, max: xpMax },
                xpCooldown: xpCooldown,
                levelUpMessage: message,
                announceLevelUp: true,
            };

            await saveLevelingConfig(client, interaction.guildId, newConfig);

            logger.info(`Leveling system set up in guild ${interaction.guildId}`, {
                channelId: channel.id,
                xpMin,
                xpMax,
                xpCooldown,
                userId: interaction.user.id,
            });

            return await InteractionHelper.safeEditReply(interaction, {
                embeds: [
                    createEmbed({
                        title: 'Leveling System Set Up',
                        description:
                            `The leveling system is now **enabled** and ready to go.\n\n` +
                            `**Level-up Channel:** ${channel}\n` +
                            `**XP per Message:** ${xpMin} – ${xpMax}\n` +
                            `**XP Cooldown:** ${xpCooldown}s\n` +
                            `**Level-up Message:** \`${message}\`\n\n` +
                            `Use \`/levelconfig dashboard\` to adjust any of these settings at any time.`,
                        color: 'success',
                    }),
                ],
            });
        }
    },
};