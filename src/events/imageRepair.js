import { Events } from 'discord.js';
import { repairReactionRoleImages } from '../commands/Reaction_roles/reactroles.js';
import { repairTicketImages } from '../utils/ticketPanel.js';
import { logger } from '../utils/logger.js';

/** After a restart, saves copies of panel images and puts them back on panels that only linked to them. */
export default {
    name: Events.ClientReady,
    once: true,
    async execute(client) {
        for (const guild of client.guilds.cache.values()) {
            try {
                await repairReactionRoleImages(client, guild);
                await repairTicketImages(client, guild);
            } catch (error) {
                logger.warn(`[ImageStore] repair failed in ${guild.id}: ${error.message}`);
            }
        }
    },
};
