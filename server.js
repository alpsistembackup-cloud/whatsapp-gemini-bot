import "dotenv/config";
import crypto from "crypto";
import express from "express";

const app = express();
app.use(express.json());

const {
  PORT = 3000,
  GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-3.5-flash-lite",
  WHATSAPP_TOKEN,
  WHATSAPP_PHONE_NUMBER_ID,
  WHATSAPP_VERIFY_TOKEN,
  SHEETS_WEBHOOK_URL,
  ULTRAHUKUK_API_BASE = "",
  ASISTAN_BOT_ADMIN_SECRET = "",
  ALLOWED_ADMIN_PHONES = "905357742040"
} = process.env;

const adminPhoneSet = new Set(
  ALLOWED_ADMIN_PHONES.split(",")
    .map((p) => p.replace(/\D/g, ""))
    .filter(Boolean)
);

// phone -> "alp" | "dilek"
const activeModeByPhone = new Map();
// `${phone}:${mode}` -> [{ role, parts }]
const historyBySession = new Map();
// phone -> { code, changes, expiresAt }
const pendingActions = new Map();

const PENDING_TTL_MS = 5 * 60 * 1000;
const MAX_HISTORY_TURNS = 10;

function isAdminPhone(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  return Boolean(clean && adminPhoneSet.has(clean));
}

function isBridgeReady() {
  return Boolean(ULTRAHUKUK_API_BASE.trim() && ASISTAN_BOT_ADMIN_SECRET.trim());
}

function getMode(cleanPhone) {
  if (!isAdminPhone(cleanPhone)) return "alp";
  return activeModeByPhone.get(cleanPhone) || "alp";
}

function parseModeSwitch(text) {
  const dilekMatch = text.match(/^d[iİıI]lek(?:$|[\s,:;-]+([\s\S]*))$/i);
  if (dilekMatch) {
    return { targetMode: "dilek", rest: (dilekMatch[1] || "").trim() };
  }
  const alpMatch = text.match(/^alp(?:$|[\s,:;-]+([\s\S]*))$/i);
  if (alpMatch) {
    return { targetMode: "alp", rest: (alpMatch[1] || "").trim() };
  }
  return null;
}

function getSessionHistory(cleanPhone, mode) {
  return historyBySession.get(`${cleanPhone}:${mode}`) || [];
}

function appendSessionHistory(cleanPhone, mode, userText, modelText) {
  const key = `${cleanPhone}:${mode}`;
  const list = historyBySession.get(key) || [];
  list.push({ role: "user", parts: [{ text: userText }] });
  list.push({ role: "model", parts: [{ text: modelText }] });
  historyBySession.set(key, list.slice(-MAX_HISTORY_TURNS * 2));
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    model: GEMINI_MODEL,
    adminBridge: isBridgeReady(),
    modes: ["dilek", "alp"]
  });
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

    const cleanPhone = String(from).replace(/\D/g, "");
    console.log("[GELEN]", from, userText);

    let replyText = "";
    let effectivePrompt = userText;
    let mode = getMode(cleanPhone);

    const switchReq = parseModeSwitch(userText);
    if (switchReq) {
      if (switchReq.targetMode === "dilek") {
        if (!isAdminPhone(cleanPhone)) {
          replyText = "Ultrahukuk yönetim (DİLEK) modu yalnızca yetkili yönetici numarasına açıktır.";
        } else {
          activeModeByPhone.set(cleanPhone, "dilek");
          mode = "dilek";
          if (!switchReq.rest) {
            replyText =
              "DİLEK (Ultrahukuk Yönetim) modu aktif. Ultrahukuk komutlarınızı yazabilirsiniz.\nKişisel asistana dönmek için 'ALP' yazın.";
          } else {
            effectivePrompt = switchReq.rest;
          }
        }
      } else if (switchReq.targetMode === "alp") {
        activeModeByPhone.set(cleanPhone, "alp");
        pendingActions.delete(cleanPhone);
        mode = "alp";
        if (!switchReq.rest) {
          replyText =
            "ALP (Kişisel Asistan) moduna geçildi. Size nasıl yardımcı olabilirim?\nUltrahukuk yönetimi için 'DİLEK' yazabilirsiniz.";
        } else {
          effectivePrompt = switchReq.rest;
        }
      }
    }

    if (!replyText && mode === "dilek" && isAdminPhone(cleanPhone)) {
      const confirmationReply = await handlePendingConfirmation(cleanPhone, effectivePrompt);
      if (confirmationReply) {
        replyText = confirmationReply;
      }
    }

    if (!replyText) {
      replyText = await askGemini(effectivePrompt, cleanPhone, mode);
      appendSessionHistory(cleanPhone, mode, effectivePrompt, replyText);
    }

    await sendWhatsAppMessage(from, replyText);
    console.log(`[YANIT:${mode.toUpperCase()}]`, from, replyText);
    await logToSheet({ from, userText, replyText, status: "Başarılı" });
  } catch (err) {
    console.error("[HATA] Mesaj islenemedi:", err.message);
    if (from || userText) {
      await logToSheet({ from, userText, replyText: err.message, status: "Hata" });
    }
  }
});

async function handlePendingConfirmation(cleanPhone, userText) {
  const pending = pendingActions.get(cleanPhone);
  if (!pending) return null;

  if (Date.now() > pending.expiresAt) {
    pendingActions.delete(cleanPhone);
    return "Bekleyen yönetim işleminin süresi doldu (5 dk). İşlemi tekrar talep edebilirsiniz.";
  }

  if (/^(iptal|İPTAL|cancel)$/i.test(userText)) {
    pendingActions.delete(cleanPhone);
    return "Bekleyen Ultrahukuk yönetim işlemi iptal edildi.";
  }

  const match = userText.match(/^onay\s+(\d{4})$/i);
  if (!match) return null;

  if (match[1] !== pending.code) {
    return `Onay kodu eşleşmedi. İşlemi tamamlamak için 'ONAY ${pending.code}' yazın veya 'IPTAL' gönderin.`;
  }

  pendingActions.delete(cleanPhone);
  const result = await callUltrahukukAdmin("/api/bot-admin/settings", {
    method: "POST",
    body: pending.changes,
    actorPhone: cleanPhone
  });

  if (!result.ok) {
    return `Ultrahukuk ayarı güncellenemedi: ${result.error || "Bilinmeyen hata"}`;
  }

  const summary = Object.entries(result.applied || pending.changes)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");
  return `[DİLEK] Ultrahukuk ayarı güncellendi (${summary}).`;
}

async function callUltrahukukAdmin(path, { method = "GET", body, actorPhone }) {
  if (!isBridgeReady()) {
    return { ok: false, error: "Ultrahukuk yönetim köprüsü yapılandırılmamış." };
  }

  const base = ULTRAHUKUK_API_BASE.replace(/\/+$/, "");
  const headers = {
    "x-bot-admin-secret": ASISTAN_BOT_ADMIN_SECRET,
    Authorization: `Bearer ${ASISTAN_BOT_ADMIN_SECRET}`,
    "x-admin-phone": actorPhone
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });

  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
  }
}

const ADMIN_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "ultrahukuk_get_status",
        description: "Ultrahukuk sunucusunun anlik calisma durumunu, uptime, bellek, bakim modu ve duyuru bandini getirir."
      },
      {
        name: "ultrahukuk_get_settings",
        description: "Ultrahukuk bakim modu ve duyuru bandi ayarlarini okur."
      },
      {
        name: "ultrahukuk_get_audit",
        description: "Ultrahukuk bot-admin uzerinden yapilan son yonetim degisikliklerinin denetim kaydini (audit log) getirir."
      },
      {
        name: "ultrahukuk_request_settings_update",
        description: "Ultrahukuk bakim modunu (maintenanceMode) veya duyuru bandini (bannerMessage) degistirmek icin 4 haneli ONAY kodu olusturur. Degisikligi hemen uygulamaz.",
        parameters: {
          type: "OBJECT",
          properties: {
            maintenanceMode: {
              type: "BOOLEAN",
              description: "Bakim modu acik (true) veya kapali (false)."
            },
            bannerMessage: {
              type: "STRING",
              description: "Uygulama ust duyuru bandi metni (temizlemek icin bos string)."
            }
          }
        }
      }
    ]
  }
];

async function executeAdminTool(name, args, cleanPhone) {
  if (name === "ultrahukuk_get_status") {
    return await callUltrahukukAdmin("/api/bot-admin/status", { actorPhone: cleanPhone });
  }
  if (name === "ultrahukuk_get_settings") {
    return await callUltrahukukAdmin("/api/bot-admin/settings", { actorPhone: cleanPhone });
  }
  if (name === "ultrahukuk_get_audit") {
    return await callUltrahukukAdmin("/api/bot-admin/audit", { actorPhone: cleanPhone });
  }
  if (name === "ultrahukuk_request_settings_update") {
    const changes = {};
    if (typeof args?.maintenanceMode === "boolean") {
      changes.maintenanceMode = args.maintenanceMode;
    }
    if (typeof args?.bannerMessage === "string") {
      changes.bannerMessage = args.bannerMessage.trim().slice(0, 500);
    }
    if (Object.keys(changes).length === 0) {
      return { ok: false, error: "Guncellenecek gecerli alan belirtilmedi." };
    }
    const code = String(crypto.randomInt(1000, 10000));
    pendingActions.set(cleanPhone, {
      code,
      changes,
      expiresAt: Date.now() + PENDING_TTL_MS
    });
    return {
      ok: true,
      confirmationRequired: true,
      confirmationCode: code,
      pendingChanges: changes,
      instruction: `Kullaniciya degisikligi ozetle ve 5 dakika icinde 'ONAY ${code}' (veya 'IPTAL') yazmasini iste.`
    };
  }
  return { ok: false, error: `Bilinmeyen arac: ${name}` };
}

async function callGeminiApi(payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  let lastStatus = 0;

  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (response.ok) {
      return await response.json();
    }

    lastStatus = response.status;
    if ((response.status === 503 || response.status === 429) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      continue;
    }
    throw new Error(`Gemini API hatasi: ${response.status}`);
  }

  throw new Error(`Gemini API hatasi: ${lastStatus}`);
}

async function askGemini(prompt, cleanPhone, mode) {
  const enableTools = mode === "dilek" && isAdminPhone(cleanPhone) && isBridgeReady();
  const history = getSessionHistory(cleanPhone, mode);
  const contents = [...history, { role: "user", parts: [{ text: prompt }] }];

  const systemText = enableTools
    ? "Sen DİLEK'sin — Ultrahukuk uygulamasının yetkili yönetici asistanısın. Kısa, net ve operasyonel Türkçe yanıt ver. Ultrahukuk durumu, ayarları, denetim kaydı veya değişiklik taleplerinde mutlaka ilgili aracı çağır. Yazma işlemlerinde aracın ürettiği 4 haneli ONAY kodunu ve yapılacak değişikliği açıkça yaz."
    : "Sen ALP'sin — kullanıcının kişisel WhatsApp asistanısın. Doğal, yardımsever ve öz Türkçe yanıt ver. Ultrahukuk yönetim komutları bu modda çalışmaz; kullanıcı Ultrahukuk işlemi isterse 'DİLEK' yazarak yönetim moduna geçebileceğini hatırlat.";

  const basePayload = {
    contents,
    systemInstruction: { parts: [{ text: systemText }] },
    ...(enableTools ? { tools: ADMIN_TOOLS } : {})
  };

  const firstData = await callGeminiApi(basePayload);
  const firstParts = firstData?.candidates?.[0]?.content?.parts || [];
  const fnCallPart = firstParts.find((p) => p.functionCall);

  if (!fnCallPart || !enableTools) {
    const textPart = firstParts.find((p) => typeof p.text === "string");
    return textPart?.text || "Şu an yanıt üretemedim, lütfen tekrar deneyin.";
  }

  const { name, args } = fnCallPart.functionCall;
  const toolResult = await executeAdminTool(name, args || {}, cleanPhone);

  const secondData = await callGeminiApi({
    ...basePayload,
    contents: [
      ...contents,
      { role: "model", parts: firstParts },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name,
              response: toolResult
            }
          }
        ]
      }
    ]
  });

  const secondParts = secondData?.candidates?.[0]?.content?.parts || [];
  const finalText = secondParts.find((p) => typeof p.text === "string")?.text;
  return finalText || "İşlem tamamlandı.";
}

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