// @ts-nocheck
require("dotenv").config();

const fs = require("fs");
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  PermissionsBitField,
  ChannelType
} = require("discord.js");

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

const DB = "./data/orders.json";

if (!fs.existsSync("./data")) {
  fs.mkdirSync("./data", { recursive: true });
}
if (!fs.existsSync(DB)) fs.writeFileSync(DB, "[]");

const readOrders = () => JSON.parse(fs.readFileSync(DB, "utf8"));
const saveOrders = data =>
  fs.writeFileSync(DB, JSON.stringify(data, null, 2));

const commands = [
  new SlashCommandBuilder()
    .setName("order")
    .setDescription("Создать заказ на копирование Discord")
    .addStringOption(o =>
      o.setName("invite")
        .setDescription("Ссылка-приглашение исходного сервера")
        .setRequired(true))
    .addStringOption(o =>
      o.setName("details")
        .setDescription("Описание заказа")
        .setRequired(true)),

  new SlashCommandBuilder()
    .setName("orders")
    .setDescription("Посмотреть заказы студии"),

  new SlashCommandBuilder()
    .setName("accept")
    .setDescription("Принять заказ")
    .addIntegerOption(o =>
      o.setName("id")
        .setDescription("Номер заказа")
        .setRequired(true)),

  new SlashCommandBuilder()
    .setName("clone")
    .setDescription("Копировать структуру сервера")
    .addIntegerOption(o =>
      o.setName("id")
        .setDescription("Номер заказа")
        .setRequired(true))
    .addStringOption(o =>
      o.setName("target")
        .setDescription("ID целевого Discord-сервера")
        .setRequired(true))
].map(c => c.toJSON());

function isStaff(interaction) {
  const admins = (process.env.ADMIN_USER_IDS || "")
    .split(",").map(x => x.trim()).filter(Boolean);

  return admins.includes(interaction.user.id) ||
    interaction.member.roles?.cache?.has(process.env.STAFF_ROLE_ID);
}

async function cloneServer(source, target) {
  await source.roles.fetch();
  await target.roles.fetch();
  await source.channels.fetch();

  const roleMap = new Map();
  const channelMap = new Map();

  roleMap.set(source.id, target.id);

  let rolesCopied = 0;
  let channelsCopied = 0;
  let errors = [];

  // Копирование ролей
  const roles = [...source.roles.cache.values()]
    .filter(r => !r.managed && r.id !== source.id)
    .sort((a, b) => a.position - b.position);

  for (const role of roles) {
    try {
      const permissions = new PermissionsBitField(
        role.permissions.bitfield
      );

      permissions.remove([
        PermissionFlagsBits.Administrator,
        PermissionFlagsBits.ManageGuild
      ]);

      const created = await target.roles.create({
        name: role.name,
        color: role.color,
        hoist: role.hoist,
        mentionable: role.mentionable,
        permissions: permissions.bitfield,
        reason: "CAMARO STUDIO authorized server import"
      });

      roleMap.set(role.id, created.id);
      await created.setPosition(role.position).catch(() => {});
      rolesCopied++;
    } catch (e) {
      errors.push("Роль " + role.name + ": " + e.message);
    }
  }

  // Копирование категорий
  const categories = source.channels.cache
    .filter(c => c.type === ChannelType.GuildCategory)
    .sort((a, b) => a.position - b.position);

  async function copyOverwrites(channel) {
    const result = [];

    for (const ow of channel.permissionOverwrites.cache.values()) {
      // Переносятся только разрешения ролей,
      // индивидуальные права пользователей пропускаются.
      if (ow.type !== 0) continue;

      const newId = roleMap.get(ow.id);
      if (!newId) continue;

      result.push({
        id: newId,
        type: 0,
        allow: ow.allow.bitfield,
        deny: ow.deny.bitfield
      });
    }

    return result;
  }

  for (const category of categories.values()) {
    try {
      const created = await target.channels.create({
        name: category.name,
        type: ChannelType.GuildCategory,
        permissionOverwrites: await copyOverwrites(category)
      });

      channelMap.set(category.id, created.id);
      channelsCopied++;
    } catch (e) {
      errors.push("Категория " + category.name + ": " + e.message);
    }
  }

  // Копирование текстовых и голосовых каналов
  const channels = [...source.channels.cache.values()]
    .filter(c => c.type !== ChannelType.GuildCategory)
    .sort((a, b) => a.position - b.position);

  for (const channel of channels) {
    try {
      let type;

      if (channel.type === ChannelType.GuildVoice ||
          channel.type === ChannelType.GuildStageVoice) {
        type = ChannelType.GuildVoice;
      } else if (
        channel.type === ChannelType.GuildText ||
        channel.type === ChannelType.GuildAnnouncement
      ) {
        type = ChannelType.GuildText;
      } else {
        continue;
      }

      const created = await target.channels.create({
        name: channel.name,
        type,
        topic: type === ChannelType.GuildText
          ? channel.topic || undefined : undefined,
        nsfw: type === ChannelType.GuildText
          ? channel.nsfw : undefined,
        rateLimitPerUser: type === ChannelType.GuildText
          ? channel.rateLimitPerUser : undefined,
        parent: channel.parentId
          ? channelMap.get(channel.parentId) || null : null,
        permissionOverwrites: await copyOverwrites(channel),
        bitrate: type === ChannelType.GuildVoice
          ? Math.min(channel.bitrate, target.maximumBitrate) : undefined,
        userLimit: type === ChannelType.GuildVoice
          ? channel.userLimit : undefined
      });

      channelMap.set(channel.id, created.id);
      channelsCopied++;
    } catch (e) {
      errors.push("Канал " + channel.name + ": " + e.message);
    }
  }

  return { rolesCopied, channelsCopied, errors };
}

client.once("ready", async () => {
  console.log("CAMARO STUDIO BOT ONLINE: " + client.user.tag);

  const rest = new REST({ version: "10" })
    .setToken(process.env.BOT_TOKEN);

  await rest.put(
    Routes.applicationGuildCommands(
      process.env.CLIENT_ID,
      process.env.CONTROL_GUILD_ID
    ),
    { body: commands }
  );

  console.log("Команды зарегистрированы.");
});

client.on("interactionCreate", async interaction => {
  if (!interaction.isChatInputCommand()) return;

  try {
    const orders = readOrders();

    if (interaction.commandName === "order") {
      const invite = await client.fetchInvite(
        interaction.options.getString("invite")
      );

      if (!invite.guild?.id) {
        return interaction.reply({
          content: "Не удалось определить исходный сервер.",
          ephemeral: true
        });
      }

      const id = orders.length
        ? Math.max(...orders.map(o => o.id)) + 1 : 1;

      orders.push({
        id,
        client: interaction.user.id,
        source: invite.guild.id,
        invite: interaction.options.getString("invite"),
        details: interaction.options.getString("details"),
        status: "Новый",
        assignedTo: null,
        createdAt: new Date().toISOString()
      });

      saveOrders(orders);

      return interaction.reply({
        content: `Заказ #${id} создан и отправлен в CAMARO STUDIO.`,
        ephemeral: true
      });
    }

    if (!isStaff(interaction)) {
      return interaction.reply({
        content: "У вас нет доступа к этой команде.",
        ephemeral: true
      });
    }

    if (interaction.commandName === "orders") {
      const list = readOrders();

      const text = list.slice(-15).map(o =>
        `**#${o.id}** | ${o.status} | <@${o.client}> | ` +
        `Сотрудник: ${o.assignedTo ? `<@${o.assignedTo}>` : "Не назначен"}`
      ).join("\n");

      return interaction.reply({
        content: text || "Заказов пока нет.",
        ephemeral: true
      });
    }

    if (interaction.commandName === "accept") {
      const id = interaction.options.getInteger("id");
      const order = orders.find(o => o.id === id);

      if (!order || order.status !== "Новый") {
        return interaction.reply({
          content: "Заказ не найден или уже принят.",
          ephemeral: true
        });
      }

      order.status = "В работе";
      order.assignedTo = interaction.user.id;
      order.acceptedAt = new Date().toISOString();

      saveOrders(orders);

      return interaction.reply({
        content: `Вы приняли заказ #${id}. Исходный сервер: ${order.source}`,
        ephemeral: true
      });
    }

    if (interaction.commandName === "clone") {
      await interaction.deferReply({ ephemeral: true });

      const id = interaction.options.getInteger("id");
      const targetId = interaction.options.getString("target");
      const order = orders.find(o => o.id === id);

      const isAdmin = (process.env.ADMIN_USER_IDS || "")
        .split(",").map(x => x.trim())
        .includes(interaction.user.id);

      if (!order || order.status !== "В работе") {
        return interaction.editReply("Заказ не найден или не принят.");
      }

      if (order.assignedTo !== interaction.user.id && !isAdmin) {
        return interaction.editReply("Этот заказ назначен другому сотруднику.");
      }

      const source = client.guilds.cache.get(order.source);
      const target = client.guilds.cache.get(targetId);

      if (!source || !target) {
        return interaction.editReply(
          "Бот должен состоять в исходном и целевом серверах."
        );
      }

      const meSource = await source.members.fetchMe();
      const meTarget = await target.members.fetchMe();

      if (!meSource.permissions.has(PermissionFlagsBits.ManageChannels) ||
          !meSource.permissions.has(PermissionFlagsBits.ManageRoles) ||
          !meTarget.permissions.has(PermissionFlagsBits.ManageChannels) ||
          !meTarget.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return interaction.editReply(
          "Боту нужны права Manage Channels и Manage Roles на обоих серверах."
        );
      }

      const result = await cloneServer(source, target);

      order.status = "Копирование завершено";
      order.target = targetId;
      order.completedAt = new Date().toISOString();
      order.result = result;

      saveOrders(orders);

      return interaction.editReply(
        `**CAMARO STUDIO — результат #${id}**\n` +
        `Ролей создано: ${result.rolesCopied}\n` +
        `Каналов создано: ${result.channelsCopied}\n` +
        `Ошибок: ${result.errors.length}\n` +
        (result.errors.length
          ? "\n" + result.errors.slice(0, 8).join("\n")
          : "")
      );
    }
  } catch (error) {
    console.error(error);

    const message = "Ошибка операции. Проверьте доступы и настройки.";

    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(message).catch(() => {});
    } else {
      await interaction.reply({
        content: message,
        ephemeral: true
      }).catch(() => {});
    }
  }
});

client.login(process.env.BOT_TOKEN);
