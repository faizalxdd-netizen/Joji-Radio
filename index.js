// =====================================================================
//  Joji - bot musik Discord ala Jockie Music
//  discord.js v14 + Lavalink (lavalink-client)
//
//  Audio diproses server Lavalink terpisah (lihat folder lavalink/), bukan oleh
//  bot ini. Bot hanya mengirim perintah, jadi lebih ringan dan tidak ikut
//  rusak saat YouTube mengubah sistemnya.
//
//  Variables Railway:
//    DISCORD_TOKEN (atau TOKEN)   token bot
//    LAVALINK_HOST                domain server Lavalink, tanpa https://
//    LAVALINK_PASSWORD            password Lavalink
//    LAVALINK_PORT                default 443 (2333 kalau LAVALINK_SECURE=false)
//    LAVALINK_SECURE              default true
//    PREFIX                       default !
// =====================================================================
const {
  Client,
  GatewayIntentBits,
  Events,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ActivityType,
  PermissionFlagsBits,
  MessageFlags,
} = require('discord.js');
const { LavalinkManager } = require('lavalink-client');

const TOKEN = process.env.DISCORD_TOKEN || process.env.TOKEN;
const PREFIX = process.env.PREFIX || '!';
const COLOR = 0x2b2d31;
const NO_PING = { repliedUser: false };

const LAVA_HOST = process.env.LAVALINK_HOST || '';
const LAVA_PASS = process.env.LAVALINK_PASSWORD || '';
const LAVA_SECURE = (process.env.LAVALINK_SECURE || 'true') !== 'false';
const LAVA_PORT = Number(process.env.LAVALINK_PORT || (LAVA_SECURE ? 443 : 2333));

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // aktifkan juga di Developer Portal
    GatewayIntentBits.GuildVoiceStates,
  ],
});

// Server yang mode 24/7-nya aktif (reset kalau bot restart)
const mode247 = new Set();
const nowPlayingMsg = new Map(); // guildId -> pesan "Started playing"

// ---------------------------------------------------------------------
//  Logika pemilihan lagu (fungsi murni, mudah diuji)
// ---------------------------------------------------------------------
// <PURE>
// Kata yang menandakan user memang mau versi tertentu (cover, remix, dst.)
const VARIAN =
  /\b(cover|covers|live|remix|mashup|instrumental|karaoke|acoustic|nightcore|slowed|reverb|sped\s?up|8d|bass\s?boosted|lyrics?|lirik|reaction|tutorial|piano|version|edit|loop|1\s?hour)\b/i;
// Video yang hampir pasti bukan lagu aslinya
const NOISE = /\b(tiktok|shorts|compilation|full album|reaction|review|karaoke|tutorial)\b/i;

const normalize = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const tokens = (s) => normalize(s).split(' ').filter((w) => w.length >= 3);

function skorLagu(c, query, index) {
  const title = normalize(c.title);
  const author = normalize(c.author);
  const minta = VARIAN.test(query);
  let sk = -index; // pertahankan urutan relevansi dari YouTube
  if (!minta && / topic$/.test(author)) sk += 60; // kanal otomatis "Artis - Topic" = lagu aslinya (versi album/audio)
  if (!minta && /\b(official )?audio\b/.test(title)) sk += 25; // "Official Audio"
  const qt = tokens(query);
  if (tokens(c.author).some((w) => qt.includes(w))) sk += 15; // nama kanal = nama artis
  if (minta && VARIAN.test(c.title)) sk += 30; // user memang mencari versi itu (cover/remix/live...)
  if (!minta) {
    // Visualizer / video klip / video lirik = lagu yang sama tapi bukan versi album/audio
    if (/\b(visuali[sz]er|official video|video oficial|music video|lyric video|lyrics video|mv|video clip)\b/.test(title)) sk -= 20;
    if (VARIAN.test(c.title)) sk -= 40;
    if (NOISE.test(c.title)) sk -= 40;
    if ((c.durationMS || 0) > 9 * 60_000) sk -= 25; // kompilasi / loop berjam-jam
  }
  return sk;
}

function rankCandidates(list, query) {
  return list
    .map((c, i) => ({ c, sk: skorLagu(c, query, i) }))
    .sort((a, b) => b.sk - a.sk)
    .map((x) => x.c);
}

function barProgres(pos, dur, panjang = 16) {
  if (!dur) return '';
  const i = Math.min(panjang - 1, Math.max(0, Math.floor((pos / dur) * panjang)));
  return '▬'.repeat(i) + '🔘' + '▬'.repeat(panjang - 1 - i);
}

// Bersihkan judul YouTube untuk dicari ulang di sumber lain (SoundCloud):
// "Bad Bunny - Un Coco (360° Visualizer) | Un Verano Sin Ti" -> "Bad Bunny Un Coco"
function queryCadangan(info) {
  const artis = String(info.author || '').replace(/\s*-\s*Topic$/i, '').trim();
  let judul = String(info.title || '')
    .split('|')[0]
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(official|audio|video|visuali[sz]er|lyrics?|hd|hq)\b/gi, ' ')
    .replace(/\s+-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const sudahAda = normalize(judul).startsWith(normalize(artis));
  return `${sudahAda ? '' : artis + ' '}${judul}`.replace(/\s+/g, ' ').trim().slice(0, 100);
}
// </PURE>

// ---------------------------------------------------------------------
//  Helper tampilan
// ---------------------------------------------------------------------
const clean = (text, max = 90) => String(text ?? '').replace(/[\[\]]/g, '').slice(0, max);
const isUrl = (s) => typeof s === 'string' && /^https?:\/\//i.test(s);
const trackLink = (t) => (isUrl(t.info.uri) ? `[${clean(t.info.title)}](${t.info.uri})` : `**${clean(t.info.title)}**`);
const baseEmbed = () => new EmbedBuilder().setColor(COLOR);
const peminta = (u) => ({ id: u.id, username: u.username, avatar: u.displayAvatarURL() });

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

function setRequester(embed, req) {
  if (req?.username) {
    embed.setFooter({ text: `Requested by ${req.username}`, iconURL: req.avatar || undefined });
  }
  return embed;
}

function nowPlayingEmbed(track) {
  const e = baseEmbed().setDescription(
    `Started playing ${trackLink(track)} by **${clean(track.info.author)}**` +
      (track.userData?.cadangan ? '\n*(versi SoundCloud)*' : '')
  );
  if (isUrl(track.info.artworkUrl)) e.setThumbnail(track.info.artworkUrl);
  return setRequester(e, track.requester);
}

function addedEmbed(player, track, req, index) {
  const upcoming = player.queue.tracks;
  let wait = 0;
  if (player.queue.current) {
    wait += Math.max(0, (player.queue.current.info.duration || 0) - (Number(player.position) || 0));
  }
  for (let i = 0; i < index; i++) wait += upcoming[i]?.info?.duration || 0;

  const e = baseEmbed()
    .setAuthor({ name: 'Added Track' })
    .addFields(
      { name: 'Track', value: trackLink(track) },
      { name: 'Estimated time until played', value: formatMs(wait), inline: true },
      { name: 'Track Length', value: formatMs(track.info.duration), inline: true },
      { name: 'Position in upcoming', value: index === 0 ? 'Next' : String(index + 1), inline: true },
      { name: 'Position in queue', value: String(index + 2), inline: true }
    );
  if (isUrl(track.info.artworkUrl)) e.setThumbnail(track.info.artworkUrl);
  return setRequester(e, req);
}

function controls(player) {
  const looping = player.repeatMode !== 'off';
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('mp:prev').setEmoji('⏮️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('mp:toggle')
      .setEmoji(player.paused ? '▶️' : '⏸️')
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
//  Lavalink
// ---------------------------------------------------------------------
if (LAVA_HOST && !LAVA_PASS) console.error('[lavalink] LAVALINK_PASSWORD kosong, musik dinonaktifkan.');

// Autoplay: saat antrean habis, cari lagu lain dari artis yang sama
async function autoPlay(player, last) {
  if (!player.getData('autoplay') || !last) return;
  const dipakai = new Set([last, ...player.queue.previous].map((t) => t.info.identifier));
  const res = await player.search({ query: last.info.author, source: 'ytsearch' }, last.requester).catch(() => null);
  const calon = (res?.tracks || []).filter(
    (t) => !t.info.isStream && !dipakai.has(t.info.identifier) && t.info.duration < 9 * 60_000
  );
  const pilih = urutkan(calon, last.info.author)[0];
  if (!pilih) return;
  await player.queue.add(pilih);
  await player.play();
}

const lava =
  LAVA_HOST && LAVA_PASS
    ? new LavalinkManager({
        nodes: [
          {
            id: 'utama',
            host: LAVA_HOST,
            port: LAVA_PORT,
            authorization: LAVA_PASS,
            secure: LAVA_SECURE,
            retryAmount: 50,
            retryDelay: 10_000,
            heartBeatInterval: 30_000,
            enablePingOnStatsCheck: true,
          },
        ],
        sendToShard: (guildId, payload) => client.guilds.cache.get(guildId)?.shard?.send(payload),
        autoSkip: true,
        catchLifeCycleRejections: true,
        playerOptions: {
          defaultSearchPlatform: 'ytsearch',
          onDisconnect: { autoReconnect: true },
          onEmptyQueue: { autoPlayFunction: autoPlay },
        },
        queueOptions: { maxPreviousTracks: 25 },
      })
    : null;

client.on('raw', (d) => lava?.sendRawData(d));

const urutkan = (tracks, q) =>
  rankCandidates(
    tracks.map((t) => ({ title: t.info.title, author: t.info.author, durationMS: t.info.duration, t })),
    q
  ).map((x) => x.t);

// Link Spotify/Apple Music tanpa kredensial LavaSrc: baca judul & artis dari halaman publik (lagu tunggal)
const dekodeHtml = (t) =>
  String(t || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

async function metaDariLink(url) {
  const spotify = /open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\//i.test(url);
  const apple = /music\.apple\.com\/.+(?:[?&]i=\d+|\/song\/)/i.test(url);
  if (!spotify && !apple) return null;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const html = await res.text();
  const og = (prop) => {
    const a = html.match(new RegExp(`<meta[^>]+property=["']og:${prop}["'][^>]+content=["']([^"']*)["']`, 'i'));
    const b = html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:${prop}["']`, 'i'));
    return dekodeHtml((a || b || [])[1] || '');
  };
  const judul = og('title').replace(/\s*(?:on|-)\s*Apple Music$/i, '').replace(/\s*\|\s*Spotify$/i, '').trim();
  if (!judul) return null;
  if (spotify) return `${og('description').split('·')[0].trim()} ${judul}`.trim();
  return judul.replace(/\s+-\s+(?:Single|EP|Song)\b/i, '').replace(/\s+by\s+/i, ' ');
}

// Daftar kandidat dari teks: YouTube (diberi peringkat), kalau kosong SoundCloud.
// target = player atau node Lavalink (keduanya punya search()).
async function kandidat(target, query, user) {
  const cari = async (q, src) => {
    try {
      const res = await target.search({ query: q, source: src }, user);
      return (res.tracks || []).filter((t) => !t.info.isStream);
    } catch (e) {
      console.error(`[musik] ${src}:`, e.message);
      return [];
    }
  };
  // Pencarian kedua dengan kata "topic" memunculkan kanal "Artis - Topic" (lagu versi album/audio),
  // bukan cuma video klip. Hasil digabung lalu diberi peringkat.
  const [biasa, topic] = await Promise.all([
    cari(query, 'ytsearch'),
    VARIAN.test(query) ? Promise.resolve([]) : cari(`${query} topic`, 'ytsearch'),
  ]);
  const lihat = new Set();
  const kunci = (t) => t.info.identifier || t.info.uri || `${t.info.title}|${t.info.author}`;
  const gabung = [...biasa, ...topic].filter((t) => !lihat.has(kunci(t)) && lihat.add(kunci(t)));
  if (gabung.length) return urutkan(gabung, query);
  return cari(query, 'scsearch');
}

// Cari lagu: link -> langsung ke Lavalink (cadangan: baca halaman); teks -> kandidat teratas
async function cariLagu(target, query, user) {
  let q = query;
  if (isUrl(q)) {
    try {
      const res = await target.search({ query: q }, user);
      if (res.loadType !== 'error' && res.tracks?.length) {
        return {
          tracks: res.loadType === 'search' ? [res.tracks[0]] : res.tracks.slice(0, 100),
          playlist: res.loadType === 'playlist' ? res.playlist : null,
        };
      }
    } catch (e) {
      console.error('[musik] link:', e.message);
    }
    const alt = await metaDariLink(q).catch(() => null);
    if (!alt) return null;
    q = alt;
  }
  const [terbaik] = await kandidat(target, q, user);
  return terbaik ? { tracks: [terbaik], playlist: null } : null;
}

// Lagu gagal diputar (mis. YouTube memblokir) -> coba versi SoundCloud
async function cobaCadangan(player, track, sebab) {
  try {
    if (!track?.info || track.userData?.cadangan) return;
    const q = queryCadangan(track.info);
    const sebabTeks = sebab ? ` Penyebab: ${clean(sebab, 160)}` : '';
    const res = await player.search({ query: q, source: 'scsearch' }, track.requester);
    const cands = (res.tracks || []).filter((t) => !t.info.isStream);
    const pilih = cands.find((t) => Math.abs(t.info.duration - track.info.duration) <= 8000) || cands[0];
    const ch = client.channels.cache.get(player.textChannelId);
    if (!pilih) {
      return void ch?.send({
        embeds: [
          baseEmbed().setDescription(
            `⚠️ Gagal memutar **${clean(track.info.title)}** dari sumber utama, dan versi SoundCloud juga tidak ditemukan.${sebabTeks}`
          ),
        ],
      }).catch(() => {});
    }
    pilih.userData = { ...(pilih.userData || {}), cadangan: true };
    await player.queue.add(pilih, 0);
    if (!player.playing && !player.paused) await player.play();
    ch?.send({
      embeds: [baseEmbed().setDescription(`⚠️ **${clean(track.info.title)}** gagal dari sumber utama, memakai versi SoundCloud.${sebabTeks}`)],
    }).catch(() => {});
  } catch (e) {
    console.error('[musik] cadangan:', e.message);
  }
}

// ---------------------------------------------------------------------
//  Keluar otomatis saat sepi (kecuali mode 24/7)
// ---------------------------------------------------------------------
const timerKeluar = new Map(); // guildId -> { t, alasan }

function batalKeluar(guildId) {
  const x = timerKeluar.get(guildId);
  if (x) clearTimeout(x.t);
  timerKeluar.delete(guildId);
}

function jumlahManusia(guildId) {
  const p = lava?.getPlayer(guildId);
  const ch = p && client.guilds.cache.get(guildId)?.channels.cache.get(p.voiceChannelId);
  return ch?.members ? ch.members.filter((m) => !m.user.bot).size : 0;
}

function jadwalKeluar(guildId, alasan) {
  batalKeluar(guildId);
  if (mode247.has(guildId)) return;
  const t = setTimeout(() => {
    timerKeluar.delete(guildId);
    const p = lava?.getPlayer(guildId);
    if (!p || mode247.has(guildId)) return;
    if (alasan === 'habis' && (p.queue.current || p.playing)) return;
    if (alasan === 'kosong' && jumlahManusia(guildId) > 0) return;
    p.destroy(alasan).catch(() => {});
  }, 60_000);
  timerKeluar.set(guildId, { t, alasan });
}

client.on(Events.VoiceStateUpdate, (_lama, baru) => {
  const gid = baru.guild.id;
  if (!lava?.getPlayer(gid)) return;
  if (jumlahManusia(gid) === 0) jadwalKeluar(gid, 'kosong');
  else if (timerKeluar.get(gid)?.alasan === 'kosong') batalKeluar(gid);
});

// ---------------------------------------------------------------------
//  Event player
// ---------------------------------------------------------------------
function hapusTombol(guildId) {
  const msg = nowPlayingMsg.get(guildId);
  nowPlayingMsg.delete(guildId);
  msg?.edit({ components: [] }).catch(() => {});
}

if (lava) {
  lava.nodeManager.on('connect', (n) => console.log(`[lavalink] node ${n.id} tersambung`));
  lava.nodeManager.on('disconnect', (n) => console.warn(`[lavalink] node ${n.id} terputus`));
  lava.nodeManager.on('error', (n, e) => console.error(`[lavalink] node ${n.id} error:`, e?.message || e));

  lava.on('trackStart', async (player, track) => {
    if (!track) return;
    batalKeluar(player.guildId);
    try {
      nowPlayingMsg.get(player.guildId)?.delete().catch(() => {});
      const ch = client.channels.cache.get(player.textChannelId);
      if (!ch) return;
      nowPlayingMsg.set(
        player.guildId,
        await ch.send({ embeds: [nowPlayingEmbed(track)], components: [controls(player)] })
      );
    } catch (e) {
      console.error('[trackStart]', e.message);
    }
  });

  lava.on('trackError', (player, track, payload) => {
    console.error('[lavalink] trackError:', payload?.exception?.message || payload?.error);
    cobaCadangan(player, track, payload?.exception?.message || payload?.error);
  });
  lava.on('trackStuck', (player, track) => cobaCadangan(player, track));

  lava.on('queueEnd', (player) => {
    hapusTombol(player.guildId);
    jadwalKeluar(player.guildId, 'habis');
  });
  lava.on('playerDestroy', (player) => {
    hapusTombol(player.guildId);
    batalKeluar(player.guildId);
  });
}

// ---------------------------------------------------------------------
//  Aksi bersama (dipakai perintah dan tombol)
// ---------------------------------------------------------------------
async function lewati(player) {
  if (player.queue.tracks.length) await player.skip();
  else await player.stopPlaying(true, false);
}

// Kembali ke lagu sebelumnya; lagu yang sedang jalan dimainkan lagi sesudahnya
async function kembali(player) {
  const prev = await player.queue.shiftPrevious();
  if (!prev) return false;
  const cur = player.queue.current;
  await player.queue.add(prev, 0);
  if (cur) await player.queue.add(cur, 1);
  await player.skip();
  return true;
}

// ---------------------------------------------------------------------
//  Tombol di bawah "Started playing"
// ---------------------------------------------------------------------
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton() || !interaction.customId.startsWith('mp:')) return;

  const player = lava?.getPlayer(interaction.guildId);
  const voice = interaction.member?.voice?.channel;
  if (!player || !player.queue.current) {
    return interaction.reply({ content: 'Tidak ada lagu yang sedang diputar.', flags: MessageFlags.Ephemeral });
  }
  if (!voice || voice.id !== player.voiceChannelId) {
    return interaction.reply({
      content: 'Kamu harus berada di voice channel yang sama dengan bot.',
      flags: MessageFlags.Ephemeral,
    });
  }

  try {
    await interaction.deferUpdate();
    switch (interaction.customId.slice(3)) {
      case 'toggle':
        if (player.paused) await player.resume();
        else await player.pause();
        await interaction.message.edit({ components: [controls(player)] });
        break;
      case 'skip':
        await lewati(player);
        break;
      case 'prev':
        if (!(await kembali(player))) {
          await interaction.followUp({ content: 'Tidak ada lagu sebelumnya.', flags: MessageFlags.Ephemeral });
        }
        break;
      case 'loop':
        await player.setRepeatMode(player.repeatMode === 'off' ? 'track' : 'off');
        await interaction.message.edit({ components: [controls(player)] });
        break;
      case 'stop':
        await player.destroy('stop');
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
  const isAdmin = message.member?.permissions.has(PermissionFlagsBits.ManageGuild);

  if (command === 'ping') {
    const sent = Date.now() - message.createdTimestamp;
    return say(message, `🏓 Pong! Latency: **${sent}ms** · API: **${Math.max(0, client.ws.ping)}ms**`);
  }

  if (!lava) {
    return say(message, 'Musik belum aktif. Admin perlu mengisi `LAVALINK_HOST` dan `LAVALINK_PASSWORD` di Railway.');
  }
  if (!lava.useable && command !== 'diag' && command !== 'help' && command !== 'h') {
    return say(message, 'Server musik sedang bangun atau tidak tersambung. Coba lagi sebentar ya.');
  }

  let player = lava.getPlayer(guildId);

  // Pastikan user ada di voice channel (dan sama dengan bot, jika bot sedang aktif)
  const checkVoice = () => {
    if (!voiceChannel) {
      say(message, 'Masuk ke voice channel dulu ya.');
      return false;
    }
    if (player && player.voiceChannelId !== voiceChannel.id) {
      const nama = message.guild.channels.cache.get(player.voiceChannelId)?.name ?? 'channel lain';
      say(
        message,
        `Bot sedang di **${nama}**, sedangkan kamu di **${voiceChannel.name}**. Pindah ke channel yang sama, atau ketik \`${PREFIX}leave\` dulu.`
      );
      return false;
    }
    return true;
  };

  // Pastikan ada lagu yang sedang diputar
  const checkPlaying = () => {
    if (!player || !player.queue.current) {
      say(message, 'Tidak ada lagu yang sedang diputar.');
      return false;
    }
    return true;
  };

  // Buat player + masuk voice kalau belum ada
  const siapkanPlayer = async () => {
    if (!player) {
      player = lava.createPlayer({
        guildId,
        voiceChannelId: voiceChannel.id,
        textChannelId: message.channelId,
        selfDeaf: true,
        volume: 100,
      });
    }
    if (!player.connected) await player.connect();
    return player;
  };

  try {
    switch (command) {
      // ----- Memutar -----
      case 'play':
      case 'p': {
        if (!checkVoice()) return;
        const query = args.join(' ').trim();
        if (!query) return say(message, `Contoh: \`${PREFIX}play judul lagu atau link\``);
        await message.channel.sendTyping().catch(() => {});

        const baru = !player;
        await siapkanPlayer();
        const hasil = await cariLagu(player, query, peminta(message.author));
        if (!hasil) {
          if (baru) await player.destroy('tidak ada hasil');
          return say(message, '❌ Lagu tidak ditemukan atau gagal dimuat. Coba tambahkan nama artis, atau pakai link lain.');
        }

        const sedangMain = !!player.queue.current;
        const antre = player.queue.tracks.length;
        await player.queue.add(hasil.tracks);
        if (!player.playing && !player.paused) await player.play();

        if (hasil.playlist) {
          const e = baseEmbed()
            .setAuthor({ name: 'Added Playlist' })
            .setDescription(`**${clean(hasil.playlist.name)}** — ${hasil.tracks.length} tracks`);
          return message.reply({ embeds: [setRequester(e, peminta(message.author))], allowedMentions: NO_PING });
        }
        // Kalau lagu langsung diputar, embed "Started playing" dikirim oleh event trackStart
        if (!sedangMain) return;
        return message.reply({
          embeds: [addedEmbed(player, hasil.tracks[0], peminta(message.author), antre)],
          allowedMentions: NO_PING,
        });
      }

      case 'search':
      case 'find': {
        if (!checkVoice()) return;
        const query = args.join(' ').trim();
        if (!query) return say(message, `Contoh: \`${PREFIX}search joji glimpse of us\``);
        const target = player || lava.nodeManager.leastUsedNodes()[0];
        const tracks = (await kandidat(target, query, peminta(message.author))).slice(0, 5);
        if (!tracks.length) return say(message, 'Tidak ada hasil.');
        const list = tracks
          .map((t, i) => `**${i + 1}.** ${trackLink(t)} — ${clean(t.info.author, 40)} (${formatMs(t.info.duration)})`)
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
          filter: (m) => m.author.id === message.author.id && /^([1-5]|batal)$/i.test(m.content.trim()),
          max: 1,
          time: 30_000,
        });
        const answer = collected.first();
        if (!answer) return say(message, 'Waktu habis, pencarian dibatalkan.');
        const text = answer.content.trim().toLowerCase();
        if (text === 'batal') return say(message, 'Dibatalkan.');
        const chosen = tracks[parseInt(text, 10) - 1];
        if (!chosen) return say(message, 'Nomor tidak valid.');

        player = lava.getPlayer(guildId); // bisa berubah selama menunggu balasan
        if (!checkVoice()) return;
        await siapkanPlayer();
        const sedangMain = !!player.queue.current;
        const antre = player.queue.tracks.length;
        await player.queue.add(chosen);
        if (!player.playing && !player.paused) await player.play();
        if (!sedangMain) return;
        return message.reply({
          embeds: [addedEmbed(player, chosen, peminta(message.author), antre)],
          allowedMentions: NO_PING,
        });
      }

      case 'join':
      case 'j': {
        if (!checkVoice()) return;
        await siapkanPlayer();
        return say(message, `✅ Bergabung ke **${voiceChannel.name}**.`);
      }

      case 'leave':
      case 'dc':
      case 'disconnect':
        if (!checkVoice() || !player) return;
        mode247.delete(guildId);
        await player.destroy('leave');
        return say(message, '👋 Keluar dari voice channel.');

      // ----- Kontrol pemutaran -----
      case 'skip':
      case 's':
      case 'next': {
        if (!checkVoice() || !checkPlaying()) return;
        const skipped = player.queue.current;
        await lewati(player);
        return say(message, `⏭️ Skipped **${clean(skipped.info.title)}**`);
      }

      case 'previous':
      case 'back':
      case 'prev':
        if (!checkVoice() || !player) return;
        if (!(await kembali(player))) return say(message, 'Tidak ada lagu sebelumnya.');
        return say(message, '⏮️ Memutar lagu sebelumnya.');

      case 'pause':
        if (!checkVoice() || !checkPlaying()) return;
        await player.pause();
        return say(message, '⏸️ Dijeda.');

      case 'resume':
        if (!checkVoice() || !checkPlaying()) return;
        await player.resume();
        return say(message, '▶️ Dilanjutkan.');

      case 'stop':
        if (!checkVoice() || !player) return;
        await player.queue.splice(0, player.queue.tracks.length);
        await player.stopPlaying(true, false);
        return say(message, '⏹️ Dihentikan dan antrian dikosongkan.');

      case 'seek': {
        if (!checkVoice() || !checkPlaying()) return;
        const ms = parseTime(args[0]);
        if (ms === null) return say(message, `Contoh: \`${PREFIX}seek 1:30\` atau \`${PREFIX}seek 90\``);
        await player.seek(ms);
        return say(message, `⏩ Loncat ke **${formatMs(ms)}**.`);
      }

      case 'forward':
      case 'ff':
      case 'rewind':
      case 'rw': {
        if (!checkVoice() || !checkPlaying()) return;
        const step = (parseInt(args[0], 10) || 10) * 1000;
        const sign = command === 'forward' || command === 'ff' ? 1 : -1;
        const target = Math.max(0, (Number(player.position) || 0) + sign * step);
        await player.seek(target);
        return say(message, `${sign > 0 ? '⏩' : '⏪'} Sekarang di **${formatMs(target)}**.`);
      }

      case 'volume':
      case 'vol': {
        if (!checkVoice() || !player) return;
        if (!args[0]) return say(message, `🔊 Volume sekarang: **${player.volume}%**`);
        const vol = parseInt(args[0], 10);
        if (Number.isNaN(vol) || vol < 1 || vol > 100) {
          return say(message, `Contoh: \`${PREFIX}volume 50\` (1-100)`);
        }
        await player.setVolume(vol);
        return say(message, `🔊 Volume: **${vol}%**`);
      }

      case 'loop':
      case 'repeat': {
        if (!checkVoice() || !player) return;
        const modes = { off: 'off', track: 'track', song: 'track', queue: 'queue', all: 'queue' };
        const mode = (args[0] || '').toLowerCase();
        if (!args[0]) {
          const next = player.repeatMode === 'off' ? 'track' : 'off';
          await player.setRepeatMode(next);
          return say(message, next === 'off' ? '🔁 Loop dimatikan.' : '🔂 Mengulang lagu ini.');
        }
        if (!(mode in modes)) return say(message, `Pilihan: \`${PREFIX}loop off | track | queue\``);
        await player.setRepeatMode(modes[mode]);
        return say(message, `🔁 Loop: **${modes[mode]}**`);
      }

      case 'autoplay':
        if (!checkVoice() || !player) return;
        if (player.getData('autoplay')) {
          player.setData('autoplay', false);
          return say(message, 'Autoplay dimatikan.');
        }
        player.setData('autoplay', true);
        return say(message, 'Autoplay aktif. Bot akan memutar lagu lain dari artis yang sama setelah antrian habis.');

      // ----- Antrian -----
      case 'queue':
      case 'q': {
        if (!checkPlaying()) return;
        const tracks = player.queue.tracks;
        const perPage = 10;
        const pages = Math.max(1, Math.ceil(tracks.length / perPage));
        const page = Math.min(Math.max(parseInt(args[0], 10) || 1, 1), pages);
        const start = (page - 1) * perPage;
        const list =
          tracks
            .slice(start, start + perPage)
            .map((t, i) => `**${start + i + 1}.** ${trackLink(t)} — ${formatMs(t.info.duration)}`)
            .join('\n') || 'Tidak ada lagu berikutnya.';
        const total = formatMs(tracks.reduce((sum, t) => sum + (t.info.duration || 0), 0));
        const e = baseEmbed()
          .setAuthor({ name: 'Queue' })
          .setDescription(`**Now playing**\n${trackLink(player.queue.current)}\n\n**Up next**\n${list}`)
          .setFooter({ text: `Page ${page}/${pages} · ${tracks.length} tracks · ${total}` });
        return message.reply({ embeds: [e], allowedMentions: NO_PING });
      }

      case 'nowplaying':
      case 'np': {
        if (!checkPlaying()) return;
        const t = player.queue.current;
        const pos = Number(player.position) || 0;
        const e = baseEmbed()
          .setAuthor({ name: 'Now Playing' })
          .setDescription(
            `${trackLink(t)} by **${clean(t.info.author)}**\n\n${barProgres(pos, t.info.duration)}\n${formatMs(pos)} / ${formatMs(t.info.duration)}`
          );
        if (isUrl(t.info.artworkUrl)) e.setThumbnail(t.info.artworkUrl);
        return message.reply({ embeds: [setRequester(e, t.requester)], allowedMentions: NO_PING });
      }

      case 'shuffle':
        if (!checkVoice() || !player) return;
        if (player.queue.tracks.length < 2) return say(message, 'Antrian kurang dari 2 lagu.');
        await player.queue.shuffle();
        return say(message, '🔀 Antrian diacak.');

      case 'clear':
        if (!checkVoice() || !player) return;
        await player.queue.splice(0, player.queue.tracks.length);
        return say(message, '🧹 Antrian dikosongkan (lagu yang sedang diputar tetap jalan).');

      case 'remove': {
        if (!checkVoice() || !player) return;
        const n = parseInt(args[0], 10);
        const target = player.queue.tracks[n - 1];
        if (!target) return say(message, `Contoh: \`${PREFIX}remove 3\` (nomor sesuai \`${PREFIX}queue\`)`);
        await player.queue.splice(n - 1, 1);
        return say(message, `🗑️ Dihapus: **${clean(target.info.title)}**`);
      }

      case 'move': {
        if (!checkVoice() || !player) return;
        const from = parseInt(args[0], 10);
        const to = parseInt(args[1], 10);
        const target = player.queue.tracks[from - 1];
        if (!target || !to || to < 1) {
          return say(message, `Contoh: \`${PREFIX}move 5 1\` (pindahkan lagu nomor 5 ke urutan 1)`);
        }
        await player.queue.splice(from - 1, 1);
        await player.queue.add(target, to - 1);
        return say(message, `↕️ **${clean(target.info.title)}** dipindah ke urutan ${to}.`);
      }

      case 'skipto':
      case 'jump': {
        if (!checkVoice() || !player) return;
        const n = parseInt(args[0], 10);
        const target = player.queue.tracks[n - 1];
        if (!target) return say(message, `Contoh: \`${PREFIX}skipto 3\` (nomor sesuai \`${PREFIX}queue\`)`);
        await player.skip(n);
        return say(message, `⏭️ Loncat ke **${clean(target.info.title)}**.`);
      }

      // ----- 24/7 -----
      case '247': {
        if (!voiceChannel) return say(message, 'Masuk ke voice channel dulu ya.');
        if (!checkVoice()) return;
        if (mode247.has(guildId)) {
          mode247.delete(guildId);
          if (player && !player.queue.current) jadwalKeluar(guildId, 'habis');
          return say(message, 'Mode 24/7 **dimatikan**. Bot akan keluar kalau sudah sepi.');
        }
        mode247.add(guildId);
        batalKeluar(guildId);
        await siapkanPlayer();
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
            { name: 'Tips', value: 'Tulis judul + artis, misalnya `joji glimpse of us`, supaya versi resminya yang diputar. Mau cover/remix? Tambahkan kata "cover" atau "remix".' },
            { name: 'Link', value: 'Bisa memutar link Spotify, Apple Music, YouTube, SoundCloud, dan link audio langsung.' }
          );
        return message.reply({ embeds: [e], allowedMentions: NO_PING });
      }

      // ----- Diagnosa (khusus admin, tidak ditampilkan di help) -----
      case 'diag': {
        if (!isAdmin) return;
        const q = args.join(' ') || 'joji glimpse of us';
        const node = lava.nodeManager.leastUsedNodes()[0] || [...lava.nodeManager.nodes.values()][0];
        const lines = [`**Diagnosa untuk:** ${q}`];
        lines.push(`Lavalink: ${lava.useable ? 'tersambung' : 'TIDAK tersambung'} (${LAVA_HOST}:${LAVA_PORT})`);
        if (node?.info) {
          const v = node.info.version;
          lines.push(`Versi: ${v?.semver ?? '?'} · sumber: ${node.info.sourceManagers.join(', ')}`);
          lines.push(`Plugin: ${(node.info.plugins || []).map((p) => `${p.name} ${p.version}`).join(', ') || '(tidak ada)'}`);
        }
        if (node) {
          for (const src of ['ytsearch', 'scsearch']) {
            try {
              const r = await node.search({ query: q, source: src }, peminta(message.author));
              const t = r.tracks[0];
              lines.push(
                t
                  ? `${src}: ${r.tracks.length} hasil, pertama: ${clean(t.info.title, 50)} — ${clean(t.info.author, 30)}`
                  : `${src}: 0 hasil (${r.exception?.message ?? r.loadType})`
              );
            } catch (e) {
              lines.push(`${src}: ERROR - ${String(e.message).slice(0, 150)}`);
            }
          }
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

client.once(Events.ClientReady, async (c) => {
  console.log(`Bot aktif sebagai ${c.user.tag}`);
  c.user.setPresence({
    activities: [{ name: `${PREFIX}help | musik`, type: ActivityType.Listening }],
  });
  if (lava) {
    await lava
      .init({ id: c.user.id, username: c.user.username })
      .catch((e) => console.error('[lavalink] init gagal:', e.message));
  }
});

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

if (!TOKEN) {
  console.error('DISCORD_TOKEN (atau TOKEN) wajib diisi di Railway > Variables.');
  process.exit(1);
}
client.login(TOKEN);
