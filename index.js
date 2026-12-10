// =====================================================================
//  Bot musik Discord ala Jockie Music
//  discord.js v14 + discord-player v7
// =====================================================================
const { execFile } = require('node:child_process');
const {
  Client,
  GatewayIntentBits,
  Events,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ActivityType,
} = require('discord.js');
const { Player, QueueRepeatMode, QueryType, useQueue } = require('discord-player');
const { DefaultExtractors } = require('@discord-player/extractor');
const youtubeModule = require('discord-player-youtubei');
// Nama class berbeda antar versi paket, jadi dua-duanya dicoba
const YoutubeExtractorClass = youtubeModule.YoutubeExtractor || youtubeModule.YoutubeiExtractor;

// Pakai nama variabel token yang sama dengan bot kamu di Railway
const TOKEN = process.env.DISCORD_TOKEN || process.env.TOKEN;
const PREFIX = process.env.PREFIX || '!';
const COLOR = 0x2b2d31;
const NO_PING = { repliedUser: false };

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

// ---------------------------------------------------------------------
//  Helper tampilan
// ---------------------------------------------------------------------
const clean = (text, max = 90) => String(text ?? '').replace(/[\[\]]/g, '').slice(0, max);
const isUrl = (s) => typeof s === 'string' && /^https?:\/\//i.test(s);
const trackLink = (t) => (isUrl(t.url) ? `[${clean(t.title)}](${t.url})` : `**${clean(t.title)}**`);
const baseEmbed = () => new EmbedBuilder().setColor(COLOR);

function formatMs(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function parseTime(text) {
  if (!text) return null;
  const parts = text.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0) * 1000;
}

function say(message, text) {
  return message.reply({ embeds: [baseEmbed().setDescription(text)], allowedMentions: NO_PING });
}

function setRequester(embed, user) {
  if (user) {
    embed.setFooter({
      text: `Requested by ${user.username}`,
      iconURL: user.displayAvatarURL(),
    });
  }
  return embed;
}

function nowPlayingEmbed(track) {
  const e = baseEmbed().setDescription(
    `Started playing ${trackLink(track)} by **${clean(track.author)}**`
  );
  if (isUrl(track.thumbnail)) e.setThumbnail(track.thumbnail);
  return setRequester(e, track.requestedBy);
}

function addedEmbed(queue, track, user) {
  const upcoming = queue.tracks.toArray();
  let index = upcoming.findIndex((t) => t.id === track.id);
  if (index === -1) index = upcoming.length;

  let wait = 0;
  if (queue.currentTrack) {
    const played = Number(queue.node.streamTime) || 0;
    wait += Math.max(0, (queue.currentTrack.durationMS || 0) - played);
  }
  for (let i = 0; i < index; i++) wait += upcoming[i].durationMS || 0;

  const e = baseEmbed()
    .setAuthor({ name: 'Added Track' })
    .addFields(
      { name: 'Track', value: trackLink(track) },
      { name: 'Estimated time until played', value: formatMs(wait), inline: true },
      { name: 'Track Length', value: String(track.duration || formatMs(track.durationMS)), inline: true },
      { name: 'Position in upcoming', value: index === 0 ? 'Next' : String(index + 1), inline: true },
      { name: 'Position in queue', value: String(index + 2), inline: true }
    );
  if (isUrl(track.thumbnail)) e.setThumbnail(track.thumbnail);
  return setRequester(e, user);
}

function controls(queue) {
  const paused = queue.node.isPaused();
  const looping = queue.repeatMode !== QueueRepeatMode.OFF;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('mp:prev').setEmoji('⏮️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('mp:toggle')
      .setEmoji(paused ? '▶️' : '⏸️')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('mp:skip').setEmoji('⏭️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('mp:loop')
      .setEmoji('🔁')
      .setStyle(looping ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('mp:stop').setEmoji('⏹️').setStyle(ButtonStyle.Danger)
  );
}

// ---------------------------------------------------------------------
//  Pengaturan antrian (termasuk mode 24/7)
// ---------------------------------------------------------------------
function queueOptions(guildId, channel) {
  const stay = mode247.has(guildId);
  return {
    metadata: { channel, nowPlaying: null },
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

// ---------------------------------------------------------------------
//  Pencarian & pemutaran
// ---------------------------------------------------------------------
const STREAMING_LINK = /^https?:\/\/(open\.spotify\.com|spotify\.link|music\.apple\.com)\//i;

// Cari lagu: YouTube dulu, kalau kosong/gagal pakai SoundCloud
async function searchTracks(query, user) {
  for (const engine of [QueryType.YOUTUBE_SEARCH, QueryType.SOUNDCLOUD_SEARCH]) {
    try {
      const res = await player.search(query, { requestedBy: user, searchEngine: engine });
      if (res.tracks.length) return res.tracks;
    } catch (e) {
      console.error(`[search:${engine}]`, e.message);
    }
  }
  return [];
}

// Cari audio untuk lagu dari link Spotify/Apple Music (berdasarkan judul + artis)
async function findAudioFor(item, user) {
  const tracks = await searchTracks(`${item.author || ''} ${item.title}`.trim(), user);
  const artist = String(item.author || '').toLowerCase();
  return (artist && tracks.find((t) => t.author.toLowerCase().includes(artist))) || tracks[0] || null;
}

// Baca judul/artis dari link Spotify/Apple Music, lalu putar audionya dari YouTube/SoundCloud
async function playStreamingLink(message, voiceChannel, url, guildId) {
  const meta = await player.search(url, { requestedBy: message.author });
  const items = meta.tracks.slice(0, 20);
  if (!items.length) throw new Error('Link tidak bisa dibaca. Pastikan link lagu/playlist-nya publik.');

  let added = 0;
  for (const item of items) {
    const found = await findAudioFor(item, message.author);
    if (!found) continue;
    if (added === 0) {
      await player.play(voiceChannel, found, {
        requestedBy: message.author,
        nodeOptions: queueOptions(guildId, message.channel),
      });
    } else {
      const q = useQueue(guildId);
      if (!q) break;
      q.addTrack(found);
    }
    added++;
  }
  if (!added) throw new Error('Audio untuk lagu itu tidak ditemukan.');
  return added;
}

async function playQuery(message, voiceChannel, query) {
  const opts = {
    requestedBy: message.author,
    nodeOptions: queueOptions(message.guild.id, message.channel),
  };
  try {
    return await player.play(voiceChannel, query, opts);
  } catch (e) {
    console.error('[play] Pencarian utama gagal, coba SoundCloud:', e.message);
    return await player.play(voiceChannel, query, {
      ...opts,
      searchEngine: QueryType.SOUNDCLOUD_SEARCH,
    });
  }
}

async function announceAdded(message, result) {
  const { track, queue, searchResult } = result;
  if (searchResult?.playlist) {
    const e = baseEmbed()
      .setAuthor({ name: 'Added Playlist' })
      .setDescription(`**${clean(searchResult.playlist.title)}** — ${searchResult.tracks.length} tracks`);
    return message.reply({ embeds: [setRequester(e, message.author)], allowedMentions: NO_PING });
  }
  // Kalau lagu langsung diputar, embed "Started playing" dikirim oleh event playerStart
  if (queue.currentTrack && queue.currentTrack.id === track.id) return;
  return message.reply({
    embeds: [addedEmbed(queue, track, message.author)],
    allowedMentions: NO_PING,
  });
}

// ---------------------------------------------------------------------
//  Event player
// ---------------------------------------------------------------------
player.events.on('playerStart', async (queue, track) => {
  const meta = queue.metadata || {};
  try {
    if (meta.nowPlaying) meta.nowPlaying.delete().catch(() => {});
    meta.nowPlaying = await meta.channel.send({
      embeds: [nowPlayingEmbed(track)],
      components: [controls(queue)],
    });
  } catch (e) {
    console.error('[playerStart]', e.message);
  }
});

function removeButtons(queue) {
  queue.metadata?.nowPlaying?.edit({ components: [] }).catch(() => {});
}
player.events.on('emptyQueue', removeButtons);
player.events.on('disconnect', removeButtons);

player.events.on('playerError', (queue, error, track) => {
  console.error('[playerError]', error);
  queue.metadata?.channel
    ?.send({
      embeds: [baseEmbed().setDescription(`⚠️ Gagal memutar **${clean(track?.title ?? 'lagu ini')}**.`)],
    })
    .catch(() => {});
});

player.events.on('error', (queue, error) => {
  console.error('[queueError]', error);
});

// ---------------------------------------------------------------------
//  Tombol di bawah "Started playing"
// ---------------------------------------------------------------------
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton() || !interaction.customId.startsWith('mp:')) return;

  const queue = useQueue(interaction.guildId);
  const voice = interaction.member?.voice?.channel;
  if (!queue || !queue.currentTrack) {
    return interaction.reply({ content: 'Tidak ada lagu yang sedang diputar.', flags: 64 });
  }
  if (!voice || voice.id !== queue.channel?.id) {
    return interaction.reply({
      content: 'Kamu harus berada di voice channel yang sama dengan bot.',
      flags: 64,
    });
  }

  try {
    await interaction.deferUpdate();
    switch (interaction.customId.slice(3)) {
      case 'toggle':
        if (queue.node.isPaused()) queue.node.resume();
        else queue.node.pause();
        await interaction.message.edit({ components: [controls(queue)] });
        break;
      case 'skip':
        queue.node.skip();
        break;
      case 'prev':
        if (queue.history.isEmpty()) {
          await interaction.followUp({ content: 'Tidak ada lagu sebelumnya.', flags: 64 });
        } else {
          await queue.history.previous();
        }
        break;
      case 'loop':
        queue.setRepeatMode(
          queue.repeatMode === QueueRepeatMode.OFF ? QueueRepeatMode.TRACK : QueueRepeatMode.OFF
        );
        await interaction.message.edit({ components: [controls(queue)] });
        break;
      case 'stop':
        queue.tracks.clear();
        queue.node.stop();
        await interaction.message.edit({ components: [] });
        break;
    }
  } catch (e) {
    console.error('[button]', e);
  }
});

// ---------------------------------------------------------------------
//  Perintah (prefix)
// ---------------------------------------------------------------------
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  if (!message.content.startsWith(PREFIX)) return;

  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = (args.shift() || '').toLowerCase();
  if (!command) return;

  const guildId = message.guild.id;
  const voiceChannel = message.member?.voice?.channel;
  const queue = useQueue(guildId);

  // Pastikan user ada di voice channel (dan sama dengan bot, jika bot sedang aktif)
  const checkVoice = () => {
    if (!voiceChannel) {
      say(message, 'Masuk ke voice channel dulu ya.');
      return false;
    }
    if (queue?.channel && queue.channel.id !== voiceChannel.id) {
      say(
        message,
        `Bot sedang di **${queue.channel.name}**, sedangkan kamu di **${voiceChannel.name}**. Pindah ke channel yang sama, atau ketik \`${PREFIX}leave\` dulu.`
      );
      return false;
    }
    return true;
  };

  // Pastikan ada lagu yang sedang diputar
  const checkPlaying = () => {
    if (!queue || !queue.currentTrack) {
      say(message, 'Tidak ada lagu yang sedang diputar.');
      return false;
    }
    return true;
  };

  try {
    switch (command) {
      // ----- Dasar -----
      case 'ping': {
        const sent = Date.now() - message.createdTimestamp;
        return say(message, `🏓 Pong! Latency: **${sent}ms** · API: **${Math.max(0, client.ws.ping)}ms**`);
      }

      case 'play':
      case 'p': {
        if (!checkVoice()) return;
        const query = args.join(' ');
        if (!query) return say(message, `Contoh: \`${PREFIX}play judul lagu atau link\``);
        if (STREAMING_LINK.test(query)) {
          const n = await playStreamingLink(message, voiceChannel, query, guildId);
          return say(message, `✅ ${n} lagu ditambahkan dari link itu (audionya dicari di YouTube/SoundCloud).`);
        }
        const result = await playQuery(message, voiceChannel, query);
        return announceAdded(message, result);
      }

      case 'search':
      case 'find': {
        if (!checkVoice()) return;
        const query = args.join(' ');
        if (!query) return say(message, `Contoh: \`${PREFIX}search joji glimpse of us\``);
        const tracks = (await searchTracks(query, message.author)).slice(0, 5);
        if (!tracks.length) return say(message, 'Tidak ada hasil.');
        const list = tracks
          .map((t, i) => `**${i + 1}.** ${trackLink(t)} — ${clean(t.author, 40)} (${t.duration})`)
          .join('\n');
        await message.reply({
          embeds: [
            baseEmbed()
              .setAuthor({ name: 'Search Results' })
              .setDescription(list)
              .setFooter({ text: `Balas dengan angka 1-${tracks.length} dalam 30 detik, atau ketik "batal"` }),
          ],
          allowedMentions: NO_PING,
        });
        const collected = await message.channel.awaitMessages({
          filter: (m) =>
            m.author.id === message.author.id && /^([1-5]|batal)$/i.test(m.content.trim()),
          max: 1,
          time: 30_000,
        });
        const answer = collected.first();
        if (!answer) return say(message, 'Waktu habis, pencarian dibatalkan.');
        const text = answer.content.trim().toLowerCase();
        if (text === 'batal') return say(message, 'Dibatalkan.');
        const chosen = tracks[parseInt(text, 10) - 1];
        if (!chosen) return say(message, 'Nomor tidak valid.');
        const result = await player.play(voiceChannel, chosen, {
          requestedBy: message.author,
          nodeOptions: queueOptions(guildId, message.channel),
        });
        return announceAdded(message, result);
      }

      case 'join':
      case 'j': {
        if (!checkVoice()) return;
        let q = queue;
        if (!q) q = player.nodes.create(message.guild, queueOptions(guildId, message.channel));
        if (!q.dispatcher) await q.connect(voiceChannel);
        return say(message, `✅ Bergabung ke **${voiceChannel.name}**.`);
      }

      case 'leave':
      case 'dc':
      case 'disconnect':
        if (!checkVoice() || !queue) return;
        mode247.delete(guildId);
        queue.delete();
        return say(message, '👋 Keluar dari voice channel.');

      // ----- Kontrol pemutaran -----
      case 'skip':
      case 's':
      case 'next': {
        if (!checkVoice() || !checkPlaying()) return;
        const skipped = queue.currentTrack;
        queue.node.skip();
        return say(message, `⏭️ Skipped **${clean(skipped.title)}**`);
      }

      case 'previous':
      case 'back':
      case 'prev':
        if (!checkVoice() || !queue) return;
        if (queue.history.isEmpty()) return say(message, 'Tidak ada lagu sebelumnya.');
        await queue.history.previous();
        return say(message, '⏮️ Memutar lagu sebelumnya.');

      case 'pause':
        if (!checkVoice() || !checkPlaying()) return;
        queue.node.pause();
        return say(message, '⏸️ Dijeda.');

      case 'resume':
        if (!checkVoice() || !checkPlaying()) return;
        queue.node.resume();
        return say(message, '▶️ Dilanjutkan.');

      case 'stop':
        if (!checkVoice() || !queue) return;
        queue.tracks.clear();
        queue.node.stop();
        return say(message, '⏹️ Dihentikan dan antrian dikosongkan.');

      case 'seek': {
        if (!checkVoice() || !checkPlaying()) return;
        const ms = parseTime(args[0]);
        if (ms === null) return say(message, `Contoh: \`${PREFIX}seek 1:30\` atau \`${PREFIX}seek 90\``);
        await queue.node.seek(ms);
        return say(message, `⏩ Loncat ke **${formatMs(ms)}**.`);
      }

      case 'forward':
      case 'ff':
      case 'rewind':
      case 'rw': {
        if (!checkVoice() || !checkPlaying()) return;
        const step = (parseInt(args[0], 10) || 10) * 1000;
        const sign = command === 'forward' || command === 'ff' ? 1 : -1;
        const target = Math.max(0, (Number(queue.node.streamTime) || 0) + sign * step);
        await queue.node.seek(target);
        return say(message, `${sign > 0 ? '⏩' : '⏪'} Sekarang di **${formatMs(target)}**.`);
      }

      case 'volume':
      case 'vol': {
        if (!checkVoice() || !queue) return;
        if (!args[0]) return say(message, `🔊 Volume sekarang: **${queue.node.volume}%**`);
        const vol = parseInt(args[0], 10);
        if (Number.isNaN(vol) || vol < 1 || vol > 100) {
          return say(message, `Contoh: \`${PREFIX}volume 50\` (1-100)`);
        }
        queue.node.setVolume(vol);
        return say(message, `🔊 Volume: **${vol}%**`);
      }

      case 'loop':
      case 'repeat': {
        if (!checkVoice() || !queue) return;
        const modes = {
          off: QueueRepeatMode.OFF,
          track: QueueRepeatMode.TRACK,
          song: QueueRepeatMode.TRACK,
          queue: QueueRepeatMode.QUEUE,
          all: QueueRepeatMode.QUEUE,
          autoplay: QueueRepeatMode.AUTOPLAY,
        };
        const mode = (args[0] || '').toLowerCase();
        if (!args[0]) {
          const next = queue.repeatMode === QueueRepeatMode.OFF ? QueueRepeatMode.TRACK : QueueRepeatMode.OFF;
          queue.setRepeatMode(next);
          return say(message, next === QueueRepeatMode.OFF ? '🔁 Loop dimatikan.' : '🔂 Mengulang lagu ini.');
        }
        if (!(mode in modes)) {
          return say(message, `Pilihan: \`${PREFIX}loop off | track | queue | autoplay\``);
        }
        queue.setRepeatMode(modes[mode]);
        return say(message, `🔁 Loop: **${mode}**`);
      }

      case 'autoplay':
        if (!checkVoice() || !queue) return;
        if (queue.repeatMode === QueueRepeatMode.AUTOPLAY) {
          queue.setRepeatMode(QueueRepeatMode.OFF);
          return say(message, 'Autoplay dimatikan.');
        }
        queue.setRepeatMode(QueueRepeatMode.AUTOPLAY);
        return say(message, 'Autoplay aktif. Bot akan memutar lagu serupa setelah antrian habis.');

      // ----- Antrian -----
      case 'queue':
      case 'q': {
        if (!checkPlaying()) return;
        const tracks = queue.tracks.toArray();
        const perPage = 10;
        const pages = Math.max(1, Math.ceil(tracks.length / perPage));
        const page = Math.min(Math.max(parseInt(args[0], 10) || 1, 1), pages);
        const start = (page - 1) * perPage;
        const list =
          tracks
            .slice(start, start + perPage)
            .map((t, i) => `**${start + i + 1}.** ${trackLink(t)} — ${t.duration}`)
            .join('\n') || 'Tidak ada lagu berikutnya.';
        const total = formatMs(tracks.reduce((sum, t) => sum + (t.durationMS || 0), 0));
        const e = baseEmbed()
          .setAuthor({ name: 'Queue' })
          .setDescription(`**Now playing**\n${trackLink(queue.currentTrack)}\n\n**Up next**\n${list}`)
          .setFooter({ text: `Page ${page}/${pages} · ${tracks.length} tracks · ${total}` });
        return message.reply({ embeds: [e], allowedMentions: NO_PING });
      }

      case 'nowplaying':
      case 'np': {
        if (!checkPlaying()) return;
        const t = queue.currentTrack;
        const bar = queue.node.createProgressBar() || '';
        const e = baseEmbed()
          .setAuthor({ name: 'Now Playing' })
          .setDescription(`${trackLink(t)} by **${clean(t.author)}**\n\n${bar}`);
        if (isUrl(t.thumbnail)) e.setThumbnail(t.thumbnail);
        return message.reply({ embeds: [setRequester(e, t.requestedBy)], allowedMentions: NO_PING });
      }

      case 'shuffle':
        if (!checkVoice() || !queue) return;
        queue.tracks.shuffle();
        return say(message, '🔀 Antrian diacak.');

      case 'clear':
        if (!checkVoice() || !queue) return;
        queue.tracks.clear();
        return say(message, '🧹 Antrian dikosongkan (lagu yang sedang diputar tetap jalan).');

      case 'remove': {
        if (!checkVoice() || !queue) return;
        const n = parseInt(args[0], 10);
        const target = queue.tracks.toArray()[n - 1];
        if (!target) return say(message, `Contoh: \`${PREFIX}remove 3\` (nomor sesuai \`${PREFIX}queue\`)`);
        queue.removeTrack(target);
        return say(message, `🗑️ Dihapus: **${clean(target.title)}**`);
      }

      case 'move': {
        if (!checkVoice() || !queue) return;
        const from = parseInt(args[0], 10);
        const to = parseInt(args[1], 10);
        const target = queue.tracks.toArray()[from - 1];
        if (!target || !to || to < 1) {
          return say(message, `Contoh: \`${PREFIX}move 5 1\` (pindahkan lagu nomor 5 ke urutan 1)`);
        }
        queue.moveTrack(target, to - 1);
        return say(message, `↕️ **${clean(target.title)}** dipindah ke urutan ${to}.`);
      }

      case 'skipto':
      case 'jump': {
        if (!checkVoice() || !queue) return;
        const n = parseInt(args[0], 10);
        const target = queue.tracks.toArray()[n - 1];
        if (!target) return say(message, `Contoh: \`${PREFIX}skipto 3\` (nomor sesuai \`${PREFIX}queue\`)`);
        const jump = queue.node.jump || queue.node.skipTo;
        jump.call(queue.node, target);
        return say(message, `⏭️ Loncat ke **${clean(target.title)}**.`);
      }

      // ----- 24/7 -----
      case '247': {
        if (!voiceChannel) return say(message, 'Masuk ke voice channel dulu ya.');
        if (mode247.has(guildId)) {
          mode247.delete(guildId);
          if (queue) apply247(queue, false);
          return say(message, 'Mode 24/7 **dimatikan**. Bot akan keluar kalau sudah sepi.');
        }
        mode247.add(guildId);
        let q = queue;
        if (!q) q = player.nodes.create(message.guild, queueOptions(guildId, message.channel));
        else apply247(q, true);
        if (!q.dispatcher) await q.connect(voiceChannel);
        return say(message, '✅ Mode 24/7 **aktif**. Bot akan tetap berada di voice channel.');
      }

      // ----- Bantuan -----
      case 'help':
      case 'h': {
        const c = (names) => names.map((n) => `\`${PREFIX}${n}\``).join(' · ');
        const e = baseEmbed()
          .setAuthor({ name: 'Daftar Perintah' })
          .addFields(
            { name: 'Musik', value: c(['play', 'search', 'join', 'leave']) },
            { name: 'Kontrol', value: c(['skip', 'previous', 'pause', 'resume', 'stop', 'seek', 'forward', 'rewind', 'volume', 'loop', 'autoplay']) },
            { name: 'Antrian', value: c(['queue', 'nowplaying', 'shuffle', 'clear', 'remove', 'move', 'skipto']) },
            { name: 'Lainnya', value: c(['247', 'ping']) },
            { name: 'Link', value: 'Bisa memutar link Spotify, Apple Music, SoundCloud, dan link audio langsung.' }
          );
        return message.reply({ embeds: [e], allowedMentions: NO_PING });
      }

      // ----- Diagnosa (tidak ditampilkan di help) -----
      case 'diag': {
        const q = args.join(' ') || 'joji glimpse of us';
        const lines = [`**Diagnosa untuk:** ${q}`];
        lines.push(`Extractor terdaftar: ${[...player.extractors.store.keys()].join(', ') || '(kosong)'}`);

        try {
          const r = await player.search(q, {
            requestedBy: message.author,
            searchEngine: QueryType.YOUTUBE_SEARCH,
          });
          lines.push(`YouTube: ${r.tracks.length} hasil (extractor: ${r.extractor?.identifier ?? 'N/A'})`);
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
              lines.push(`Tes audio 5 detik, ffmpeg sistem: ${await ffmpegProbe('ffmpeg', s)}`);
            } else {
              lines.push('SoundCloud audio: bukan berupa link (stream langsung)');
            }
          }
        } catch (e) {
          lines.push(`SoundCloud: ERROR - ${String(e.message).slice(0, 200)}`);
        }

        return message.reply(lines.join('\n').slice(0, 1900));
      }

      default:
        return;
    }
  } catch (err) {
    console.error(`[command:${command}]`, err);
    say(message, `❌ ${String(err.message).slice(0, 300)}`).catch(() => {});
  }
});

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

client.once(Events.ClientReady, (c) => {
  console.log(`Bot aktif sebagai ${c.user.tag}`);
  c.user.setPresence({
    activities: [{ name: `${PREFIX}help | musik`, type: ActivityType.Listening }],
  });
});

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

(async () => {
  try {
    // YOUTUBE_COOKIE (opsional): cookie akun YouTube, kalau YouTube diblokir dari server
    const ytOptions = process.env.YOUTUBE_COOKIE ? { cookie: process.env.YOUTUBE_COOKIE } : {};
    await player.extractors.register(YoutubeExtractorClass, ytOptions);
  } catch (e) {
    console.error('[youtube] extractor gagal didaftarkan:', e);
  }
  await player.extractors.loadMulti(DefaultExtractors);
  console.log('Extractor aktif:', [...player.extractors.store.keys()]);
  await client.login(TOKEN);
})();
