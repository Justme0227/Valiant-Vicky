import { EmbedBuilder } from 'discord.js';

/**
 * An embed that keeps its emojis, footer and timestamp.
 *
 * The bot's normal embeds (utils/embeds.js) automatically strip emojis, drop most footers
 * and remove timestamps from EVERY EmbedBuilder. Use RichEmbed instead of EmbedBuilder
 * wherever you want emojis, a footer or a timestamp to actually show.
 */
export class RichEmbed extends EmbedBuilder {
    setTitle(title) { this.data.title = title ?? undefined; return this; }

    setDescription(description) { this.data.description = description ?? undefined; return this; }

    setFooter(footer) {
        if (!footer) this.data.footer = undefined;
        else this.data.footer = typeof footer === 'string' ? { text: footer } : { text: footer.text, icon_url: footer.iconURL ?? footer.icon_url };
        return this;
    }

    setTimestamp(timestamp = Date.now()) {
        this.data.timestamp = timestamp ? new Date(timestamp).toISOString() : undefined;
        return this;
    }

    setAuthor(author) {
        if (!author) this.data.author = undefined;
        else if (typeof author === 'string') this.data.author = { name: author };
        else this.data.author = { name: author.name, url: author.url, icon_url: author.iconURL ?? author.icon_url };
        return this;
    }

    addFields(...fields) {
        const list = fields.flat().filter(Boolean).map((f) => ({ name: String(f.name), value: String(f.value), inline: f.inline }));
        this.data.fields = [...(this.data.fields ?? []), ...list];
        return this;
    }
}
