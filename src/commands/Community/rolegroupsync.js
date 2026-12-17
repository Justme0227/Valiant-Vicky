import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { RichEmbed } from '../../utils/richEmbed.js';
import { canManageRole, getGroups, isSyncingAll, syncAllMembers } from '../../utils/roleGroups.js';

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('rolegroupsync')
        .setDescription('Sync EVERY member with your role groups (gives or removes parent roles for everyone)')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false),

    async execute(interaction) {
        const guild = interaction.guild;
        try {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
                return await interaction.reply({ content: '🔒 Only administrators can use this.', flags: MessageFlags.Ephemeral });
            }
            if (isSyncingAll(guild.id)) {
                return await interaction.reply({ content: '⏳ A sync is already running in this server. Wait for it to finish.', flags: MessageFlags.Ephemeral });
            }
            const groups = await getGroups(interaction.client, guild.id);
            if (!Object.keys(groups).length) {
                return await interaction.reply({ content: 'ℹ️ No role groups yet. Set some up with `/rolegroups` first.', flags: MessageFlags.Ephemeral });
            }

            await interaction.reply({ content: '🔄 Syncing every member… this can take a few minutes on a big server.', flags: MessageFlags.Ephemeral });
            const result = await syncAllMembers(guild, groups, (done, total) =>
                interaction.editReply({ content: `🔄 Syncing every member… ${done}/${total}` }));

            const parentIds = [...new Set(Object.values(groups).flat())];
            const stuck = parentIds.filter((id) => guild.roles.cache.has(id) && !canManageRole(guild, guild.roles.cache.get(id)));
            const embed = new RichEmbed()
                .setColor(0x2ecc71)
                .setTitle('🔄 Role groups synced')
                .setDescription([
                    `👥 Members checked: **${result.total}**`,
                    `✏️ Members updated: **${result.changed}**`,
                    `➕ Roles given: **${result.added}**`,
                    `➖ Roles removed: **${result.removed}**`,
                    result.failed ? `⚠️ Failed: **${result.failed}**` : '',
                    stuck.length ? `\n⚠️ I can't manage ${stuck.map((id) => `<@&${id}>`).join(' ')}. Move my role above it in Server Settings → Roles.` : '',
                ].filter(Boolean).join('\n'));
            return await interaction.editReply({ content: '', embeds: [embed], allowedMentions: { parse: [] } });
        } catch (error) {
            logger.error('[RoleGroups] /rolegroupsync failed:', error);
            const payload = { content: '❌ The sync failed. Please try again.', flags: MessageFlags.Ephemeral };
            return (interaction.replied || interaction.deferred ? interaction.editReply({ content: payload.content }) : interaction.reply(payload)).catch(() => {});
        }
    },
};
