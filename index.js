const { Client, GatewayIntentBits, Events } = require('discord.js');
const { Player, QueryType, QueueRepeatMode } = require('discord-player');

const TOKEN = process.env.DISCORD_TOKEN || process.env.TOKEN;
const PREFIX = process.env.PREFIX || '!';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const player = new Player(client);

// Menyimpan status mode 24/7 per server
const mode247 = new Set();

function queueOptions(guildId, channel) {
  const stay = mode247.has(guildId);
  return {
    metadata: { channel },
    volume: 70,
    selfDeaf: true,
    leaveOnEmpty: !stay,
    leaveOnEnd: !stay,
    leaveOnStop: !stay,
  };
}

function apply247(queue, stay) {
  queue.options.leaveOnEmpty = !stay;
  queue.options.leaveOnEnd = !stay;
  queue.options.leaveOnStop = !stay;
}

// Event player untuk notifikasi
player.on('trackStart', (queue, track) => {
  queue.metadata.channel
    .send(`🎶 Sedang diputar: **${track.title}** — *${track.author}*`)
    .catch(() => {});
});

player.on('error', (queue, error) => {
  console.error('[player error]', error);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  if (!message.content.startsWith(PREFIX)) return;

  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = (args.shift() || '').toLowerCase();
  const guildId = message.guild.id;
  const voiceChannel = message.member?.voice?.channel;
  const queue = player.getQueue(guildId);

  const checkVoice = () => {
    if (!voiceChannel) {
      message.reply('Masuk ke voice channel dulu ya!');
      return false;
    }
    if (queue && queue.connection && queue.connection.channel.id !== voiceChannel.id) {
      message.reply(`Bot sedang berada di channel lain. Pindah ke channel yang sama dulu!`);
      return false;
    }
    return true;
  };

  const checkPlaying = () => {
    if (!queue || !queue.playing) {
      message.reply('Tidak ada lagu yang sedang diputar.');
      return false;
    }
    return true;
  };

  try {
    switch (command) {
      case 'ping':
        return message.reply(`Pong! Latensi: ${client.ws.ping}ms`);

      case 'play':
      case 'p': {
        if (!checkVoice()) return;
        const query = args.join(' ');
        if (!query) return message.reply(`Contoh: \`${PREFIX}play judul lagu atau link Spotify/YouTube/Apple Music\``);

        await message.channel.sendTyping();

        let q = queue;
        if (!q) {
          q = player.createQueue(message.guild, queueOptions(guildId, message.channel));
        }

        try {
          if (!q.connection) await q.connect(voiceChannel);
        } catch {
          player.deleteQueue(guildId);
          return message.reply('❌ Gagal terhubung ke voice channel.');
        }

        const res = await player.search(query, {
          requestedBy: message.author,
          searchEngine: QueryType.AUTO,
        });

        if (!res || !res.tracks.length) {
          return message.reply('❌ Lagu atau link tidak ditemukan.');
        }

        if (res.playlist) {
          q.addTracks(res.tracks);
          message.reply(`✅ Berhasil memuat playlist: **${res.playlist.title}** (${res.tracks.length} lagu)`);
        } else {
          q.addTrack(res.tracks[0]);
          message.reply(`✅ Ditambahkan ke antrian: **${res.tracks[0].title}**`);
        }

        if (!q.playing) await q.play();
        break;
      }

      case 'skip':
      case 's':
        if (!checkVoice() || !checkPlaying()) return;
        queue.skip();
        return message.reply('⏭️ Lagu dilewati.');

      case 'pause':
        if (!checkVoice() || !checkPlaying()) return;
        queue.setPaused(true);
        return message.reply('⏸️ Musik dijeda.');

      case 'resume':
        if (!checkVoice() || !checkPlaying()) return;
        queue.setPaused(false);
        return message.reply('▶️ Musik dilanjutkan.');

      case 'stop':
        if (!checkVoice() || !queue) return;
        queue.destroy();
        return message.reply('⏹️ Musik dihentikan dan antrian dikosongkan.');

      case 'leave':
      case 'dc':
        if (!checkVoice() || !queue) return;
        mode247.delete(guildId);
        queue.destroy();
        return message.reply('👋 Bot keluar dari voice channel.');

      case 'volume':
      case 'vol': {
        if (!checkVoice() || !queue) return;
        const vol = parseInt(args[0], 10);
        if (Number.isNaN(vol) || vol < 1 || vol > 100) {
          return message.reply(`Contoh: \`${PREFIX}volume 50\` (rentang 1-100)`);
        }
        queue.setVolume(vol);
        return message.reply(`🔊 Volume diatur ke: ${vol}%`);
      }

      case 'loop': {
        if (!checkVoice() || !queue) return;
        const mode = (args[0] || '').toLowerCase();
        if (mode === 'off') {
          queue.setRepeatMode(QueueRepeatMode.OFF);
          return message.reply('🔁 Loop dimatikan.');
        } else if (mode === 'track') {
          queue.setRepeatMode(QueueRepeatMode.TRACK);
          return message.reply('🔁 Loop lagu aktif.');
        } else if (mode === 'queue') {
          queue.setRepeatMode(QueueRepeatMode.QUEUE);
          return message.reply('🔁 Loop antrian aktif.');
        } else {
          return message.reply(`Pilihan loop: \`${PREFIX}loop off | track | queue\``);
        }
      }

      case 'shuffle':
        if (!checkVoice() || !queue) return;
        queue.tracks.shuffle();
        return message.reply('🔀 Antrian lagu berhasil diacak.');

      case 'queue':
      case 'q': {
        if (!checkPlaying()) return;
        const tracks = queue.tracks;
        const list = tracks
          .slice(0, 10)
          .map((t, i) => `${i + 1}. **${t.title}** (${t.author})`)
          .join('\n') || '(Tidak ada antrian lain)';
        const more = tracks.length > 10 ? `\n...dan ${tracks.length - 10} lagu lainnya.` : '';
        return message.reply(`🎶 **Sedang Diputar:**\n- ${queue.current.title}\n\n📋 **Antrian:**\n${list}${more}`);
      }

      case 'nowplaying':
      case 'np':
        if (!checkPlaying()) return;
        return message.reply(`🎧 **${queue.current.title}** — *${queue.current.author}*\n${queue.createProgressBar()}`);

      case '247': {
        if (!voiceChannel) return message.reply('Masuk ke voice channel dulu ya.');
        if (mode247.has(guildId)) {
          mode247.delete(guildId);
          if (queue) apply247(queue, false);
          return message.reply('🛑 Mode 24/7 dimatikan.');
        }
        mode247.add(guildId);
        let q = queue;
        if (!q) {
          q = player.createQueue(message.guild, queueOptions(guildId, message.channel));
        } else {
          apply247(q, true);
        }
        if (!q.connection) await q.connect(voiceChannel);
        return message.reply('✅ Mode 24/7 diaktifkan!');
      }

      case 'help':
        return message.reply(
          [
            '🎵 **Daftar Perintah Bot Musik:**',
            `• \`${PREFIX}play <judul / link Spotify / Apple Music / YouTube>\``,
            `• \`${PREFIX}skip\` / \`${PREFIX}s\` - Lewati lagu`,
            `• \`${PREFIX}pause\` / \`${PREFIX}resume\` - Jeda/Lanjut`,
            `• \`${PREFIX}stop\` - Hentikan musik`,
            `• \`${PREFIX}queue\` / \`${PREFIX}q\` - Lihat antrian`,
            `• \`${PREFIX}nowplaying\` / \`${PREFIX}np\` - Lagu yang sedang diputar`,
            `• \`${PREFIX}volume <1-100>\` - Atur suara`,
            `• \`${PREFIX}loop <off|track|queue>\` - Mode ulang`,
            `• \`${PREFIX}shuffle\` - Acak lagu`,
            `• \`${PREFIX}247\` - Mode siaga 24 jam`,
            `• \`${PREFIX}leave\` - Keluarkan bot`,
          ].join('\n')
        );

      default:
        break;
    }
  } catch (err) {
    console.error(`[Command Error:${command}]`, err);
    message.reply('❌ Terjadi kesalahan saat memproses perintah.').catch(() => {});
  }
});

client.once(Events.ClientReady, (c) => {
  console.log(`Bot berhasil online sebagai ${c.user.tag}`);
});

client.login(TOKEN);
