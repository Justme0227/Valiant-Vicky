import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { handleBan } from '../utils/antiNuke.js';

export default {
    name: Events.GuildBanAdd,
    once: false,

    async execute(arg) {
        try {
            await handleBan(arg);
        } catch (error) {
            logger.warn(`[AntiNuke] handleBan failed: ${error.message}`);
        }
    },
};
