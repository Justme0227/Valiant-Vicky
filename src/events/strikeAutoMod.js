import { Events, PermissionFlagsBits } from 'discord.js';
import { logger } from '../utils/logger.js';
import { detectOffense, getStrikeSettings, giveStrike } from '../utils/strikeSystem.js';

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
            });
            if (result.skipped) return;

            const notice = await message.channel.send({
                content: `⚠️ ${author} received **Strike ${result.level}**: ${offense.reason}. Punishment: **${result.outcome}**`,
                allowedMentions: { users: [author.id] },
            }).catch(() => null);
            if (notice) setTimeout(() => notice.delete().catch(() => {}), 15_000);
        } catch (error) {
            logger.warn(`[Strikes] AutoMod error: ${error.message}`);
        }
    },
};
