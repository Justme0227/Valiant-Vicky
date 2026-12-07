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
const IDLE_MINUTES = 3;        // you auto-stand if nobody clicks for this long
const BLACKJACK_PAYOUT = 1.5;  // a natural blackjack pays 3:2

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = ['♠', '♥', '♦', '♣'];

function newDeck() {
    const deck = SUITS.flatMap((s) => RANKS.map((r) => ({ r, s })));
    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
}

function total(hand) {
    let sum = 0;
    let aces = 0;
    for (const { r } of hand) {
        if (r === 'A') { aces++; sum += 11; } else if (['K', 'Q', 'J'].includes(r)) sum += 10; else sum += Number(r);
    }
    while (sum > 21 && aces > 0) { sum -= 10; aces--; }
    return sum;
}

const isNatural = (hand) => hand.length === 2 && total(hand) === 21;
const show = (hand) => hand.map((c) => `\`${c.r}${c.s}\``).join(' ');

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('blackjack')
        .setDescription('Play a hand of blackjack against the dealer')
        .setDMPermission(false)
        .addStringOption((o) => o.setName('amount').setDescription('Coins to bet (a number, "half" or "all")').setRequired(true)),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const userId = interaction.user.id;
        let started = false;

        try {
            const blocked = gameBlocker(interaction);
            if (blocked) return interaction.reply(blocked);

            const current = await getUser(client, guildId, userId);
            let bet = parseAmount(interaction.options.getString('amount'), current.coins);
            if (bet === null) return interaction.reply(ephemeral('❌ Type a number like `100`, `2k`, `half` or `all`.'));
            if (bet < 1) return interaction.reply(ephemeral(current.coins < 1 ? `${COIN} You have no coins. Play \`/trivia\` or \`/memory\` to earn some!` : '❌ You must bet at least 1 coin.'));

            const paid = await updateUser(client, guildId, userId, (d) => {
                if (bet > d.coins) return { noSave: true, tooMuch: true };
                d.coins -= bet;
                return {};
            });
            if (paid.tooMuch) return interaction.reply(ephemeral(`❌ You only have ${COIN} **${fmt(paid.data.coins)}** coins.`));

            startGame(userId);
            started = true;

            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const id = (n) => `bj-${sid}-${n}`;
            const deck = newDeck();
            const player = [deck.pop(), deck.pop()];
            const dealer = [deck.pop(), deck.pop()];
            const name = interaction.user.username;

            let over = false;
            let acted = false;       // can only double on the first move
            let working = false;
            let title = '🃏 Blackjack';
            let result = '';
            let color = COLORS.neutral;
            let shownBalance = paid.data.coins;

            const buttons = () => new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(id('hit')).setLabel('Hit').setEmoji('🃏').setStyle(ButtonStyle.Primary).setDisabled(over),
                new ButtonBuilder().setCustomId(id('stand')).setLabel('Stand').setEmoji('✋').setStyle(ButtonStyle.Success).setDisabled(over),
                new ButtonBuilder().setCustomId(id('double')).setLabel('Double').setEmoji('💰').setStyle(ButtonStyle.Secondary).setDisabled(over || acted),
            );

            const embed = () => coinEmbed({
                title,
                color,
                balance: shownBalance,
                fields: [
                    { name: '🎩 Dealer', value: over ? `${show(dealer)} — **${total(dealer)}**` : `${show([dealer[0]])} \`❓\``, inline: false },
                    { name: `🧑 ${name}`, value: `${show(player)} — **${total(player)}**`, inline: false },
                    { name: '💰 Wager', value: `${COIN} **${fmt(bet)}** coins`, inline: true },
                    ...(result ? [{ name: '📜 Result', value: result, inline: false }] : []),
                ],
            });

            /** payout multiple of the bet: 0 lose, 1 push, 2 win, 2.5 blackjack */
            const settle = async (send) => {
                while (total(player) <= 21 && !isNatural(player) && total(dealer) < 17) dealer.push(deck.pop());
                over = true;
                const p = total(player);
                const d = total(dealer);
                let outcome;
                let payout;
                if (isNatural(player) && isNatural(dealer)) { outcome = 'push'; payout = bet; }
                else if (isNatural(player)) { outcome = 'blackjack'; payout = Math.floor(bet * (1 + BLACKJACK_PAYOUT)); }
                else if (isNatural(dealer)) { outcome = 'lose'; payout = 0; }
                else if (p > 21) { outcome = 'bust'; payout = 0; }
                else if (d > 21 || p > d) { outcome = 'win'; payout = bet * 2; }
                else if (p === d) { outcome = 'push'; payout = bet; }
                else { outcome = 'lose'; payout = 0; }

                const res = await updateUser(client, guildId, userId, (data) => {
                    data.coins += payout;
                    if (outcome === 'push') data.stats.bjPush++;
                    else if (payout > bet) data.stats.bjWon++;
                    else data.stats.bjLost++;
                    trackGamble(data, bet, payout - bet);
                });
                shownBalance = res.data.coins;

                if (outcome === 'push') {
                    title = '🤝 Push';
                    color = COLORS.info;
                    result = `It's a tie. Your ${COIN} **${fmt(bet)}** coins are back.`;
                } else if (payout > bet) {
                    title = outcome === 'blackjack' ? '🎉 Blackjack!' : '🏆 You win!';
                    color = COLORS.win;
                    result = `You won ${COIN} **${fmt(payout - bet)}** coins!`;
                } else {
                    title = outcome === 'bust' ? '💥 Bust!' : '🎩 Dealer wins';
                    color = COLORS.lose;
                    result = `You lost ${COIN} **${fmt(bet)}** coins.`;
                }
                await send({ embeds: [embed()], components: [buttons()] });
                collector.stop('finished');
            };

            const response = await interaction.reply({ embeds: [embed()], components: [buttons()], withResponse: true });
            const message = response?.resource?.message ?? (await interaction.fetchReply());
            const collector = message.createMessageComponentCollector({
                filter: (i) => i.customId.startsWith(`bj-${sid}-`),
                idle: IDLE_MINUTES * 60_000,
            });

            collector.on('collect', async (i) => {
                if (i.user.id !== userId) {
                    return i.reply({ content: '🃏 That\'s not your hand. Run `/blackjack` to play your own!', flags: MessageFlags.Ephemeral }).catch(() => {});
                }
                if (over || working) return i.deferUpdate().catch(() => {});
                working = true;
                try {
                    const action = i.customId.slice(`bj-${sid}-`.length);

                    if (action === 'double') {
                        const extra = await updateUser(client, guildId, userId, (d) => {
                            if (d.coins < bet) return { noSave: true, short: true };
                            d.coins -= bet;
                            return {};
                        });
                        if (extra.short) {
                            return await i.reply({ content: `❌ You need ${COIN} **${fmt(bet)}** more coins to double.`, flags: MessageFlags.Ephemeral });
                        }
                        shownBalance = extra.data.coins;
                        bet *= 2;
                        player.push(deck.pop());
                        acted = true;
                        return await settle((p) => i.update(p));
                    }

                    if (action === 'hit') {
                        acted = true;
                        player.push(deck.pop());
                        if (total(player) >= 21) return await settle((p) => i.update(p));
                        return await i.update({ embeds: [embed()], components: [buttons()] });
                    }

                    if (action === 'stand') return await settle((p) => i.update(p));
                    await i.deferUpdate();
                } catch (error) {
                    if (error?.code === 10062 || error?.code === 40060) return;
                    logger.error('[Coins] /blackjack click failed:', error);
                } finally {
                    working = false;
                }
            });

            collector.on('end', async (_collected, reason) => {
                endGame(userId);
                if (reason === 'finished' || over) return;
                try {
                    await settle((p) => interaction.editReply(p));
                } catch (error) {
                    logger.error('[Coins] /blackjack timeout settle failed:', error);
                }
            });

            // A natural 21 on either side ends the hand straight away
            if (isNatural(player) || isNatural(dealer)) {
                await settle((p) => interaction.editReply(p));
            }
        } catch (error) {
            if (started) endGame(userId);
            logger.error('[Coins] /blackjack failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
