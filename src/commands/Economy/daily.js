import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { COIN, COLORS, coinEmbed, ephemeral, fmt, updateUser } from '../../utils/coins.js';

// ---- Settings (edit these) ----
const MIN_REWARD = 100;
const MAX_REWARD = 800;       // the most a daily can give
const COOLDOWN_HOURS = 24;

const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('daily')
        .setDescription(`Claim free coins every ${COOLDOWN_HOURS} hours (random, up to ${MAX_REWARD})`)
        .setDMPermission(false),

    async execute(interaction) {
        const client = interaction.client;
        try {
            const now = Date.now();
            const reward = rand(MIN_REWARD, MAX_REWARD);

            const result = await updateUser(client, interaction.guildId, interaction.user.id, (d) => {
                const readyAt = d.lastDaily + COOLDOWN_HOURS * 3_600_000;
                if (now < readyAt) return { noSave: true, readyAt };
                d.coins += reward;
                d.lastDaily = now;
                return {};
            });

            if (result.readyAt) {
                return await interaction.reply({
                    embeds: [coinEmbed({
                        title: '⏳ Already claimed',
                        description: `You can claim your next daily <t:${Math.ceil(result.readyAt / 1000)}:R>.`,
                        color: COLORS.lose,
                        balance: result.data.coins,
                    })],
                    flags: MessageFlags.Ephemeral,
                });
            }

            const nextAt = Math.ceil((now + COOLDOWN_HOURS * 3_600_000) / 1000);
            return await interaction.reply({
                embeds: [coinEmbed({
                    title: '🎁 Daily reward',
                    description: `You claimed ${COIN} **${fmt(reward)}** coins!${reward >= MAX_REWARD * 0.9 ? ' 🎉 What a roll!' : ''}`,
                    color: COLORS.win,
                    balance: result.data.coins,
                    fields: [{ name: '⏳ Next daily', value: `<t:${nextAt}:R>`, inline: true }],
                })],
            });
        } catch (error) {
            logger.error('[Coins] /daily failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
