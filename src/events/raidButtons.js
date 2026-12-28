import { Events } from 'discord.js';
import { handleRaidButton } from '../utils/raidAlert.js';
import { ensureGuildLoaded, getSticky, postSticky } from '../utils/stickyMessages.js';
import { logger } from '../utils/logger.js';

export default {
    name: Events.InteractionCreate,
    once: false,
    async execute(interaction) {
        if (!interaction.isButton?.() || !interaction.customId.startsWith('raidbtn-') || !interaction.guild) return;
        try {
            await ensureGuildLoaded(interaction.client, interaction.guildId);
            await handleRaidButton(interaction, getSticky(interaction.channelId), async (alertChannelId) => {
                // Put a fresh sticky under the alert so the buttons are right there again
                for (const channelId of new Set([interaction.channelId, alertChannelId])) {
                    const sticky = getSticky(channelId);
                    if (sticky) await postSticky(interaction.client, sticky);
                }
            });
        } catch (error) {
            logger.error('[Raid] button failed:', error);
        }
    },
};
