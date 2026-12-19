import {
    ActionRowBuilder, ContainerBuilder, MessageFlags, SectionBuilder, SeparatorBuilder, SeparatorSpacingSize,
    StringSelectMenuBuilder, TextDisplayBuilder, ThumbnailBuilder,
} from 'discord.js';
import { COIN, fmt, getUser } from './coins.js';
import { RARITIES, rarityOf } from './shopRolls.js';
import { rankTitle } from './chessElo.js';

const text = (c) => new TextDisplayBuilder().setContent(c);
const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

export const INVENTORY_PAGES = [
    { value: 'overview', label: 'Overview', description: 'Coins, roles and highlights', emoji: '🎒' },
    { value: 'roles', label: 'Roles', description: 'Every role you own', emoji: '🎭' },
    { value: 'rolls', label: 'Rolls', description: 'Your shop roll history', emoji: '🎲' },
    { value: 'games', label: 'Game stats', description: 'Coinflip, trivia, mines and more', emoji: '🎰' },
    { value: 'chess', label: 'Chess', description: 'Your Elo rating and record', emoji: '♟️' },
];

const ago = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

function pageBody(page, { user, member, guild }) {
    const s = user.stats;
    const roles = user.roles.filter((id) => guild.roles.cache.has(id));

    if (page === 'roles') {
        const list = roles.map((id) => `<@&${id}>`).join(' ');
        return [
            `### 🎭 Roles (${roles.length})`,
            list || 'None yet. Buy some in `/shop view`.',
            '',
            `✏️ **Nickname pass:** ${user.nickPass ? '✅ Owned, use `/shop nickname`' : '❌ Not owned'}`,
        ].join('\n').slice(0, 3800);
    }

    if (page === 'rolls') {
        const r = user.rolls;
        if (!r.total) return '### 🎲 Rolls\nYou haven\'t bought a roll yet. Look for the 🎲 items in `/shop view`.';
        const counts = RARITIES.map((x) => `${x.emoji} ${x.name}: **${fmt(r.byRarity[x.key] ?? 0)}**`).join('\n');
        const recent = r.recent.slice(0, 10).map((x) => `${rarityOf(x.rarity).emoji} <@&${x.roleId}> · ${x.roll} · ${ago(x.at)}`).join('\n');
        return [`### 🎲 Rolls (${fmt(r.total)} bought)`, counts, '', '**Latest rolls**', recent].join('\n').slice(0, 3800);
    }

    if (page === 'games') {
        const lines = [
            `🪙 **Coinflip:** ${fmt(s.flipsWon)} won / ${fmt(s.flipsLost)} lost`,
            `🧠 **Trivia:** ${fmt(s.triviaCorrect)} correct / ${fmt(s.triviaWrong)} wrong`,
            `🃏 **Memory:** ${fmt(s.memoryWins)} won / ${fmt(s.memoryLosses)} lost`,
            `💣 **Mines:** ${fmt(s.minesWon)} won / ${fmt(s.minesLost)} lost`,
            `♠️ **Blackjack:** ${fmt(s.bjWon)} won / ${fmt(s.bjLost)} lost / ${fmt(s.bjPush)} push`,
            '',
            `📊 **Wagered:** ${COIN} ${fmt(s.wagered)}`,
            `${s.profit >= 0 ? '📈' : '📉'} **Net profit:** ${COIN} ${s.profit < 0 ? '-' : ''}${fmt(Math.abs(s.profit))}`,
            `🏆 **Biggest win:** ${COIN} ${fmt(s.biggestWin)}`,
        ];
        return ['### 🎰 Game stats', ...lines].join('\n');
    }

    if (page === 'chess') {
        const c = user.chess;
        if (!c.games) return `### ♟️ Chess\nRating **${fmt(c.elo)}**. You haven't played a ranked game yet, start one with \`/duel\` and pick chess.`;
        return [
            '### ♟️ Chess',
            `**Rating:** ${fmt(c.elo)} · ${rankTitle(c.elo)} (peak ${fmt(c.peak)})`,
            `**Games:** ${fmt(c.games)} · ${fmt(c.wins)} won / ${fmt(c.losses)} lost / ${fmt(c.draws)} drawn`,
        ].join('\n');
    }

    // overview
    const top = RARITIES.slice().reverse().find((x) => (user.rolls.byRarity[x.key] ?? 0) > 0);
    return [
        `### ${COIN} ${fmt(user.coins)} coins`,
        `🎭 **Roles:** ${fmt(roles.length)}`,
        `✏️ **Nickname pass:** ${user.nickPass ? 'Owned' : 'Not owned'}`,
        `🎲 **Rolls bought:** ${fmt(user.rolls.total)}${top ? ` · best: ${top.emoji} ${top.name}` : ''}`,
        `♟️ **Chess rating:** ${fmt(user.chess.elo)} (${rankTitle(user.chess.elo)})`,
        `${user.stats.profit >= 0 ? '📈' : '📉'} **Gambling profit:** ${COIN} ${user.stats.profit < 0 ? '-' : ''}${fmt(Math.abs(user.stats.profit))}`,
    ].join('\n');
}

/** The inventory container for one member and one page. */
export function buildInventory({ user, member, guild, page, customId }) {
    const container = new ContainerBuilder()
        .setAccentColor(0xf1c40f)
        .addSectionComponents(
            new SectionBuilder()
                .addTextDisplayComponents(text(`## 🎒 ${member.displayName}'s Inventory`))
                .setThumbnailAccessory(new ThumbnailBuilder().setURL(member.displayAvatarURL({ extension: 'png', size: 256, forceStatic: true }))),
        )
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(pageBody(page, { user, member, guild })))
        .addSeparatorComponents(sep())
        .addActionRowComponents(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder('Look at something else...').addOptions(
                INVENTORY_PAGES.map((p) => ({ ...p, default: p.value === page })),
            ),
        ));
    return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

export async function loadInventory(client, guild, userId) {
    const [user, member] = await Promise.all([getUser(client, guild.id, userId), guild.members.fetch(userId)]);
    return { user, member, guild };
}
