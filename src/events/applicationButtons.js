import { Events, MessageFlags } from 'discord.js';
import { logger } from '../utils/logger.js';
import { viewAnswers } from '../utils/dmApplications.js';

export default {
    name: Events.InteractionCreate,
    once: false,

    async execute(interaction) {
        if (!interaction.isButton() || !interaction.customId.startsWith('dmapp-view-')) return;
        try {
            await viewAnswers(interaction);
        } catch (error) {
            logger.error('[Applications] view answers failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => {});
            else await interaction.reply(payload).catch(() => {});
        }
    },
};
