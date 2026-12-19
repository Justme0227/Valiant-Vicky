import {
    ActionRowBuilder,
    MessageFlags,
    PermissionFlagsBits,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import { hasDangerousPermissions } from '../../services/reactionRoleService.js';
import { detectOffense } from '../../utils/strikeSystem.js';
import {
    COIN,
    COLORS,
    coinEmbed,
    coins,
    ephemeral,
    fmt,
    getSettings,
    getUser,
    isAdmin,
    saveSettings,
    updateUser,
} from '../../utils/coins.js';
import { openRollEditor } from '../../utils/shopRollEditor.js';
import { MAX_ROLLS, normaliseRoll, pickPrize, playSpin, rarityLine } from '../../utils/shopRolls.js';

const MAX_SHOP_ROLES = 24 - MAX_ROLLS; // a dropdown holds 25 options: nickname pass + up to 5 rolls + roles
const IDLE_MS = 5 * 60_000;

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('shop')
        .setDescription('Spend your coins on roles and perks')
        .setDMPermission(false)
        .addSubcommand((s) => s
            .setName('view')
            .setDescription('Open the shop and buy things'))
        .addSubcommand((s) => s
            .setName('nickname')
            .setDescription('Change your server nickname (needs the nickname pass from the shop)')
            .addStringOption((o) => o.setName('name').setDescription('Your new nickname, or "reset" to remove it').setRequired(true).setMinLength(1).setMaxLength(32)))
        .addSubcommand((s) => s
            .setName('additem')
            .setDescription('Admin: put a role in the shop')
            .addRoleOption((o) => o.setName('role').setDescription('Role to sell').setRequired(true))
            .addIntegerOption((o) => o.setName('price').setDescription('Price in coins').setRequired(true).setMinValue(1).setMaxValue(1_000_000_000))
            .addStringOption((o) => o.setName('description').setDescription('Short text shown in the shop').setMaxLength(80)))
        .addSubcommand((s) => s
            .setName('removeitem')
            .setDescription('Admin: take a role out of the shop')
            .addRoleOption((o) => o.setName('role').setDescription('Role to remove').setRequired(true)))
        .addSubcommand((s) => s
            .setName('rolls')
            .setDescription('Admin: create and edit the shop rolls (random role prizes with rarities)'))
        .addSubcommand((s) => s
            .setName('nickprice')
            .setDescription('Admin: set the nickname pass price (0 = not for sale)')
            .addIntegerOption((o) => o.setName('price').setDescription('Price in coins').setRequired(true).setMinValue(0).setMaxValue(1_000_000_000))),

    async execute(interaction) {
        const client = interaction.client;
        const guild = interaction.guild;
        const guildId = interaction.guildId;
        const userId = interaction.user.id;
        const sub = interaction.options.getSubcommand();

        try {
            // ----------------------------------------------------------- admin
            if (sub === 'rolls') {
                if (!isAdmin(interaction)) return interaction.reply(ephemeral('❌ You need the **Manage Server** permission for that.'));
                return await openRollEditor(interaction);
            }
            if (sub === 'additem' || sub === 'removeitem' || sub === 'nickprice') {
                if (!isAdmin(interaction)) return interaction.reply(ephemeral('❌ You need the **Manage Server** permission for that.'));
                const settings = await getSettings(client, guildId);

                if (sub === 'nickprice') {
                    settings.nickPrice = interaction.options.getInteger('price');
                    await saveSettings(client, guildId, settings);
                    return interaction.reply(ephemeral(settings.nickPrice ? `✅ The nickname pass now costs ${COIN} **${fmt(settings.nickPrice)}**.` : '✅ The nickname pass is no longer for sale.'));
                }

                const role = interaction.options.getRole('role');
                if (sub === 'removeitem') {
                    const before = settings.roles.length;
                    settings.roles = settings.roles.filter((r) => r.roleId !== role.id);
                    if (settings.roles.length === before) return interaction.reply(ephemeral(`ℹ️ ${role} isn't in the shop.`));
                    await saveSettings(client, guildId, settings);
                    return interaction.reply({ ...ephemeral(`✅ ${role} was removed from the shop. People who already bought it keep it.`), allowedMentions: { parse: [] } });
                }

                const me = guild.members.me;
                if (role.id === guild.id) return interaction.reply(ephemeral('❌ You can\'t sell @everyone.'));
                if (role.managed) return interaction.reply(ephemeral('❌ That role is managed by a bot/integration and can\'t be given out.'));
                if (hasDangerousPermissions(role)) return interaction.reply(ephemeral('❌ That role has powerful permissions (Administrator, Manage Server...) so it can\'t be sold.'));
                if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) return interaction.reply(ephemeral('❌ I need the **Manage Roles** permission first.'));
                if (role.position >= me.roles.highest.position) return interaction.reply(ephemeral('❌ That role is above my highest role. Move my role above it in Server Settings → Roles.'));

                const price = interaction.options.getInteger('price');
                const description = interaction.options.getString('description')?.trim() ?? '';
                const existing = settings.roles.find((r) => r.roleId === role.id);
                if (!existing && settings.roles.length >= MAX_SHOP_ROLES) return interaction.reply(ephemeral(`❌ The shop can hold ${MAX_SHOP_ROLES} roles. Remove one first.`));

                if (existing) Object.assign(existing, { price, description });
                else settings.roles.push({ roleId: role.id, price, description });
                await saveSettings(client, guildId, settings);
                return interaction.reply({ ...ephemeral(`✅ ${role} is ${existing ? 'updated' : 'now in the shop'} for ${COIN} **${fmt(price)}**.`), allowedMentions: { parse: [] } });
            }

            // -------------------------------------------------------- nickname
            if (sub === 'nickname') {
                const user = await getUser(client, guildId, userId);
                if (!user.nickPass) return interaction.reply(ephemeral('✏️ You need the **Nickname Pass** first. Buy it in `/shop view`.'));

                const member = await guild.members.fetch(userId);
                if (!member.manageable) return interaction.reply(ephemeral('❌ I can\'t change your nickname (you\'re the server owner or your role is above mine).'));

                const wanted = interaction.options.getString('name').trim();
                const reset = wanted.toLowerCase() === 'reset';
                if (!reset && detectOffense(wanted)) return interaction.reply(ephemeral('❌ That nickname isn\'t allowed.'));

                await member.setNickname(reset ? null : wanted, 'Coin shop nickname pass');
                return interaction.reply(ephemeral(reset ? '✅ Your nickname was reset.' : `✅ Your nickname is now **${wanted}**.`));
            }

            // ------------------------------------------------------------ view
            const buildView = async () => {
                const [settings, user, member] = await Promise.all([
                    getSettings(client, guildId),
                    getUser(client, guildId, userId),
                    guild.members.fetch(userId),
                ]);

                const rolls = settings.rolls.map(normaliseRoll).filter((r) => r.prizes.length > 0);
                const roleItems = settings.roles
                    .map((item) => ({ ...item, role: guild.roles.cache.get(item.roleId) }))
                    .filter((item) => item.role);

                const lines = roleItems.map((item) => {
                    const owned = member.roles.cache.has(item.roleId);
                    return `${item.role} · ${COIN} **${fmt(item.price)}**${owned ? ' ✅ Owned' : ''}${item.description ? `\n> ${item.description}` : ''}`;
                });

                const nickLine = settings.nickPrice > 0
                    ? `${user.nickPass ? '✅ Owned' : `${COIN} **${fmt(settings.nickPrice)}**`}\n> Change your nickname any time with \`/shop nickname\`.`
                    : 'Not for sale right now.';

                const rollLines = rolls.map((r) => `${r.emoji} **${r.name}** · ${COIN} **${fmt(r.price)}**${r.description ? `\n> ${r.description}` : ''}\n${rarityLine(r)}`);

                const embed = coinEmbed({
                    title: '🛒 Shop',
                    description: `You have ${coins(user.coins)}.\nPick something from the menu below to buy it.`,
                    color: COLORS.info,
                    balance: user.coins,
                    fields: [
                        ...(rollLines.length ? [{ name: '🎲 Rolls', value: rollLines.join('\n\n').slice(0, 1024) }] : []),
                        { name: '🎭 Roles', value: (lines.join('\n\n') || 'No roles for sale yet. Admins can add some with `/shop additem`.').slice(0, 1024) },
                        { name: '✏️ Nickname Pass', value: nickLine },
                    ],
                });

                const rollOptions = rolls.map((r) => ({
                    label: r.name.slice(0, 100),
                    description: `${fmt(r.price)} coins · random role`,
                    value: `roll:${r.id}`,
                    emoji: '🎲',
                }));
                const options = [
                    ...rollOptions,
                    ...roleItems.map((item) => ({
                        label: item.role.name.slice(0, 100),
                        description: `${fmt(item.price)} coins${member.roles.cache.has(item.roleId) ? ' · Owned' : ''}`,
                        value: `role:${item.roleId}`,
                    })).slice(0, 24 - rollOptions.length),
                ];
                if (settings.nickPrice > 0) {
                    options.push({
                        label: 'Nickname Pass',
                        description: `${fmt(settings.nickPrice)} coins${user.nickPass ? ' · Owned' : ''}`,
                        value: 'nick',
                        emoji: '✏️',
                    });
                }

                const components = options.length
                    ? [new ActionRowBuilder().addComponents(
                        new StringSelectMenuBuilder().setCustomId(`shop-${sid}-buy`).setPlaceholder('Choose something to buy...').addOptions(options),
                    )]
                    : [];
                return { embeds: [embed], components };
            };

            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const response = await interaction.reply({ ...(await buildView()), flags: MessageFlags.Ephemeral, withResponse: true });
            const message = response?.resource?.message ?? (await interaction.fetchReply());

            // Buying a roll: pay, pick a role they don't own, give it, then play the (hidden) spin
            const buyRoll = async (i, settings, rollId) => {
                const roll = settings.rolls.map(normaliseRoll).find((r) => r.id === rollId);
                if (!roll || !roll.prizes.length) return i.editReply('❌ That roll isn\'t in the shop anymore.');
                const me = guild.members.me;
                if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) return i.editReply('❌ I can\'t give roles right now. Please tell an admin (I need **Manage Roles**).');
                const member = await guild.members.fetch(userId);
                const assignable = (p) => {
                    const role = guild.roles.cache.get(p.roleId);
                    return Boolean(role) && !role.managed && role.position < me.roles.highest.position;
                };

                const picked = await updateUser(client, guildId, userId, (d) => {
                    if (d.coins < roll.price) return { noSave: true, short: true };
                    const owned = new Set([...d.roles, ...member.roles.cache.keys()]);
                    const prize = pickPrize(roll, owned, assignable);
                    if (!prize) return { noSave: true, none: true };
                    d.coins -= roll.price;
                    if (!d.roles.includes(prize.roleId)) d.roles.push(prize.roleId);
                    d.rolls.total += 1;
                    d.rolls.byRarity[prize.rarity] = (d.rolls.byRarity[prize.rarity] ?? 0) + 1;
                    d.rolls.recent.unshift({ roleId: prize.roleId, rarity: prize.rarity, roll: roll.name, at: Date.now() });
                    d.rolls.recent = d.rolls.recent.slice(0, 20);
                    return { prize };
                });
                if (picked.short) return i.editReply(`❌ **${roll.name}** costs ${COIN} **${fmt(roll.price)}** but you only have ${COIN} **${fmt(picked.data.coins)}**.`);
                if (picked.none) return i.editReply(`✅ You already own every role you can get from **${roll.name}**, so you were not charged.`);

                const prize = picked.prize;
                try {
                    await member.roles.add(prize.roleId, `Won from the "${roll.name}" shop roll`);
                } catch (error) {
                    logger.warn(`[Coins] Could not give rolled role ${prize.roleId}: ${error.message}`);
                    await updateUser(client, guildId, userId, (d) => {
                        d.coins += roll.price;
                        d.roles = d.roles.filter((r) => r !== prize.roleId);
                        d.rolls.total = Math.max(0, d.rolls.total - 1);
                        d.rolls.byRarity[prize.rarity] = Math.max(0, (d.rolls.byRarity[prize.rarity] ?? 1) - 1);
                        d.rolls.recent.shift();
                    });
                    return i.editReply('❌ I couldn\'t give you the role, so you were **not charged**. Please tell an admin.');
                }

                const ownedAfter = new Set([...picked.data.roles, ...member.roles.cache.keys(), prize.roleId]);
                await playSpin(i, { roll, guild, prize, balance: picked.data.coins, ownedAfter });
                await interaction.editReply(await buildView()).catch(() => {});
            };

            const collector = message.createMessageComponentCollector({
                filter: (i) => i.customId === `shop-${sid}-buy` && i.user.id === userId,
                idle: IDLE_MS,
            });

            collector.on('collect', async (i) => {
                try {
                    await i.deferReply({ flags: MessageFlags.Ephemeral });
                    const choice = i.values[0];
                    const settings = await getSettings(client, guildId);

                    let price;
                    let name;
                    let roleId = null;
                    if (choice.startsWith('roll:')) {
                        return await buyRoll(i, settings, choice.slice('roll:'.length));
                    }
                    if (choice === 'nick') {
                        price = settings.nickPrice;
                        name = 'Nickname Pass';
                        if (price <= 0) return await i.editReply('❌ The nickname pass isn\'t for sale right now.');
                        if ((await getUser(client, guildId, userId)).nickPass) return await i.editReply('✅ You already own the Nickname Pass. Use `/shop nickname`.');
                    } else {
                        roleId = choice.slice('role:'.length);
                        const item = settings.roles.find((r) => r.roleId === roleId);
                        const role = guild.roles.cache.get(roleId);
                        if (!item || !role) return await i.editReply('❌ That item isn\'t in the shop anymore.');
                        price = item.price;
                        name = role.name;

                        const member = await guild.members.fetch(userId);
                        if (member.roles.cache.has(roleId)) return await i.editReply(`✅ You already have **${name}**.`);
                        const me = guild.members.me;
                        if (!me.permissions.has(PermissionFlagsBits.ManageRoles) || role.managed || role.position >= me.roles.highest.position) {
                            return await i.editReply('❌ I can\'t give that role right now. Please tell an admin (my role must be above it).');
                        }
                    }

                    const paid = await updateUser(client, guildId, userId, (d) => {
                        if (d.coins < price) return { noSave: true, short: true };
                        d.coins -= price;
                        if (choice === 'nick') d.nickPass = true;
                        else if (!d.roles.includes(roleId)) d.roles.push(roleId);
                        return {};
                    });
                    if (paid.short) return await i.editReply(`❌ **${name}** costs ${COIN} **${fmt(price)}** but you only have ${COIN} **${fmt(paid.data.coins)}**.`);

                    if (roleId) {
                        try {
                            const member = await guild.members.fetch(userId);
                            await member.roles.add(roleId, 'Bought in the coin shop');
                        } catch (error) {
                            logger.warn(`[Coins] Could not give shop role ${roleId}: ${error.message}`);
                            await updateUser(client, guildId, userId, (d) => {
                                d.coins += price;
                                d.roles = d.roles.filter((r) => r !== roleId);
                            });
                            return await i.editReply('❌ I couldn\'t give you that role, so you were **not charged**. Please tell an admin.');
                        }
                    }

                    await i.editReply({
                        embeds: [coinEmbed({
                            title: '✅ Purchase complete',
                            description: `You bought **${name}** for ${COIN} **${fmt(price)}**.${choice === 'nick' ? '\nUse `/shop nickname` to change your nickname.' : ''}`,
                            color: COLORS.win,
                            balance: paid.data.coins,
                        })],
                    });
                    await interaction.editReply(await buildView()).catch(() => {});
                } catch (error) {
                    if (error?.code === 10062 || error?.code === 40060) return;
                    logger.error('[Coins] /shop purchase failed:', error);
                    const payload = '❌ Something went wrong. You were not charged.';
                    if (i.deferred || i.replied) await i.editReply(payload).catch(() => {});
                    else await i.reply({ content: payload, flags: MessageFlags.Ephemeral }).catch(() => {});
                }
            });

            collector.on('end', () => {
                interaction.editReply({ components: [] }).catch(() => {});
            });
        } catch (error) {
            logger.error('[Coins] /shop failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
