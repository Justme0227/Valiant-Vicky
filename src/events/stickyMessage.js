import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { handleChannelMessage } from '../utils/stickyMessages.js';

/** Runs for every message. Does nothing unless the channel has a sticky message. */
export default {
    name: Events.MessageCreate,
    async execute(message) {
        try {
            await handleChannelMessage(message);
        } catch (error) {
            logger.warn('[Sticky] messageCreate handler failed:', error?.message ?? error);
        }
    },
};
