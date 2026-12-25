const fs = require("fs");
const path = require("path");
const http = require("http");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} = require("@whiskeysockets/baileys");

const BOT_NAME = "ZENIX";
const PORT = process.env.PORT || 3000;
const AUTH_DIR = path.join(__dirname, "zenix_session");
const PLUGINS_FILE = path.join(__dirname, "custom_commands.json");
const CONFIG_FILE = path.join(__dirname, "zenix_config.json");

if (!fs.existsSync(PLUGINS_FILE)) fs.writeFileSync(PLUGINS_FILE, JSON.stringify({}, null, 2));

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

let sock = null;
let status = "idle";
let latestQR = null;
let latestPairCode = null;
let lastError = null;
let pairCooldownUntil = 0;
let pairInFlight = false;
let msgCount = 0;
let cmdCount = 0;
const spamMap = new Map();

function deleteCustomCommand(name) {
  const cmds = readJson(PLUGINS_FILE, {});
  delete cmds[name];
  writeJson(PLUGINS_FILE, cmds);
}
function saveCustomCommand(name, reply) {
  const cmds = readJson(PLUGINS_FILE, {});
  cmds[name] = reply;
  writeJson(PLUGINS_FILE, cmds);
}

async function startZenix(phoneForPair = null) {
  if (pairInFlight) { pairInFlight = false; }
  const now = Date.now();
  if (phoneForPair && now < pairCooldownUntil) {
    const sec = Math.ceil((pairCooldownUntil - now) / 1000);
    return { ok: false, error: `rate-overlimit: wait ${sec}s` };
  }

  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  if (phoneForPair) pairInFlight = true;
  status = "connecting";
  lastError = null;

  sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    auth: state,
    browser: ["Ubuntu", "Chrome", "124.0.0"],
    printQRInTerminal: false
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      latestQR = qr;
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      status = "connected";
      latestQR = null;
      latestPairCode = null;
      pairInFlight = false;
      const cfg = readJson(CONFIG_FILE, { numbers: [] });
      const jid = sock.user?.id?.split(":")[0];
      if (jid && !cfg.numbers.includes(jid)) {
        cfg.numbers.push(jid);
        writeJson(CONFIG_FILE, cfg);
      }
      console.log(`[${BOT_NAME}] Connected: ${jid || "ok"}`);
    } else if (connection === "close") {
      pairInFlight = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const msg = String(lastDisconnect?.error?.message || "");
      if (code === 428 || code === 429 || msg.includes("rate-overlimit")) {
        status = "rate_cooldown";
        pairCooldownUntil = Date.now() + 10 * 60 * 1000;
        lastError = "rate-overlimit / 428 cooldown (10 min)";
        return;
      }
      if (code === DisconnectReason.loggedOut) {
        status = "logged_out";
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        return;
      }
      const hasCreds = fs.existsSync(path.join(AUTH_DIR, "creds.json"));
      if (hasCreds || code === DisconnectReason.restartRequired) {
        status = "reconnecting";
        setTimeout(() => startZenix().catch(() => {}), 4000);
      } else {
        status = "closed";
      }
    }
  });

  if (phoneForPair && !state.creds.registered) {
    const clean = String(phoneForPair).replace(/\D/g, "");
    try {
      await new Promise((r) => setTimeout(r, 2500));
      const code = await sock.requestPairingCode(clean);
      latestPairCode = code;
      status = "code_ready";
      pairInFlight = false;
      return { ok: true, code };
    } catch (e) {
      pairInFlight = false;
      const em = String(e?.message || e);
      lastError = em;
      if (em.includes("rate-overlimit") || em.includes("429") || em.includes("428")) {
        pairCooldownUntil = Date.now() + 5 * 60 * 1000;
      }
      return { ok: false, error: em };
    }
  }

  sock.ev.on("messages.upsert", async ({ messages }) => {
    const m = messages?.[0];
    if (!m?.message || m.key.fromMe) return;
    msgCount++;

    const from = m.key.remoteJid;
    const text = (m.message.conversation || m.message.extendedTextMessage?.text || "").trim();
    const cfg = readJson(CONFIG_FILE, { prefix: ".", antiLink: true, antiSpam: true, autoReplies: {} });

    if (from.endsWith("@g.us") && cfg.antiLink && /(https?:\/\/|chat\.whatsapp\.com\/)/i.test(text)) {
      await sock.sendMessage(from, { delete: m.key }).catch(() => {});
      return;
    }

    if (cfg.antiSpam) {
      const now = Date.now();
      const prev = spamMap.get(from) || [];
      const recent = prev.filter((t) => now - t < 5000);
      recent.push(now);
      spamMap.set(from, recent);
      if (recent.length > 7) return;
    }

    if (!text.startsWith(cfg.prefix || ".")) {
      if (cfg.autoReplies && cfg.autoReplies[text]) {
        await sock.sendMessage(from, { text: cfg.autoReplies[text] });
      }
      return;
    }

    cmdCount++;
    const [cmdRaw, ...rest] = text.slice((cfg.prefix || ".").length).trim().split(/\s+/);
    const cmd = (cmdRaw || "").toLowerCase();
    const arg = rest.join(" ");

    if (cmd === "قائمة_الاوامر" || cmd === "cmds") {
      const custom = readJson(PLUGINS_FILE, {});
      const keys = Object.keys(custom);
      await sock.sendMessage(from, { text: keys.length ? "📜 الأوامر المخصصة:\n• " + keys.map(k => "." + k).join("\n• ") : "لا توجد أوامر مخصصة بعد." });
      return;
    }
    if (cmd === "حذف_امر") {
      const key = (arg || "").trim().toLowerCase();
      if (!key) return sock.sendMessage(from, { text: "الصيغة: .حذف_امر مفتاح" });
      deleteCustomCommand(key);
      await sock.sendMessage(from, { text: "🗑️ تم حذف الأمر ." + key });
      return;
    }
    if (cmd === "وقت" || cmd === "uptime") {
      const sec = Math.floor(process.uptime());
      const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
      await sock.sendMessage(from, { text: `⏱️ مدة التشغيل: ${h}س ${m}د ${s}ث | الحالة: ${status}` });
      return;
    }
    if (cmd === "نرد" || cmd === "dice") {
      const n = Math.floor(Math.random() * 6) + 1;
      await sock.sendMessage(from, { text: `🎲 النرد: ${n}` });
      return;
    }
    if (cmd === "روليت") {
      const pool = arg ? arg.split(/[,،|]/).map(x => x.trim()).filter(Boolean) : [];
      const mentioned = m.message.extendedTextMessage?.contextInfo?.mentionedJid || [];
      if (mentioned.length) {
        const pick = mentioned[Math.floor(Math.random() * mentioned.length)];
        await sock.sendMessage(from, { text: `🎯 وقع الاختيار على @${pick.split("@")[0]}`, mentions: [pick] });
        return;
      }
      if (pool.length) {
        await sock.sendMessage(from, { text: `🎯 الاختيار: ${pool[Math.floor(Math.random() * pool.length)]}` });
        return;
      }
      await sock.sendMessage(from, { text: "اكتب: .روليت خيار1 | خيار2 أو اعمل منشن لأشخاص." });
      return;
    }
    if (cmd === "تحدي") {
      const challenges = [
        "اكتب اسم أكلة نفسك فيها دلوقتي في 3 ثواني.",
        "ابعث أطرف إيموجي بيعبر عن مودك اليوم.",
        "احكِ جملة واحدة من فيلم أو أغنية بتحبها.",
        "غيّر اسمك المستعار في الجروب لمدة ساعة (لو تحب)."
      ];
      await sock.sendMessage(from, { text: `🔥 تحدي: ${challenges[Math.floor(Math.random() * challenges.length)]}` });
      return;
    }
    if (cmd === "منيو" || cmd === "menu" || cmd === "اوامر") {
      await sock.sendMessage(from, {
        text:
          `⚡ *${BOT_NAME} BOT MENU*\n` +
          `• .بينج — فحص السرعة\n• .معلومات — حالة البوت\n• .ستيكر — تحويل صورة لملصق\n` +
          `• .طرد / .ترقية / .تثبيت قفل|فتح\n• .اضافه_اوامر مفتاح | رد\n• .اوامري\n• .حزره — لعبة تخمين رقم (1-10)`
      });
      return;
    }
    if (cmd === "بينج" || cmd === "ping") {
      const t0 = Date.now();
      await sock.sendMessage(from, { text: `⚡ زنيكس شغال — Ping: ${Date.now() - t0}ms` });
      return;
    }
    if (cmd === "معلومات") {
      await sock.sendMessage(from, { text: `🤖 ${BOT_NAME} | الحالة: ${status} | رسائل: ${msgCount} | أوامر: ${cmdCount}` });
      return;
    }
    if (cmd === "حزره") {
      const guess = Number(arg);
      const secret = Math.floor(Math.random() * 10) + 1;
      await sock.sendMessage(from, {
        text: guess === secret ? `🎉 كسبت! الرقم فعلاً كان ${secret}` : `🎲 غلط، الرقم كان ${secret} — جرّب .حزره 5`
      });
      return;
    }
    if (cmd === "ستيكر") {
      const quoted = m.message.extendedTextMessage?.contextInfo?.quotedMessage;
      const imgMsg = m.message.imageMessage || quoted?.imageMessage;
      if (!imgMsg) { await sock.sendMessage(from, { text: "اعمل ريبلاي على صورة واكتب .ستيكر" }); return; }
      const buf = await downloadMediaMessage(
        { key: m.key, message: quoted ? { imageMessage: imgMsg } : m.message },
        "buffer", {}, { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
      );
      await sock.sendMessage(from, { sticker: buf });
      return;
    }
    if (cmd === "اضافه_اوامر") {
      const parts = arg.split("|").map((s) => s.trim());
      if (parts.length < 2 || !parts[0] || !parts[1]) { await sock.sendMessage(from, { text: "الصيغة: .اضافه_اوامر مفتاح | رد" }); return; }
      saveCustomCommand(parts[0].toLowerCase(), parts.slice(1).join(" | "));
      await sock.sendMessage(from, { text: `✅ تم حفظ .${parts[0].toLowerCase()}` });
      return;
    }
    if (cmd === "اوامري") {
      const keys = Object.keys(readJson(PLUGINS_FILE, {}));
      await sock.sendMessage(from, { text: keys.length ? keys.map((k) => `• .${k}`).join("\n") : "لا توجد أوامر." });
      return;
    }
    if (from.endsWith("@g.us")) {
      const mentioned = m.message.extendedTextMessage?.contextInfo?.mentionedJid || [];
      if (cmd === "طرد" && mentioned[0]) { await sock.groupParticipantsUpdate(from, [mentioned[0]], "remove"); return; }
      if (cmd === "ترقية" && mentioned[0]) { await sock.groupParticipantsUpdate(from, [mentioned[0]], "promote"); return; }
      if (cmd === "تثبيت" && (arg === "قفل" || arg === "فتح")) {
        await sock.groupSettingUpdate(from, arg === "قفل" ? "announcement" : "not_announcement");
        return;
      }
    }
    const custom = readJson(PLUGINS_FILE, {});
    if (custom[cmd]) await sock.sendMessage(from, { text: custom[cmd] });
  });

  return { ok: true };
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url === "/api/state") {
    const cooldownSec = Math.max(0, Math.ceil((pairCooldownUntil - Date.now()) / 1000));
    const cfg = readJson(CONFIG_FILE, {});
    const cmds = readJson(PLUGINS_FILE, {});
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      bot: BOT_NAME, status, latestPairCode, latestQR, lastError, cooldownSec,
      stats: { msgCount, cmdCount, uptimeSec: Math.floor(process.uptime()) },
      config: cfg, commands: cmds
    }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/pair") {
    const { phone } = await readBody(req);
    const r = await startZenix(phone);
    res.writeHead(r.ok ? 200 : 429, { "Content-Type": "application/json" });
    res.end(JSON.stringify(r));
    return;
  }
  if (req.method === "POST" && req.url === "/api/config") {
    const patch = await readBody(req);
    const cfg = { ...readJson(CONFIG_FILE, {}), ...patch };
    writeJson(CONFIG_FILE, cfg);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, config: cfg }));
    return;
  }
  if (req.method === "DELETE" && req.url.startsWith("/api/command/")) {
    const key = decodeURIComponent(req.url.replace("/api/command/", "")).toLowerCase();
    deleteCustomCommand(key);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, commands: readJson(PLUGINS_FILE, {}) }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/command") {
    const { name, reply } = await readBody(req);
    if (name && reply) saveCustomCommand(String(name).toLowerCase(), String(reply));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, commands: readJson(PLUGINS_FILE, {}) }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8"));
});

server.listen(PORT, () => {
  console.log(`[${BOT_NAME}] Dashboard running on http://localhost:${PORT}`);
  startZenix().catch(() => {});
});
