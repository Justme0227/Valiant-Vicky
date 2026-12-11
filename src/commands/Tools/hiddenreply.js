import {
    ChannelType,
    ComponentType,
    MessageFlags,
    PermissionFlagsBits,
    SlashCommandBuilder,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import {
    buildRows,
    handleManager,
    loadHiddenMessage,
    renderManager,
    saveHiddenMessage,
} from '../../utils/hiddenComponents.js';

const IDLE_MS = 14 * 60_000;
const ignorable = (e) => [10062, 40060].includes(e?.code);

function parseTarget(text, fallbackChannelId) {
    const clean = String(text ?? '').trim();
    const link = clean.match(/channels\/(\d+)\/(\d+)\/(\d+)/);
    if (link) return { guildId: link[1], channelId: link[2], messageId: link[3] };
    if (/^\d{15,22}$/.test(clean)) return { guildId: null, channelId: fallbackChannelId, messageId: clean };
    return null;
}

const note = (content) => ({ content, flags: MessageFlags.Ephemeral });

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('hiddenreply')
        .setDescription('Edit the hidden messages (and buttons/menus) of a message made with the embed builder')
        .addStringOption((o) => o
            .setName('message')
            .setDescription('Link to the message (right-click it → Copy Message Link), or its ID')
            .setRequired(true))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .setDMPermission(false),

    async execute(interaction, _config, client) {
        try {
            const target = parseTarget(interaction.options.getString('message'), interaction.channelId);
            if (!target) return await interaction.reply(note('❌ I couldn\'t read that. Right-click the message → **Copy Message Link** and paste it here.'));
            if (target.guildId && target.guildId !== interaction.guildId) return await interaction.reply(note('❌ That message is from a different server.'));

            const channel = await interaction.guild.channels.fetch(target.channelId).catch(() => null);
            if (!channel?.isTextBased?.() || channel.type === ChannelType.DM) return await interaction.reply(note('❌ I can\'t find that message\'s channel.'));
            if (!channel.permissionsFor(interaction.member)?.has(PermissionFlagsBits.ViewChannel)) return await interaction.reply(note('❌ You can\'t see that channel.'));
            const message = await channel.messages.fetch(target.messageId).catch(() => null);
            if (!message) return await interaction.reply(note('❌ I couldn\'t find that message. Check the link.'));
            if (message.author.id !== client.user.id) return await interaction.reply(note('❌ I can only edit messages that **I** posted.'));

            const saved = await loadHiddenMessage(client, interaction.guildId, message.id);
            const sid = interaction.id;
            const isV2 = message.flags.has(MessageFlags.IsComponentsV2);

            // Saves the change and updates the buttons/menus on the real message
            const apply = async () => {
                await saveHiddenMessage(client, interaction.guildId, message.id, channel.id, ctx.items);
                const rows = buildRows(ctx.items);
                if (isV2) {
                    const keep = message.components.filter((c) => c.type !== ComponentType.ActionRow).map((c) => c.toJSON());
                    await message.edit({ components: [...keep, ...rows], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
                } else {
                    await message.edit({ components: rows, allowedMentions: { parse: [] } });
                }
            };

            const ctx = {
                prefix: `hr:${sid}`,
                format: 'embed',
                items: saved?.items ?? [],
                state: { selected: null, option: null },
                status: saved ? null : 'ℹ️ This message has no buttons or menus yet. Add some below!',
                title: 'Hidden messages',
                backLabel: 'Close',
                onChange: apply,
                touch: () => {},
            };

            const response = await interaction.reply({ ...renderManager(ctx), flags: MessageFlags.Ephemeral, withResponse: true });
            const panel = response.resource.message;
            const collector = panel.createMessageComponentCollector({
                idle: IDLE_MS,
                filter: (i) => i.user.id === interaction.user.id && i.customId.startsWith(`hr:${sid}:`),
            });
            collector.on('collect', async (i) => {
                try {
                    const result = await handleManager(ctx, i, i.customId);
                    if (result === 'back') {
                        collector.stop('closed');
                        await i.update({ content: '✅ Closed.', embeds: [], components: [] });
                    }
                } catch (error) {
                    if (ignorable(error)) return;
                    logger.error('[HiddenReply] action failed:', error);
                    const payload = note('❌ That failed. Please try again.');
                    if (i.deferred || i.replied) await i.followUp(payload).catch(() => {});
                    else await i.reply(payload).catch(() => {});
                }
            });
            collector.on('end', (_c, reason) => {
                if (reason === 'idle') interaction.deleteReply().catch(() => {});
            });
        } catch (error) {
            logger.error('[HiddenReply] failed:', error);
            const payload = note('❌ Something went wrong. Please try again.');
            if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
            else await interaction.reply(payload).catch(() => {});
        }
    },
};
