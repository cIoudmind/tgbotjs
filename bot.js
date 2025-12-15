// bot.js
// Telegram bot: 3x-ui + auto VLESS + YooKassa webhook + тарифы 1/3/6 мес
// Node.js (CommonJS)

/* ================= CONFIG ================= */
const BOT_TOKEN = "8398090520:AAFkaOvgYP7_01u88XOHGclvC6gKPOxQkXQ";
const DOMAIN = "https://tgj.ru";
const ADMIN_CHAT_ID = 6503501107;

const THREE_X_UI = {
  baseURL: "http://185.114.73.28:9421",
  username: "T0IoWo99kh",
  password: "MDnoJDxu3D",
  inboundId: 18
};

const YOOKASSA = {
  shopId: "1189951",
  secretKey: "live_qGlOT48V-6XAdzTA35GP2wEfC5fZ6sLgiCsxIDIv6MY"
};

// тарифы
const TARIFFS = {
  trial: { months: 0.1, days: 3, price: 1 }, // пробный период
  1: { months: 1, price: 100 },
  3: { months: 3, price: 250 },
  6: { months: 6, price: 450 }
};

/* ================= IMPORTS ================= */
const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const express = require("express");
const bodyParser = require("body-parser");
const crypto = require("crypto");
const sqlite3 = require("sqlite3").verbose();

/* ================= INIT ================= */
const bot = new TelegramBot(BOT_TOKEN, { polling: true });
const app = express();
app.use(bodyParser.json());

/* ================= DATABASE (SQLite) ================= */
const db = new sqlite3.Database("./database.db");

db.serialize(() => {
  db.run(
    `CREATE TABLE IF NOT EXISTS users (
      user_id INTEGER PRIMARY KEY,
      has_trial INTEGER DEFAULT 0
    )`
  );

  db.run(
    `CREATE TABLE IF NOT EXISTS subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      uuid TEXT,
      expires_at INTEGER
    )`
  );
});

let uiCookie = null;

/* ================= 3X-UI LOGIN ================= */
async function login3xui() {
  const res = await axios.post(
    `${THREE_X_UI.baseURL}/login`,
    {
      username: THREE_X_UI.username,
      password: THREE_X_UI.password
    },
    { withCredentials: true }
  );

  uiCookie = res.headers["set-cookie"];
}

/* ================= CREATE VLESS ================= */
async function createVless(userId, tariffKey) {
  if (!uiCookie) {
    await login3xui();
  }

  const tariff = TARIFFS[tariffKey];
  if (!tariff) {
    throw new Error(`Unknown tariff: ${tariffKey}`);
  }

  const uuid = crypto.randomUUID();
  const days = tariff.days ? tariff.days : tariff.months * 30;
  const expire = Date.now() + days * 24 * 60 * 60 * 1000;

  await axios.post(
    `${THREE_X_UI.baseURL}/panel/api/inbounds/addClient`,
    {
      id: THREE_X_UI.inboundId,
      settings: JSON.stringify({
        clients: [
          {
            id: uuid,
            email: `tg_${userId}`,
            expiryTime: expire,
            enable: true
          }
        ]
      })
    },
    { headers: { Cookie: uiCookie } }
  );

  db.run(
    `INSERT INTO subscriptions (user_id, uuid, expires_at) VALUES (?, ?, ?)`,
    [userId, uuid, expire]
  );

  // ЗАМЕНИ server.com:443 и параметры VLESS под свою реальную конфигурацию
  return `vless://${uuid}@185.114.73.28:18216?type=ws&security=reality#VPN_${tariffKey}`;
}

/* ================= YOOKASSA PAYMENT ================= */
async function createPayment(userId, tariffKey) {
  const tariff = TARIFFS[tariffKey];
  if (!tariff) {
    throw new Error(`Unknown tariff: ${tariffKey}`);
  }

  const res = await axios.post(
    "https://api.yookassa.ru/v3/payments",
    {
      amount: { value: tariff.price, currency: "RUB" },
      capture: true,
      confirmation: {
        type: "redirect",
        return_url: `${DOMAIN}/success`
      },
      description: `VPN тариф ${tariffKey}`,
      metadata: { userId, tariffKey }
    },
    {
      auth: {
        username: YOOKASSA.shopId,
        password: YOOKASSA.secretKey
      },
      headers: {
        "Idempotence-Key": crypto.randomUUID()
      }
    }
  );

  return res.data.confirmation.confirmation_url;
}

/* ================= YOOKASSA WEBHOOK ================= */
app.post("/yookassa/webhook", async (req, res) => {
  const event = req.body;

  if (event.event === "payment.succeeded") {
    const payment = event.object;
    const { userId, tariffKey } = payment.metadata || {};

    if (!userId || !tariffKey) {
      console.warn("Webhook without metadata", payment);
      return res.sendStatus(200);
    }

    try {
      if (tariffKey === "trial") {
        db.run(`UPDATE users SET has_trial = 1 WHERE user_id = ?`, [userId]);
      }

      const vless = await createVless(userId, tariffKey);
      await bot.sendMessage(
        userId,
        `✅ Оплата получена!\nВаш VLESS ключ:\n\n${vless}`
      );
    } catch (e) {
      console.error("Error in webhook handler:", e);
      await bot.sendMessage(
        ADMIN_CHAT_ID,
        `❌ Ошибка при выдаче ключа пользователю ${userId}: ${e.message}`
      );
    }
  }

  res.sendStatus(200);
});

/* ================= TELEGRAM ================= */
bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id, "Выберите тариф:", {
    reply_markup: {
      inline_keyboard: [
        [{ text: "🎁 Пробный 3 дня – 1₽", callback_data: "buy_trial" }],
        [{ text: "1 месяц – 199₽", callback_data: "buy_1" }],
        [{ text: "3 месяца – 499₽", callback_data: "buy_3" }],
        [{ text: "6 месяцев – 899₽", callback_data: "buy_6" }]
      ]
    }
  });
});

bot.on("callback_query", async (q) => {
  const chatId = q.message.chat.id;
  const data = q.data; // buy_1 / buy_3 / buy_6 / buy_trial
  const tariffKey = data.replace("buy_", "");

  try {
    if (tariffKey === "trial") {
      db.get(
        `SELECT has_trial FROM users WHERE user_id = ?`,
        [chatId],
        async (err, row) => {
          if (err) {
            console.error("DB error:", err);
            return bot.sendMessage(
              chatId,
              "Ошибка при проверке пробного периода. Попробуйте позже."
            );
          }

          if (row && row.has_trial) {
            return bot.sendMessage(
              chatId,
              "❌ Пробный период уже использован"
            );
          }

          db.run(`INSERT OR IGNORE INTO users (user_id) VALUES (?)`, [chatId]);
          const url = await createPayment(chatId, "trial");
          bot.sendMessage(
            chatId,
            `🎁 Пробный доступ 3 дня за 1₽:\n${url}`
          );
        }
      );
    } else {
      const url = await createPayment(chatId, tariffKey);
      await bot.sendMessage(chatId, `💳 Перейдите к оплате:\n${url}`);
    }
  } catch (e) {
    console.error("callback_query error:", e);
    await bot.sendMessage(
      chatId,
      "Ошибка при создании счёта. Попробуйте позже."
    );
  }
});

/* ================= SERVER ================= */
app.listen(3000, () => console.log("Webhook server started on port 3000"));

/* ================= NOTES =================
1) Укажи реальный inboundId из 3x-ui
2) server.com, порт и параметры VLESS замени под себя
3) Добавь проверку подписи webhook YooKassa (рекомендуется)
4) BOT_TOKEN, DOMAIN, SHOP_ID, SECRET_KEY и т.п. заполни своими значениями
*/


