const fs = require("fs");
const path = require("path");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  makeCacheableSignalKeyStore
} = require("@whiskeysockets/baileys");

const PHONE = (process.argv[2] || "201279712980").replace(/\D/g, "");
const AUTH_DIR = path.join(__dirname, "zenix_session");

async function run() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const logger = pino({ level: "silent" });
  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    browser: Browsers.ubuntu("Chrome"),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    printQRInTerminal: false
  });

  sock.ev.on("creds.update", saveCreds);

  let requested = false;
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr && !state.creds.registered && !requested) {
      requested = true;
      try {
        await new Promise((r) => setTimeout(r, 1500));
        const code = await sock.requestPairingCode(PHONE);
        console.log("=================================");
        console.log("كود الربط:", code);
        console.log("=================================");
      } catch (e) {
        console.error("فشل طلب الكود:", e?.message || e);
        process.exit(1);
      }
    }
    if (connection === "open") {
      console.log("تم الربط بنجاح. اقفل pair_only.cjs وشغّل server.cjs");
      process.exit(0);
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const msg = lastDisconnect?.error?.message || "";
      console.log("اتقفل الاتصال:", code || "", msg);
    }
  });
}

run();
