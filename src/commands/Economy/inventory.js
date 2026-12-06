import { SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { buildInventoryEmbed, ephemeral } from '../../utils/coins.js';

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('inventory')
        .setDescription('See your coins, roles, nickname pass and game stats')
        .setDMPermission(false),

    async execute(interaction) {
        try {
            return await interaction.reply({ embeds: [await buildInventoryEmbed(interaction)] });
        } catch (error) {
            logger.error('[Coins] /inventory failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
