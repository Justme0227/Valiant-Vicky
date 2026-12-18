import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    SlashCommandBuilder,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import { playChess } from '../../utils/chessDuel.js';
import { recordChessResult } from '../../utils/chessElo.js';
import {
    COIN,
    COLORS,
    coinEmbed,
    endGame,
    ephemeral,
    fmt,
    gameBlocker,
    getUser,
    hasActiveGame,
    parseAmount,
    startGame,
    trackGamble,
    updateUser,
} from '../../utils/coins.js';

// ---- Settings (edit these) ----
const CHALLENGE_MS = 60_000;     // how long the other player has to accept
const ROUND_MS = 30_000;         // time to act in a Rock Paper Scissors / Dice round
const DRAW_REACT_MS = 15_000;    // time to press DRAW once it appears (Quick Draw)
const PAUSE_MS = 3_000;          // pause to show each round's result
const MAX_ROUNDS = 9;

const GAMES = {
    rps: { name: 'Rock Paper Scissors', emoji: '✂️' },
    dice: { name: 'Dice Roll', emoji: '🎲' },
    draw: { name: 'Quick Draw', emoji: '🔫' },
    horse: { name: 'Horse Race', emoji: '🏇' },
    chess: { name: 'Chess', emoji: '♟️' },
};
const HORSES = [
    { name: 'Red Comet', color: '🟥' },
    { name: 'Blue Thunder', color: '🟦' },
    { name: 'Green Bolt', color: '🟩' },
    { name: 'Gold Dust', color: '🟨' },
    { name: 'Purple Storm', color: '🟪' },
];
const TRACK_LENGTH = 12;     // how far the horses have to run
const RACE_FRAME_MS = 1_100; // time between race animation frames
const ordinal = (n) => ['1st', '2nd', '3rd', '4th', '5th'][n - 1] ?? `${n}th`;
const MOVES = { rock: '🪨', paper: '📄', scissors: '✂️' };
const BEATS = { rock: 'scissors', scissors: 'paper', paper: 'rock' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ignorable = (e) => [10062, 40060, 10008].includes(e?.code);

/** Waits for button clicks on `message` (only buttons whose id starts with `prefix`). */
function collect(message, prefix, players, time, onClick) {
    return new Promise((resolve) => {
        const collector = message.createMessageComponentCollector({ time, filter: (i) => i.customId.startsWith(prefix) });
        collector.on('collect', async (i) => {
            try {
                if (!players.includes(i.user.id)) return await i.reply({ content: '❌ This duel isn\'t yours.', flags: MessageFlags.Ephemeral });
                await onClick(i, () => collector.stop('done'));
            } catch (error) {
                if (!ignorable(error)) logger.error('[Duel] button failed:', error);
            }
        });
        collector.on('end', () => resolve());
    });
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('duel')
        .setDescription('Challenge someone to a coin duel')
        .setDMPermission(false)
        .addUserOption((o) => o.setName('user').setDescription('Who to challenge').setRequired(true))
        .addStringOption((o) => o
            .setName('amount')
            .setDescription('Bet per player (a number, "half" or "all")')
            .setRequired(true))
        .addStringOption((o) => o
            .setName('game')
            .setDescription('What you play (default: Rock Paper Scissors)')
            .addChoices(
                { name: 'Rock Paper Scissors', value: 'rps' },
                { name: 'Dice Roll (highest roll wins)', value: 'dice' },
                { name: 'Quick Draw (fastest click wins)', value: 'draw' },
                { name: 'Horse Race (pick a horse, best finish wins)', value: 'horse' },
                { name: 'Chess (one full game, has Elo ratings)', value: 'chess' },
            ))
        .addIntegerOption((o) => o
            .setName('rounds')
            .setDescription(`Best of how many rounds (1-${MAX_ROUNDS}, default 3)`)
            .setMinValue(1)
            .setMaxValue(MAX_ROUNDS)),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const A = interaction.user;
        let started = [];
        let rescue = null; // gives both bets back if something breaks after the bets were taken

        try {
            const B = interaction.options.getUser('user');
            if (!B) return await interaction.reply(ephemeral('❌ Mention who you want to duel, like `?duel @user 100 rps 3`.'));
            if (B.bot) return await interaction.reply(ephemeral('❌ Bots don\'t duel.'));
            if (B.id === A.id) return await interaction.reply(ephemeral('❌ You can\'t duel yourself.'));

            const blocked = gameBlocker(interaction);
            if (blocked) return await interaction.reply(blocked);
            if (hasActiveGame(B.id)) return await interaction.reply(ephemeral(`🎮 ${B.username} is busy with another game right now.`));

            const gameKey = GAMES[interaction.options.getString('game')] ? interaction.options.getString('game') : 'rps';
            const game = GAMES[gameKey];
            const rounds = Math.min(MAX_ROUNDS, Math.max(1, interaction.options.getInteger('rounds') ?? 3));
            const needed = Math.floor(rounds / 2) + 1; // wins needed

            const mine = await getUser(client, guildId, A.id);
            const bet = parseAmount(interaction.options.getString('amount'), mine.coins);
            if (bet === null) return await interaction.reply(ephemeral('❌ Type a number like `100`, `2k`, `half` or `all`.'));
            if (bet < 1) return await interaction.reply(ephemeral(mine.coins < 1 ? `${COIN} You have no coins to bet.` : '❌ The bet must be at least 1 coin.'));
            if (bet > mine.coins) return await interaction.reply(ephemeral(`❌ You only have ${COIN} **${fmt(mine.coins)}** coins.`));
            const theirs = await getUser(client, guildId, B.id);
            if (bet > theirs.coins) return await interaction.reply(ephemeral(`❌ ${B.username} only has ${COIN} **${fmt(theirs.coins)}** coins, so they can't match that bet.`));

            const pot = bet * 2;
            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
            const scores = { [A.id]: 0, [B.id]: 0 };
            const rules = {
                rps: 'Both players secretly pick rock, paper or scissors.',
                dice: 'Both players roll 1-100. The highest roll wins the round.',
                draw: 'Wait for **DRAW!** to appear, then click it first.',
                chess: 'A full game of chess with a rated Elo score. The winner takes the pot, a draw returns the bets. New to chess? Use `/chess guide`.',
                horse: 'Each player picks a different horse, then they race! Whoever\'s horse finishes ahead wins the round.',
            }[gameKey];

            const board = ({ title, description, color = COLORS.neutral, fields = [], balance = null }) => coinEmbed({
                title,
                description,
                color,
                balance,
                fields: [
                    { name: '📊 Score', value: `${A} **${scores[A.id]}** — **${scores[B.id]}** ${B}`, inline: true },
                    { name: '💰 Pot', value: `${COIN} **${fmt(pot)}**`, inline: true },
                    ...fields,
                ],
            });
            const noPing = { parse: [] };

            // ---------------------------------------------------------------- the challenge
            const challengeRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`duel-${sid}-accept`).setLabel('Accept').setEmoji('⚔️').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(`duel-${sid}-decline`).setLabel('Decline').setEmoji('✖️').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId(`duel-${sid}-cancel`).setLabel('Cancel').setEmoji('🗑️').setStyle(ButtonStyle.Secondary),
            );
            const challengeEmbed = coinEmbed({
                title: `⚔️ Duel challenge — ${game.name}`,
                description: `${A} challenges ${B} to a duel!\n\n${rules}`,
                color: COLORS.info,
                fields: [
                    { name: '🎮 Game', value: `${game.emoji} ${game.name}`, inline: true },
                    { name: '🔢 Rounds', value: gameKey === 'chess' ? 'One game (5 min per move)' : `Best of **${rounds}** (first to **${needed}**)`, inline: true },
                    { name: '💰 Bet', value: `${COIN} **${fmt(bet)}** each\nWinner takes ${COIN} **${fmt(pot)}**`, inline: true },
                    { name: '⏱️ Time', value: `${B}, press **Accept** within **${CHALLENGE_MS / 1000}s** to agree to these terms.`, inline: false },
                ],
            });
            const response = await interaction.reply({
                content: `${B}, you've been challenged!`,
                embeds: [challengeEmbed],
                components: [challengeRow],
                allowedMentions: { users: [B.id] },
                withResponse: true,
            });
            const message = response?.resource?.message ?? (await interaction.fetchReply());

            let outcome = null;
            await collect(message, `duel-${sid}-`, [A.id, B.id], CHALLENGE_MS, async (i, stop) => {
                const action = i.customId.split('-').pop();
                if (action === 'cancel' && i.user.id === A.id) outcome = 'cancel';
                else if ((action === 'accept' || action === 'decline') && i.user.id === B.id) outcome = action;
                else return await i.reply({ content: action === 'cancel' ? '❌ Only the challenger can cancel.' : '❌ Only the challenged player can answer this.', flags: MessageFlags.Ephemeral });
                await i.deferUpdate();
                stop();
            });

            const closeWith = (title, text) => message.edit({ content: '', embeds: [coinEmbed({ title, description: text, color: COLORS.lose })], components: [], allowedMentions: noPing }).catch(() => {});
            if (outcome === 'decline') return void await closeWith('✖️ Duel declined', `${B} declined the duel.`);
            if (outcome === 'cancel') return void await closeWith('🗑️ Duel cancelled', `${A} cancelled the duel.`);
            if (outcome !== 'accept') return void await closeWith('⌛ Duel expired', `${B} didn't answer in time.`);

            // ---------------------------------------------------------------- stakes
            if (hasActiveGame(A.id) || hasActiveGame(B.id)) return void await closeWith('🎮 Duel cancelled', 'One of you started another game in the meantime.');
            startGame(A.id); startGame(B.id);
            started = [A.id, B.id];

            const take = async (userId) => updateUser(client, guildId, userId, (d) => {
                if (d.coins < bet) return { noSave: true, tooMuch: true };
                d.coins -= bet;
                return {};
            });
            const refund = async (userId) => updateUser(client, guildId, userId, (d) => { d.coins += bet; }).catch(() => {});

            const t1 = await take(A.id);
            if (t1.tooMuch) return void await closeWith('❌ Duel cancelled', `${A} doesn't have ${COIN} **${fmt(bet)}** coins anymore.`);
            const t2 = await take(B.id);
            if (t2.tooMuch) {
                await refund(A.id);
                return void await closeWith('❌ Duel cancelled', `${B} doesn't have ${COIN} **${fmt(bet)}** coins anymore. ${A} got the bet back.`);
            }

            rescue = async () => { await refund(A.id); await refund(B.id); };

            // ---------------------------------------------------------------- chess is one long game, not rounds
            if (gameKey === 'chess') {
                await playChess({
                    client, guildId, message, A, B, bet, pot, noPing, coin: COIN,
                    finish: async (end) => {
                        rescue = null; // from here on the bets are paid out or returned by this code
                        if (end.cancel) {
                            await refund(A.id); await refund(B.id);
                            return ['💰 Both bets were returned.'];
                        }
                        const lines = [];
                        if (end.winnerId) {
                            const loser = end.winnerId === A.id ? B.id : A.id;
                            const won = await updateUser(client, guildId, end.winnerId, (d) => { d.coins += pot; trackGamble(d, bet, bet); });
                            await updateUser(client, guildId, loser, (d) => { trackGamble(d, bet, -bet); });
                            lines.push(`🎉 <@${end.winnerId}> takes ${COIN} **${fmt(pot)}** coins! (balance ${COIN} **${fmt(won.data.coins)}**)`);
                        } else {
                            await refund(A.id); await refund(B.id);
                            lines.push('💰 Both bets were returned.');
                        }
                        const score = end.winnerId === end.whiteId ? 1 : end.winnerId === end.blackId ? 0 : 0.5;
                        const elo = await recordChessResult(client, guildId, end.whiteId, end.blackId, score).catch((error) => { logger.error('[Chess] Elo update failed:', error); return null; });
                        if (elo) {
                            const sign = (n) => (n >= 0 ? `+${n}` : `${n}`);
                            lines.push(`📈 ⚪ <@${end.whiteId}>: **${elo.white.before} → ${elo.white.after}** (${sign(elo.white.delta)})\n📈 ⚫ <@${end.blackId}>: **${elo.black.before} → ${elo.black.after}** (${sign(elo.black.delta)})`);
                        }
                        return lines;
                    },
                });
                return;
            }

            // ---------------------------------------------------------------- rounds
            let roundNo = 1;
            let attempt = 0;
            let voids = 0;
            let winnerId = null;

            const players = [A.id, B.id];
            while (!winnerId) {
                attempt += 1;
                const prefix = `duel-${sid}-${attempt}-`;
                const title = `${game.emoji} Round ${roundNo} — ${game.name}`;
                let result = { winner: null, tie: false, text: '' };

                if (gameKey === 'rps') {
                    const row = new ActionRowBuilder().addComponents(...Object.entries(MOVES).map(([move, emoji]) => new ButtonBuilder()
                        .setCustomId(`${prefix}${move}`).setLabel(move[0].toUpperCase() + move.slice(1)).setEmoji(emoji).setStyle(ButtonStyle.Primary)));
                    await message.edit({ content: `${A} ${B}`, embeds: [board({ title, description: `Pick your move in secret! Only you can see your choice.\n⏱️ ${ROUND_MS / 1000} seconds.` })], components: [row], allowedMentions: noPing });
                    const picks = {};
                    await collect(message, prefix, players, ROUND_MS, async (i, stop) => {
                        if (picks[i.user.id]) return await i.reply({ content: '✅ You already picked.', flags: MessageFlags.Ephemeral });
                        const move = i.customId.split('-').pop();
                        picks[i.user.id] = move;
                        await i.reply({ content: `You picked ${MOVES[move]} **${move}**.`, flags: MessageFlags.Ephemeral });
                        if (picks[A.id] && picks[B.id]) stop();
                    });
                    const a = picks[A.id];
                    const b = picks[B.id];
                    if (a && b) {
                        const line = `${A}: ${MOVES[a]} **${a}**\n${B}: ${MOVES[b]} **${b}**`;
                        if (a === b) result = { tie: true, text: `${line}\n\n🤝 Draw! This round is replayed.` };
                        else result = { winner: BEATS[a] === b ? A.id : B.id, text: line };
                    } else if (a || b) {
                        const w = a ? A : B;
                        result = { winner: w.id, text: `${a ? B : A} didn't pick in time.` };
                    } else result = { void: true, text: 'Nobody picked in time.' };
                } else if (gameKey === 'dice') {
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${prefix}roll`).setLabel('Roll').setEmoji('🎲').setStyle(ButtonStyle.Primary),
                    );
                    await message.edit({ content: `${A} ${B}`, embeds: [board({ title, description: `Both players press **Roll**! Highest roll (1-100) wins.\n⏱️ ${ROUND_MS / 1000} seconds.` })], components: [row], allowedMentions: noPing });
                    const rolls = {};
                    await collect(message, prefix, players, ROUND_MS, async (i, stop) => {
                        if (rolls[i.user.id]) return await i.reply({ content: `🎲 You already rolled **${rolls[i.user.id]}**.`, flags: MessageFlags.Ephemeral });
                        rolls[i.user.id] = 1 + Math.floor(Math.random() * 100);
                        await i.reply({ content: `🎲 You rolled... the result shows when both of you have rolled!`, flags: MessageFlags.Ephemeral });
                        if (rolls[A.id] && rolls[B.id]) stop();
                    });
                    const a = rolls[A.id];
                    const b = rolls[B.id];
                    if (a && b) {
                        const line = `${A}: 🎲 **${a}**\n${B}: 🎲 **${b}**`;
                        if (a === b) result = { tie: true, text: `${line}\n\n🤝 Same number! This round is replayed.` };
                        else result = { winner: a > b ? A.id : B.id, text: line };
                    } else if (a || b) {
                        result = { winner: a ? A.id : B.id, text: `${a ? B : A} didn't roll in time.` };
                    } else result = { void: true, text: 'Nobody rolled in time.' };
                } else if (gameKey === 'horse') {
                    const row = new ActionRowBuilder().addComponents(...HORSES.map((h, idx) => new ButtonBuilder()
                        .setCustomId(`${prefix}${idx}`).setLabel(h.name).setEmoji(h.color).setStyle(ButtonStyle.Secondary)));
                    await message.edit({ content: `${A} ${B}`, embeds: [board({ title, description: `Pick your horse in secret! You can't both pick the same one.\n⏱️ ${ROUND_MS / 1000} seconds.` })], components: [row], allowedMentions: noPing });
                    const picks = {};
                    await collect(message, prefix, players, ROUND_MS, async (i, stop) => {
                        const idx = Number(i.customId.split('-').pop());
                        if (picks[i.user.id] !== undefined) return await i.reply({ content: `✅ You already picked ${HORSES[picks[i.user.id]].color} **${HORSES[picks[i.user.id]].name}**.`, flags: MessageFlags.Ephemeral });
                        if (Object.values(picks).includes(idx)) return await i.reply({ content: '❌ The other player already took that horse. Pick another one!', flags: MessageFlags.Ephemeral });
                        picks[i.user.id] = idx;
                        await i.reply({ content: `You picked ${HORSES[idx].color} **${HORSES[idx].name}**.`, flags: MessageFlags.Ephemeral });
                        if (picks[A.id] !== undefined && picks[B.id] !== undefined) stop();
                    });
                    const a = picks[A.id];
                    const b = picks[B.id];
                    if (a !== undefined && b !== undefined) {
                        const owner = { [a]: A, [b]: B };
                        const lines = (pos) => HORSES.map((h, idx) => {
                            const tag = owner[idx] ? ` ← ${owner[idx].username}` : '';
                            return `${h.color} ${'▫️'.repeat(Math.min(pos[idx], TRACK_LENGTH))}🐎${'▫️'.repeat(Math.max(0, TRACK_LENGTH - pos[idx]))}🏁${tag}`;
                        }).join('\n');

                        const pos = HORSES.map(() => 0);
                        const step = () => [0, 1, 1, 2, 2, 3][Math.floor(Math.random() * 6)];
                        await message.edit({ content: '', embeds: [board({ title, description: `🏁 And they're off!\n\n${lines(pos)}`, color: COLORS.info })], components: [], allowedMentions: noPing });
                        while (Math.max(...pos) < TRACK_LENGTH) {
                            await sleep(RACE_FRAME_MS);
                            for (let h = 0; h < pos.length; h++) pos[h] += step();
                            await message.edit({ embeds: [board({ title, description: `🏇 Racing…\n\n${lines(pos)}`, color: COLORS.info })], allowedMentions: noPing });
                        }
                        // Final order (ties are settled at random)
                        const order = HORSES.map((_, idx) => idx).sort((x, y) => (pos[y] - pos[x]) || (Math.random() - 0.5));
                        const place = (idx) => order.indexOf(idx) + 1;
                        const podium = order.slice(0, 3).map((idx, n) => `${['🥇', '🥈', '🥉'][n]} ${HORSES[idx].color} ${HORSES[idx].name}${owner[idx] ? ` (${owner[idx]})` : ''}`).join('\n');
                        const text = `${podium}\n\n${A}: ${HORSES[a].color} finished **${ordinal(place(a))}**\n${B}: ${HORSES[b].color} finished **${ordinal(place(b))}**`;
                        result = { winner: place(a) < place(b) ? A.id : B.id, text };
                    } else if (a !== undefined || b !== undefined) {
                        result = { winner: a !== undefined ? A.id : B.id, text: `${a !== undefined ? B : A} didn't pick a horse in time.` };
                    } else result = { void: true, text: 'Nobody picked a horse in time.' };
                } else {
                    const button = (disabled) => new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${prefix}draw`).setLabel(disabled ? 'Wait…' : 'DRAW!').setEmoji('🔫').setStyle(disabled ? ButtonStyle.Secondary : ButtonStyle.Danger).setDisabled(disabled),
                    );
                    await message.edit({ content: `${A} ${B}`, embeds: [board({ title, description: '🤠 Get ready… the button is locked.\nClick **DRAW!** the moment it appears!' })], components: [button(true)], allowedMentions: noPing });
                    await sleep(2000 + Math.floor(Math.random() * 4000));
                    const drawAt = Date.now();
                    await message.edit({ embeds: [board({ title, description: '💥 **DRAW!** Click now!', color: COLORS.lose })], components: [button(false)], allowedMentions: noPing });
                    let first = null;
                    await collect(message, prefix, players, DRAW_REACT_MS, async (i, stop) => {
                        if (first) return await i.deferUpdate().catch(() => {});
                        first = { id: i.user.id, ms: Date.now() - drawAt };
                        await i.deferUpdate();
                        stop();
                    });
                    if (first) result = { winner: first.id, text: `⚡ <@${first.id}> drew first, in about **${first.ms} ms**!` };
                    else result = { void: true, text: 'Nobody drew in time.' };
                }

                // -- what happened this round
                if (result.void) {
                    voids += 1;
                    if (voids >= 2) {
                        await rescue();
                        rescue = null;
                        await message.edit({ content: '', embeds: [coinEmbed({ title: '⌛ Duel cancelled', description: 'Nobody played two rounds in a row, so the duel was cancelled and both bets were returned.', color: COLORS.lose })], components: [], allowedMentions: noPing }).catch(() => {});
                        return;
                    }
                    await message.edit({ content: '', embeds: [board({ title, description: `${result.text}\nThe round will be replayed. If it happens again the duel is cancelled.`, color: COLORS.info })], components: [], allowedMentions: noPing });
                    await sleep(PAUSE_MS);
                    continue;
                }
                voids = 0;
                if (result.tie) {
                    await message.edit({ content: '', embeds: [board({ title, description: result.text, color: COLORS.info })], components: [], allowedMentions: noPing });
                    await sleep(PAUSE_MS);
                    continue;
                }
                scores[result.winner] += 1;
                const done = scores[result.winner] >= needed;
                if (done) { winnerId = result.winner; break; }
                await message.edit({ content: '', embeds: [board({ title, description: `${result.text}\n\n🏅 <@${result.winner}> wins round ${roundNo}!\n⏳ Next round starting…`, color: COLORS.win })], components: [], allowedMentions: noPing });
                roundNo += 1;
                await sleep(PAUSE_MS);
            }
            if (!winnerId) return;

            // ---------------------------------------------------------------- payout
            rescue = null; // from here on the bets are paid out, not returned
            const loserId = winnerId === A.id ? B.id : A.id;
            const winUser = winnerId === A.id ? A : B;
            const win = await updateUser(client, guildId, winnerId, (d) => { d.coins += pot; trackGamble(d, bet, bet); });
            const lose = await updateUser(client, guildId, loserId, (d) => { trackGamble(d, bet, -bet); });
            const bal = (id) => (id === winnerId ? win.data.coins : lose.data.coins);

            await message.edit({
                content: '',
                embeds: [coinEmbed({
                    title: `🏆 ${winUser.username} wins the duel!`,
                    description: `${game.emoji} ${game.name} · best of ${rounds}\n\n🎉 ${winUser} takes ${COIN} **${fmt(pot)}** coins!`,
                    color: COLORS.win,
                    fields: [
                        { name: '📊 Final score', value: `${A} **${scores[A.id]}** — **${scores[B.id]}** ${B}`, inline: true },
                        { name: '🪙 Balances', value: `${A}: ${COIN} **${fmt(bal(A.id))}**\n${B}: ${COIN} **${fmt(bal(B.id))}**`, inline: true },
                    ],
                })],
                components: [],
                allowedMentions: noPing,
            });
        } catch (error) {
            logger.error('[Coins] /duel failed:', error);
            if (rescue) await rescue().catch(() => {});
            const payload = ephemeral(`❌ Something went wrong with the duel.${rescue ? ' Both bets were returned.' : ''}`);
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        } finally {
            for (const id of started) endGame(id);
        }
    },
};
