import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { COIN, COLORS, coinEmbed, endGame, ephemeral, fmt, gameBlocker, getUser, startGame, updateUser } from '../../utils/coins.js';
import { DIFFICULTIES, pickQuestion } from '../../utils/triviaQuestions.js';

// ---- Settings (edit these) ----
const ANSWER_SECONDS = 30;     // time to answer a question
const COOLDOWN_SECONDS = 30;   // wait this long between trivia questions
const DAILY_CAP = 1000;        // the most coins trivia can give per 24 hours (all difficulties together)
const WINDOW_MS = 24 * 60 * 60 * 1000;

const lastTrivia = new Map();  // userId -> when they last started a question

/** Today's trivia earnings for a player (resets 24h after their first question of the window). */
function today(user, now = Date.now()) {
    const day = user.triviaDay;
    if (!day?.start || now - day.start >= WINDOW_MS) return { earned: 0, start: 0, resetAt: null };
    return { earned: day.earned, start: day.start, resetAt: day.start + WINDOW_MS };
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('trivia')
        .setDescription(`Answer a random question to win coins (easy 30, medium 50, hard 80, extreme 120, demon 200)`)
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
                return interaction.reply({
                    embeds: [coinEmbed({
                        title: '⏳ Trivia is on cooldown',
                        description: `You can play trivia again <t:${Math.ceil(readyAt / 1000)}:R>.`,
                        color: COLORS.lose,
                    })],
                    flags: MessageFlags.Ephemeral,
                });
            }

            const blocked = gameBlocker(interaction);
            if (blocked) return interaction.reply(blocked);

            // Daily limit: DAILY_CAP coins from trivia per 24 hours
            const now = Date.now();
            const player = await getUser(client, guildId, userId);
            const day = today(player, now);
            if (day.earned >= DAILY_CAP) {
                return interaction.reply({
                    embeds: [coinEmbed({
                        title: '🚫 Daily trivia limit reached',
                        description: `You've earned the maximum of ${COIN} **${fmt(DAILY_CAP)}** coins from trivia today.\nYou can play again <t:${Math.ceil(day.resetAt / 1000)}:R>.`,
                        color: COLORS.lose,
                        balance: player.coins,
                    })],
                    flags: MessageFlags.Ephemeral,
                });
            }

            // Start (or keep) today's window
            const claim = await updateUser(client, guildId, userId, (d) => {
                const current = today(d, now);
                d.triviaDay = { earned: current.earned, start: current.start || now };
                return { earned: current.earned };
            });
            lastTrivia.set(userId, Date.now());
            const nextField = { name: '⏳ Next trivia', value: `<t:${Math.ceil((Date.now() + COOLDOWN_SECONDS * 1000) / 1000)}:R>`, inline: true };

            const q = pickQuestion(interaction.options.getString('difficulty'));
            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const id = (n) => `trivia-${sid}-${n}`;
            const possible = Math.min(q.reward, DAILY_CAP - claim.earned);

            const buildRow = (picked = null, disabled = false) => new ActionRowBuilder().addComponents(
                q.options.map((opt, i) => {
                    let style = ButtonStyle.Secondary;
                    if (disabled && opt.correct) style = ButtonStyle.Success;
                    else if (disabled && picked === i) style = ButtonStyle.Danger;
                    return new ButtonBuilder().setCustomId(id(i)).setLabel(opt.text.slice(0, 80)).setEmoji(['🅰️', '🅱️', '🇨', '🇩'][i]).setStyle(style).setDisabled(disabled);
                }),
            );

            const question = coinEmbed({
                title: `🧠 Trivia ${q.emoji} ${q.label}`,
                description: `**${q.question}**`,
                color: q.color,
                fields: [
                    { name: '🏆 Reward', value: `${COIN} **${fmt(possible)}** coins`, inline: true },
                    { name: '📦 Trivia earnings left today', value: `${COIN} **${fmt(DAILY_CAP - claim.earned)}** / ${fmt(DAILY_CAP)}`, inline: true },
                    nextField,
                ],
            }).setFooter({ text: `🪙 Balance: ${fmt(player.coins)} coins • ${ANSWER_SECONDS}s to answer` });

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
                        if (!right) { d.stats.triviaWrong++; return { paid: 0 }; }
                        const current = today(d);
                        const paid = Math.max(0, Math.min(q.reward, DAILY_CAP - current.earned));
                        d.coins += paid;
                        d.triviaDay = { earned: current.earned + paid, start: current.start || Date.now() };
                        d.stats.triviaCorrect++;
                        return { paid, earned: current.earned + paid };
                    });
                    const earnedToday = today(result.data).earned;
                    const done = coinEmbed({
                        title: right ? '✅🎉 Correct!' : '❌😢 Wrong!',
                        description: `**${q.question}**\n\n${right
                            ? (result.paid > 0
                                ? `💰 You earned ${COIN} **${fmt(result.paid)}** coins!`
                                : '💡 Correct! But you already hit today\'s trivia earnings limit.')
                            : `💡 The answer was **${correctText}**. No coins this time.`}`,
                        color: right ? COLORS.win : COLORS.lose,
                        balance: result.data.coins,
                        fields: [
                            { name: '📊 Difficulty', value: `${q.emoji} ${q.label}`, inline: true },
                            { name: '📦 Earnings left today', value: `${COIN} **${fmt(Math.max(0, DAILY_CAP - earnedToday))}** / ${fmt(DAILY_CAP)}`, inline: true },
                            nextField,
                        ],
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
                        balance: player.coins,
                        fields: [nextField],
                    })],
                    components: [buildRow(null, true)],
                }).catch(() => {});
            });
        } catch (error) {
            if (started) endGame(userId);
            logger.error('[Coins] /trivia failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
