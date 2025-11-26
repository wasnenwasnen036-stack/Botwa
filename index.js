// index.js - WA Bot lengkap (Termux-ready)
// Pastikan: 'node >= 16', ffmpeg terpasang di Termux (pkg install ffmpeg)

// Dependencies: @whiskeysockets/baileys, pino, qrcode-terminal, node-fetch, ytdl-core
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, jidNormalizedUser } = require("@whiskeysockets/baileys");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const fetch = require("node-fetch");
const ytdl = require("ytdl-core");

// config / DB
const DB_PATH = './db.json';
let DB = { owners: [], bannedWords: [], settings: { antiLink: true, kickOnLink: false }, users: {} };
if (fs.existsSync(DB_PATH)) DB = JSON.parse(fs.readFileSync(DB_PATH + '', 'utf8'));
else fs.writeFileSync(DB_PATH, JSON.stringify(DB, null, 2), 'utf8');

const OWNER_LIST = DB.owners || []; // owner JIDs array

// helper save DB
function saveDB() {
  fs.writeFileSync(DB_PATH, JSON.stringify(DB, null, 2));
}

// util: is owner
function isOwner(jid) {
  return OWNER_LIST.includes(jid);
}

// util: send text
async function sendText(sock, jid, teks) {
  await sock.sendMessage(jid, { text: teks });
}

// util: download media (image/video) to file using Baileys stream
async function downloadMedia(msg, filename) {
  const stream = await msg.download(); // some versions provide download() on message
  return new Promise((res, rej) => {
    const ws = fs.createWriteStream(filename);
    stream.pipe(ws);
    ws.on('finish', () => res(filename));
    ws.on('error', rej);
  });
}

// util: convert media to webp sticker using ffmpeg
function convertToWebp(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    // ffmpeg -i input -vcodec libwebp -vf scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=white -lossless 1 -preset default -an -vsync 0 output.webp
    const args = [
      '-i', inputPath,
      '-vcodec', 'libwebp',
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=white',
      '-lossless', '1',
      '-preset', 'default',
      '-an', '-vsync', '0',
      '-s', '512:512',
      outputPath
    ];
    const ff = spawn('ffmpeg', args);
    ff.on('close', (code) => {
      if (code === 0 && fs.existsSync(outputPath)) resolve(outputPath);
      else reject(new Error('ffmpeg fail code ' + code));
    });
  });
}

// util: send sticker from image message (expects msg that is image)
async function handleSticker(sock, msg, from) {
  try {
    // save binary
    const buffer = Buffer.from(msg.imageMessage?.data || msg.message.imageMessage?.data || '');
    let tmpFile = `./tmp_${Date.now()}.jpg`;
    fs.writeFileSync(tmpFile, buffer);
    const outFile = `./sticker_${Date.now()}.webp`;
    await convertToWebp(tmpFile, outFile);
    await sock.sendMessage(from, { sticker: { url: outFile } });
    // cleanup
    fs.unlinkSync(tmpFile);
    fs.unlinkSync(outFile);
  } catch (e) {
    console.error('Sticker error', e);
    await sendText(sock, from, 'Gagal membuat sticker: ' + (e.message || e));
  }
}

// youtube download (simple) - returns path to saved mp4
async function downloadYoutube(url, outputPath) {
  return new Promise((resolve, reject) => {
    try {
      const stream = ytdl(url, { quality: 'highestvideo' });
      const file = fs.createWriteStream(outputPath);
      stream.pipe(file);
      stream.on('end', () => resolve(outputPath));
      stream.on('error', (err) => reject(err));
    } catch (e) {
      reject(e);
    }
  });
}

// Start bot
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('./session');
  const sock = makeWASocket({
    logger: pino({ level: 'silent' }),
    printQRInTerminal: true,
    auth: state
  });

  // save creds
  sock.ev.on('creds.update', saveCreds);

  // connection handling
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      qrcode.generate(qr, { small: true });
      console.log('QR muncul (scan lewat WhatsApp > linked devices)');
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log('Connection closed, reason', code);
      if (code === DisconnectReason.loggedOut) {
        console.log('Ter-logout. Hapus folder session dan scan ulang QR.');
        try { fs.rmSync('./session', { recursive: true, force: true }); } catch {}
        process.exit(0);
      } else {
        console.log('Mencoba reconnect...');
        startBot();
      }
    }
    if (connection === 'open') console.log('Bot terhubung ✔');
  });

  // messages
  sock.ev.on('messages.upsert', async (m) => {
    try {
      const msg = m.messages[0];
      if (!msg.message) return;
      if (msg.key && msg.key.remoteJid === 'status@broadcast') return;

      const from = msg.key.remoteJid;
      const senderJid = msg.key.participant ? msg.key.participant : msg.key.remoteJid;
      const isGroup = from.endsWith('@g.us');
      const pushName = msg.pushName || '';

      // extract text (supports conversation and extended)
      let text = '';
      const mType = Object.keys(msg.message)[0];
      if (mType === 'conversation') text = msg.message.conversation;
      else if (mType === 'extendedTextMessage') text = msg.message.extendedTextMessage.text;
      else if (mType === 'imageMessage' && msg.message.imageMessage.caption) text = msg.message.imageMessage.caption;
      else if (mType === 'videoMessage' && msg.message.videoMessage.caption) text = msg.message.videoMessage.caption;

      if (!text) text = '';

      console.log(`[${from}] ${pushName}: ${text}`);

      // ANTI-TOXIC
      const lowered = text.toLowerCase();
      for (const bad of DB.bannedWords || []) {
        if (lowered.includes(bad.toLowerCase())) {
          await sendText(sock, from, `Kata terlarang terdeteksi. Jangan gunakan kata kasar.`);
          return;
        }
      }

      // ANTI LINK (jika aktif)
      if (DB.settings?.antiLink && lowered.match(/https?:\/\/|chat\.whatsapp\.com/)) {
        await sendText(sock, from, `Link terdeteksi. Dilarang di sini.`);
        if (isGroup && DB.settings.kickOnLink) {
          // try kick (must be admin)
          try {
            await sock.groupParticipantsUpdate(from, [senderJid], 'remove');
            await sendText(sock, from, `User ${senderJid} telah dikeluarkan (mengirim link).`);
          } catch (e) {
            console.error('Kick failed', e);
            // tidak bisa kick, hanya beri peringatan
            await sendText(sock, from, `Tidak dapat mengeluarkan: saya bukan admin.`);
          }
        }
        return;
      }

      // COMMANDS (prefix '!' or direct)
      const prefix = text.trim().split(' ')[0];
      const args = text.trim().split(' ').slice(1);

      // simple no-prefix replies for greetings
      if (['hai','halo','hi','helo'].includes(lowered.trim())) {
        return sendText(sock, from, `Hai ${pushName || 'teman'}! Ketik !menu untuk perintah.`);
      }

      // commands
      if (prefix === '!ping') {
        return sendText(sock, from, 'PONG 🏓');
      }

      if (prefix === '!menu') {
        const menu = `*MENU BOT*\n` +
          `!ping - Cek bot\n!info - Info bot\n!sticker (reply image with caption !sticker) - buat sticker\n!yt <url> - download youtube (video)\n!ai <prompt> - (opsional, butuh OPENAI_API_KEY)\n\nOwner commands: !setkick true/false, !addban <word>, !delban <word>`;
        return sendText(sock, from, menu);
      }

      if (prefix === '!info') {
        const info = `Bot aktif\nOwners: ${OWNER_LIST.join(', ') || 'none'}\nAntiLink: ${DB.settings?.antiLink}\nKickOnLink: ${DB.settings?.kickOnLink}`;
        return sendText(sock, from, info);
      }

      // sticker: user harus balas gambar dengan caption '!sticker' OR kirim gambar dengan caption '!sticker'
      if (prefix === '!sticker') {
        // if message is reply with image
        const quoted = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
        if (quoted && (quoted.imageMessage || quoted.videoMessage)) {
          // download quoted media
          try {
            const media = quoted;
            const buffer = await (async () => {
              const stream = await sock.downloadMediaMessage({ message: quoted }, "buffer");
              return Buffer.from(stream);
            })();
            const tmpIn = `./tmp_in_${Date.now()}.jpg`;
            fs.writeFileSync(tmpIn, buffer);
            const outFile = `./tmp_stk_${Date.now()}.webp`;
            await convertToWebp(tmpIn, outFile);
            await sock.sendMessage(from, { sticker: { url: outFile } });
            fs.unlinkSync(tmpIn);
            fs.unlinkSync(outFile);
            return;
          } catch (e) {
            console.error('sticker error', e);
            return sendText(sock, from, 'Gagal membuat sticker.');
          }
        } else if (mType === 'imageMessage' || mType === 'videoMessage') {
          // user sent image with caption '!sticker'
          try {
            // download media
            const buffer = await (async () => {
              const stream = await sock.downloadMediaMessage({ message: msg.message }, "buffer");
              return Buffer.from(stream);
            })();
            const tmpIn = `./tmp_in_${Date.now()}.jpg`;
            fs.writeFileSync(tmpIn, buffer);
            const outFile = `./tmp_stk_${Date.now()}.webp`;
            await convertToWebp(tmpIn, outFile);
            await sock.sendMessage(from, { sticker: { url: outFile } });
            fs.unlinkSync(tmpIn);
            fs.unlinkSync(outFile);
            return;
          } catch (e) {
            console.error('sticker error', e);
            return sendText(sock, from, 'Gagal membuat sticker.');
          }
        } else {
          return sendText(sock, from, 'Balas gambar dengan caption !sticker atau kirim gambar dengan caption !sticker');
        }
      }

      // youtube downloader (simple) - sends video file (may be large)
      if (prefix === '!yt') {
        const url = args[0];
        if (!url || !ytdl.validateURL(url)) return sendText(sock, from, 'Gunakan: !yt <URL YouTube>');
        await sendText(sock, from, 'Mulai download, tunggu sebentar...');
        try {
          const tmpOut = `./yt_${Date.now()}.mp4`;
          await downloadYoutube(url, tmpOut);
          // send as video
          await sock.sendMessage(from, { video: { url: tmpOut }, caption: 'Hasil download' });
          fs.unlinkSync(tmpOut);
        } catch (e) {
          console.error('yt error', e);
          return sendText(sock, from, 'Gagal download video (ukuran/format).');
        }
        return;
      }

      // AI Chat (opsional) - requires OPENAI_API_KEY in env
      if (prefix === '!ai') {
        const apiKey = process.env.OPENAI_API_KEY;
        if (!apiKey) return sendText(sock, from, 'Fitur AI belum diaktifkan. Set OPENAI_API_KEY di env.');
        const prompt = args.join(' ');
        if (!prompt) return sendText(sock, from, 'Gunakan: !ai <pertanyaan>');
        await sendText(sock, from, 'Memproses AI, tunggu...');
        try {
          const resp = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
            body: JSON.stringify({
              model: 'gpt-3.5-turbo',
              messages: [{ role: 'user', content: prompt }],
              max_tokens: 800
            })
          });
          const j = await resp.json();
          const out = j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : JSON.stringify(j);
          await sendText(sock, from, out.slice(0, 3000));
        } catch (e) {
          console.error('AI error', e);
          await sendText(sock, from, 'Gagal memproses AI.');
        }
        return;
      }

      // OWNER commands
      if (isOwner(senderJid) && prefix === '!setkick') {
        const val = args[0] === 'true';
        DB.settings.kickOnLink = !!val;
        saveDB();
        return sendText(sock, from, `KickOnLink di set ke ${DB.settings.kickOnLink}`);
      }
      if (isOwner(senderJid) && prefix === '!addban') {
        const word = args[0];
        if (!word) return sendText(sock, from, 'Gunakan: !addban <kata>');
        DB.bannedWords.push(word.toLowerCase());
        saveDB();
        return sendText(sock, from, `Ditambahkan: ${word}`);
      }
      if (isOwner(senderJid) && prefix === '!delban') {
        const word = args[0];
        DB.bannedWords = DB.bannedWords.filter(w => w !== word.toLowerCase());
        saveDB();
        return sendText(sock, from, `Dihapus: ${word}`);
      }

      // default: echo
      if (text && !text.startsWith('!')) {
        return sendText(sock, from, `Aku menerima: ${text}\nKetik !menu untuk melihat perintah.`);
      }

    } catch (err) {
      console.error('messages.upsert error', err);
    }
  });

  // welcome message for group participants
  sock.ev.on('group-participants.update', async (update) => {
    try {
      const gid = update.id;
      for (const u of update.participants) {
        if (update.action === 'add') {
          await sendText(sock, gid, `Selamat datang @${u.split('@')[0]}! Ketik !menu untuk tau perintah.`, { mentions: [u] });
        } else if (update.action === 'remove') {
          await sendText(sock, gid, `Sayonara @${u.split('@')[0]}`, { mentions: [u] });
        }
      }
    } catch (e) {
      console.error('group update err', e);
    }
  });

}

startBot().catch(e => {
  console.error('Fatal error', e);
  process.exit(1);
});
