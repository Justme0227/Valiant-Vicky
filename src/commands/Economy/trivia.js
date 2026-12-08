import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { COIN, COLORS, coinEmbed, endGame, fmt, gameBlocker, getUser, startGame, updateUser } from '../../utils/coins.js';
import { DIFFICULTIES, pickQuestion } from '../../utils/triviaQuestions.js';

const ANSWER_SECONDS = 30;
const COOLDOWN_SECONDS = 45;   // wait this long between trivia questions
const lastTrivia = new Map();  // userId -> when they last started a question

// Daily cap: you can earn at most DAILY_CAP_COINS from each difficulty per 24 hours.
// That means easy 33 plays, medium 20, hard 12, extreme 8, demon 5.
const DAILY_CAP_COINS = 1000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const maxUses = (key) => Math.max(1, Math.floor(DAILY_CAP_COINS / DIFFICULTIES[key].reward));

/** How many plays of a difficulty are used up right now, and when the window resets. */
function usage(user, key, now = Date.now()) {
    const entry = user.triviaUses?.[key];
    if (!entry || now - entry.start >= WINDOW_MS) return { used: 0, resetAt: null };
    return { used: entry.count, resetAt: entry.start + WINDOW_MS };
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('trivia')
        .setDescription('Answer a random question to win coins (easy 30, medium 50, hard 80, extreme 120, demon 200)')
        .setDMPermission(false)
        .addStringOption((o) => o
            .setName('difficulty')
            .setDescription('Pick a difficulty (default: random)')
            .addChoices(...Object.entries(DIFFICULTIES).map(([value, d]) => ({ name: `${d.label} (${d.reward} coins)`, value })))),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const userId = interaction.user.id;
        let started = false;

        try {
            const readyAt = (lastTrivia.get(userId) ?? 0) + COOLDOWN_SECONDS * 1000;
            if (Date.now() < readyAt) {
                const cooling = coinEmbed({
                    title: '⏳ Trivia is on cooldown',
                    description: `You can play trivia again <t:${Math.ceil(readyAt / 1000)}:R>.`,
                    color: COLORS.lose,
                });
                return interaction.reply({ embeds: [cooling], flags: MessageFlags.Ephemeral });
            }

            const blocked = gameBlocker(interaction);
            if (blocked) return interaction.reply(blocked);

            // Daily limit per difficulty
            const now = Date.now();
            const chosen = interaction.options.getString('difficulty');
            const player = await getUser(client, guildId, userId);
            const capped = (key) => usage(player, key, now).used >= maxUses(key);
            const resetOf = (key) => usage(player, key, now).resetAt;

            let key = chosen;
            if (key && capped(key)) {
                return interaction.reply({
                    embeds: [coinEmbed({
                        title: `🚫 ${DIFFICULTIES[key].emoji} ${DIFFICULTIES[key].label} limit reached`,
                        description: `You can only play **${DIFFICULTIES[key].label}** trivia **${maxUses(key)}** times per day.
You can play it again <t:${Math.ceil(resetOf(key) / 1000)}:R>.

Try another difficulty in the meantime!`,
                        color: COLORS.lose,
                        balance: player.coins,
                    })],
                    flags: MessageFlags.Ephemeral,
                });
            }
            if (!key) {
                const open = Object.keys(DIFFICULTIES).filter((k) => !capped(k));
                if (!open.length) {
                    const soonest = Math.min(...Object.keys(DIFFICULTIES).map(resetOf));
                    return interaction.reply({
                        embeds: [coinEmbed({
                            title: '🚫 Daily trivia limit reached',
                            description: `You've used up every difficulty for today.
Trivia opens up again <t:${Math.ceil(soonest / 1000)}:R>.`,
                            color: COLORS.lose,
                            balance: player.coins,
                        })],
                        flags: MessageFlags.Ephemeral,
                    });
                }
                let roll = Math.random() * open.reduce((sum, k) => sum + DIFFICULTIES[k].weight, 0);
                key = open.find((k) => (roll -= DIFFICULTIES[k].weight) < 0) ?? open[0];
            }

            // Count this play (checked again inside the lock so two quick commands can't sneak past)
            const claim = await updateUser(client, guildId, userId, (d) => {
                const entry = d.triviaUses[key];
                const fresh = !entry || now - entry.start >= WINDOW_MS;
                const count = fresh ? 0 : entry.count;
                if (count >= maxUses(key)) return { noSave: true, full: true };
                d.triviaUses[key] = { count: count + 1, start: fresh ? now : entry.start };
                return { left: maxUses(key) - (count + 1) };
            });
            if (claim.full) return interaction.reply({ content: '🚫 You\'ve reached today\'s limit for that difficulty. Try again later.', flags: MessageFlags.Ephemeral });

            lastTrivia.set(userId, Date.now());
            const nextAt = Math.ceil((Date.now() + COOLDOWN_SECONDS * 1000) / 1000);
            const nextField = { name: '⏳ Next trivia', value: `<t:${nextAt}:R>`, inline: true };

            const q = pickQuestion(key);
            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const id = (n) => `trivia-${sid}-${n}`;

            const buildRow = (picked = null, disabled = false) => new ActionRowBuilder().addComponents(
                q.options.map((opt, i) => {
                    let style = ButtonStyle.Secondary;
                    if (disabled && opt.correct) style = ButtonStyle.Success;
                    else if (disabled && picked === i) style = ButtonStyle.Danger;
                    return new ButtonBuilder().setCustomId(id(i)).setLabel(opt.text.slice(0, 80)).setEmoji(['🅰️', '🅱️', '🇨', '🇩'][i]).setStyle(style).setDisabled(disabled);
                }),
            );

            const startBalance = (await getUser(client, guildId, userId)).coins;
            const question = coinEmbed({
                title: `🧠 Trivia ${q.emoji} ${q.label}`,
                description: `**${q.question}**`,
                color: q.color,
                fields: [{ name: '🏆 Reward', value: `${COIN} **${fmt(q.reward)}** coins`, inline: true }, { name: '🎟️ Left today', value: `**${claim.left}** / ${maxUses(key)} ${q.label}`, inline: true }, nextField],
            }).setFooter({ text: `🪙 Balance: ${fmt(startBalance)} coins • ${ANSWER_SECONDS}s to answer` });

            startGame(userId);
            started = true;
            const response = await interaction.reply({ embeds: [question], components: [buildRow()], withResponse: true });
            const message = response?.resource?.message ?? (await interaction.fetchReply());

            let answered = false;
            const collector = message.createMessageComponentCollector({
                filter: (i) => i.customId.startsWith(`trivia-${sid}-`),
                time: ANSWER_SECONDS * 1000,
            });

            collector.on('collect', async (i) => {
                if (i.user.id !== userId) {
                    return i.reply({ content: '🧠 That\'s not your question. Run `/trivia` to get your own!', flags: MessageFlags.Ephemeral }).catch(() => {});
                }
                if (answered) return i.deferUpdate().catch(() => {});
                answered = true;

                const picked = Number(i.customId.split('-').pop());
                const right = Boolean(q.options[picked]?.correct);
                const correctText = q.options.find((o) => o.correct).text;

                try {
                    const result = await updateUser(client, guildId, userId, (d) => {
                        if (right) { d.coins += q.reward; d.stats.triviaCorrect++; } else d.stats.triviaWrong++;
                    });
                    const done = coinEmbed({
                        title: right ? '✅🎉 Correct!' : '❌😢 Wrong!',
                        description: `**${q.question}**\n\n${right
                            ? `💰 You earned ${COIN} **${fmt(q.reward)}** coins!`
                            : `💡 The answer was **${correctText}**. No coins this time.`}`,
                        color: right ? COLORS.win : COLORS.lose,
                        balance: result.data.coins,
                        fields: [{ name: '📊 Difficulty', value: `${q.emoji} ${q.label}`, inline: true }, nextField],
                    });
                    await i.update({ embeds: [done], components: [buildRow(picked, true)] });
                } catch (error) {
                    logger.error('[Coins] /trivia answer failed:', error);
                    await i.reply({ content: '❌ Something went wrong. No coins were changed.', flags: MessageFlags.Ephemeral }).catch(() => {});
                } finally {
                    collector.stop('answered');
                }
            });

            collector.on('end', async (_collected, reason) => {
                endGame(userId);
                if (reason === 'answered') return;
                const correctText = q.options.find((o) => o.correct).text;
                await interaction.editReply({
                    embeds: [coinEmbed({
                        title: '⏰ Time\'s up!',
                        description: `**${q.question}**\n\nThe answer was **${correctText}**.`,
                        color: COLORS.lose,
                        balance: startBalance,
                        fields: [nextField],
                    })],
                    components: [buildRow(null, true)],
                }).catch(() => {});
            });
        } catch (error) {
            if (started) endGame(userId);
            logger.error('[Coins] /trivia failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
