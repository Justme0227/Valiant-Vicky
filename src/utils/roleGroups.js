import { PermissionFlagsBits } from 'discord.js';
import { logger } from './logger.js';

// Role groups: a "child" role can have up to 2 "parent" roles.
// Whoever has the child automatically gets its parents, and loses a parent when they no longer
// have ANY child of it. Stored as { childRoleId: [parentRoleId, parentRoleId] }.
export const MAX_PARENTS = 2;

const key = (guildId) => `rolegroups:${guildId}`;

export async function getGroups(client, guildId) {
    const data = await client.db.get(key(guildId)).catch(() => null);
    return data?.children && typeof data.children === 'object' ? data.children : {};
}

export async function saveGroups(client, guildId, children) {
    await client.db.set(key(guildId), { children });
}

/** True when the bot is allowed to give or take this role. */
export function canManageRole(guild, role) {
    const me = guild.members.me;
    return Boolean(role && me?.permissions.has(PermissionFlagsBits.ManageRoles) && !role.managed && role.id !== guild.id && role.position < me.roles.highest.position);
}

/** Makes one member's parent roles match their child roles. Returns { added, removed }. */
export async function syncMemberDetailed(member, children) {
    const guild = member.guild;
    const parentIds = new Set(Object.values(children).flat());
    if (!parentIds.size) return { added: 0, removed: 0 };

    const have = member.roles.cache;
    const wanted = new Set();
    for (const [childId, parents] of Object.entries(children)) {
        if (have.has(childId)) parents.forEach((p) => wanted.add(p));
    }

    const add = [];
    const remove = [];
    for (const id of parentIds) {
        const role = guild.roles.cache.get(id);
        if (!canManageRole(guild, role)) continue;
        if (wanted.has(id) && !have.has(id)) add.push(role);
        else if (!wanted.has(id) && have.has(id)) remove.push(role);
    }
    if (add.length) await member.roles.add(add, 'Role group: has a child role');
    if (remove.length) await member.roles.remove(remove, 'Role group: no child roles left');
    return { added: add.length, removed: remove.length };
}

/** Same as above, but returns only how many roles were changed. */
export async function syncMember(member, children) {
    const { added, removed } = await syncMemberDetailed(member, children);
    return added + removed;
}

const syncingGuilds = new Set();
export const isSyncingAll = (guildId) => syncingGuilds.has(guildId);

/** Goes through EVERY member of the server. `onProgress(done, total)` is called now and then. */
export async function syncAllMembers(guild, children, onProgress) {
    if (syncingGuilds.has(guild.id)) throw new Error('already running');
    syncingGuilds.add(guild.id);
    try {
        await guild.roles.fetch().catch(() => {});
        const members = await guild.members.fetch();
        const result = { total: members.size, changed: 0, added: 0, removed: 0, failed: 0 };
        let done = 0;
        for (const member of members.values()) {
            try {
                const { added, removed } = await syncMemberDetailed(member, children);
                if (added || removed) {
                    result.changed += 1;
                    result.added += added;
                    result.removed += removed;
                    await new Promise((r) => setTimeout(r, 300));
                }
            } catch {
                result.failed += 1;
            }
            done += 1;
            if (onProgress && done % 25 === 0) await onProgress(done, result.total).catch(() => {});
        }
        return result;
    } finally {
        syncingGuilds.delete(guild.id);
    }
}

// One at a time per member, and run again if something changed while we were busy
const running = new Set();
const again = new Set();

export async function syncMemberSafely(member) {
    const id = `${member.guild.id}:${member.id}`;
    if (running.has(id)) { again.add(id); return; }
    running.add(id);
    try {
        do {
            again.delete(id);
            const children = await getGroups(member.client, member.guild.id);
            await syncMember(member, children);
        } while (again.has(id));
    } catch (error) {
        logger.error('[RoleGroups] sync failed:', error);
    } finally {
        running.delete(id);
        again.delete(id);
    }
}
