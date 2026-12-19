import {
    ContainerBuilder, MessageFlags, SeparatorBuilder, SeparatorSpacingSize, TextDisplayBuilder,
} from 'discord.js';
import { randomInt } from 'node:crypto';
import { COIN, fmt } from './coins.js';

export const MAX_ROLLS = 5;
export const MAX_PRIZES = 25;

export const RARITIES = [
    { key: 'common', name: 'Common', emoji: '⚪', color: 0x95a5a6, chance: 55 },
    { key: 'uncommon', name: 'Uncommon', emoji: '🟢', color: 0x2ecc71, chance: 25 },
    { key: 'rare', name: 'Rare', emoji: '🔵', color: 0x3498db, chance: 12 },
    { key: 'legendary', name: 'Legendary', emoji: '🟡', color: 0xf1c40f, chance: 6.5 },
    { key: 'mythic', name: 'Mythic', emoji: '🔴', color: 0xe74c3c, chance: 1.5 },
];
export const rarityOf = (key) => RARITIES.find((r) => r.key === key) ?? RARITIES[0];

const text = (c) => new TextDisplayBuilder().setContent(c);
const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
export const pct = (n) => `${Math.round(n * 100) / 100}%`;

export function defaultChances() {
    return Object.fromEntries(RARITIES.map((r) => [r.key, r.chance]));
}

/** Makes sure a stored roll has every field (older or hand-edited data can't break the shop). */
export function normaliseRoll(raw) {
    const chances = defaultChances();
    for (const r of RARITIES) {
        const v = Number(raw?.chances?.[r.key]);
        if (Number.isFinite(v) && v >= 0 && v <= 100) chances[r.key] = v;
    }
    return {
        id: String(raw?.id ?? ''),
        name: String(raw?.name ?? 'Roll').slice(0, 40),
        emoji: String(raw?.emoji ?? '🎲').slice(0, 40),
        description: String(raw?.description ?? '').slice(0, 80),
        price: Math.max(1, Math.trunc(Number(raw?.price) || 100)),
        chances,
        prizes: (Array.isArray(raw?.prizes) ? raw.prizes : [])
            .filter((p) => p?.roleId && RARITIES.some((r) => r.key === p.rarity))
            .map((p) => ({ roleId: String(p.roleId), rarity: p.rarity }))
            .slice(0, MAX_PRIZES),
    };
}

export const newRollId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** Shop embed line: only the rarities (with their chances), never the roles inside. */
export function rarityLine(roll) {
    const used = RARITIES.filter((r) => roll.prizes.some((p) => p.rarity === r.key));
    if (!used.length) return 'Nothing inside yet.';
    return used.map((r) => `${r.emoji} ${r.name} ${pct(roll.chances[r.key])}`).join(' · ');
}

/** Picks one prize the player doesn't own yet. Returns null when they own everything. */
export function pickPrize(roll, ownedIds, usable = () => true) {
    const open = roll.prizes.filter((p) => !ownedIds.has(p.roleId) && usable(p));
    if (!open.length) return null;
    const live = RARITIES.filter((r) => open.some((p) => p.rarity === r.key));
    let weights = live.map((r) => roll.chances[r.key]);
    if (!weights.some((w) => w > 0)) weights = live.map(() => 1);
    const total = weights.reduce((a, b) => a + b, 0);
    let x = (randomInt(0, 1_000_000) / 1_000_000) * total;
    let rarity = live[live.length - 1];
    for (let i = 0; i < live.length; i++) {
        if (x < weights[i]) { rarity = live[i]; break; }
        x -= weights[i];
    }
    const inRarity = open.filter((p) => p.rarity === rarity.key);
    return inRarity[randomInt(0, inRarity.length)];
}

/** Every prize grouped by rarity, for the editor and the spin message. */
export function poolText(roll, { owned = null, highlight = null } = {}) {
    const rows = [];
    for (const r of RARITIES) {
        const list = roll.prizes.filter((p) => p.rarity === r.key);
        if (!list.length) continue;
        const items = list.map((p) => `${p.roleId === highlight ? '**' : ''}<@&${p.roleId}>${p.roleId === highlight ? '**' : ''}${owned?.has(p.roleId) ? ' ✅' : ''}`).join(' ');
        rows.push(`${r.emoji} **${r.name}** · ${pct(roll.chances[r.key])}\n${items}`);
    }
    return rows.join('\n') || 'Nothing inside yet.';
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function frame({ roll, guild, reel, index, final, prize, balance, ownedAfter }) {
    const cur = reel[index];
    const rar = rarityOf(cur.rarity);
    const nameOf = (p) => guild.roles.cache.get(p.roleId)?.name ?? 'Unknown role';
    const line = (p, mark) => {
        const r = rarityOf(p.rarity);
        return mark ? `▶ ${r.emoji} **${r.name} · ${nameOf(p)}** ◀` : `${r.emoji} ${r.name} · ${nameOf(p)}`;
    };

    const head = final
        ? `## 🎉 ${rar.emoji} ${rar.name}!\nYou rolled <@&${prize.roleId}> from **${roll.name}**.\nThe role was added to your profile.`
        : `## ${roll.emoji} Rolling ${roll.name}...`;
    const reelText = final
        ? ''
        : [reel[(index - 1 + reel.length) % reel.length], cur, reel[(index + 1) % reel.length]]
            .map((p, k) => `> ${line(p, k === 1)}`).join('\n');

    const c = new ContainerBuilder().setAccentColor(rar.color).addTextDisplayComponents(text(head));
    if (reelText) c.addSeparatorComponents(sep()).addTextDisplayComponents(text(reelText));
    c.addSeparatorComponents(sep()).addTextDisplayComponents(text(`### What's inside\n${poolText(roll, { owned: final ? ownedAfter : null, highlight: final ? prize.roleId : null })}`.slice(0, 3900)));
    if (final) c.addSeparatorComponents(sep()).addTextDisplayComponents(text(`-# You have ${COIN} ${fmt(balance)} coins left`));
    return { components: [c], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

/**
 * Plays the spin inside a (hidden) interaction reply and ends on `prize`.
 * `i` is the interaction that was already deferred.
 */
export async function playSpin(i, { roll, guild, prize, balance, ownedAfter, delays = [650, 650, 700, 750, 850, 1000, 1200, 1450, 1800] }) {
    const others = roll.prizes.length > 1 ? roll.prizes.filter((p) => p.roleId !== prize.roleId) : roll.prizes;
    const reel = [];
    for (let k = 0; k < delays.length; k++) {
        let pick;
        do { pick = others[randomInt(0, others.length)]; } while (others.length > 1 && reel.length && reel[reel.length - 1].roleId === pick.roleId);
        reel.push(pick);
    }
    reel.push(prize);
    // The first frame replaces the hidden "thinking" message, the rest edit it (the reply was deferred as hidden)
    for (let k = 0; k < reel.length; k++) {
        const payload = frame({ roll, guild, reel, index: k, final: false, prize, balance });
        await i.editReply(payload).catch(() => {});
        await wait(delays[k]);
    }
    const done = frame({ roll, guild, reel, index: reel.length - 1, final: true, prize, balance, ownedAfter });
    await i.editReply(done).catch(() => {});
}
