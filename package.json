const { Client, GatewayIntentBits } = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  NoSubscriberBehavior,
  getVoiceConnection,
} = require('@discordjs/voice');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

// Ganti URL ini dengan URL stream audio/radio langsung (MP3/AAC/Icecast/Shoutcast)
const DEFAULT_RADIO_URL = 'https://stream.zeno.fm/0r0xa792kwzuv';

const player = createAudioPlayer({
  behaviors: {
    noSubscriber: NoSubscriberBehavior.Pause,
  },
});

player.on('error', (error) => {
  console.error('Audio player error:', error.message);
});

client.once('ready', () => {
  console.log(`Bot online sebagai ${client.user.tag}`);
});

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;

  if (message.content === '!ping') {
    return message.reply('Pong! Joji Radio aktif.');
  }

  // Format: !radio atau !radio <url_stream>
  if (message.content === '!radio' || message.content.startsWith('!radio ')) {
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) {
      return message.reply('Masuk ke **voice channel** dulu ya sebelum pakai `!radio`.');
    }

    const args = message.content.trim().split(/\s+/);
    const streamUrl = args[1] || DEFAULT_RADIO_URL;

    try {
      const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: message.guild.id,
        adapterCreator: message.guild.voiceAdapterCreator,
      });

      const resource = createAudioResource(streamUrl);
      player.play(resource);
      connection.subscribe(player);

      return message.reply(`Memutar radio di **${voiceChannel.name}**...`);
    } catch (err) {
      console.error(err);
      return message.reply('Gagal memutar radio. Cek izin **Connect & Speak** atau URL stream-nya.');
    }
  }

  if (message.content === '!leave') {
    const connection = getVoiceConnection(message.guild.id);
    if (!connection) {
      return message.reply('Joji Radio sedang tidak berada di voice channel.');
    }
    player.stop();
    connection.destroy();
    return message.reply('Keluar dari voice channel.');
  }
});

client.login(process.env.DISCORD_TOKEN);
