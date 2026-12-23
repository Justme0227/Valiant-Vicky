import { logger } from '../../utils/logger.js';
import { getLevelingConfig, getUserLevelData, saveLevelingConfig } from './leveling.js';

import { getUserLevelPrefix } from '../../utils/database/keys.js';

async function listLevelUserIds(client, guildId) {
    if (!client.db?.list) return [];

    const prefixes = [getUserLevelPrefix(guildId), `${guildId}:leveling:users:`];
    const userIds = new Set();

    for (const prefix of prefixes) {
        let keys = await client.db.list(prefix).catch(() => []);
        if (!Array.isArray(keys)) {
            keys = typeof keys === 'object' && keys !== null ? Object.keys(keys) : [];
        }

        for (const key of keys) {
            if (!key.startsWith(prefix)) continue;
            const userId = key.slice(prefix.length);
            if (/^\d{17,19}$/.test(userId)) userIds.add(userId);
        }
    }

    return [...userIds];
}

/**
 * Gives a member the level role for their level and takes away the other level roles.
 * Only the highest reward at or below their level stays (roles are never removed if they are the one being kept).
 */
export async function applyLevelRoles(guild, member, level, rewards, reason = 'Level role update') {
    const result = { added: null, removed: [] };
    const entries = Object.entries(rewards || {})
        .map(([lvl, roleId]) => ({ lvl: Number(lvl), roleId }))
        .filter((e) => Number.isFinite(e.lvl));
    if (!entries.length) return result;

    const earned = entries.filter((e) => e.lvl <= level).sort((a, b) => b.lvl - a.lvl);
    const keepId = earned[0]?.roleId ?? null;
    const rewardIds = new Set(entries.map((e) => e.roleId));

    if (keepId && !member.roles.cache.has(keepId)) {
        const role = guild.roles.cache.get(keepId) || (await guild.roles.fetch(keepId).catch(() => null));
        if (role) {
            await member.roles.add(role, reason);
            result.added = role;
        }
    }
    for (const roleId of rewardIds) {
        if (roleId === keepId || !member.roles.cache.has(roleId)) continue;
        try {
            await member.roles.remove(roleId, `${reason} (replaced by a higher level role)`);
            result.removed.push(roleId);
        } catch (error) {
            logger.warn(`Could not remove old level role ${roleId} from ${member.id}: ${error.message}`);
        }
    }
    return result;
}

export async function reconcileLevelRoles(client, guildId = null) {
    const summary = {
        scannedGuilds: 0,
        prunedRewardEntries: 0,
        rolesReAwarded: 0,
        errors: 0,
    };

    const guilds = guildId
        ? [client.guilds.cache.get(guildId)].filter(Boolean)
        : [...client.guilds.cache.values()];

    for (const guild of guilds) {
        summary.scannedGuilds += 1;

        try {
            const cfg = await getLevelingConfig(client, guild.id);
            if (cfg.enabled === false) continue;

            const rewards = { ...(cfg.roleRewards || {}) };
            if (Object.keys(rewards).length === 0) continue;

            let configChanged = false;

            for (const [level, roleId] of Object.entries(rewards)) {
                const role =
                    guild.roles.cache.get(roleId) || (await guild.roles.fetch(roleId).catch(() => null));
                if (!role) {
                    delete rewards[level];
                    configChanged = true;
                    summary.prunedRewardEntries += 1;
                    logger.warn(
                        `Removed missing level ${level} reward role ${roleId} from config in guild ${guild.id}`,
                    );
                }
            }

            if (configChanged) {
                cfg.roleRewards = rewards;
                await saveLevelingConfig(client, guild.id, cfg);
            }

            if (Object.keys(rewards).length === 0) continue;

            const userIds = await listLevelUserIds(client, guild.id);

            for (const userId of userIds) {
                const levelData = await getUserLevelData(client, guild.id, userId);
                const member = await guild.members.fetch(userId).catch(() => null);
                if (!member) continue;

                try {
                    const res = await applyLevelRoles(guild, member, levelData.level, rewards, 'Level role sync');
                    if (res.added) summary.rolesReAwarded += 1;
                } catch (error) {
                    summary.errors += 1;
                    logger.warn(`Could not sync level roles for ${userId} in guild ${guild.id}:`, error.message);
                }
            }
        } catch (error) {
            summary.errors += 1;
            logger.warn(`Level role sync failed for guild ${guild.id}:`, error.message);
        }
    }

    return summary;
}
