import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { handleBotJoin } from '../utils/antiNuke.js';

export default {
    name: Events.GuildMemberAdd,
    once: false,

    async execute(arg) {
        try {
            await handleBotJoin(arg);
        } catch (error) {
            logger.warn(`[AntiNuke] handleBotJoin failed: ${error.message}`);
        }
    },
};
