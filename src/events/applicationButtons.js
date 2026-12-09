import { Events, MessageFlags } from 'discord.js';
import { logger } from '../utils/logger.js';
import { startAccept, startDecline, viewAnswers } from '../utils/dmApplications.js';

export default {
    name: Events.InteractionCreate,
    once: false,

    async execute(interaction) {
        if (!interaction.isButton()) return;
        const id = interaction.customId;
        const handler = id.startsWith('dmapp-view-') ? viewAnswers
            : id.startsWith('dmapp-accept-') ? startAccept
                : id.startsWith('dmapp-decline-') ? startDecline
                    : null;
        if (!handler) return;
        try {
            await handler(interaction);
        } catch (error) {
            logger.error('[Applications] button failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => {});
            else await interaction.reply(payload).catch(() => {});
        }
    },
};
