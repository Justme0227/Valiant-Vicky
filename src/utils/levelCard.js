import {
    ContainerBuilder, MessageFlags, SectionBuilder, SeparatorBuilder, SeparatorSpacingSize,
    TextDisplayBuilder, ThumbnailBuilder,
} from 'discord.js';
import { getLevelingConfig, getUserLevelData, getXpForLevel, curveOf } from '../services/leveling/leveling.js';

const text = (c) => new TextDisplayBuilder().setContent(c);
const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
const n = (v) => Number(v).toLocaleString('en-US');

function bar(pct, len = 16) {
    const filled = Math.max(0, Math.min(len, Math.round((pct / 100) * len)));
    return '▰'.repeat(filled) + '▱'.repeat(len - filled);
}

/** Position of a member among everyone with XP (by total XP). 0 when unknown. */
async function rankPosition(client, guildId, userId, ownTotal) {
    try {
        const keys = await client.db.list(`guild:${guildId}:leveling:users:`);
        let ahead = 0;
        for (const key of keys ?? []) {
            if (key.endsWith(`:${userId}`)) continue;
            const row = await client.db.get(key);
            if ((row?.totalXp ?? 0) > ownTotal) ahead++;
        }
        return ahead + 1;
    } catch {
        return 0;
    }
}

/** Builds the level container for one member. Returns { components, flags } ready for reply/send. */
export async function buildLevelCard(client, guild, member) {
    const cfg = await getLevelingConfig(client, guild.id);
    if (!cfg?.enabled) {
        return { content: 'The leveling system is currently disabled on this server.' };
    }
    const { maxLevel } = curveOf(cfg);
    const data = await getUserLevelData(client, guild.id, member.id);
    const level = Math.min(data.level, maxLevel);
    const atMax = level >= maxLevel;
    const need = atMax ? 0 : getXpForLevel(level, cfg);
    const have = atMax ? 0 : Math.min(data.xp, need);
    const pct = atMax ? 100 : need > 0 ? Math.floor((have / need) * 100) : 0;
    const pos = await rankPosition(client, guild.id, member.id, data.totalXp);

    const head = new SectionBuilder()
        .addTextDisplayComponents(text([
            `## ${member.displayName}`,
            `**Level ${level}** / ${maxLevel}${pos ? ` · Rank **#${pos}**` : ''}`,
        ].join('\n')))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(member.displayAvatarURL({ extension: 'png', size: 256, forceStatic: true })));

    const progress = atMax
        ? `🏆 **Max level reached!**\n${bar(100)} 100%`
        : `**Progress to level ${level + 1}**\n${bar(pct)} ${pct}%\n\`${n(have)} / ${n(need)} XP\` · ${n(need - have)} to go`;

    const stats = [
        `⭐ **Total XP:** ${n(data.totalXp)}`,
        atMax ? '🎯 **Next level:** none, you are at the top' : `🎯 **Next level costs:** ${n(need)} XP`,
    ].join('\n');

    // Next role reward, if the server set any
    let reward = '';
    const rewards = Object.entries(cfg.roleRewards ?? {}).map(([lvl, id]) => [Number(lvl), id]).filter(([lvl]) => lvl > level).sort((a, b) => a[0] - b[0]);
    if (rewards.length) {
        const [lvl, id] = rewards[0];
        reward = `\n🎁 **Next reward:** <@&${id}> at level ${lvl} (${lvl - level} level${lvl - level === 1 ? '' : 's'} away)`;
    }

    const container = new ContainerBuilder()
        .setAccentColor(atMax ? 0xf1c40f : 0x2ecc71)
        .addSectionComponents(head)
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(progress))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(stats + reward))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(`-# Chat to earn XP · ${cfg.xpCooldown ?? 60}s between XP grants · \`/leaderboard\` shows the top members`));

    return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}
