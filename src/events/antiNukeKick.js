import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { handleMemberRemove } from '../utils/antiNuke.js';

export default {
    name: Events.GuildMemberRemove,
    once: false,

    async execute(arg) {
        try {
            await handleMemberRemove(arg);
        } catch (error) {
            logger.warn(`[AntiNuke] handleMemberRemove failed: ${error.message}`);
        }
    },
};
