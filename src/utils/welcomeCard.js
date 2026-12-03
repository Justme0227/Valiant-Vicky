/**
 * welcomeCard.js
 * Renders the bottom "profile card" of the welcome container as a PNG:
 *   - rounded dark card (uploaded banner image, or the blurred avatar, as background)
 *   - circular avatar on the left
 *   - big display name + smaller @username
 *   - "WELCOME" pill in the bottom-right corner
 *
 * Uses @napi-rs/canvas (prebuilt binaries, no native build tools needed):
 *   npm i @napi-rs/canvas
 */
import { createCanvas, loadImage, GlobalFonts } from '@napi-rs/canvas';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 400;

// Optional: drop .ttf/.otf files into <project>/assets/fonts and they are registered
// under the family name "WelcomeCard" (first match wins in the font stack below).
const FONT_DIR = path.resolve(__dirname, '../../assets/fonts');
let fontsLoaded = false;
function ensureFonts() {
    if (fontsLoaded) return;
    fontsLoaded = true;
    try {
        if (existsSync(FONT_DIR)) {
            for (const file of readdirSync(FONT_DIR)) {
                if (/\.(ttf|otf)$/i.test(file)) {
                    GlobalFonts.registerFromPath(path.join(FONT_DIR, file), 'WelcomeCard');
                }
            }
        }
    } catch {
        // Fonts are cosmetic; fall back to system fonts.
    }
}

const FONT_STACK = '"WelcomeCard", "Poppins", "Inter", "Montserrat", "Noto Sans", "Segoe UI", "Arial", "DejaVu Sans", sans-serif';
const font = (weight, size) => `${weight} ${size}px ${FONT_STACK}`;

function roundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

/** Draw an image so it fully covers the box (CSS object-fit: cover). */
function drawCover(ctx, img, x, y, w, h) {
    const scale = Math.max(w / img.width, h / img.height);
    const dw = img.width * scale;
    const dh = img.height * scale;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

/** Shrink the font until the text fits, then ellipsize if it still doesn't. */
function fitText(ctx, text, maxWidth, weight, maxSize, minSize) {
    let size = maxSize;
    ctx.font = font(weight, size);
    while (size > minSize && ctx.measureText(text).width > maxWidth) {
        size -= 2;
        ctx.font = font(weight, size);
    }
    if (ctx.measureText(text).width <= maxWidth) return { text, size };
    let cut = text;
    while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1);
    return { text: `${cut.trimEnd()}…`, size };
}

async function safeLoad(source) {
    if (!source) return null;
    try {
        return await loadImage(source);
    } catch {
        return null;
    }
}

/**
 * @param {object}  opts
 * @param {Buffer|string|null} opts.avatar      avatar image (Buffer or URL)
 * @param {Buffer|string|null} [opts.background] uploaded banner (Buffer, file path or URL)
 * @param {string}  opts.title                  big text (e.g. display name)
 * @param {string}  [opts.subtitle]             small text (e.g. @username)
 * @param {string}  [opts.buttonLabel]          pill text; empty = no pill
 * @returns {Promise<Buffer>} PNG buffer
 */
export async function renderWelcomeCard({ avatar, background = null, title, subtitle = '', buttonLabel = 'WELCOME' }) {
    ensureFonts();
    const W = CARD_WIDTH;
    const H = CARD_HEIGHT;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    const [avatarImg, bgImg] = await Promise.all([safeLoad(avatar), safeLoad(background)]);

    // ---- card shape -------------------------------------------------------
    const R = 40;
    ctx.save();
    roundedRect(ctx, 0, 0, W, H, R);
    ctx.clip();

    ctx.fillStyle = '#141416';
    ctx.fillRect(0, 0, W, H);

    if (bgImg) {
        // Uploaded banner: lightly blurred, then darkened so the text stays readable.
        ctx.filter = 'blur(4px)';
        drawCover(ctx, bgImg, -10, -10, W + 20, H + 20);
        ctx.filter = 'none';
        const shade = ctx.createLinearGradient(0, 0, W, 0);
        shade.addColorStop(0, 'rgba(10,10,12,0.78)');
        shade.addColorStop(0.55, 'rgba(10,10,12,0.55)');
        shade.addColorStop(1, 'rgba(10,10,12,0.45)');
        ctx.fillStyle = shade;
        ctx.fillRect(0, 0, W, H);
    } else if (avatarImg) {
        // No banner: heavily blurred avatar, like the reference design.
        ctx.filter = 'blur(40px) grayscale(60%)';
        drawCover(ctx, avatarImg, -80, -80, W + 160, H + 160);
        ctx.filter = 'none';
        ctx.fillStyle = 'rgba(16,16,18,0.80)';
        ctx.fillRect(0, 0, W, H);
    }

    // subtle vignette at the bottom for the pill
    const vignette = ctx.createLinearGradient(0, H * 0.5, 0, H);
    vignette.addColorStop(0, 'rgba(0,0,0,0)');
    vignette.addColorStop(1, 'rgba(0,0,0,0.35)');
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, W, H);
    ctx.restore();

    // card border
    ctx.save();
    roundedRect(ctx, 1.5, 1.5, W - 3, H - 3, R);
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.stroke();
    ctx.restore();

    // ---- avatar -----------------------------------------------------------
    const AV_R = 132;
    const AV_X = 64 + AV_R;
    const AV_Y = H / 2;

    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 30;
    ctx.beginPath();
    ctx.arc(AV_X, AV_Y, AV_R + 6, 0, Math.PI * 2);
    ctx.fillStyle = '#1b1b1e';
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.arc(AV_X, AV_Y, AV_R, 0, Math.PI * 2);
    ctx.clip();
    if (avatarImg) {
        drawCover(ctx, avatarImg, AV_X - AV_R, AV_Y - AV_R, AV_R * 2, AV_R * 2);
    } else {
        ctx.fillStyle = '#2b2d31';
        ctx.fillRect(AV_X - AV_R, AV_Y - AV_R, AV_R * 2, AV_R * 2);
    }
    ctx.restore();

    ctx.beginPath();
    ctx.arc(AV_X, AV_Y, AV_R + 3, 0, Math.PI * 2);
    ctx.lineWidth = 6;
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.stroke();

    // ---- text -------------------------------------------------------------
    const TEXT_X = AV_X + AV_R + 60;
    const TEXT_MAX = W - TEXT_X - 60;

    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 12;

    const t = fitText(ctx, title || 'New member', TEXT_MAX, 'bold', 72, 44);
    ctx.font = font('bold', t.size);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(t.text, TEXT_X, subtitle ? 182 : 212);

    if (subtitle) {
        const s = fitText(ctx, subtitle, TEXT_MAX, '500', 44, 28);
        ctx.font = font('500', s.size);
        ctx.fillStyle = 'rgba(255,255,255,0.55)';
        ctx.fillText(s.text, TEXT_X, 246);
    }
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'transparent';

    // ---- pill -------------------------------------------------------------
    if (buttonLabel) {
        const label = buttonLabel.slice(0, 20);
        ctx.font = font('bold', 32);
        const pillH = 76;
        const pillW = Math.min(ctx.measureText(label).width + 84, 420);
        const pillX = W - 56 - pillW;
        const pillY = H - 44 - pillH;

        roundedRect(ctx, pillX, pillY, pillW, pillH, pillH / 2);
        ctx.fillStyle = 'rgba(8,8,10,0.88)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, pillX + pillW / 2, pillY + pillH / 2 + 2);
    }

    return canvas.encode('png');
}

/**
 * Validates and normalises an uploaded image: decodes it (so non-images are rejected),
 * flattens transparency, downsizes to max 1600px wide and re-encodes as JPEG.
 * @returns {Promise<{ buffer: Buffer, width: number, height: number }>}
 */
export async function normaliseBannerImage(input) {
    const img = await loadImage(input); // throws on invalid data
    const maxW = 1600;
    const scale = Math.min(1, maxW / img.width);
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#111113';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return { buffer: await canvas.encode('jpeg', 88), width: w, height: h };
}
