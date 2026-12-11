import {
    ActionRowBuilder,
    AttachmentBuilder,
    ChannelType,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    SlashCommandBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { logEvent } from '../../utils/moderation.js';
import { logger } from '../../utils/logger.js';
import { RichEmbed } from '../../utils/richEmbed.js';
import { rehostImages } from '../../utils/imageHost.js';

const TEXT_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const FORUM_CHANNEL_TYPES = [ChannelType.GuildForum, ChannelType.GuildMedia];
export const DEFAULT_COLOR = 0xf1c40f; // Vicky's gold
const MODAL_WAIT_MS = 15 * 60_000;

export const note = (title, description, color = 0x57f287) => ({
    embeds: [new RichEmbed().setColor(color).setTitle(title).setDescription(description)],
});

export const isUrl = (text) => /^https?:\/\/\S+$/i.test(text);

export function parseColor(text) {
    const match = String(text ?? '').trim().match(/^#?([0-9a-f]{6})$/i);
    return match ? parseInt(match[1], 16) : null;
}

/** Re-uploads an attached image so it never expires, and returns the file + its attachment:// link. */
export async function reupload(attachment, baseName) {
    if (!attachment) return null;
    if (attachment.contentType && !attachment.contentType.startsWith('image/')) throw new Error(`${attachment.name} is not an image.`);
    const response = await fetch(attachment.url);
    if (!response.ok) throw new Error(`Could not download ${attachment.name}.`);
    const extension = (attachment.name?.split('.').pop() || 'png').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'png';
    const name = `${baseName}.${extension}`;
    return { file: new AttachmentBuilder(Buffer.from(await response.arrayBuffer()), { name }), url: `attachment://${name}` };
}

export function input(id, label, style, { required = false, max, placeholder } = {}) {
    const field = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required);
    if (max) field.setMaxLength(max);
    if (placeholder) field.setPlaceholder(placeholder);
    return new ActionRowBuilder().addComponents(field);
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('say')
        .setDescription('Send a message or embed as the bot, or start a forum post')
        .addChannelOption((o) => o
            .setName('channel')
            .setDescription('Where to send it (defaults to this channel). Pick a forum to create a post')
            .addChannelTypes(...TEXT_CHANNEL_TYPES, ...FORUM_CHANNEL_TYPES))
        .addStringOption((o) => o
            .setName('type')
            .setDescription('Plain message or embed (default: message)')
            .addChoices({ name: 'Message', value: 'message' }, { name: 'Embed', value: 'embed' }))
        .addStringOption((o) => o
            .setName('title')
            .setDescription('Forum post title (required for forums) or the embed title')
            .setMaxLength(100))
        .addAttachmentOption((o) => o.setName('image').setDescription('Big image for the embed (or an image sent with the message)'))
        .addAttachmentOption((o) => o.setName('thumbnail').setDescription('Small image in the corner of the embed'))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .setDMPermission(false),
    category: 'moderation',
    abuseProtection: { maxAttempts: 8, windowMs: 60_000 },

    async execute(interaction, _config, client) {
        let submit = null;
        const fail = (text) => interaction.reply({ ...note('❌ Can\'t do that', text, 0xed4245), flags: MessageFlags.Ephemeral });

        try {
            const channel = interaction.options.getChannel('channel') ?? interaction.channel;
            const isForum = FORUM_CHANNEL_TYPES.includes(channel?.type);
            if (!channel || !(isForum || TEXT_CHANNEL_TYPES.includes(channel.type))) {
                return await fail('Choose a text channel or a forum, or run this command in a text channel.');
            }

            const type = interaction.options.getString('type') ?? 'message';
            const title = interaction.options.getString('title')?.trim() || '';
            if (isForum && !title) return await fail('A forum post needs a **title**. Add the `title` option.');

            const memberPerms = channel.permissionsFor(interaction.member);
            const botPerms = channel.permissionsFor(interaction.guild.members.me);
            if (!memberPerms?.has(PermissionFlagsBits.SendMessages)) return await fail(`You do not have permission to post in ${channel}.`);
            if (!botPerms?.has(PermissionFlagsBits.SendMessages)) return await fail(`I do not have permission to post in ${channel}.`);
            if (type === 'embed' && !botPerms.has(PermissionFlagsBits.EmbedLinks)) return await fail(`I need the **Embed Links** permission in ${channel}.`);

            // A text box (not a slash option) keeps line breaks and spacing exactly as pasted
            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const modalId = `say-${sid}`;
            const modal = new ModalBuilder().setCustomId(modalId).setTitle(type === 'embed' ? 'Embed text and images' : 'Message');
            if (type === 'embed') {
                modal.addComponents(
                    input('body', 'Embed text', TextInputStyle.Paragraph, { max: 4000, placeholder: 'Paste or type the text. Line breaks are kept.' }),
                    input('image', 'Image link (optional)', TextInputStyle.Short, { max: 500, placeholder: 'https://… (or use the image option)' }),
                    input('thumbnail', 'Thumbnail link (optional)', TextInputStyle.Short, { max: 500, placeholder: 'https://… (small picture in the corner)' }),
                    input('footer', 'Footer text (optional)', TextInputStyle.Short, { max: 200 }),
                    input('color', 'Color (optional)', TextInputStyle.Short, { max: 7, placeholder: '#F1C40F' }),
                );
            } else {
                modal.addComponents(input('body', 'Message', TextInputStyle.Paragraph, { required: true, max: 2000, placeholder: 'Paste or type the message. Line breaks are kept.' }));
            }
            await interaction.showModal(modal);

            submit = await interaction.awaitModalSubmit({
                time: MODAL_WAIT_MS,
                filter: (i) => i.customId === modalId && i.user.id === interaction.user.id,
            }).catch(() => null);
            if (!submit) return;
            await submit.deferReply({ flags: MessageFlags.Ephemeral });
            const reply = (payload) => submit.editReply(payload);

            const body = submit.fields.getTextInputValue('body') ?? '';
            const allowedMentions = { parse: interaction.member.permissions.has(PermissionFlagsBits.MentionEveryone) ? ['users', 'roles', 'everyone'] : ['users', 'roles'] };

            let payload;
            let preview;
            if (type === 'embed') {
                const imageLink = submit.fields.getTextInputValue('image')?.trim();
                const thumbLink = submit.fields.getTextInputValue('thumbnail')?.trim();
                const footer = submit.fields.getTextInputValue('footer')?.trim();
                const colorText = submit.fields.getTextInputValue('color')?.trim();
                if (imageLink && !isUrl(imageLink)) return await reply(note('❌ Bad image link', 'The image link must start with `https://`.', 0xed4245));
                if (thumbLink && !isUrl(thumbLink)) return await reply(note('❌ Bad thumbnail link', 'The thumbnail link must start with `https://`.', 0xed4245));
                const color = colorText ? parseColor(colorText) : DEFAULT_COLOR;
                if (color === null) return await reply(note('❌ Bad color', 'Use a hex color like `#F1C40F`.', 0xed4245));

                const files = [];
                const bigImage = await reupload(interaction.options.getAttachment('image'), 'say-image');
                const smallImage = await reupload(interaction.options.getAttachment('thumbnail'), 'say-thumbnail');
                if (bigImage) files.push(bigImage.file);
                if (smallImage) files.push(smallImage.file);

                const embed = new RichEmbed().setColor(color);
                if (title) embed.setTitle(title);
                if (body.trim()) embed.setDescription(body);
                if (footer) embed.setFooter(footer);
                // Typed links are downloaded too, so the post keeps working if the original image is deleted
                const hosted = await rehostImages([bigImage ? null : imageLink, smallImage ? null : thumbLink], { base: 'say-link' });
                files.push(...hosted.files);
                const finalImage = bigImage?.url ?? hosted.map.get(imageLink) ?? imageLink;
                const finalThumb = smallImage?.url ?? hosted.map.get(thumbLink) ?? thumbLink;
                if (finalImage) embed.setImage(finalImage);
                if (finalThumb) embed.setThumbnail(finalThumb);

                if (!title && !body.trim() && !finalImage && !finalThumb) {
                    return await reply(note('❌ Nothing to send', 'Add some text, a title or an image.', 0xed4245));
                }
                payload = { embeds: [embed], files, allowedMentions };
                preview = title || body.slice(0, 150) || 'Embed';
            } else {
                if (!body.trim()) return await reply(note('❌ Nothing to send', 'The message is empty.', 0xed4245));
                const files = [];
                const picture = await reupload(interaction.options.getAttachment('image'), 'say-image');
                if (picture) files.push(picture.file);
                payload = { content: body, files, allowedMentions };
                preview = body;
            }

            let sentUrl;
            let sentId;
            if (isForum) {
                const thread = await channel.threads.create({
                    name: title.slice(0, 100),
                    message: payload,
                    reason: `Forum post created by ${interaction.user.tag} using /say`,
                });
                sentUrl = thread.url;
                sentId = thread.id;
            } else {
                const sent = await channel.send(payload);
                sentUrl = sent.url;
                sentId = sent.id;
            }

            await logEvent({
                client,
                guild: interaction.guild,
                event: {
                    action: isForum ? 'Bot Forum Post Created' : 'Bot Message Sent',
                    target: `${channel} (${channel.id})`,
                    executor: `${interaction.user.tag} (${interaction.user.id})`,
                    reason: preview.length > 200 ? `${preview.slice(0, 197)}...` : preview,
                    metadata: { channelId: channel.id, messageId: sentId, moderatorId: interaction.user.id, messageLength: body.length },
                },
            }).catch(() => {});

            return await reply(note(isForum ? '✅ Forum post created' : '✅ Message sent', `Posted in ${channel}. [Jump to it](${sentUrl})`));
        } catch (error) {
            logger.error('[Say] /say failed:', error);
            const payload = { ...note('❌ Something went wrong', String(error.message).slice(0, 500), 0xed4245), flags: MessageFlags.Ephemeral };
            if (submit) return submit.editReply({ embeds: payload.embeds }).catch(() => {});
            if (interaction.deferred || interaction.replied) return interaction.followUp(payload).catch(() => {});
            return interaction.reply(payload).catch(() => {});
        }
    },
};
