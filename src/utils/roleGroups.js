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

/** Makes one member's parent roles match their child roles. Returns how many roles were changed. */
export async function syncMember(member, children) {
    const guild = member.guild;
    const parentIds = new Set(Object.values(children).flat());
    if (!parentIds.size) return 0;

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
    return add.length + remove.length;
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
