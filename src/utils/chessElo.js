/**
 * chessElo.js
 * Elo ratings for chess duels. Ratings live inside each player's coin data (`data.chess`).
 */
import { getUser, updateUser, userPrefix } from './coins.js';

export const START_ELO = 1000;
export const MIN_ELO = 100;

const expected = (mine, theirs) => 1 / (1 + 10 ** ((theirs - mine) / 400));
// New players move faster so their rating settles quickly.
const kFactor = (games) => (games < 10 ? 40 : games < 30 ? 28 : 20);

export function rankTitle(elo) {
    if (elo >= 2100) return '👑 Master';
    if (elo >= 1800) return '💎 Expert';
    if (elo >= 1500) return '🔷 Advanced';
    if (elo >= 1200) return '🟢 Intermediate';
    if (elo >= 900) return '🟡 Club player';
    return '🌱 Beginner';
}

/**
 * Records a finished chess game. `whiteScore` is 1 (white won), 0.5 (draw) or 0 (black won).
 * Returns the before/after rating of both players.
 */
export async function recordChessResult(client, guildId, whiteId, blackId, whiteScore) {
    const [white, black] = await Promise.all([getUser(client, guildId, whiteId), getUser(client, guildId, blackId)]);
    const w = white.chess;
    const b = black.chess;
    const wDelta = Math.round(kFactor(w.games) * (whiteScore - expected(w.elo, b.elo)));
    const bDelta = Math.round(kFactor(b.games) * ((1 - whiteScore) - expected(b.elo, w.elo)));

    const apply = (userId, delta, score) => updateUser(client, guildId, userId, (d) => {
        d.chess.elo = Math.max(MIN_ELO, d.chess.elo + delta);
        d.chess.peak = Math.max(d.chess.peak, d.chess.elo);
        d.chess.games += 1;
        if (score === 1) d.chess.wins += 1;
        else if (score === 0) d.chess.losses += 1;
        else d.chess.draws += 1;
    });
    const [wAfter, bAfter] = await Promise.all([apply(whiteId, wDelta, whiteScore), apply(blackId, bDelta, 1 - whiteScore)]);
    return {
        white: { before: w.elo, after: wAfter.data.chess.elo, delta: wAfter.data.chess.elo - w.elo },
        black: { before: b.elo, after: bAfter.data.chess.elo, delta: bAfter.data.chess.elo - b.elo },
    };
}

/** Everyone who has played at least one chess game, best rating first. */
export async function getChessLeaderboard(client, guildId) {
    const prefix = userPrefix(guildId);
    let keys = await client.db.list(prefix);
    if (!Array.isArray(keys)) keys = keys && typeof keys === 'object' ? Object.keys(keys) : [];
    keys = keys.filter((k) => typeof k === 'string' && k.startsWith(prefix));
    const rows = [];
    for (let i = 0; i < keys.length; i += 25) {
        const chunk = await Promise.all(keys.slice(i, i + 25).map(async (key) => {
            const raw = await client.db.get(key).catch(() => null);
            const c = raw?.chess;
            return c && Number(c.games) > 0 ? { userId: key.slice(prefix.length), elo: Math.trunc(Number(c.elo) || START_ELO), games: Number(c.games), wins: Number(c.wins) || 0, losses: Number(c.losses) || 0, draws: Number(c.draws) || 0 } : null;
        }));
        rows.push(...chunk.filter(Boolean));
    }
    return rows.sort((a, b) => b.elo - a.elo || b.games - a.games);
}
