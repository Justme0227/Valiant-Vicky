import { SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import {
    COIN,
    COLORS,
    coinEmbed,
    ephemeral,
    fmt,
    gameBlocker,
    getUser,
    parseAmount,
    trackGamble,
    updateUser,
} from '../../utils/coins.js';

// Symbols with how common they are on each reel (higher weight = shows up more often).
// With these numbers the game pays back about 96% of what is bet over time.
const SYMBOLS = [
    { icon: '7️⃣', weight: 2, triple: 100, pair: 5 },
    { icon: '⭐', weight: 4, triple: 40, pair: 3 },
    { icon: '💎', weight: 5, triple: 30, pair: 0 },
    { icon: '🔔', weight: 8, triple: 15, pair: 0 },
    { icon: '🍒', weight: 12, triple: 8, pair: 2 },
    { icon: '🍋', weight: 14, triple: 8, pair: 0 },
];
const SPIN_DELAY_MS = 900;   // time between animation frames
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomIcon = () => SYMBOLS[Math.floor(Math.random() * SYMBOLS.length)].icon;

const TOTAL_WEIGHT = SYMBOLS.reduce((sum, s) => sum + s.weight, 0);

function spinReel() {
    let roll = Math.random() * TOTAL_WEIGHT;
    for (const s of SYMBOLS) {
        roll -= s.weight;
        if (roll < 0) return s;
    }
    return SYMBOLS[SYMBOLS.length - 1];
}

/** Returns the multiplier (0 = nothing) and a short label for the reels. */
function score(reels) {
    if (reels[0] === reels[1] && reels[1] === reels[2]) {
        return { multiplier: reels[0].triple, label: `Three ${reels[0].icon}` };
    }
    for (const s of SYMBOLS) {
        if (s.pair && reels.filter((r) => r === s).length === 2) {
            return { multiplier: s.pair, label: `Two ${s.icon}` };
        }
    }
    return { multiplier: 0, label: null };
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('slots')
        .setDescription('Spin the slot machine')
        .setDMPermission(false)
        .addStringOption((o) => o
            .setName('amount')
            .setDescription('How many coins to bet (a number, "half" or "all")')
            .setRequired(true)),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const userId = interaction.user.id;

        try {
            const blocked = gameBlocker(interaction);
            if (blocked) return interaction.reply(blocked);

            const current = await getUser(client, guildId, userId);
            const bet = parseAmount(interaction.options.getString('amount'), current.coins);

            if (bet === null) return interaction.reply(ephemeral('❌ Type a number like `100`, `2k`, `half` or `all`.'));
            if (bet < 1) return interaction.reply(ephemeral(current.coins < 1 ? `${COIN} You have no coins. Try \`/daily\` or \`/work\` to get some!` : '❌ You must bet at least 1 coin.'));

            const reels = [spinReel(), spinReel(), spinReel()];
            const { multiplier, label } = score(reels);
            const paid = bet * multiplier;
            const net = paid - bet;

            const result = await updateUser(client, guildId, userId, (d) => {
                if (bet > d.coins) return { noSave: true, tooMuch: true };
                d.coins += net;
                trackGamble(d, bet, net);
                return {};
            });
            if (result.tooMuch) return interaction.reply(ephemeral(`❌ You only have ${COIN} **${fmt(result.data.coins)}** coins.`));

            const won = multiplier > 0;
            const description = won
                ? `${label} — **×${multiplier}**!\n🎉 You win ${COIN} **${fmt(paid)}** coins!`
                : `Nothing lined up. You lose ${COIN} **${fmt(bet)}** coins.`;

            const embed = coinEmbed({
                title: '🎰 Slots',
                description: `# ${reels.map((r) => r.icon).join(' | ')}\n${description}`,
                color: won ? COLORS.win : COLORS.lose,
                balance: result.data.coins,
                fields: [
                    { name: 'Staked', value: `${COIN} **${fmt(bet)}** coins`, inline: true },
                    { name: 'Paid', value: `${COIN} **${fmt(paid)}** coins`, inline: true },
                    {
                        name: '🏆 Three of a kind',
                        value: SYMBOLS.map((s) => `${s.icon}${s.icon}${s.icon} ×${s.triple}`).join(' · '),
                    },
                    {
                        name: '✨ Two of a kind',
                        value: `${SYMBOLS.filter((s) => s.pair).map((s) => `${s.icon}${s.icon} ×${s.pair}`).join(' · ')} — every other pair pays nothing.`,
                    },
                ],
            });

            // Spin animation: the reels stop one by one (the result is already decided, the balance is hidden until the end)
            const frame = (stopped) => coinEmbed({
                title: '🎰 Slots',
                description: `# ${[0, 1, 2].map((i) => (i < stopped ? reels[i].icon : randomIcon())).join(' | ')}\n🎲 Spinning… bet: ${COIN} **${fmt(bet)}** coins`,
                color: COLORS.neutral,
            });
            try {
                await interaction.reply({ embeds: [frame(0)] });
                for (const stopped of [0, 1, 2]) {
                    await sleep(SPIN_DELAY_MS);
                    await interaction.editReply({ embeds: [frame(stopped)] });
                }
                await sleep(SPIN_DELAY_MS);
                return await interaction.editReply({ embeds: [embed] });
            } catch (error) {
                // If the animation fails, still show the result (the coins were already settled)
                logger.error('[Coins] /slots animation failed:', error);
                return (interaction.replied ? interaction.followUp({ embeds: [embed] }) : interaction.reply({ embeds: [embed] })).catch(() => {});
            }
        } catch (error) {
            logger.error('[Coins] /slots failed:', error);
            const payload = ephemeral('❌ Something went wrong. Your coins were not changed.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
