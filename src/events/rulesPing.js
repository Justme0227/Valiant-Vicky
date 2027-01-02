import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

/** Pings a new member in the rules channel and deletes it right away, so they go and read the rules. */
const RULES_CHANNEL_ID = '1348413784833658970';

export default {
  name: Events.GuildMemberAdd,
  once: false,

  async execute(member) {
    if (member.user.bot) return;
    try {
      const channel = member.guild.channels.cache.get(RULES_CHANNEL_ID);
      if (!channel?.isTextBased()) return; // joins in other servers are ignored
      const ping = await channel.send({ content: `${member}`, allowedMentions: { users: [member.id] } });
      await ping.delete();
    } catch (error) {
      logger.warn(`[Rules ping] ${error.message}`);
    }
  },
};
