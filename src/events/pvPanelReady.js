import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { PV_PANEL_CHANNEL_ID } from '../utils/pvTicketPanel.js';
import { postPvPanel } from '../utils/ticketPanel.js';

/** Posts the Primo Victoria ticket panel once. Later changes go through `/ticket panel` → Save & Publish. */
export default {
  name: Events.ClientReady,
  once: true,

  async execute(client) {
    try {
      const channel = await client.channels.fetch(PV_PANEL_CHANNEL_ID).catch(() => null);
      if (!channel?.guild) return logger.warn('[PV panel] I cannot see the ticket panel channel');
      if (client.db.isDegraded?.()) return; // without the database it would be posted again on every restart
      await postPvPanel(client, channel);
    } catch (error) {
      logger.warn(`[PV panel] Could not post: ${error.message}`);
    }
  },
};
