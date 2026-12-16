import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { saveGiveaway } from '../../utils/giveaways.js';
import {
    parseDuration,
    validatePrize,
    validateWinnerCount,
    createGiveawayEmbed,
    createGiveawayButtons
} from '../../services/giveawayService.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { downloadImage } from '../../utils/imageHost.js';
import { trackGiveaway } from '../../utils/giveawayMessages.js';
import { getTemplate, canCustomizeLook, makeLook, buildAssetFiles, MAX_ASSET_BYTES, MAX_VIDEO_BYTES, VIDEO_EXT } from '../../utils/giveawayTemplate.js';

import { botConfig } from '../../config/bot.js';

const GIVEAWAY_MIN_WINNERS = botConfig.giveaways?.minimumWinners ?? 1;
const GIVEAWAY_MAX_WINNERS = botConfig.giveaways?.maximumWinners ?? 10;

/** Options that change how the giveaway looks or who can enter: only the people the owner picked may use them. */
const CUSTOM_OPTIONS = ['title', 'description', 'color', 'footer', 'requirements', 'required_role', 'min_days', 'min_messages', 'message_channel', 'image', 'thumbnail', 'video'];

async function readVideo(attachment) {
    if (!attachment) return null;
    if (!/^video\//.test(attachment.contentType ?? '') && !VIDEO_EXT.test(attachment.name ?? '')) {
        throw new TitanBotError('Not a video', ErrorTypes.VALIDATION, `${attachment.name} is not a video.`, {});
    }
    if ((attachment.size ?? 0) > MAX_VIDEO_BYTES) {
        throw new TitanBotError('Video too big', ErrorTypes.VALIDATION, `${attachment.name} is bigger than 6 MB.`, {});
    }
    const res = await fetch(attachment.url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new TitanBotError('Video download failed', ErrorTypes.VALIDATION, `Could not read ${attachment.name}.`, {});
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_VIDEO_BYTES) throw new TitanBotError('Video too big', ErrorTypes.VALIDATION, `${attachment.name} is bigger than 6 MB.`, {});
    const ext = (attachment.name?.split('.').pop() || 'mp4').replace(/[^a-z0-9]/gi, '').slice(0, 4).toLowerCase() || 'mp4';
    return { buffer, ext };
}

async function readImage(attachment) {
    if (!attachment) return null;
    if (!/^image\//.test(attachment.contentType ?? '')) {
        throw new TitanBotError('Not an image', ErrorTypes.VALIDATION, `${attachment.name} is not an image.`, {});
    }
    const { buffer, ext } = await downloadImage(attachment.url).catch((error) => {
        throw new TitanBotError('Image download failed', ErrorTypes.VALIDATION, `Could not read ${attachment.name}: ${error.message}`, {});
    });
    if (buffer.length > MAX_ASSET_BYTES) {
        throw new TitanBotError('Image too big', ErrorTypes.VALIDATION, `${attachment.name} is bigger than 5 MB.`, {});
    }
    return { buffer, ext };
}

export default {
    data: new SlashCommandBuilder()
        .setName("gcreate")
        .setDescription("Starts a new giveaway in a specified channel.")
        .addStringOption((option) =>
            option
                .setName("duration")
                .setDescription("How long the giveaway should last (e.g., 1h, 30m, 5d).")
                .setRequired(true),
        )
        .addIntegerOption((option) =>
            option
                .setName("winners")
                .setDescription("The number of winners to pick.")
                .setMinValue(GIVEAWAY_MIN_WINNERS)
                .setMaxValue(GIVEAWAY_MAX_WINNERS)
                .setRequired(true),
        )
        .addStringOption((option) =>
            option
                .setName("prize")
                .setDescription("The prize being given away.")
                .setRequired(true),
        )
        .addChannelOption((option) =>
            option
                .setName("channel")
                .setDescription("The channel to send the giveaway to (defaults to current channel).")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(false),
        )
        .addStringOption((o) => o.setName('title').setDescription('Editors only: a different title (you can use {prize})').setMaxLength(256))
        .addStringOption((o) => o.setName('description').setDescription('Editors only: a different description').setMaxLength(2000))
        .addStringOption((o) => o.setName('color').setDescription('Editors only: embed color as hex, e.g. #f1c40f').setMaxLength(7))
        .addStringOption((o) => o.setName('footer').setDescription('Editors only: a different footer').setMaxLength(200))
        .addStringOption((o) => o.setName('requirements').setDescription('Editors only: extra requirements shown on the giveaway (separate with ;)').setMaxLength(500))
        .addRoleOption((o) => o.setName('required_role').setDescription('Editors only: members need this role to enter'))
        .addIntegerOption((o) => o.setName('min_days').setDescription('Editors only: members must be in the server this many days').setMinValue(0).setMaxValue(365))
        .addIntegerOption((o) => o.setName('min_messages').setDescription('Editors only: messages members must send while the giveaway runs').setMinValue(0).setMaxValue(1000))
        .addChannelOption((o) => o.setName('message_channel').setDescription('Editors only: the messages must be sent in this channel').addChannelTypes(ChannelType.GuildText))
        .addAttachmentOption((o) => o.setName('image').setDescription('Editors only: a different big image'))
        .addAttachmentOption((o) => o.setName('thumbnail').setDescription('Editors only: a different small image'))
        .addAttachmentOption((o) => o.setName('video').setDescription('Editors only: a video to show under the giveaway'))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

    async execute(interaction) {
        // Defer up front: sending the giveaway message + DB write can exceed the 3s window
        await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });

        if (!interaction.inGuild()) {
            throw new TitanBotError(
                'Giveaway command used outside guild',
                ErrorTypes.VALIDATION,
                'This command can only be used in a server.',
                { userId: interaction.user.id }
            );
        }

        if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
            throw new TitanBotError(
                'User lacks ManageGuild permission',
                ErrorTypes.PERMISSION,
                "You need the 'Manage Server' permission to start a giveaway.",
                { userId: interaction.user.id, guildId: interaction.guildId }
            );
        }

        logger.info(`Giveaway creation started by ${interaction.user.tag} in guild ${interaction.guildId}`);

        const durationString = interaction.options.getString("duration");
        const winnerCount = interaction.options.getInteger("winners");
        const prize = interaction.options.getString("prize");
        const targetChannel = interaction.options.getChannel("channel") || interaction.channel;

        const durationMs = parseDuration(durationString);
        validateWinnerCount(winnerCount);
        const prizeName = validatePrize(prize);

        if (!targetChannel.isTextBased()) {
            throw new TitanBotError(
                'Target channel is not text-based',
                ErrorTypes.VALIDATION,
                'The channel must be a text channel.',
                { channelId: targetChannel.id, channelType: targetChannel.type }
            );
        }

        // --- the look: the owner's default, unless this person was allowed to change it
        const template = await getTemplate(interaction.client, interaction.guildId);
        const wantsCustom = CUSTOM_OPTIONS.filter((name) => interaction.options.get(name) !== null);
        if (wantsCustom.length && !canCustomizeLook(template, interaction.guild, interaction.member)) {
            throw new TitanBotError(
                'Custom giveaway look not allowed',
                ErrorTypes.PERMISSION,
                'Only people the owner picked can change how a giveaway looks. Run the command again without the extra options and it will use the server\'s default look.',
                { userId: interaction.user.id, options: wantsCustom }
            );
        }

        const overrides = {};
        const title = interaction.options.getString('title');
        const description = interaction.options.getString('description');
        const footer = interaction.options.getString('footer');
        const colorText = interaction.options.getString('color');
        if (title) overrides.title = title;
        if (description) overrides.description = description;
        if (footer) overrides.footer = footer;
        if (colorText) {
            if (!/^#?[0-9a-f]{6}$/i.test(colorText.trim())) {
                throw new TitanBotError('Bad color', ErrorTypes.VALIDATION, 'The color must be a hex code like #f1c40f.', { colorText });
            }
            overrides.color = parseInt(colorText.trim().replace('#', ''), 16);
        }
        const extraLines = (interaction.options.getString('requirements') ?? '').split(/[;\n]/).map((l) => l.trim()).filter(Boolean).slice(0, 8);
        if (extraLines.length) overrides.requirementLines = [...template.requirementLines, ...extraLines.map((l) => l.slice(0, 200))];

        const roleIds = [...new Set([...template.requiredRoleIds, ...(interaction.options.getRole('required_role') ? [interaction.options.getRole('required_role').id] : [])])];
        const minDays = Math.max(template.minDays || 0, interaction.options.getInteger('min_days') ?? 0);

        const minMessages = Math.max(template.minMessages || 0, interaction.options.getInteger('min_messages') ?? 0);
        const messageChannelId = interaction.options.getChannel('message_channel')?.id ?? null;

        const imageOverrides = {
            image: await readImage(interaction.options.getAttachment('image')),
            thumbnail: await readImage(interaction.options.getAttachment('thumbnail')),
            video: await readVideo(interaction.options.getAttachment('video')),
        };
        const { files, names } = buildAssetFiles(template, imageOverrides);

        const endTime = Date.now() + durationMs;
        const initialGiveawayData = {
            messageId: "placeholder",
            channelId: targetChannel.id,
            guildId: interaction.guildId,
            prize: prizeName,
            hostId: interaction.user.id,
            endTime: endTime,
            endsAt: endTime,
            winnerCount: winnerCount,
            participants: [],
            isEnded: false,
            ended: false,
            createdAt: new Date().toISOString(),
            look: makeLook(template, overrides, names),
            requirements: { roleIds, minDays, minMessages, messageChannelId: minMessages > 0 ? messageChannelId : null },
        };

        const embed = createGiveawayEmbed(initialGiveawayData, "active");
        const row = createGiveawayButtons(false, initialGiveawayData);

        const giveawayMessage = await targetChannel.send({
            content: "🎉 **NEW GIVEAWAY** 🎉",
            embeds: [embed],
            components: [row],
            files,
        });

        initialGiveawayData.messageId = giveawayMessage.id;
        trackGiveaway(initialGiveawayData);
        const saved = await saveGiveaway(
            interaction.client,
            interaction.guildId,
            initialGiveawayData,
        );

        if (!saved) {
            logger.warn(`Failed to save giveaway to database: ${giveawayMessage.id}`);
        }

        try {
            await logEvent({
                client: interaction.client,
                guildId: interaction.guildId,
                eventType: EVENT_TYPES.GIVEAWAY_CREATE,
                data: {
                    description: `Giveaway created: ${prizeName}`,
                    channelId: targetChannel.id,
                    userId: interaction.user.id,
                    fields: [
                        { name: 'Prize', value: prizeName, inline: true },
                        { name: 'Winners', value: winnerCount.toString(), inline: true },
                        { name: 'Duration', value: durationString, inline: true },
                        { name: 'Channel', value: targetChannel.toString(), inline: true }
                    ]
                }
            });
        } catch (logError) {
            logger.debug('Error logging giveaway creation event:', logError);
        }

        logger.info(`Giveaway created successfully: ${giveawayMessage.id} in ${targetChannel.name}`);

        await InteractionHelper.safeReply(interaction, {
            embeds: [
                successEmbed(
                    `Giveaway Started!`,
                    `A new giveaway for **${prizeName}** has been started in ${targetChannel} and will end in **${durationString}**.`,
                ),
            ],
            flags: MessageFlags.Ephemeral,
        });
    },
};
