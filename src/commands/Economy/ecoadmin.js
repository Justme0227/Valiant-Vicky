import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import coinsCommand from './coins.js';
import shopCommand from './shop.js';

// One hidden command for every economy admin action (members without Manage Server don't see it).
const ROUTE = {
    addcoins: [coinsCommand, 'add'],
    removecoins: [coinsCommand, 'remove'],
    additem: [shopCommand, 'additem'],
    removeitem: [shopCommand, 'removeitem'],
    rolls: [shopCommand, 'rolls'],
    nickprice: [shopCommand, 'nickprice'],
};

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('ecoadmin')
        .setDescription('Admin: manage coins and the shop')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setDMPermission(false)
        .addSubcommand((s) => s
            .setName('addcoins')
            .setDescription('Give coins to a member')
            .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
            .addIntegerOption((o) => o.setName('amount').setDescription('How many coins').setRequired(true).setMinValue(1).setMaxValue(1_000_000_000)))
        .addSubcommand((s) => s
            .setName('removecoins')
            .setDescription('Take coins from a member')
            .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
            .addIntegerOption((o) => o.setName('amount').setDescription('How many coins').setRequired(true).setMinValue(1).setMaxValue(1_000_000_000)))
        .addSubcommand((s) => s
            .setName('additem')
            .setDescription('Put a role in the shop')
            .addRoleOption((o) => o.setName('role').setDescription('Role to sell').setRequired(true))
            .addIntegerOption((o) => o.setName('price').setDescription('Price in coins').setRequired(true).setMinValue(1).setMaxValue(1_000_000_000))
            .addStringOption((o) => o.setName('description').setDescription('Short text shown in the shop').setMaxLength(80)))
        .addSubcommand((s) => s
            .setName('removeitem')
            .setDescription('Take a role out of the shop')
            .addRoleOption((o) => o.setName('role').setDescription('Role to remove').setRequired(true)))
        .addSubcommand((s) => s
            .setName('rolls')
            .setDescription('Create and edit the shop rolls (random role prizes with rarities)'))
        .addSubcommand((s) => s
            .setName('nickprice')
            .setDescription('Set the nickname pass price (0 = not for sale)')
            .addIntegerOption((o) => o.setName('price').setDescription('Price in coins').setRequired(true).setMinValue(0).setMaxValue(1_000_000_000))),

    async execute(interaction) {
        const [command, sub] = ROUTE[interaction.options.getSubcommand()];
        // Hand the interaction to the original command, telling it which subcommand to run
        const view = new Proxy(interaction, {
            get(target, prop) {
                if (prop === 'options') {
                    return new Proxy(target.options, {
                        get(opts, key) {
                            if (key === 'getSubcommand') return () => sub;
                            const v = opts[key];
                            return typeof v === 'function' ? v.bind(opts) : v;
                        },
                    });
                }
                const v = target[prop];
                return typeof v === 'function' ? v.bind(target) : v;
            },
        });
        return command.execute(view);
    },
};
