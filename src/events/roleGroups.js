import { Events } from 'discord.js';
import { syncMemberSafely } from '../utils/roleGroups.js';

// Keeps parent roles in step with child roles whenever someone's roles change.
export default {
    name: Events.GuildMemberUpdate,
    once: false,

    async execute(oldMember, newMember) {
        if (!newMember.guild) return;
        if (!oldMember.partial && oldMember.roles.cache.size === newMember.roles.cache.size
            && oldMember.roles.cache.every((r) => newMember.roles.cache.has(r.id))) return;
        await syncMemberSafely(newMember);
    },
};
