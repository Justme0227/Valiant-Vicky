/**
 * chessGuide.js
 * A short, friendly chess guide for new players. Shown as a private message with page buttons.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { RichEmbed } from './richEmbed.js';

const GOLD = 0xf1c40f;

export const GUIDE_PAGES = [
    {
        title: '♟️ Chess guide: the goal',
        text: [
            'Chess is a game for **two players**. One plays **white**, the other **black**. White always moves first, then you take turns. You must move every turn.',
            '',
            '**How you win:** trap the other player\'s **king** so it can\'t escape. That is called **checkmate**.',
            '',
            '**Check** means your king is being attacked. You must get out of it right away: move the king, block the attack, or capture the attacker.',
            '',
            '**Capturing:** move your piece onto a square with an enemy piece and it is removed from the board. (Pawns are the only ones that capture differently, see the next page.)',
            '',
            '**A draw** (nobody wins) happens when: a player has no legal move but is not in check (**stalemate**), neither side can possibly checkmate, the same position happens 3 times, or both players agree.',
        ],
    },
    {
        title: '♟️ Chess guide: how the pieces move',
        text: [
            '♚ **King**: one square in any direction. Protect it!',
            '♛ **Queen**: any number of squares in a straight line or diagonal. The strongest piece.',
            '♜ **Rook**: any number of squares forwards, backwards or sideways.',
            '♝ **Bishop**: any number of squares diagonally. Stays on the same colour of squares.',
            '♞ **Knight**: an "L": two squares one way, then one to the side. It is the only piece that **jumps over** others.',
            '♟ **Pawn**: moves **forward one square** (two squares on its first move). It captures **one square diagonally forward**, never straight.',
            '',
            'Pieces (except the knight) can\'t jump over other pieces.',
            '',
            '**Rough piece values:** pawn 1 · knight 3 · bishop 3 · rook 5 · queen 9. Don\'t trade a big piece for a small one!',
        ],
    },
    {
        title: '♟️ Chess guide: special moves',
        text: [
            '**Castling:** move your king **two squares** towards a rook and the rook jumps to the other side of the king. It is allowed only if neither piece has moved, nothing is between them, and the king isn\'t in check or moving through an attacked square. In this game, pick your king and choose the square two steps over.',
            '',
            '**En passant:** if an enemy pawn moves two squares and lands right beside your pawn, you may capture it as if it had moved only one square, but only on your very next move.',
            '',
            '**Promotion:** when a pawn reaches the far end of the board it **turns into** a queen, rook, bishop or knight (almost always a queen). In this game you choose which one when you pick the square.',
        ],
    },
    {
        title: '🎮 Chess guide: playing it here',
        text: [
            '1️⃣ Use the **first menu** to pick the piece you want to move. The board shows it in **green**.',
            '2️⃣ Use the **second menu** to choose where it goes. Small dots on the board show legal squares, rings show captures.',
            '⌨️ Prefer typing? Press **Type a move** and enter something like `e2e4` (from-square, to-square) or `Nf3`.',
            '',
            '🤝 **Offer draw:** the other player can accept by pressing the same button.',
            '🏳️ **Resign:** press twice to confirm. You lose the game.',
            '⏱️ You have **5 minutes per move**. Run out of time and you lose.',
            '',
            '💰 The winner takes the pot. On a draw both bets are returned.',
            '📈 Every game changes your **Elo rating**. See it with `/chess rating`, the top players with `/chess leaderboard`.',
        ],
    },
    {
        title: '💡 Chess guide: tips for beginners',
        text: [
            '🎯 **Control the centre.** Move your e- and d-pawns forward early (like `e2e4`).',
            '🐴 **Develop your pieces.** Bring knights and bishops out before moving the same piece twice.',
            '🏰 **Castle early** to hide your king and bring a rook into the game.',
            '👀 **Before every move, check:** what does their last move attack? Is any of my pieces undefended?',
            '🚫 Don\'t bring your queen out too early. It can be chased around.',
            '🧠 If you are ahead in pieces, trade them off. If behind, keep things complicated.',
            '',
            'The best way to learn is to play. Lose a few games, work out why, and your rating will climb!',
        ],
    },
    {
        title: '📈 Chess guide: Elo ratings',
        text: [
            'Everyone starts at **1000 Elo**. Winning against a stronger player gives more points, losing to a weaker one costs more.',
            '',
            'New players move faster: your first 10 games change your rating the most, so it settles quickly.',
            '',
            '🌱 Beginner under 900 · 🟡 Club player 900+ · 🟢 Intermediate 1200+ · 🔷 Advanced 1500+ · 💎 Expert 1800+ · 👑 Master 2100+',
        ],
    },
];

const pageEmbed = (n) => new RichEmbed()
    .setColor(GOLD)
    .setTitle(GUIDE_PAGES[n].title)
    .setDescription(GUIDE_PAGES[n].text.join('\n'))
    .setFooter(`Page ${n + 1} of ${GUIDE_PAGES.length}`);

/** Opens the guide as a private message with Prev/Next buttons. */
export async function openChessGuide(interaction) {
    const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    let page = 0;
    const row = () => new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`chessguide-${sid}-prev`).setLabel('Back').setEmoji('◀️').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
        new ButtonBuilder().setCustomId(`chessguide-${sid}-next`).setLabel('Next').setEmoji('▶️').setStyle(ButtonStyle.Primary).setDisabled(page === GUIDE_PAGES.length - 1),
    );
    const response = await interaction.reply({ embeds: [pageEmbed(page)], components: [row()], flags: MessageFlags.Ephemeral, withResponse: true });
    const message = response.resource.message;
    const collector = message.createMessageComponentCollector({ time: 15 * 60_000, filter: (i) => i.user.id === interaction.user.id });
    collector.on('collect', async (i) => {
        page += i.customId.endsWith('next') ? 1 : -1;
        page = Math.min(Math.max(page, 0), GUIDE_PAGES.length - 1);
        await i.update({ embeds: [pageEmbed(page)], components: [row()] }).catch(() => {});
    });
}
