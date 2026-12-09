import { EmbedBuilder, Events, PermissionFlagsBits } from 'discord.js';
import { logger } from '../utils/logger.js';
import { detectOffense, getStrikeSettings, giveStrike, MAX_STRIKE, STRIKE_LEVELS } from '../utils/strikeSystem.js';
import { RichEmbed } from '../utils/richEmbed.js';

/**
 * Reads every server message and gives strikes for slurs / discrimination / insults.
 * Admins (Administrator permission) are never auto-struck.
 */
export default {
    name: Events.MessageCreate,
    once: false,

    async execute(message) {
        try {
            if (!message.guild || message.author?.bot || message.webhookId || !message.content) return;

            const settings = await getStrikeSettings(message.client, message.guild.id);
            if (!settings.enabled) return;
            if (message.member?.permissions?.has(PermissionFlagsBits.Administrator)) return;
            const here = [message.channelId, message.channel?.parentId].filter(Boolean);
            if (settings.ignoredChannels?.some((id) => here.includes(id))) return; // auto-strikes are off in this channel

            const author = message.author;
            const repliedTo = message.mentions?.repliedUser;
            const targeted =
                message.mentions?.users?.some(u => u.id !== author.id && !u.bot) ||
                Boolean(repliedTo && repliedTo.id !== author.id && !repliedTo.bot);

            const offense = detectOffense(message.content, { targeted, customWords: settings.words });
            if (!offense) return;

            await message.delete().catch(() => {});

            const result = await giveStrike({
                guild: message.guild,
                user: author,
                atLeast: offense.level,
                add: 1,
                reason: `${offense.reason} (auto-detected in #${message.channel?.name ?? 'unknown'})`,
                by: 'AutoMod',
                auto: true,
                content: message.content,
                channelId: message.channelId,
            });
            if (result.skipped) return;

            const level = STRIKE_LEVELS[result.level];
            const embed = new RichEmbed()
                .setColor(result.level >= 5 ? 0xed4245 : 0xfee75c)
                .setAuthor({ name: `🚨 ${author.username} received a strike`, iconURL: author.displayAvatarURL() })
                .setDescription(`${author} broke the server rules and was given **Strike ${result.level}**. ⚠️`)
                .addFields(
                    { name: '📝 Reason', value: offense.reason, inline: true },
                    { name: '🔢 Strike', value: `${result.level} / ${MAX_STRIKE} (${level?.name ?? 'Strike'})`, inline: true },
                    { name: '🔨 Punishment', value: result.outcome.slice(0, 1024), inline: false },
                )
                .setFooter({ text: '🕐 This message deletes itself in 15 seconds' })
                .setTimestamp();

            const notice = await message.channel.send({
                content: `${author}`,
                embeds: [embed],
                allowedMentions: { users: [author.id] },
            }).catch(() => null);
            if (notice) setTimeout(() => notice.delete().catch(() => {}), 15_000);
        } catch (error) {
            logger.warn(`[Strikes] AutoMod error: ${error.message}`);
        }
    },
};
