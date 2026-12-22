import "dotenv/config";
import express from "express";

const app = express();
app.use(express.json());

const {
  PORT = 3000,
  GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-2.5-flash",
  WHATSAPP_TOKEN,
  WHATSAPP_PHONE_NUMBER_ID,
  WHATSAPP_VERIFY_TOKEN,
  SHEETS_WEBHOOK_URL
} = process.env;

app.get("/health", (_req, res) => {
  res.json({ ok: true, model: GEMINI_MODEL });
});

app.get("/privacy", (_req, res) => {
  res.type("html").send(`<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Asistan Gizlilik Politikası</title></head><body>
<h1>Asistan Gizlilik Politikası</h1>
<p>Asistan WhatsApp botu, yalnızca kullanıcıların gönderdiği mesajlara yapay zeka destekli yanıt üretmek amacıyla mesaj içeriğini ve gönderici telefon numarasını anlık olarak işler.</p>
<p>Mesaj içerikleri üçüncü taraflara satılmaz veya pazarlama amacıyla kullanılmaz. İletişim: info@ultrahukuk.com</p>
</body></html>`);
});

app.get("/data-deletion", (_req, res) => {
  res.type("html").send(`<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Asistan Veri Silme Talimatları</title></head><body>
<h1>Kullanıcı Verilerinin Silinmesi</h1>
<p>Asistan WhatsApp botu üzerinden işlenen verilerinizin silinmesini talep etmek için telefon numaranızla birlikte <strong>info@ultrahukuk.com</strong> adresine e-posta gönderebilirsiniz. Talepler en geç 7 iş günü içinde sonuçlandırılır.</p>
</body></html>`);
});

// Meta Webhook Dogrulama (GET)
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === WHATSAPP_VERIFY_TOKEN) {
    console.log("[OK] Webhook dogrulandi.");
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Gelen WhatsApp Mesajlarini Yakalama (POST)
app.post("/webhook", async (req, res) => {
  res.sendStatus(200);

  let from = "";
  let userText = "";
  try {
    const message = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!message || message.type !== "text") return;

    from = message.from;
    userText = message.text?.body?.trim();
    if (!userText) return;

    console.log("[GELEN]", from, userText);
    const replyText = await askGemini(userText);
    await sendWhatsAppMessage(from, replyText);
    console.log("[YANIT]", from, replyText);
    await logToSheet({ from, userText, replyText, status: "Başarılı" });
  } catch (err) {
    console.error("[HATA] Mesaj islenemedi:", err.message);
    if (from || userText) {
      await logToSheet({ from, userText, replyText: err.message, status: "Hata" });
    }
  }
});

async function logToSheet(payload) {
  if (!SHEETS_WEBHOOK_URL) return;
  try {
    await fetch(SHEETS_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    console.error("[HATA] Google Sheets kaydi basarisiz:", err.message);
  }
}

async function askGemini(prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }]
    })
  });

  if (!response.ok) {
    throw new Error(`Gemini API hatasi: ${response.status}`);
  }

  const data = await response.json();
  return (
    data?.candidates?.[0]?.content?.parts?.[0]?.text ||
    "Su an yanit uretemedim, lutfen tekrar deneyin."
  );
}

async function sendWhatsAppMessage(to, body) {
  const url = `https://graph.facebook.com/v21.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body }
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`WhatsApp API hatasi: ${response.status} - ${errText}`);
  }
}

app.listen(PORT, () => {
  console.log(`[READY] WhatsApp-Gemini Webhook portu: ${PORT}`);
});
