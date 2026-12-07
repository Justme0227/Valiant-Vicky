import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import {
    COIN,
    COLORS,
    coinEmbed,
    endGame,
    ephemeral,
    fmt,
    gameBlocker,
    getUser,
    parseAmount,
    startGame,
    trackGamble,
    updateUser,
} from '../../utils/coins.js';

// ---- Settings (edit these) ----
const GRID_SIZE = 20;        // 4 rows x 5 tiles
const DEFAULT_MINES = 5;
const MAX_MINES = 10;
const HOUSE_EDGE = 0.03;     // 3% off the fair multiplier
const IDLE_MINUTES = 3;      // game ends (auto cash-out) if nobody clicks for this long

/** Multiplier after `picked` safe tiles with `mines` mines on the board. */
function multiplier(picked, mines) {
    let fair = 1;
    for (let i = 0; i < picked; i++) fair *= (GRID_SIZE - i) / (GRID_SIZE - mines - i);
    return picked === 0 ? 1 : Math.max(1, Math.floor(fair * (1 - HOUSE_EDGE) * 100) / 100);
}

function pickMines(count) {
    const tiles = Array.from({ length: GRID_SIZE }, (_, i) => i);
    for (let i = tiles.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
    }
    return new Set(tiles.slice(0, count));
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('mines')
        .setDescription('Open tiles without hitting a mine. Cash out any time, or lose the lot')
        .setDMPermission(false)
        .addStringOption((o) => o.setName('amount').setDescription('Coins to stake (a number, "half" or "all")').setRequired(true))
        .addIntegerOption((o) => o
            .setName('mines')
            .setDescription(`How many mines (1-${MAX_MINES}, default ${DEFAULT_MINES}). More mines = bigger multipliers`)
            .setMinValue(1)
            .setMaxValue(MAX_MINES)),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const userId = interaction.user.id;
        let started = false;

        try {
            const blocked = gameBlocker(interaction);
            if (blocked) return interaction.reply(blocked);

            const mineCount = interaction.options.getInteger('mines') ?? DEFAULT_MINES;
            const current = await getUser(client, guildId, userId);
            const bet = parseAmount(interaction.options.getString('amount'), current.coins);
            if (bet === null) return interaction.reply(ephemeral('❌ Type a number like `100`, `2k`, `half` or `all`.'));
            if (bet < 1) return interaction.reply(ephemeral(current.coins < 1 ? `${COIN} You have no coins. Play \`/trivia\` or \`/memory\` to earn some!` : '❌ You must stake at least 1 coin.'));

            // The stake leaves your balance as soon as the game starts
            const paid = await updateUser(client, guildId, userId, (d) => {
                if (bet > d.coins) return { noSave: true, tooMuch: true };
                d.coins -= bet;
                return {};
            });
            if (paid.tooMuch) return interaction.reply(ephemeral(`❌ You only have ${COIN} **${fmt(paid.data.coins)}** coins.`));

            startGame(userId);
            started = true;

            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const id = (n) => `mines-${sid}-${n}`;
            const mines = pickMines(mineCount);
            const revealed = new Set();
            let over = false;
            let hit = null;
            let result = '';
            let shownBalance = paid.data.coins;
            let color = COLORS.neutral;
            let working = false;

            const standing = () => multiplier(revealed.size, mineCount);
            const payoutNow = () => Math.floor(bet * standing());

            const view = () => {
                const rows = [];
                for (let r = 0; r < 4; r++) {
                    const row = new ActionRowBuilder();
                    for (let c = 0; c < 5; c++) {
                        const i = r * 5 + c;
                        const button = new ButtonBuilder().setCustomId(id(`t${i}`));
                        if (revealed.has(i)) button.setEmoji('💎').setStyle(ButtonStyle.Success).setDisabled(true);
                        else if (over && mines.has(i)) button.setEmoji(i === hit ? '💥' : '💣').setStyle(i === hit ? ButtonStyle.Danger : ButtonStyle.Secondary).setDisabled(true);
                        else if (over) button.setEmoji('⬛').setStyle(ButtonStyle.Secondary).setDisabled(true);
                        else button.setEmoji('⬛').setStyle(ButtonStyle.Primary);
                        row.addComponents(button);
                    }
                    rows.push(row);
                }
                rows.push(new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(id('cash'))
                        .setLabel(revealed.size ? `Cash out ${fmt(payoutNow())} coins` : 'Pick a tile first')
                        .setEmoji('💰')
                        .setStyle(ButtonStyle.Success)
                        .setDisabled(over || revealed.size === 0),
                ));
                return rows;
            };

            const embed = () => coinEmbed({
                title: '💣 Mines',
                description: `**${mineCount}** mine(s) among **${GRID_SIZE}** tiles.`,
                color,
                balance: shownBalance,
                fields: [
                    { name: '💰 Staked', value: `${COIN} **${fmt(bet)}** coins`, inline: true },
                    { name: '✖️ Multiplier', value: `×${standing().toFixed(2)}`, inline: true },
                    { name: over && hit === null && revealed.size === 0 ? '↩️ Refunded' : over ? '🏦 Paid' : '💎 Cash out now', value: `${COIN} **${fmt(over ? paidOut : payoutNow())}** coins`, inline: true },
                    ...(result ? [{ name: '📜 Result', value: result }] : []),
                ],
            });

            let paidOut = 0;
            const response = await interaction.reply({ embeds: [embed()], components: view(), withResponse: true });
            const message = response?.resource?.message ?? (await interaction.fetchReply());

            const collector = message.createMessageComponentCollector({
                filter: (i) => i.customId.startsWith(`mines-${sid}-`),
                idle: IDLE_MINUTES * 60_000,
            });

            /** kind: 'lose' | 'cash' | 'clear' | 'refund' */
            const settle = async (kind, send) => {
                over = true;
                const lost = kind === 'lose';
                const refund = kind === 'refund';
                paidOut = lost ? 0 : refund ? bet : payoutNow();
                const res = await updateUser(client, guildId, userId, (d) => {
                    d.coins += paidOut;
                    if (!refund) {
                        if (lost) d.stats.minesLost++; else d.stats.minesWon++;
                        trackGamble(d, bet, paidOut - bet);
                    }
                });
                shownBalance = res.data.coins;
                color = lost ? COLORS.lose : COLORS.win;
                const mult = `×${standing().toFixed(2)}`;
                result = lost
                    ? `💥 That was a mine on tile **${hit + 1}**, with **${mult}** standing.\nYou lost ${COIN} **${fmt(bet)}** coins.`
                    : refund
                        ? `⏰ Nobody picked a tile, so your ${COIN} **${fmt(bet)}** coins were refunded.`
                        : `${kind === 'clear' ? '🏆 You cleared the whole board! ' : kind === 'idle' ? '⏰ Auto cash-out. ' : '🎉 '}You cashed out at **${mult}** and won ${COIN} **${fmt(paidOut - bet)}** coins!`;
                await send({ embeds: [embed()], components: view() });
                collector.stop('finished');
            };

            collector.on('collect', async (i) => {
                if (i.user.id !== userId) {
                    return i.reply({ content: '💣 That\'s not your game. Run `/mines` to start your own!', flags: MessageFlags.Ephemeral }).catch(() => {});
                }
                if (over || working) return i.deferUpdate().catch(() => {});
                working = true;
                try {
                    const action = i.customId.slice(`mines-${sid}-`.length);
                    if (action === 'cash') {
                        if (!revealed.size) return await i.deferUpdate();
                        return await settle('cash', (p) => i.update(p));
                    }
                    const index = Number(action.slice(1));
                    if (!Number.isInteger(index) || index < 0 || index >= GRID_SIZE || revealed.has(index)) return await i.deferUpdate();

                    if (mines.has(index)) {
                        hit = index;
                        return await settle('lose', (p) => i.update(p));
                    }
                    revealed.add(index);
                    if (revealed.size === GRID_SIZE - mineCount) return await settle('clear', (p) => i.update(p));
                    await i.update({ embeds: [embed()], components: view() });
                } catch (error) {
                    if (error?.code === 10062 || error?.code === 40060) return;
                    logger.error('[Coins] /mines click failed:', error);
                } finally {
                    working = false;
                }
            });

            collector.on('end', async (_collected, reason) => {
                endGame(userId);
                if (reason === 'finished' || over) return;
                try {
                    await settle(revealed.size ? 'idle' : 'refund', (p) => interaction.editReply(p));
                } catch (error) {
                    logger.error('[Coins] /mines timeout payout failed:', error);
                }
            });
        } catch (error) {
            if (started) endGame(userId);
            logger.error('[Coins] /mines failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
