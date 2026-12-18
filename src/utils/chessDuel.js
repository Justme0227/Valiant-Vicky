/**
 * chessDuel.js
 * Plays one chess game inside a duel message. The board is a picture that is redrawn after every move.
 * Moves are made with two menus (pick a piece, pick a square) or by typing a move.
 */
import { Chess } from 'chess.js';
import {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    LabelBuilder,
    MessageFlags,
    ModalBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { RichEmbed } from './richEmbed.js';
import { renderChessBoard } from './chessBoard.js';
import { openChessGuide } from './chessGuide.js';
import { getUser } from './coins.js';
import { logger } from './logger.js';

export const MOVE_TIME_MS = 5 * 60_000; // time each player gets for every move
const GAME_MAX_MS = 4 * 60 * 60_000;
const GOLD = 0xf1c40f;
const ignorable = (e) => [10062, 40060, 10008].includes(e?.code);

const NAMES = { p: 'Pawn', n: 'Knight', b: 'Bishop', r: 'Rook', q: 'Queen', k: 'King' };
const GLYPHS = { p: '♟', n: '♞', b: '♝', r: '♜', q: '♛', k: '♚' };

const REASONS = {
    checkmate: 'Checkmate',
    resignation: 'Resignation',
    time: 'Ran out of time',
    agreement: 'Draw by agreement',
    stalemate: 'Stalemate',
    insufficient: 'Draw: not enough pieces left to checkmate',
    repetition: 'Draw: same position three times',
    fifty: 'Draw: 50 moves without a capture or pawn move',
};

/** Reads a typed move: "e2e4", "e7e8q", "Nf3", "O-O". Returns the move that was played or null. */
function playTyped(chess, text) {
    const t = text.trim().replace(/\s+/g, '');
    if (!t) return null;
    try {
        const uci = /^([a-h][1-8])-?([a-h][1-8])([qrbn])?$/i.exec(t);
        if (uci) {
            return chess.move({ from: uci[1].toLowerCase(), to: uci[2].toLowerCase(), promotion: uci[3]?.toLowerCase() ?? (/[18]$/.test(uci[2]) && chess.get(uci[1].toLowerCase())?.type === 'p' ? 'q' : undefined) });
        }
        return chess.move(t.replace(/^0-0-0$/, 'O-O-O').replace(/^0-0$/, 'O-O'));
    } catch {
        return null;
    }
}

function findEnd(chess) {
    if (chess.isCheckmate()) return { winnerColor: chess.turn() === 'w' ? 'b' : 'w', reason: 'checkmate' };
    if (chess.isStalemate()) return { winnerColor: null, reason: 'stalemate' };
    if (chess.isInsufficientMaterial()) return { winnerColor: null, reason: 'insufficient' };
    if (chess.isThreefoldRepetition()) return { winnerColor: null, reason: 'repetition' };
    if (chess.isDrawByFiftyMoves()) return { winnerColor: null, reason: 'fifty' };
    return null;
}

/**
 * @param {object} o
 * @param {import('discord.js').Message} o.message the duel message (the game is shown there)
 * @param {import('discord.js').User} o.A
 * @param {import('discord.js').User} o.B
 * @param {(end: {winnerId: string|null, whiteId: string, blackId: string, reason: string, cancel?: boolean}) => Promise<string[]>} o.finish
 *        pays out and rates the game; returns lines to show on the final embed
 */
export async function playChess({ client, guildId, message, A, B, bet, pot, noPing, finish, coin }) {
    const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const id = (n) => `chess-${sid}-${n}`;
    const [white, black] = Math.random() < 0.5 ? [A, B] : [B, A];
    const userOf = (color) => (color === 'w' ? white : black);
    const opponentOf = (u) => (u.id === white.id ? black : white);
    const [ratingW, ratingB] = await Promise.all([getUser(client, guildId, white.id), getUser(client, guildId, black.id)]);
    const elo = { [white.id]: ratingW.chess.elo, [black.id]: ratingB.chess.elo };

    const chess = new Chess();
    let selected = null;
    let lastMove = null;
    let lastSan = null;
    let drawOffer = null;
    let resignArm = null; // { userId, at }
    let deadline = Date.now() + MOVE_TIME_MS;
    let timer = null;
    let finished = false;
    let chain = Promise.resolve();

    const turnUser = () => userOf(chess.turn());

    const board = () => new AttachmentBuilder(renderChessBoard(chess, {
        lastMove,
        selected,
        targets: selected ? chess.moves({ square: selected, verbose: true }).map((m) => m.to) : [],
    }), { name: 'board.png' });

    const pieceOptions = () => {
        const byFrom = new Map();
        for (const m of chess.moves({ verbose: true })) {
            if (!byFrom.has(m.from)) byFrom.set(m.from, { piece: m.piece, to: [] });
            byFrom.get(m.from).to.push(m.to);
        }
        return [...byFrom.entries()].slice(0, 25).map(([from, info]) => new StringSelectMenuOptionBuilder()
            .setLabel(`${GLYPHS[info.piece]} ${NAMES[info.piece]} on ${from}`)
            .setDescription(`Can go to: ${[...new Set(info.to)].join(', ')}`.slice(0, 100))
            .setValue(from)
            .setDefault(from === selected));
    };

    const destOptions = () => chess.moves({ square: selected, verbose: true })
        .sort((x, y) => Number(Boolean(y.captured)) - Number(Boolean(x.captured)) || x.to.localeCompare(y.to))
        .slice(0, 25)
        .map((m) => {
            const castle = m.flags.includes('k') || m.flags.includes('q');
            const label = m.promotion ? `${m.to} = promote to ${NAMES[m.promotion]}` : castle ? `${m.to} (castle)` : m.captured ? `${m.to} (capture ${NAMES[m.captured].toLowerCase()})` : m.to;
            return new StringSelectMenuOptionBuilder().setLabel(label).setDescription(m.san).setValue(`${m.from}${m.to}${m.promotion ?? ''}`);
        });

    const payload = ({ over = null, lines = [] } = {}) => {
        const turn = turnUser();
        const check = chess.inCheck();
        const embed = new RichEmbed()
            .setColor(over ? (over.winnerId ? 0x57f287 : 0x95a5a6) : GOLD)
            .setImage('attachment://board.png');

        const players = `⚪ ${white} · **${elo[white.id]}** Elo\n⚫ ${black} · **${elo[black.id]}** Elo`;
        if (over) {
            const head = over.cancel ? '⌛ Chess game cancelled'
                : over.winnerId ? `🏆 ${over.winnerId === white.id ? white.username : black.username} wins at chess!`
                    : '🤝 Chess game drawn';
            embed.setTitle(head).setDescription([
                players,
                '',
                `**${over.cancel ? 'Nobody moved, so the game was cancelled.' : REASONS[over.reason] ?? over.reason}**`,
                ...lines,
            ].join('\n'));
            const pgn = chess.history().length ? chess.history().map((m, n) => `${n % 2 === 0 ? `${n / 2 + 1}.` : ''}${m}`).join(' ') : '';
            if (pgn) embed.addFields({ name: '📜 Moves', value: pgn.length > 1000 ? `…${pgn.slice(-990)}` : pgn });
        } else {
            embed.setTitle('♟️ Chess duel').setDescription([
                players,
                '',
                `▶️ ${turn} to move (${chess.turn() === 'w' ? '⚪ white' : '⚫ black'})${check ? ' · ⚠️ **CHECK!**' : ''}`,
                `⏱️ ${turn} must move <t:${Math.floor(deadline / 1000)}:R> or loses`,
                drawOffer ? `🤝 ${drawOffer === white.id ? white : black} offered a draw. ${opponentOf(drawOffer === white.id ? white : black)} can accept with the draw button.` : '',
            ].filter(Boolean).join('\n')).addFields(
                { name: '🕹️ Last move', value: lastSan ? `${chess.history().length % 2 === 1 ? '⚪' : '⚫'} **${lastSan}**` : 'None yet', inline: true },
                { name: '💰 Pot', value: `${coin} **${pot.toLocaleString('en-US')}**`, inline: true },
                { name: '📖 New to chess?', value: 'Press **Guide** below.', inline: true },
            );
        }

        const base = { content: over ? '' : `${white} ${black}`, embeds: [embed], files: [board()], attachments: [], allowedMentions: noPing };
        if (over) return { ...base, components: [] };

        const pieceMenu = new StringSelectMenuBuilder().setCustomId(id('piece')).setPlaceholder('1️⃣ Pick a piece to move').addOptions(pieceOptions());
        const destMenu = new StringSelectMenuBuilder().setCustomId(id('dest')).setPlaceholder(selected ? '2️⃣ Pick where it goes' : '2️⃣ Pick a piece first');
        if (selected) destMenu.addOptions(destOptions());
        else destMenu.addOptions(new StringSelectMenuOptionBuilder().setLabel('Pick a piece first').setValue('none')).setDisabled(true);

        const armed = resignArm && Date.now() - resignArm.at < 10_000;
        const offeredToMe = drawOffer && drawOffer !== turn.id; // someone offered, the other can accept
        const buttons = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(id('type')).setLabel('Type a move').setEmoji('⌨️').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(id('draw')).setLabel(drawOffer ? 'Accept draw' : 'Offer draw').setEmoji('🤝').setStyle(drawOffer ? ButtonStyle.Success : ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(id('resign')).setLabel(armed ? 'Press again to resign' : 'Resign').setEmoji('🏳️').setStyle(armed ? ButtonStyle.Danger : ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(id('guide')).setLabel('Guide').setEmoji('📖').setStyle(ButtonStyle.Secondary),
        );
        void offeredToMe;
        return { ...base, components: [new ActionRowBuilder().addComponents(pieceMenu), new ActionRowBuilder().addComponents(destMenu), buttons] };
    };

    await message.edit(payload());

    return new Promise((resolve, reject) => {
        const collector = message.createMessageComponentCollector({ time: GAME_MAX_MS, filter: (i) => i.customId.startsWith(`chess-${sid}-`) });

        const finalize = async (end) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            collector.stop('done');
            try {
                const lines = await finish({ ...end, whiteId: white.id, blackId: black.id, moves: chess.history().length });
                await message.edit(payload({ over: end, lines })).catch((e) => logger.warn(`[Chess] final edit failed: ${e.message}`));
                resolve();
            } catch (error) {
                reject(error);
            }
        };

        const armTimer = () => {
            clearTimeout(timer);
            deadline = Date.now() + MOVE_TIME_MS;
            timer = setTimeout(() => {
                const loser = turnUser();
                if (chess.history().length < 2) finalize({ winnerId: null, reason: 'time', cancel: true });
                else finalize({ winnerId: opponentOf(loser).id, reason: 'time' });
            }, MOVE_TIME_MS);
        };
        armTimer();

        const afterMove = async (target, move) => {
            lastMove = { from: move.from, to: move.to };
            lastSan = move.san;
            selected = null;
            drawOffer = null;
            resignArm = null;
            const end = findEnd(chess);
            if (end) {
                await target.deferUpdate().catch(() => {});
                return finalize({ winnerId: end.winnerColor ? userOf(end.winnerColor).id : null, reason: end.reason });
            }
            armTimer();
            return target.update(payload());
        };

        const handle = async (i) => {
            if (finished) return;
            const action = i.customId.split('-').pop();
            if (action === 'guide') return openChessGuide(i);

            const player = [white, black].find((p) => p.id === i.user.id);
            if (!player) return i.reply({ content: '❌ This isn\'t your game. You can press **Guide** to learn chess though!', flags: MessageFlags.Ephemeral });
            const myTurn = turnUser().id === player.id;

            if (action === 'piece' || action === 'dest' || action === 'type') {
                if (!myTurn) return i.reply({ content: '⏳ It\'s not your turn yet.', flags: MessageFlags.Ephemeral });
            }

            if (action === 'piece') {
                selected = i.values[0];
                return i.update(payload());
            }

            if (action === 'dest') {
                const v = i.values[0];
                let move = null;
                try { move = chess.move({ from: v.slice(0, 2), to: v.slice(2, 4), promotion: v[4] }); } catch { /* illegal */ }
                if (!move) { selected = null; return i.update(payload()); }
                return afterMove(i, move);
            }

            if (action === 'type') {
                const modalId = `chess-${sid}-modal-${i.id}`;
                await i.showModal(new ModalBuilder().setCustomId(modalId).setTitle('Type your move').addLabelComponents(
                    new LabelBuilder().setLabel('Your move').setDescription('Like e2e4 (from to), Nf3, or O-O to castle').setTextInputComponent(
                        new TextInputBuilder().setCustomId('move').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(12),
                    ),
                ));
                const m = await i.awaitModalSubmit({ time: 120_000, filter: (x) => x.customId === modalId && x.user.id === i.user.id }).catch(() => null);
                if (!m || finished) return;
                if (turnUser().id !== player.id) return m.reply({ content: '⏳ It\'s not your turn anymore.', flags: MessageFlags.Ephemeral });
                const move = playTyped(chess, m.fields.getTextInputValue('move'));
                if (!move) return m.reply({ content: '❌ That is not a legal move. Try something like `e2e4` or `Nf3`.', flags: MessageFlags.Ephemeral });
                return afterMove(m, move);
            }

            if (action === 'draw') {
                if (drawOffer && drawOffer !== player.id) {
                    await i.deferUpdate().catch(() => {});
                    return finalize({ winnerId: null, reason: 'agreement' });
                }
                if (drawOffer === player.id) return i.reply({ content: '🤝 You already offered a draw. Wait for the other player.', flags: MessageFlags.Ephemeral });
                drawOffer = player.id;
                return i.update(payload());
            }

            if (action === 'resign') {
                if (resignArm?.userId === player.id && Date.now() - resignArm.at < 10_000) {
                    await i.deferUpdate().catch(() => {});
                    return finalize({ winnerId: opponentOf(player).id, reason: 'resignation' });
                }
                resignArm = { userId: player.id, at: Date.now() };
                return i.update(payload());
            }
            return i.deferUpdate().catch(() => {});
        };

        collector.on('collect', (i) => {
            // one action at a time, so two quick clicks can't both change the board
            chain = chain.then(() => handle(i)).catch((error) => {
                if (!ignorable(error)) logger.error('[Chess] action failed:', error);
            });
        });
        collector.on('end', (_c, reason) => {
            if (reason === 'time' && !finished) {
                finalize({ winnerId: null, reason: 'time', cancel: chess.history().length < 2 });
            }
        });
    });
}
