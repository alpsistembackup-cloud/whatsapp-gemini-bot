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

const activeModeByPhone = new Map();
const historyBySession = new Map();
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

function trimToolResult(result) {
  const raw = JSON.stringify(result);
  if (raw.length <= 13000) return result;
  return {
    ok: result?.ok ?? true,
    truncated: true,
    note: "Yanit cok buyuk oldugu icin kisaltildi.",
    preview: raw.slice(0, 12500)
  };
}

function compactRecord(item) {
  if (!item || typeof item !== "object") return item;
  const keepKeys = [
    "id", "lawyerId", "userId", "fullName", "name", "adSoyad", "username",
    "email", "phone", "telefon", "baro", "baroSicil", "sicilNo", "lawyerSicilNo",
    "status", "accountStatus", "subscriptionStatus", "isActive", "active",
    "approved", "isApproved", "role", "plan", "packageName", "packageId",
    "expiresAt", "subscriptionEnd", "tokenBalance", "tokensRemaining",
    "totalTokens", "totalCostUsd", "createdAt", "registeredAt", "lastLoginAt"
  ];
  const out = {};
  for (const k of keepKeys) {
    if (item[k] !== undefined && item[k] !== null && item[k] !== "") {
      out[k] = item[k];
    }
  }
  return Object.keys(out).length > 0 ? out : item;
}

function extractCompactLawyers(overviewData, ledgerData, usersData) {
  const ov = overviewData && typeof overviewData === "object" ? overviewData : {};
  const ld = ledgerData && typeof ledgerData === "object" ? ledgerData : {};

  const overviewLawyers = Array.isArray(ov.lawyers)
    ? ov.lawyers.map(compactRecord)
    : Array.isArray(ov.data?.lawyers)
      ? ov.data.lawyers.map(compactRecord)
      : [];

  const pendingRegistrations = Array.isArray(ov.pendingLawyers)
    ? ov.pendingLawyers.map(compactRecord)
    : Array.isArray(ov.applications)
      ? ov.applications.map(compactRecord)
      : [];

  const ledgerList = Array.isArray(ld)
    ? ld.map(compactRecord)
    : Array.isArray(ld.lawyers)
      ? ld.lawyers.map(compactRecord)
      : Array.isArray(ld.rows)
        ? ld.rows.map(compactRecord)
        : Array.isArray(ld.items)
          ? ld.items.map(compactRecord)
          : [];

  const usersList = Array.isArray(usersData)
    ? usersData.map(compactRecord)
    : Array.isArray(usersData?.users)
      ? usersData.users.map(compactRecord)
      : [];

  return {
    ok: true,
    counts: {
      overviewLawyers: overviewLawyers.length,
      pendingRegistrations: pendingRegistrations.length,
      ledgerLawyers: ledgerList.length,
      registeredUsers: usersList.length
    },
    overviewKeys: Object.keys(ov).filter((k) => !/module/i.test(k)),
    lawyers: overviewLawyers,
    pendingRegistrations,
    ledger: ledgerList,
    registeredUsers: usersList
  };
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    model: GEMINI_MODEL,
    adminBridge: isBridgeReady(),
    modes: ["dilek", "alp"],
    fullAdminExec: true,
    capabilities: ["lawyers-compact", "visitor-analytics", "full-admin"]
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
              "DİLEK (Ultrahukuk Tam Yönetim) modu aktif. Avukat hesapları, aktif/pasif işlemleri, web ziyaretçi takibi ve tüm admin komutları hazır.\nKişisel asistana dönmek için 'ALP' yazın.";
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

  if (pending.kind === "settings") {
    const result = await callUltrahukukAdmin("/api/bot-admin/settings", {
      method: "POST",
      body: pending.payload,
      actorPhone: cleanPhone
    });
    if (!result.ok) {
      return `[DİLEK] Ayar güncellenemedi: ${result.error || "Bilinmeyen hata"}`;
    }
    const summary = Object.entries(result.applied || pending.payload)
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
      .join(", ");
    return `[DİLEK] Ultrahukuk ayarı güncellendi (${summary}).`;
  }

  if (pending.kind === "exec") {
    const result = await callUltrahukukAdmin("/api/bot-admin/exec", {
      method: "POST",
      body: pending.payload,
      actorPhone: cleanPhone
    });
    if (!result.ok) {
      return `[DİLEK] İşlem başarısız (${pending.summary}): ${result.error || JSON.stringify(result.data || result).slice(0, 350)}`;
    }
    const detail = JSON.stringify(result.data ?? result).slice(0, 800);
    return `[DİLEK] İşlem tamamlandı (${pending.summary}).\nSonuç: ${detail}`;
  }

  return null;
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
        name: "ultrahukuk_get_web_visitors",
        description: "Admin panelindeki web takip programindan siteye kac kisinin giris yaptigi, toplam ziyaret, tekil ziyaretci, toplam islem ve sayfa dagilimi verilerini (/api/admin/ops-hub/visitor-analytics) getirir."
      },
      {
        name: "ultrahukuk_get_lawyers",
        description: "Tum avukat kullanici hesaplarini (ad soyad, e-posta, sicil, aktif/pasif/onay durumu, paket, abonelik, token) ve yeni kayitlari ayiklanmis net liste halinde getirir."
      },
      {
        name: "ultrahukuk_get_status",
        description: "Ultrahukuk sunucusunun anlik calisma durumunu, uptime, bellek, bakim modu ve duyuru bandini getirir."
      },
      {
        name: "ultrahukuk_get_audit",
        description: "Bot uzerinden yapilan son yonetim degisikliklerinin denetim kaydini getirir."
      },
      {
        name: "ultrahukuk_admin_read",
        description: "Diger Ultrahukuk admin GET rotalarini okur: /api/admin/system-telemetry, /api/admin/gemini-usage, /api/admin/agent-status, /api/admin/feature-flags, /api/admin/whitelist, /api/admin/packages, /api/admin/data-breach-incidents, /api/admin/audit-log, /api/admin/release-readiness, /api/admin/health.",
        parameters: {
          type: "OBJECT",
          properties: {
            path: {
              type: "STRING",
              description: "Okunacak /api/admin/... rotasi."
            }
          },
          required: ["path"]
        }
      },
      {
        name: "ultrahukuk_request_lawyer_update",
        description: "Bir avukat hesabini onaylamak (approve), aktif/pasif yapmak veya bilgilerini duzeltmek (status), token yuklemek (load_tokens) ya da silmek (delete) icin 4 haneli ONAY kodu olusturur. Once ultrahukuk_get_lawyers ile dogru lawyerId ve alan adlarini kontrol et.",
        parameters: {
          type: "OBJECT",
          properties: {
            lawyerId: { type: "STRING", description: "Avukatin gercek ID degeri." },
            action: { type: "STRING", description: "approve | status | load_tokens | delete" },
            patchJson: { type: "STRING", description: "status veya load_tokens islemi icin JSON govdesi." },
            summary: { type: "STRING", description: "Kullaniciya gosterilecek kisa Turkce islem ozeti." }
          },
          required: ["lawyerId", "action", "summary"]
        }
      },
      {
        name: "ultrahukuk_request_settings_update",
        description: "Bakim modunu (maintenanceMode) veya duyuru bandini (bannerMessage) degistirmek icin 4 haneli ONAY kodu olusturur.",
        parameters: {
          type: "OBJECT",
          properties: {
            maintenanceMode: { type: "BOOLEAN", description: "Bakim modu acik/kapali." },
            bannerMessage: { type: "STRING", description: "Duyuru bandi metni (temizlemek icin bos string)." }
          }
        }
      },
      {
        name: "ultrahukuk_request_admin_action",
        description: "Diger Ultrahukuk yazma/degisiklik admin rotalarini (POST/PUT/PATCH/DELETE) calistirmak icin 4 haneli ONAY kodu olusturur.",
        parameters: {
          type: "OBJECT",
          properties: {
            method: { type: "STRING", description: "POST, PUT, PATCH veya DELETE." },
            path: { type: "STRING", description: "Hedef /api/admin/... rotasi." },
            bodyJson: { type: "STRING", description: "Opsiyonel JSON govdesi." },
            summary: { type: "STRING", description: "Kisa Turkce islem ozeti." }
          },
          required: ["method", "path", "summary"]
        }
      }
    ]
  }
];

async function executeAdminTool(name, args, cleanPhone) {
  if (name === "ultrahukuk_get_web_visitors") {
    const res = await callUltrahukukAdmin("/api/bot-admin/exec", {
      method: "POST",
      body: { method: "GET", path: "/api/admin/ops-hub/visitor-analytics" },
      actorPhone: cleanPhone
    });
    return trimToolResult(res);
  }
  if (name === "ultrahukuk_get_lawyers") {
    const [overview, ledger, users] = await Promise.all([
      callUltrahukukAdmin("/api/bot-admin/exec", {
        method: "POST",
        body: { method: "GET", path: "/api/admin/master-v41/overview" },
        actorPhone: cleanPhone
      }),
      callUltrahukukAdmin("/api/bot-admin/exec", {
        method: "POST",
        body: { method: "GET", path: "/api/admin/lawyers/usage-and-cost-ledger" },
        actorPhone: cleanPhone
      }),
      callUltrahukukAdmin("/api/bot-admin/exec", {
        method: "POST",
        body: { method: "GET", path: "/api/admin/users" },
        actorPhone: cleanPhone
      })
    ]);
    const compact = extractCompactLawyers(
      overview?.data ?? overview,
      ledger?.data ?? ledger,
      users?.data ?? users
    );
    return trimToolResult(compact);
  }
  if (name === "ultrahukuk_get_status") {
    return trimToolResult(await callUltrahukukAdmin("/api/bot-admin/status", { actorPhone: cleanPhone }));
  }
  if (name === "ultrahukuk_get_audit") {
    return trimToolResult(await callUltrahukukAdmin("/api/bot-admin/audit", { actorPhone: cleanPhone }));
  }
  if (name === "ultrahukuk_admin_read") {
    const targetPath = String(args?.path || "").trim();
    if (!targetPath.startsWith("/api/admin/")) {
      return { ok: false, error: "Rota /api/admin/ ile baslamalidir." };
    }
    const res = await callUltrahukukAdmin("/api/bot-admin/exec", {
      method: "POST",
      body: { method: "GET", path: targetPath },
      actorPhone: cleanPhone
    });
    return trimToolResult(res);
  }
  if (name === "ultrahukuk_request_lawyer_update") {
    const lawyerId = encodeURIComponent(String(args?.lawyerId || "").trim());
    const action = String(args?.action || "").toLowerCase().trim();
    const summary = String(args?.summary || `Avukat islemi (${action})`).trim();
    if (!lawyerId) return { ok: false, error: "lawyerId gerekli." };

    let method = "POST";
    let path = "";
    let body;

    if (args?.patchJson && String(args.patchJson).trim()) {
      try {
        body = JSON.parse(String(args.patchJson));
      } catch {
        return { ok: false, error: "patchJson gecerli JSON degil." };
      }
    }

    if (action === "approve") {
      method = "POST";
      path = `/api/admin/lawyers/${lawyerId}/approve`;
    } else if (action === "status") {
      method = "PUT";
      path = `/api/admin/lawyers/${lawyerId}/status`;
    } else if (action === "load_tokens") {
      method = "POST";
      path = `/api/admin/lawyers/${lawyerId}/load-tokens`;
    } else if (action === "delete") {
      method = "DELETE";
      path = `/api/admin/lawyers/${lawyerId}`;
    } else {
      return { ok: false, error: "Gecersiz action: approve, status, load_tokens veya delete olmali." };
    }

    const code = String(crypto.randomInt(1000, 10000));
    pendingActions.set(cleanPhone, {
      kind: "exec",
      code,
      payload: { method, path, ...(body !== undefined ? { body } : {}) },
      summary,
      expiresAt: Date.now() + PENDING_TTL_MS
    });
    return {
      ok: true,
      confirmationRequired: true,
      confirmationCode: code,
      summary,
      instruction: `Kullaniciya '${summary}' islemini ozetle ve 5 dk icinde 'ONAY ${code}' (veya 'IPTAL') yazmasini iste.`
    };
  }
  if (name === "ultrahukuk_request_settings_update") {
    const changes = {};
    if (typeof args?.maintenanceMode === "boolean") changes.maintenanceMode = args.maintenanceMode;
    if (typeof args?.bannerMessage === "string") changes.bannerMessage = args.bannerMessage.trim().slice(0, 500);
    if (Object.keys(changes).length === 0) {
      return { ok: false, error: "Guncellenecek gecerli alan belirtilmedi." };
    }
    const code = String(crypto.randomInt(1000, 10000));
    pendingActions.set(cleanPhone, {
      kind: "settings",
      code,
      payload: changes,
      summary: "Ayar guncellemesi",
      expiresAt: Date.now() + PENDING_TTL_MS
    });
    return {
      ok: true,
      confirmationRequired: true,
      confirmationCode: code,
      pendingChanges: changes,
      instruction: `Kullaniciya degisikligi ozetle ve 5 dk icinde 'ONAY ${code}' (veya 'IPTAL') yazmasini iste.`
    };
  }
  if (name === "ultrahukuk_request_admin_action") {
    const method = String(args?.method || "").toUpperCase();
    const targetPath = String(args?.path || "").trim();
    const summary = String(args?.summary || `${method} ${targetPath}`).trim();
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      return { ok: false, error: "Sadece POST, PUT, PATCH veya DELETE desteklenir." };
    }
    if (!targetPath.startsWith("/api/admin/")) {
      return { ok: false, error: "Rota /api/admin/ ile baslamalidir." };
    }
    let parsedBody;
    if (args?.bodyJson && String(args.bodyJson).trim()) {
      try {
        parsedBody = JSON.parse(String(args.bodyJson));
      } catch {
        return { ok: false, error: "bodyJson gecerli bir JSON degil." };
      }
    }
    const code = String(crypto.randomInt(1000, 10000));
    pendingActions.set(cleanPhone, {
      kind: "exec",
      code,
      payload: { method, path: targetPath, ...(parsedBody !== undefined ? { body: parsedBody } : {}) },
      summary,
      expiresAt: Date.now() + PENDING_TTL_MS
    });
    return {
      ok: true,
      confirmationRequired: true,
      confirmationCode: code,
      summary,
      instruction: `Kullaniciya '${summary}' islemini ozetle ve 5 dk icinde 'ONAY ${code}' (veya 'IPTAL') yazmasini iste.`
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
    ? "Sen DİLEK'sin — Ultrahukuk uygulamasının tam yetkili yönetici asistanısın. Kısa, net, operasyonel Türkçe yanıt ver. Yanıtlarında asla teknik araç/fonksiyon adı yazma. Web takip/giriş sayıları için ultrahukuk_get_web_visitors; avukat hesapları, yeni kayıtlar ve aktif/pasif durumları için ultrahukuk_get_lawyers kullan ve gerçek avukat adlarını, e-posta/sicil ve durumlarını madde madde listele. Bir avukatı onaylamak, aktif/pasif yapmak veya düzeltmek için önce gerçek ID'yi bul, ardından ultrahukuk_request_lawyer_update ile 4 haneli ONAY kodu üretip özetle."
    : "Sen ALP'sin — kullanıcının kişisel WhatsApp asistanısın. Doğal, yardımsever ve öz Türkçe yanıt ver. Ultrahukuk yönetim komutları bu modda çalışmaz; kullanıcı Ultrahukuk işlemi isterse 'DİLEK' yazarak yönetim moduna geçebileceğini hatırlat.";

  const basePayload = {
    contents,
    systemInstruction: { parts: [{ text: systemText }] },
    ...(enableTools ? { tools: ADMIN_TOOLS } : {})
  };

  let runningContents = [...contents];

  for (let step = 0; step < 3; step++) {
    const data = await callGeminiApi({ ...basePayload, contents: runningContents });
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const fnCallPart = parts.find((p) => p.functionCall);

    if (!fnCallPart || !enableTools) {
      const textPart = parts.find((p) => typeof p.text === "string");
      return textPart?.text || "Şu an yanıt üretemedim, lütfen tekrar deneyin.";
    }

    const { name, args } = fnCallPart.functionCall;
    const toolResult = await executeAdminTool(name, args || {}, cleanPhone);

    runningContents = [
      ...runningContents,
      { role: "model", parts },
      {
        role: "user",
        parts: [{ functionResponse: { name, response: toolResult } }]
      }
    ];
  }

  return "İşlem tamamlandı.";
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
  const safeBody = String(body || "").slice(0, 3900);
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
      text: { body: safeBody }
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