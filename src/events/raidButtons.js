import { Events } from 'discord.js';
import { handleRaidButton } from '../utils/raidAlert.js';
import { ensureGuildLoaded, getSticky } from '../utils/stickyMessages.js';
import { logger } from '../utils/logger.js';

export default {
    name: Events.InteractionCreate,
    once: false,
    async execute(interaction) {
        if (!interaction.isButton?.() || !interaction.customId.startsWith('raidbtn-') || !interaction.guild) return;
        try {
            await ensureGuildLoaded(interaction.client, interaction.guildId);
            await handleRaidButton(interaction, getSticky(interaction.channelId));
        } catch (error) {
            logger.error('[Raid] button failed:', error);
        }
    },
};
