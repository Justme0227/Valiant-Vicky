import {
    ChannelType,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    SlashCommandBuilder,
    TextInputStyle,
} from 'discord.js';
import { logEvent } from '../../utils/moderation.js';
import { logger } from '../../utils/logger.js';
import { RichEmbed } from '../../utils/richEmbed.js';
import { rehostImages } from '../../utils/imageHost.js';
import { DEFAULT_COLOR, input, isUrl, note, parseColor, reupload } from './say.js';

const MODAL_WAIT_MS = 15 * 60_000;
const TEXT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread];

/** Understands a message link (https://discord.com/channels/guild/channel/message) or a plain message ID. */
function parseTarget(text, fallbackChannelId) {
    const clean = String(text ?? '').trim();
    const link = clean.match(/channels\/(\d+)\/(\d+)\/(\d+)/);
    if (link) return { guildId: link[1], channelId: link[2], messageId: link[3] };
    if (/^\d{15,22}$/.test(clean)) return { guildId: null, channelId: fallbackChannelId, messageId: clean };
    return null;
}

const hex = (n) => `#${Number(n).toString(16).padStart(6, '0').toUpperCase()}`;
const prefill = (field, value, max) => {
    if (value) field.components[0].setValue(String(value).slice(0, max));
    return field;
};

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('sayedit')
        .setDescription('Edit a message or embed the bot posted (for example with /say)')
        .addStringOption((o) => o
            .setName('message')
            .setDescription('Link to the message (right-click it → Copy Message Link), or its ID')
            .setRequired(true))
        .addAttachmentOption((o) => o.setName('image').setDescription('Replace the big image of the embed'))
        .addAttachmentOption((o) => o.setName('thumbnail').setDescription('Replace the small corner image of the embed'))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .setDMPermission(false),
    category: 'moderation',
    abuseProtection: { maxAttempts: 8, windowMs: 60_000 },

    async execute(interaction, _config, client) {
        let submit = null;
        const fail = (text) => interaction.reply({ ...note('❌ Can\'t do that', text, 0xed4245), flags: MessageFlags.Ephemeral });

        try {
            const target = parseTarget(interaction.options.getString('message'), interaction.channelId);
            if (!target) return await fail('I couldn\'t read that. Right-click the message → **Copy Message Link** and paste it here.');
            if (target.guildId && target.guildId !== interaction.guildId) return await fail('That message is from a different server.');

            const channel = await interaction.guild.channels.fetch(target.channelId).catch(() => null);
            if (!channel || !TEXT_TYPES.includes(channel.type)) return await fail('I can\'t find that message\'s channel.');
            if (!channel.permissionsFor(interaction.member)?.has(PermissionFlagsBits.ViewChannel)) return await fail('You can\'t see that channel.');
            const message = await channel.messages.fetch(target.messageId).catch(() => null);
            if (!message) return await fail('I couldn\'t find that message. Check the link.');
            if (message.author.id !== client.user.id) return await fail('I can only edit messages that **I** posted.');

            const oldEmbed = message.embeds[0] ?? null;
            const isEmbed = Boolean(oldEmbed);
            if (!isEmbed && !message.content) return await fail('That message has no text or embed I can edit.');

            // Text boxes already filled with what the message says now
            const modalId = `sayedit-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const modal = new ModalBuilder().setCustomId(modalId).setTitle(isEmbed ? 'Edit embed' : 'Edit message');
            if (isEmbed) {
                modal.addComponents(
                    prefill(input('title', 'Title (empty = no title)', TextInputStyle.Short, { max: 256 }), oldEmbed.title, 256),
                    prefill(input('body', 'Embed text', TextInputStyle.Paragraph, { max: 4000 }), oldEmbed.description, 4000),
                    prefill(input('footer', 'Footer (empty = no footer)', TextInputStyle.Short, { max: 200 }), oldEmbed.footer?.text, 200),
                    prefill(input('color', 'Color', TextInputStyle.Short, { max: 7, placeholder: '#F1C40F' }), oldEmbed.color != null ? hex(oldEmbed.color) : '', 7),
                    input('image', 'New image link (empty = keep, "remove" = delete)', TextInputStyle.Short, { max: 500, placeholder: 'https://…' }),
                );
            } else {
                modal.addComponents(prefill(input('body', 'Message', TextInputStyle.Paragraph, { required: true, max: 2000 }), message.content, 2000));
            }
            await interaction.showModal(modal);

            submit = await interaction.awaitModalSubmit({
                time: MODAL_WAIT_MS,
                filter: (i) => i.customId === modalId && i.user.id === interaction.user.id,
            }).catch(() => null);
            if (!submit) return;
            await submit.deferReply({ flags: MessageFlags.Ephemeral });
            const reply = (payload) => submit.editReply(payload);
            const allowedMentions = { parse: interaction.member.permissions.has(PermissionFlagsBits.MentionEveryone) ? ['users', 'roles', 'everyone'] : ['users', 'roles'] };

            let edit;
            if (isEmbed) {
                const title = submit.fields.getTextInputValue('title').trim();
                const body = submit.fields.getTextInputValue('body');
                const footer = submit.fields.getTextInputValue('footer').trim();
                const colorText = submit.fields.getTextInputValue('color').trim();
                const imageText = submit.fields.getTextInputValue('image').trim();

                const color = colorText ? parseColor(colorText) : DEFAULT_COLOR;
                if (color === null) return await reply(note('❌ Bad color', 'Use a hex color like `#F1C40F`.', 0xed4245));
                const removeImage = imageText.toLowerCase() === 'remove';
                if (imageText && !removeImage && !isUrl(imageText)) return await reply(note('❌ Bad image link', 'The image link must start with `https://`.', 0xed4245));

                const files = [];
                const bigImage = await reupload(interaction.options.getAttachment('image'), 'say-image');
                const smallImage = await reupload(interaction.options.getAttachment('thumbnail'), 'say-thumbnail');
                if (bigImage) files.push(bigImage.file);
                if (smallImage) files.push(smallImage.file);

                const embed = new RichEmbed(oldEmbed.toJSON()).setColor(color);
                embed.setTitle(title || null).setDescription(body.trim() ? body : null).setFooter(footer || null);
                if (bigImage) embed.setImage(bigImage.url);
                else if (removeImage) embed.setImage(null);
                else if (imageText) {
                    const hosted = await rehostImages([imageText], { base: 'say-link' });
                    files.push(...hosted.files);
                    embed.setImage(hosted.map.get(imageText) ?? imageText);
                }
                if (smallImage) embed.setThumbnail(smallImage.url);

                const data = embed.toJSON();
                if (!data.title && !data.description && !data.image && !data.thumbnail) {
                    return await reply(note('❌ Nothing left in the embed', 'Keep some text, a title or an image.', 0xed4245));
                }
                edit = { embeds: [embed, ...message.embeds.slice(1)], files, allowedMentions };
            } else {
                const body = submit.fields.getTextInputValue('body');
                if (!body.trim()) return await reply(note('❌ Nothing to send', 'The message can\'t be empty.', 0xed4245));
                edit = { content: body, allowedMentions };
            }

            await message.edit(edit);

            await logEvent({
                client,
                guild: interaction.guild,
                event: {
                    action: 'Bot Message Edited',
                    target: `${channel} (${channel.id})`,
                    executor: `${interaction.user.tag} (${interaction.user.id})`,
                    reason: `Edited ${isEmbed ? 'embed' : 'message'} ${message.id} using /sayedit`,
                    metadata: { channelId: channel.id, messageId: message.id, moderatorId: interaction.user.id },
                },
            }).catch(() => {});

            return await reply(note('✅ Edited', `Updated the ${isEmbed ? 'embed' : 'message'} in ${channel}. [Jump to it](${message.url})`));
        } catch (error) {
            logger.error('[Say] /sayedit failed:', error);
            const payload = { ...note('❌ Something went wrong', String(error.message).slice(0, 500), 0xed4245), flags: MessageFlags.Ephemeral };
            if (submit) return submit.editReply({ embeds: payload.embeds }).catch(() => {});
            if (interaction.deferred || interaction.replied) return interaction.followUp(payload).catch(() => {});
            return interaction.reply(payload).catch(() => {});
        }
    },
};
