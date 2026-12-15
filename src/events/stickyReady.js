import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { reconcileAll } from '../utils/stickyMessages.js';

/** After a restart, brings back any sticky message that went missing while the bot was offline. */
export default {
    name: Events.ClientReady,
    once: true,
    async execute(client) {
        try {
            await reconcileAll(client);
        } catch (error) {
            logger.warn('[Sticky] startup check failed:', error?.message ?? error);
        }
    },
};
