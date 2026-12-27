// Which roles can work the ticket system (several are allowed).

/** All ticket staff role ids. Servers that only picked one role keep working. */
export function getStaffRoleIds(config) {
    if (Array.isArray(config?.ticketStaffRoleIds)) return config.ticketStaffRoleIds;
    return config?.ticketStaffRoleId ? [config.ticketStaffRoleId] : [];
}

export function setStaffRoleIds(config, ids) {
    config.ticketStaffRoleIds = [...new Set(ids.filter(Boolean))];
    config.ticketStaffRoleId = config.ticketStaffRoleIds[0] ?? null;
}

export const staffMentions = (config) => getStaffRoleIds(config).map((id) => `<@&${id}>`).join(' ');

/** Gives/removes channel access on tickets that are already open. Returns how many channels were updated. */
export async function applyStaffAccess(guild, added, removed, ticketChannelIds) {
    let updated = 0;
    for (const channelId of ticketChannelIds) {
        const channel = guild.channels.cache.get(channelId);
        if (!channel?.permissionOverwrites) continue;
        try {
            for (const id of added) {
                if (guild.roles.cache.has(id)) await channel.permissionOverwrites.edit(id, { ViewChannel: true, SendMessages: true, AttachFiles: true, ReadMessageHistory: true });
            }
            for (const id of removed) await channel.permissionOverwrites.delete(id).catch(() => {});
            updated += 1;
        } catch { /* missing permission on this channel */ }
    }
    return updated;
}
