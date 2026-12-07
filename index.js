// Bot musik Discord (prefix command) - discord.js v14 + discord-player v7
const { execFile } = require('node:child_process');
const { Client, GatewayIntentBits, Events } = require('discord.js');
const { Player, QueueRepeatMode, QueryType, useQueue } = require('discord-player');
const { DefaultExtractors } = require('@discord-player/extractor');
const { YoutubeiExtractor } = require('discord-player-youtubei');

// Pakai nama variabel token yang sama dengan bot kamu di Railway
const TOKEN = process.env.DISCORD_TOKEN || process.env.TOKEN;
const PREFIX = process.env.PREFIX || '!';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // aktifkan juga di Developer Portal
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const player = new Player(client);

// Server yang mode 24/7-nya aktif (reset kalau bot restart)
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
    leaveOnEmptyCooldown: 60_000,
    leaveOnEndCooldown: 60_000,
  };
}

function apply247(queue, stay) {
  queue.options.leaveOnEmpty = !stay;
  queue.options.leaveOnEnd = !stay;
  queue.options.leaveOnStop = !stay;
}

// ---------- Event player ----------
player.events.on('playerStart', (queue, track) => {
  queue.metadata.channel
    .send(`🎶 Sedang diputar: **${track.title}** — ${track.author} (${track.duration})`)
    .catch(() => {});
});

player.events.on('playerError', (queue, error, track) => {
  console.error('[playerError]', error);
  queue.metadata.channel
    .send(`⚠️ Gagal memutar **${track?.title ?? 'lagu ini'}**.`)
    .catch(() => {});
});

player.events.on('error', (queue, error) => {
  console.error('[queueError]', error);
});

// ---------- Log diagnosa suara (bisa dihapus kalau sudah beres) ----------
player.events.on('connection', (queue) => {
  console.log('[voice] terhubung ke', queue.channel?.name);
});
player.events.on('disconnect', (queue) => {
  console.log('[voice] terputus dari', queue.channel?.name);
});
player.events.on('emptyChannel', (queue) => {
  console.log('[voice] channel kosong:', queue.channel?.name);
});
player.events.on('emptyQueue', () => {
  console.log('[player] antrian habis');
});
player.events.on('playerFinish', (queue, track) => {
  console.log('[player] selesai:', track.title);
});
player.events.on('playerStart', (queue) => {
  const status = queue.dispatcher?.voiceConnection?.state?.status;
  console.log('[voice] status koneksi saat lagu mulai:', status);
});

// ---------- Command ----------
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  if (!message.content.startsWith(PREFIX)) return;

  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = (args.shift() || '').toLowerCase();
  const guildId = message.guild.id;
  const voiceChannel = message.member?.voice?.channel;
  const queue = useQueue(guildId);

  // Pastikan user ada di voice channel (dan sama dengan bot, jika bot sedang aktif)
  const checkVoice = () => {
    if (!voiceChannel) {
      message.reply('Masuk ke voice channel dulu ya.');
      return false;
    }
    if (queue?.channel && queue.channel.id !== voiceChannel.id) {
      message.reply(
        `Bot sedang di **${queue.channel.name}**, sedangkan kamu di **${voiceChannel.name}**. Pindah ke channel yang sama, atau ketik \`${PREFIX}leave\` dulu.`
      );
      return false;
    }
    return true;
  };

  // Pastikan ada lagu yang sedang diputar
  const checkPlaying = () => {
    if (!queue || !queue.currentTrack) {
      message.reply('Tidak ada lagu yang sedang diputar.');
      return false;
    }
    return true;
  };

  try {
    switch (command) {
      case 'ping':
        return message.reply(`Pong! ${client.ws.ping}ms`);

      case 'play':
      case 'p': {
        if (!checkVoice()) return;
        const query = args.join(' ');
        if (!query) {
          return message.reply(`Contoh: \`${PREFIX}play judul lagu atau link\``);
        }
        const opts = {
          requestedBy: message.author,
          nodeOptions: queueOptions(guildId, message.channel),
        };
        let result;
        try {
          result = await player.play(voiceChannel, query, opts);
        } catch (e) {
          console.error('[play] Pencarian utama gagal, coba SoundCloud:', e.message);
          result = await player.play(voiceChannel, query, {
            ...opts,
            searchEngine: QueryType.SOUNDCLOUD_SEARCH,
          });
        }
        return message.reply(`✅ Ditambahkan: **${result.track.title}**`);
      }

      case 'skip':
      case 's':
        if (!checkVoice() || !checkPlaying()) return;
        queue.node.skip();
        return message.reply('⏭️ Dilewati.');

      case 'pause':
        if (!checkVoice() || !checkPlaying()) return;
        queue.node.pause();
        return message.reply('⏸️ Dijeda.');

      case 'resume':
        if (!checkVoice() || !checkPlaying()) return;
        queue.node.resume();
        return message.reply('▶️ Dilanjutkan.');

      case 'stop':
        if (!checkVoice() || !queue) return;
        queue.tracks.clear();
        queue.node.stop();
        return message.reply('⏹️ Dihentikan dan antrian dikosongkan.');

      case 'leave':
      case 'dc':
        if (!checkVoice() || !queue) return;
        mode247.delete(guildId);
        queue.delete();
        return message.reply('👋 Keluar dari voice channel.');

      case 'volume':
      case 'vol': {
        if (!checkVoice() || !queue) return;
        const vol = parseInt(args[0], 10);
        if (Number.isNaN(vol) || vol < 1 || vol > 100) {
          return message.reply(`Contoh: \`${PREFIX}volume 50\` (1-100)`);
        }
        queue.node.setVolume(vol);
        return message.reply(`🔊 Volume: ${vol}%`);
      }

      case 'loop': {
        if (!checkVoice() || !queue) return;
        const modes = {
          off: QueueRepeatMode.OFF,
          track: QueueRepeatMode.TRACK,
          queue: QueueRepeatMode.QUEUE,
          autoplay: QueueRepeatMode.AUTOPLAY,
        };
        const mode = (args[0] || '').toLowerCase();
        if (!(mode in modes)) {
          return message.reply(`Pilihan: \`${PREFIX}loop off | track | queue | autoplay\``);
        }
        queue.setRepeatMode(modes[mode]);
        return message.reply(`🔁 Loop: ${mode}`);
      }

      case 'shuffle':
        if (!checkVoice() || !queue) return;
        queue.tracks.shuffle();
        return message.reply('🔀 Antrian diacak.');

      case 'queue':
      case 'q': {
        if (!checkPlaying()) return;
        const tracks = queue.tracks.toArray();
        const list =
          tracks
            .slice(0, 10)
            .map((t, i) => `${i + 1}. ${t.title}`)
            .join('\n') || '(kosong)';
        const more = tracks.length > 10 ? `\n...dan ${tracks.length - 10} lagu lagi` : '';
        return message.reply(
          `**Sekarang:** ${queue.currentTrack.title}\n**Antrian:**\n${list}${more}`
        );
      }

      case 'nowplaying':
      case 'np':
        if (!checkPlaying()) return;
        return message.reply(
          `🎧 **${queue.currentTrack.title}** — ${queue.currentTrack.author}\n${queue.node.createProgressBar()}`
        );

      case '247': {
        if (!voiceChannel) return message.reply('Masuk ke voice channel dulu ya.');
        if (mode247.has(guildId)) {
          mode247.delete(guildId);
          if (queue) apply247(queue, false);
          return message.reply('Mode 24/7 dimatikan. Bot akan keluar kalau sudah sepi.');
        }
        mode247.add(guildId);
        let q = queue;
        if (!q) {
          q = player.nodes.create(message.guild, queueOptions(guildId, message.channel));
        } else {
          apply247(q, true);
        }
        if (!q.connection) await q.connect(voiceChannel);
        return message.reply('✅ Mode 24/7 aktif. Bot akan tetap berada di voice channel.');
      }

      case 'diag': {
        const q = args.join(' ') || 'joji glimpse of us';
        const lines = [`**Diagnosa untuk:** ${q}`];
        lines.push(`Extractor terdaftar: ${[...player.extractors.store.keys()].join(', ') || '(kosong)'}`);

        try {
          const r = await player.search(q, {
            requestedBy: message.author,
            searchEngine: QueryType.YOUTUBE_SEARCH,
          });
          lines.push(
            `YouTube: ${r.tracks.length} hasil (extractor: ${r.extractor?.identifier ?? 'N/A'})`
          );
        } catch (e) {
          lines.push(`YouTube: ERROR - ${String(e.message).slice(0, 200)}`);
        }

        try {
          const r = await player.search(q, {
            requestedBy: message.author,
            searchEngine: QueryType.SOUNDCLOUD_SEARCH,
          });
          const t = r.tracks[0];
          if (!t) {
            lines.push('SoundCloud: 0 hasil');
          } else {
            lines.push(`SoundCloud: ${r.tracks.length} hasil, pertama: ${t.title}`);
            const s = await t.extractor.stream(t);
            if (typeof s === 'string') {
              let staticBin = null;
              try {
                staticBin = require('ffmpeg-static');
              } catch {}
              lines.push(`Tes audio 5 detik, ffmpeg sistem: ${await ffmpegProbe('ffmpeg', s)}`);
              if (staticBin) {
                lines.push(`Tes audio 5 detik, ffmpeg-static: ${await ffmpegProbe(staticBin, s)}`);
              }
            } else {
              lines.push('SoundCloud audio: bukan berupa link (stream langsung)');
            }
          }
        } catch (e) {
          lines.push(`SoundCloud: ERROR - ${String(e.message).slice(0, 200)}`);
        }

        return message.reply(lines.join('\n').slice(0, 1900));
      }

      case 'help':
        return message.reply(
          [
            '**Perintah musik:**',
            `\`${PREFIX}play <judul/link>\` · \`${PREFIX}skip\` · \`${PREFIX}pause\` · \`${PREFIX}resume\``,
            `\`${PREFIX}stop\` · \`${PREFIX}leave\` · \`${PREFIX}volume <1-100>\` · \`${PREFIX}loop <off|track|queue|autoplay>\``,
            `\`${PREFIX}shuffle\` · \`${PREFIX}queue\` · \`${PREFIX}nowplaying\` · \`${PREFIX}247\``,
          ].join('\n')
        );

      // TODO: tempel perintah lama botmu di sini (sebelum "default")

      default:
        return;
    }
  } catch (err) {
    console.error(`[command:${command}]`, err);
    message.reply(`❌ ${String(err.message).slice(0, 300)}`).catch(() => {});
  }
});

client.once(Events.ClientReady, (c) => {
  console.log(`Bot aktif sebagai ${c.user.tag}`);
});

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

// Cek apakah ffmpeg bisa dijalankan dan mendukung https (dipakai untuk membuka link lagu)
function testFfmpeg(label, bin) {
  execFile(bin, ['-hide_banner', '-protocols'], (err, stdout) => {
    if (err) {
      console.log(`[ffmpeg] ${label}: TIDAK BISA DIJALANKAN (${err.code || err.message})`);
      return;
    }
    const out = String(stdout);
    console.log(
      `[ffmpeg] ${label}: OK | https=${/\bhttps\b/.test(out)} | tls=${/\btls\b/.test(out)}`
    );
  });
}

// Coba buka link audio selama 5 detik lewat ffmpeg, kembalikan hasilnya sebagai teks
function ffmpegProbe(bin, url) {
  return new Promise((resolve) => {
    execFile(
      bin,
      ['-hide_banner', '-loglevel', 'error', '-t', '5', '-i', url, '-f', 'null', '-'],
      { timeout: 25_000 },
      (err, stdout, stderr) => {
        const text = String(stderr || '').replace(/https?:\/\/\S+/g, '<url>').trim();
        if (!err) return resolve(text ? `OK (catatan: ${text.slice(-120)})` : 'OK');
        const detail = [
          err.code != null ? `code=${err.code}` : null,
          err.signal ? `signal=${err.signal}` : null,
          err.killed ? 'timeout' : null,
        ]
          .filter(Boolean)
          .join(' ');
        resolve(`GAGAL ${detail} ${text.slice(-200)}`.trim());
      }
    );
  });
}

(async () => {
  testFfmpeg('sistem (apt)', 'ffmpeg');
  try {
    testFfmpeg('ffmpeg-static', require('ffmpeg-static'));
  } catch (e) {
    console.log('[ffmpeg] ffmpeg-static tidak tersedia:', e.message);
  }

  // Urutan penting: YouTube extractor dulu, lalu extractor bawaan (SoundCloud, Spotify, dll.)
  await player.extractors.register(YoutubeiExtractor, {});
  await player.extractors.loadMulti(DefaultExtractors);
  console.log('Extractor aktif:', [...player.extractors.store.keys()]);
  try {
    console.log(player.scanDeps());
  } catch (e) {
    console.log('scanDeps tidak tersedia:', e.message);
  }
  await client.login(TOKEN);
})();
