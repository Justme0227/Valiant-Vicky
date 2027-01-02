import { ChannelType, EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { ACTION_LIMIT, WINDOW_HOURS, getAntiNuke, saveAntiNuke } from '../../utils/antiNuke.js';
import { hasOwnerPower } from '../../utils/ownerAccess.js';
import { RichEmbed } from '../../utils/richEmbed.js';

const note = (title, description, color = 0x57f287, fields = []) => ({
    embeds: [new RichEmbed().setColor(color).setTitle(title).setDescription(description).addFields(fields).setTimestamp()],
    allowedMentions: { parse: [] },
});

export default {
    data: new SlashCommandBuilder()
        .setName('antinuke')
        .setDescription('Raid protection: bot-add lock and ban/kick limits (server owner only)')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false)
        .addSubcommand((s) => s
            .setName('whitelist-add')
            .setDescription('Let an admin ban and kick without the limit')
            .addUserOption((o) => o.setName('user').setDescription('Admin to whitelist').setRequired(true)))
        .addSubcommand((s) => s
            .setName('whitelist-remove')
            .setDescription('Put an admin back under the ban/kick limit')
            .addUserOption((o) => o.setName('user').setDescription('Admin to remove').setRequired(true)))
        .addSubcommand((s) => s
            .setName('whitelist-list')
            .setDescription('See who is whitelisted'))
        .addSubcommand((s) => s
            .setName('logchannel')
            .setDescription('Where anti-nuke alerts are sent')
            .addChannelOption((o) => o.setName('channel').setDescription('Alert channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
        .addSubcommand((s) => s
            .setName('status')
            .setDescription('Show how the protection is set up')),

    async execute(interaction) {
        try {
            if (!hasOwnerPower(interaction.user.id, interaction.guild)) {
                return await interaction.reply({ ...note('🔒 Owner only', 'Only the **server owner** can change anti-nuke settings.', 0xed4245), flags: MessageFlags.Ephemeral });
            }
            const client = interaction.client;
            const guildId = interaction.guildId;
            const sub = interaction.options.getSubcommand();
            const settings = await getAntiNuke(client, guildId);
            const reply = (payload) => interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });

            if (sub === 'whitelist-add' || sub === 'whitelist-remove') {
                const user = interaction.options.getUser('user');
                if (sub === 'whitelist-add') {
                    if (user.bot) return await reply(note('❌ Not allowed', '🤖 Bots don\'t need whitelisting.', 0xed4245));
                    if (!settings.whitelist.includes(user.id)) settings.whitelist.push(user.id);
                    await saveAntiNuke(client, guildId, settings);
                    return await reply(note('✅ Whitelisted', `🛡️ ${user} can now ban and kick without the limit.`));
                }
                settings.whitelist = settings.whitelist.filter((id) => id !== user.id);
                await saveAntiNuke(client, guildId, settings);
                return await reply(note('🧹 Removed from whitelist', `${user} is back under the limit of **${ACTION_LIMIT}** bans and **${ACTION_LIMIT}** kicks per ${WINDOW_HOURS}h.`));
            }

            if (sub === 'whitelist-list') {
                return await reply(note('📋 Whitelisted admins', settings.whitelist.length ? settings.whitelist.map((id) => `• <@${id}>`).join('\n') : 'Nobody is whitelisted yet.', 0x5865f2));
            }

            if (sub === 'logchannel') {
                const channel = interaction.options.getChannel('channel');
                settings.logChannelId = channel.id;
                await saveAntiNuke(client, guildId, settings);
                return await reply(note('📣 Alert channel set', `Anti-nuke alerts will go to ${channel}.`));
            }

            // status
            return await reply(note('🛡️ Anti-nuke status', 'Protection is **on**.', 0x5865f2, [
                { name: '🤖 Bots', value: 'Only the server owner can add bots. Any other bot is kicked.' },
                { name: '🔨 Limits', value: `Admins may ban **${ACTION_LIMIT}** and kick **${ACTION_LIMIT}** members per ${WINDOW_HOURS}h. The next one gets them kicked (and a ban is undone).` },
                { name: '✅ Whitelist', value: settings.whitelist.length ? settings.whitelist.map((id) => `<@${id}>`).join(', ') : 'Nobody' },
                { name: '📣 Alerts', value: settings.logChannelId ? `<#${settings.logChannelId}>` : 'No channel set (you still get a DM)' },
            ]));
        } catch (error) {
            logger.error('[AntiNuke] command failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
