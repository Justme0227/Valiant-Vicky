import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { handleDmMessage } from '../utils/dmApplications.js';

export default {
    name: Events.MessageCreate,
    once: false,

    async execute(message, client) {
        try {
            if (message.guild || message.author.bot) return;
            await handleDmMessage(message, client ?? message.client);
        } catch (error) {
            logger.warn(`[Applications] DM handler failed: ${error.message}`);
        }
    },
};
