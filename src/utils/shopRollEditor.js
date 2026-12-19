import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags, ModalBuilder,
    PermissionFlagsBits, RoleSelectMenuBuilder, SeparatorBuilder, SeparatorSpacingSize,
    StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { hasDangerousPermissions } from '../services/reactionRoleService.js';
import { COIN, fmt, getSettings, saveSettings } from './coins.js';
import { logger } from './logger.js';
import {
    MAX_PRIZES, MAX_ROLLS, RARITIES, defaultChances, newRollId, normaliseRoll, pct, poolText, rarityOf,
} from './shopRolls.js';

const IDLE_MS = 10 * 60_000;
const MODAL_MS = 5 * 60_000;
const text = (c) => new TextDisplayBuilder().setContent(c);
const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

const field = (id, label, value, { required = true, max = 80, placeholder = '', style = TextInputStyle.Short } = {}) =>
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(id).setLabel(label.slice(0, 45)).setStyle(style).setRequired(required).setMaxLength(max).setValue(String(value ?? '').slice(0, max)).setPlaceholder(placeholder.slice(0, 100)));

/** Admin panel for the shop rolls. Opens as a hidden container. */
export async function openRollEditor(interaction) {
    const client = interaction.client;
    const guild = interaction.guild;
    const guildId = interaction.guildId;
    const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const id = (name) => `sroll-${sid}-${name}`;
    const state = { rollId: null, rarity: 'common', confirmDelete: false };

    const load = async () => {
        const settings = await getSettings(client, guildId);
        settings.rolls = settings.rolls.map(normaliseRoll);
        return settings;
    };

    const render = async () => {
        const settings = await load();
        const rolls = settings.rolls;
        if (!rolls.find((r) => r.id === state.rollId)) state.rollId = rolls[0]?.id ?? null;
        const roll = rolls.find((r) => r.id === state.rollId) ?? null;

        const c = new ContainerBuilder().setAccentColor(0x9b59b6).addTextDisplayComponents(text([
            '## 🎲 Shop Rolls',
            `-# Members pay coins and get one random role from a roll. You can have up to ${MAX_ROLLS} rolls. Pick one below to edit it.`,
        ].join('\n')));

        const options = rolls.map((r) => ({ label: r.name.slice(0, 100), description: `${fmt(r.price)} coins · ${r.prizes.length} role${r.prizes.length === 1 ? '' : 's'}`.slice(0, 100), value: r.id, default: r.id === state.rollId }));
        if (rolls.length < MAX_ROLLS) options.push({ label: 'Create a new roll', description: `${rolls.length}/${MAX_ROLLS} rolls used`, value: 'new', emoji: '➕' });
        c.addActionRowComponents(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(id('pick')).setPlaceholder('Choose a roll to edit...').addOptions(options),
        ));

        if (!roll) {
            c.addSeparatorComponents(sep()).addTextDisplayComponents(text('No rolls yet. Choose **Create a new roll** in the menu above.'));
            return { components: [c], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
        }

        const total = RARITIES.reduce((a, r) => a + (roll.prizes.some((p) => p.rarity === r.key) ? roll.chances[r.key] : 0), 0);
        const odds = Math.round(total * 100) / 100;
        c.addSeparatorComponents(sep()).addTextDisplayComponents(text([
            `### ${roll.emoji} ${roll.name} · ${COIN} ${fmt(roll.price)}`,
            roll.description ? `> ${roll.description}` : '',
            '',
            poolText(roll),
            '',
            roll.prizes.length
                ? `-# Chances of the rarities that have roles add up to ${pct(odds)}${odds === 100 ? '' : ' (they get scaled to 100% when someone rolls)'}. Roles a member already owns can't be rolled again.`
                : '-# Add roles below. Chances only count for rarities that have at least one role.',
        ].filter((l) => l !== undefined).join('\n').slice(0, 3800)));

        const rar = rarityOf(state.rarity);
        c.addSeparatorComponents(sep());
        c.addActionRowComponents(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(id('rarity')).setPlaceholder(`New roles go in: ${rar.name}`).addOptions(
                RARITIES.map((r) => ({ label: `${r.name} (${pct(roll.chances[r.key])})`, value: r.key, emoji: r.emoji, default: r.key === state.rarity })),
            ),
        ));
        c.addActionRowComponents(new ActionRowBuilder().addComponents(
            new RoleSelectMenuBuilder().setCustomId(id('addroles')).setPlaceholder(`Add roles as ${rar.name}...`).setMinValues(1).setMaxValues(10),
        ));
        if (roll.prizes.length) {
            c.addActionRowComponents(new ActionRowBuilder().addComponents(
                new StringSelectMenuBuilder().setCustomId(id('remove')).setPlaceholder('Take roles out of this roll...').setMinValues(1).setMaxValues(Math.min(roll.prizes.length, 25)).addOptions(
                    roll.prizes.slice(0, 25).map((p) => ({ label: (guild.roles.cache.get(p.roleId)?.name ?? 'Deleted role').slice(0, 100), description: rarityOf(p.rarity).name, value: p.roleId, emoji: rarityOf(p.rarity).emoji })),
                ),
            ));
        }
        c.addActionRowComponents(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(id('details')).setLabel('Edit details').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(id('chances')).setLabel('Edit chances').setEmoji('🎯').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(id('delete')).setLabel(state.confirmDelete ? 'Press again to delete' : 'Delete roll').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
        ));
        return { components: [c], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
    };

    const response = await interaction.reply({ ...(await render()), flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral, withResponse: true });
    const message = response?.resource?.message ?? (await interaction.fetchReply());

    const ask = async (i, title, rows) => {
        const modalId = id(`m${Math.random().toString(36).slice(2, 7)}`);
        await i.showModal(new ModalBuilder().setCustomId(modalId).setTitle(title.slice(0, 45)).addComponents(...rows));
        return i.awaitModalSubmit({ time: MODAL_MS, filter: (x) => x.customId === modalId && x.user.id === interaction.user.id }).catch(() => null);
    };

    const refresh = async () => interaction.editReply(await render()).catch((e) => logger.debug(`[Rolls] refresh failed: ${e.message}`));

    const collector = message.createMessageComponentCollector({
        filter: (i) => i.customId.startsWith(`sroll-${sid}-`) && i.user.id === interaction.user.id,
        idle: IDLE_MS,
    });

    collector.on('collect', async (i) => {
        try {
            const action = i.customId.slice(`sroll-${sid}-`.length);
            if (action !== 'delete') state.confirmDelete = false;
            const settings = await load();
            const roll = settings.rolls.find((r) => r.id === state.rollId);

            if (action === 'pick') {
                const value = i.values[0];
                if (value === 'new') {
                    if (settings.rolls.length >= MAX_ROLLS) return await i.reply({ content: `❌ You already have ${MAX_ROLLS} rolls.`, flags: MessageFlags.Ephemeral });
                    const m = await ask(i, 'New shop roll', [
                        field('name', 'Name', '', { max: 40, placeholder: 'Gradient Roll' }),
                        field('price', 'Price in coins', '500', { max: 10 }),
                        field('description', 'Short description (optional)', '', { required: false, max: 80 }),
                        field('emoji', 'Emoji (optional)', '🎲', { required: false, max: 40 }),
                    ]);
                    if (!m) return;
                    await m.deferUpdate();
                    const price = Math.trunc(Number(String(m.fields.getTextInputValue('price')).replace(/[,\s]/g, '')));
                    if (!Number.isFinite(price) || price < 1 || price > 1_000_000_000) return await m.followUp({ content: '❌ The price must be a number from 1 to 1,000,000,000.', flags: MessageFlags.Ephemeral });
                    const fresh = await load();
                    if (fresh.rolls.length >= MAX_ROLLS) return;
                    const created = normaliseRoll({
                        id: newRollId(), name: m.fields.getTextInputValue('name').trim() || 'Roll', price,
                        description: m.fields.getTextInputValue('description').trim(), emoji: m.fields.getTextInputValue('emoji').trim() || '🎲',
                        chances: defaultChances(), prizes: [],
                    });
                    fresh.rolls.push(created);
                    await saveSettings(client, guildId, fresh);
                    state.rollId = created.id;
                    return await refresh();
                }
                state.rollId = value;
                await i.deferUpdate();
                return await refresh();
            }

            if (!roll) return await i.reply({ content: '❌ Pick or create a roll first.', flags: MessageFlags.Ephemeral });

            if (action === 'rarity') {
                state.rarity = i.values[0];
                await i.deferUpdate();
                return await refresh();
            }

            if (action === 'addroles') {
                await i.deferUpdate();
                const me = guild.members.me;
                const problems = [];
                let added = 0;
                for (const role of i.roles.values()) {
                    if (roll.prizes.length >= MAX_PRIZES) { problems.push(`A roll holds up to ${MAX_PRIZES} roles.`); break; }
                    if (role.id === guild.id || role.managed) { problems.push(`${role.name}: can't be given out (@everyone or managed by a bot).`); continue; }
                    if (hasDangerousPermissions(role)) { problems.push(`${role.name}: has powerful permissions, so it can't be a prize.`); continue; }
                    if (!me.permissions.has(PermissionFlagsBits.ManageRoles) || role.position >= me.roles.highest.position) { problems.push(`${role.name}: it is above my highest role.`); continue; }
                    const existing = roll.prizes.find((p) => p.roleId === role.id);
                    if (existing) existing.rarity = state.rarity; // already in this roll: just move it
                    else roll.prizes.push({ roleId: role.id, rarity: state.rarity });
                    added++;
                }
                if (added) await saveSettings(client, guildId, settings);
                await refresh();
                if (problems.length) await i.followUp({ content: `⚠️ Skipped:\n${problems.slice(0, 8).join('\n')}`.slice(0, 1900), flags: MessageFlags.Ephemeral }).catch(() => {});
                return;
            }

            if (action === 'remove') {
                await i.deferUpdate();
                roll.prizes = roll.prizes.filter((p) => !i.values.includes(p.roleId));
                await saveSettings(client, guildId, settings);
                return await refresh();
            }

            if (action === 'details') {
                const m = await ask(i, 'Edit roll details', [
                    field('name', 'Name', roll.name, { max: 40 }),
                    field('price', 'Price in coins', roll.price, { max: 10 }),
                    field('description', 'Short description (optional)', roll.description, { required: false, max: 80 }),
                    field('emoji', 'Emoji (optional)', roll.emoji, { required: false, max: 40 }),
                ]);
                if (!m) return;
                await m.deferUpdate();
                const price = Math.trunc(Number(String(m.fields.getTextInputValue('price')).replace(/[,\s]/g, '')));
                if (!Number.isFinite(price) || price < 1 || price > 1_000_000_000) return await m.followUp({ content: '❌ The price must be a number from 1 to 1,000,000,000.', flags: MessageFlags.Ephemeral });
                const fresh = await load();
                const target = fresh.rolls.find((r) => r.id === roll.id);
                if (!target) return;
                Object.assign(target, {
                    name: m.fields.getTextInputValue('name').trim() || target.name, price,
                    description: m.fields.getTextInputValue('description').trim(), emoji: m.fields.getTextInputValue('emoji').trim() || '🎲',
                });
                await saveSettings(client, guildId, fresh);
                return await refresh();
            }

            if (action === 'chances') {
                const m = await ask(i, 'Chances in % (can use decimals)', RARITIES.map((r) => field(r.key, `${r.name} %`, roll.chances[r.key], { max: 7, placeholder: 'e.g. 2.5' })));
                if (!m) return;
                await m.deferUpdate();
                const next = {};
                for (const r of RARITIES) {
                    const v = Number(String(m.fields.getTextInputValue(r.key)).replace('%', '').replace(',', '.').trim());
                    if (!Number.isFinite(v) || v < 0 || v > 100) return await m.followUp({ content: `❌ **${r.name}** must be a number from 0 to 100 (like 2.5).`, flags: MessageFlags.Ephemeral });
                    next[r.key] = Math.round(v * 100) / 100;
                }
                const fresh = await load();
                const target = fresh.rolls.find((r) => r.id === roll.id);
                if (!target) return;
                target.chances = next;
                await saveSettings(client, guildId, fresh);
                return await refresh();
            }

            if (action === 'delete') {
                await i.deferUpdate();
                if (!state.confirmDelete) { state.confirmDelete = true; return await refresh(); }
                state.confirmDelete = false;
                settings.rolls = settings.rolls.filter((r) => r.id !== roll.id);
                await saveSettings(client, guildId, settings);
                state.rollId = null;
                return await refresh();
            }
        } catch (error) {
            if (error?.code === 10062 || error?.code === 40060) return;
            logger.error('[Rolls] editor failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            if (i.deferred || i.replied) await i.followUp(payload).catch(() => {});
            else await i.reply(payload).catch(() => {});
        }
    });

    collector.on('end', () => { interaction.editReply({ components: [] }).catch(() => {}); });
}
