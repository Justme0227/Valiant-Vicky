import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { COIN, COLORS, coinEmbed, endGame, fmt, gameBlocker, getUser, startGame, updateUser } from '../../utils/coins.js';

// ---- Settings (edit these) ----
const MAX_MISTAKES = 6;      // this many wrong matches and you lose
const REWARD_BASE = 150;     // coins for a perfect game
const REWARD_PENALTY = 15;   // coins lost for each mistake
const REWARD_MIN = 60;       // the least you can win
const IDLE_MINUTES = 3;      // game ends if nobody clicks for this long
const REVEAL_MS = 1200;      // how long a wrong pair stays visible

const SYMBOLS = ['🍎', '🍌', '🍇', '🍒', '🍉', '🥝', '🍑', '🍍', '🥥', '🍋'];
const PAIRS = SYMBOLS.length;

function shuffle(list) {
    const items = [...list];
    for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('memory')
        .setDescription(`Match the emoji pairs to win coins. ${MAX_MISTAKES} mistakes and you lose!`)
        .setDMPermission(false),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const userId = interaction.user.id;
        let started = false;

        try {
            const blocked = gameBlocker(interaction);
            if (blocked) return interaction.reply(blocked);

            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const id = (n) => `memory-${sid}-${n}`;
            const tiles = shuffle([...SYMBOLS, ...SYMBOLS]);

            const matched = new Set();
            let first = null;          // index of the first flipped tile
            let wrongPair = null;      // [a, b] while a wrong pair is shown
            let mistakes = 0;
            let busy = false;
            let over = false;
            let summary = '';
            let shownBalance = (await getUser(client, guildId, userId)).coins;

            const reward = () => Math.max(REWARD_MIN, REWARD_BASE - mistakes * REWARD_PENALTY);
            const hearts = () => '❤️'.repeat(MAX_MISTAKES - mistakes) + '🖤'.repeat(mistakes);

            const view = (revealAll = false) => {
                const rows = [];
                for (let r = 0; r < 4; r++) {
                    const row = new ActionRowBuilder();
                    for (let c = 0; c < 5; c++) {
                        const i = r * 5 + c;
                        const button = new ButtonBuilder().setCustomId(id(`t${i}`));
                        if (matched.has(i)) {
                            button.setEmoji(tiles[i]).setStyle(ButtonStyle.Success).setDisabled(true);
                        } else if (wrongPair?.includes(i)) {
                            button.setEmoji(tiles[i]).setStyle(ButtonStyle.Danger);
                        } else if (i === first || revealAll) {
                            button.setEmoji(tiles[i]).setStyle(ButtonStyle.Secondary);
                        } else {
                            button.setEmoji('❓').setStyle(ButtonStyle.Primary);
                        }
                        if (over) button.setDisabled(true);
                        row.addComponents(button);
                    }
                    rows.push(row);
                }
                rows.push(new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(id('giveup')).setLabel('Give up').setEmoji('🏳️').setStyle(ButtonStyle.Danger).setDisabled(over),
                ));
                return rows;
            };

            const embed = (color = COLORS.neutral, balance = shownBalance) => coinEmbed({
                title: '🧠 Memory Game',
                description: summary || 'Flip two tiles and find the matching pairs!',
                color,
                balance,
                fields: [
                    { name: '🧩 Pairs found', value: `${matched.size / 2} / ${PAIRS}`, inline: true },
                    { name: '💖 Lives', value: hearts(), inline: true },
                    { name: '🏆 Win', value: `${COIN} up to **${fmt(REWARD_BASE)}**`, inline: true },
                ],
            });

            startGame(userId);
            started = true;
            const response = await interaction.reply({ embeds: [embed()], components: view(), withResponse: true });
            const message = response?.resource?.message ?? (await interaction.fetchReply());

            const collector = message.createMessageComponentCollector({
                filter: (i) => i.customId.startsWith(`memory-${sid}-`),
                idle: IDLE_MINUTES * 60_000,
            });

            const finish = async (i, won) => {
                over = true;
                wrongPair = null;
                first = null;
                const result = await updateUser(client, guildId, userId, (d) => {
                    if (won) { d.coins += reward(); d.stats.memoryWins++; } else d.stats.memoryLosses++;
                });
                summary = won
                    ? `🎉🧠 **You matched every pair!** You earned ${COIN} **${fmt(reward())}** coins${mistakes ? ` (${mistakes} mistake${mistakes === 1 ? '' : 's'})` : ' with no mistakes'}!`
                    : `💀 **Game over!** Too many mistakes. No coins this time 😢`;
                shownBalance = result.data.coins;
                await i.update({ embeds: [embed(won ? COLORS.win : COLORS.lose)], components: view(!won) });
                collector.stop('finished');
            };

            collector.on('collect', async (i) => {
                if (i.user.id !== userId) {
                    return i.reply({ content: '🧠 That\'s not your game. Run `/memory` to start your own!', flags: MessageFlags.Ephemeral }).catch(() => {});
                }
                if (over || busy) return i.deferUpdate().catch(() => {});

                try {
                    const action = i.customId.slice(`memory-${sid}-`.length);

                    if (action === 'giveup') {
                        mistakes = MAX_MISTAKES;
                        summary = '🏳️ **You gave up.** No coins this time.';
                        over = true;
                        const result = await updateUser(client, guildId, userId, (d) => { d.stats.memoryLosses++; });
                        shownBalance = result.data.coins;
                        await i.update({ embeds: [embed(COLORS.lose)], components: view(true) });
                        collector.stop('finished');
                        return;
                    }

                    const index = Number(action.slice(1));
                    if (!Number.isInteger(index) || index < 0 || index >= tiles.length || matched.has(index) || index === first) {
                        return i.deferUpdate().catch(() => {});
                    }

                    if (first === null) {
                        first = index;
                        summary = '';
                        return await i.update({ embeds: [embed()], components: view() });
                    }

                    const a = first;
                    if (tiles[a] === tiles[index]) {
                        matched.add(a).add(index);
                        first = null;
                        if (matched.size === tiles.length) return await finish(i, true);
                        summary = `✅ Nice! ${tiles[index]} matched.`;
                        return await i.update({ embeds: [embed()], components: view() });
                    }

                    // wrong pair: show it for a moment, then hide it again
                    mistakes++;
                    if (mistakes >= MAX_MISTAKES) {
                        wrongPair = [a, index];
                        return await finish(i, false);
                    }
                    busy = true;
                    wrongPair = [a, index];
                    first = null;
                    summary = `❌ ${tiles[a]} and ${tiles[index]} don't match.`;
                    await i.update({ embeds: [embed(COLORS.lose)], components: view() });
                    await new Promise((resolve) => setTimeout(resolve, REVEAL_MS));
                    wrongPair = null;
                    summary = '';
                    busy = false;
                    if (!over) await i.editReply({ embeds: [embed()], components: view() });
                } catch (error) {
                    busy = false;
                    if (error?.code === 10062 || error?.code === 40060) return;
                    logger.error('[Coins] /memory click failed:', error);
                }
            });

            collector.on('end', async (_collected, reason) => {
                endGame(userId);
                if (reason === 'finished') return;
                over = true;
                summary = '⏰💤 **Game ended** because nobody clicked for a while. No coins.';
                await updateUser(client, guildId, userId, (d) => { d.stats.memoryLosses++; }).catch(() => {});
                await interaction.editReply({ embeds: [embed(COLORS.lose)], components: view(true) }).catch(() => {});
            });
        } catch (error) {
            if (started) endGame(userId);
            logger.error('[Coins] /memory failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
