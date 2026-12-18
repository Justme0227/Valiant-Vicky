/**
 * chessBoard.js
 * Draws a chess position as a PNG (white at the bottom).
 * Pieces are drawn with the chess symbols of the DejaVu Sans font that is shipped in node_modules,
 * so they look the same on every host.
 */
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

let fontReady = false;
function ensureFont() {
    if (fontReady) return;
    fontReady = true;
    try {
        const dir = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
        GlobalFonts.registerFromPath(path.join(dir, 'DejaVuSans.ttf'), 'ChessSans');
        GlobalFonts.registerFromPath(path.join(dir, 'DejaVuSans-Bold.ttf'), 'ChessSansBold');
    } catch {
        // falls back to whatever fonts the system has
    }
}

const SQUARE = 80;
const MARGIN = 34;
const SIZE = SQUARE * 8 + MARGIN * 2;
const LIGHT = '#f0d9b5';
const DARK = '#b58863';

// The filled symbols (U+265A..U+265F) are used for both colours; the colour comes from the fill.
const GLYPH = { k: '\u265A', q: '\u265B', r: '\u265C', b: '\u265D', n: '\u265E', p: '\u265F' };

/**
 * @param {import('chess.js').Chess} chess
 * @param {{ lastMove?: {from:string,to:string}|null, selected?: string|null, targets?: string[] }} [opts]
 * @returns {Buffer} PNG
 */
export function renderChessBoard(chess, { lastMove = null, selected = null, targets = [] } = {}) {
    ensureFont();
    const canvas = createCanvas(SIZE, SIZE);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#2b2118';
    ctx.fillRect(0, 0, SIZE, SIZE);

    const board = chess.board();
    const pos = (square) => ({ x: MARGIN + (square.charCodeAt(0) - 97) * SQUARE, y: MARGIN + (8 - Number(square[1])) * SQUARE });
    const targetSet = new Set(targets);
    const check = chess.inCheck() ? board.flat().find((p) => p && p.type === 'k' && p.color === chess.turn())?.square : null;

    for (let rank = 0; rank < 8; rank++) {
        for (let file = 0; file < 8; file++) {
            const square = `${String.fromCharCode(97 + file)}${8 - rank}`;
            const { x, y } = pos(square);
            ctx.fillStyle = (rank + file) % 2 === 0 ? LIGHT : DARK;
            ctx.fillRect(x, y, SQUARE, SQUARE);

            if (lastMove && (square === lastMove.from || square === lastMove.to)) {
                ctx.fillStyle = 'rgba(255, 221, 51, 0.5)';
                ctx.fillRect(x, y, SQUARE, SQUARE);
            }
            if (square === selected) {
                ctx.fillStyle = 'rgba(60, 200, 110, 0.6)';
                ctx.fillRect(x, y, SQUARE, SQUARE);
            }
            if (square === check) {
                const g = ctx.createRadialGradient(x + SQUARE / 2, y + SQUARE / 2, 4, x + SQUARE / 2, y + SQUARE / 2, SQUARE / 1.6);
                g.addColorStop(0, 'rgba(235, 30, 30, 0.95)');
                g.addColorStop(1, 'rgba(235, 30, 30, 0)');
                ctx.fillStyle = g;
                ctx.fillRect(x, y, SQUARE, SQUARE);
            }
        }
    }

    // pieces
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.font = `${SQUARE * 0.82}px "ChessSans", "DejaVu Sans", sans-serif`;
    ctx.lineJoin = 'round';
    for (const row of board) {
        for (const piece of row) {
            if (!piece) continue;
            const { x, y } = pos(piece.square);
            const cx = x + SQUARE / 2;
            const cy = y + SQUARE * 0.78;
            const white = piece.color === 'w';
            ctx.lineWidth = 3;
            ctx.strokeStyle = white ? '#1b1b1b' : '#f2f2f2';
            ctx.strokeText(GLYPH[piece.type], cx, cy);
            ctx.fillStyle = white ? '#ffffff' : '#171717';
            ctx.fillText(GLYPH[piece.type], cx, cy);
        }
    }

    // move hints on top of the pieces
    for (const square of targetSet) {
        const { x, y } = pos(square);
        const occupied = chess.get(square);
        ctx.beginPath();
        if (occupied) {
            ctx.lineWidth = 6;
            ctx.strokeStyle = 'rgba(40, 140, 70, 0.85)';
            ctx.arc(x + SQUARE / 2, y + SQUARE / 2, SQUARE / 2 - 5, 0, Math.PI * 2);
            ctx.stroke();
        } else {
            ctx.fillStyle = 'rgba(40, 140, 70, 0.75)';
            ctx.arc(x + SQUARE / 2, y + SQUARE / 2, SQUARE * 0.15, 0, Math.PI * 2);
            ctx.fill();
        }
    }

    // coordinates
    ctx.fillStyle = '#e9dcc6';
    ctx.font = '700 20px "ChessSansBold", "DejaVu Sans", sans-serif';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < 8; i++) {
        ctx.fillText(String.fromCharCode(97 + i), MARGIN + i * SQUARE + SQUARE / 2, SIZE - MARGIN / 2);
        ctx.fillText(String.fromCharCode(97 + i), MARGIN + i * SQUARE + SQUARE / 2, MARGIN / 2);
        ctx.fillText(String(8 - i), MARGIN / 2, MARGIN + i * SQUARE + SQUARE / 2);
        ctx.fillText(String(8 - i), SIZE - MARGIN / 2, MARGIN + i * SQUARE + SQUARE / 2);
    }

    return canvas.toBuffer('image/png');
}
