import { Events, MessageFlags } from 'discord.js';
import { logger } from '../utils/logger.js';
import { CLICK_PREFIX, handleHiddenClick } from '../utils/hiddenComponents.js';

// Shows the hidden message when someone presses a button / picks a menu option made in the embed builder.
export default {
    name: Events.InteractionCreate,
    once: false,

    async execute(interaction) {
        if (!(interaction.isButton() || interaction.isStringSelectMenu())) return;
        if (!interaction.customId.startsWith(CLICK_PREFIX)) return;
        try {
            await handleHiddenClick(interaction);
        } catch (error) {
            if ([10062, 40060].includes(error?.code)) return;
            logger.error('[HiddenComponents] click failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => {});
            else await interaction.reply(payload).catch(() => {});
        }
    },
};
