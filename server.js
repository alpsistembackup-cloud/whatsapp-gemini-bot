import "dotenv/config";
import crypto from "crypto";
import express from "express";

const app = express();
app.use(express.json());

const {
  PORT = 3000,
  GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-3.5-flash-lite",
  GEMINI_TTS_MODEL = "gemini-2.5-flash-preview-tts",
  GEMINI_TTS_VOICE_DILEK = "Aoede",
  GEMINI_TTS_VOICE_ALP = "Puck",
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

function sanitizeRecord(item) {
  if (!item || typeof item !== "object") return item;
  const out = {};
  for (const [k, v] of Object.entries(item)) {
    if (/password|hash|secret|tokenKey|privateKey/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function toArray(val) {
  if (Array.isArray(val)) return val;
  if (!val || typeof val !== "object") return [];
  for (const key of ["lawyers", "users", "rows", "items", "entries", "records", "logs", "data"]) {
    if (Array.isArray(val[key])) return val[key];
  }
  return [];
}

function matchesQuery(item, terms) {
  const text = JSON.stringify(item || "").toLowerCase();
  return terms.some((t) => t.length >= 2 && text.includes(t));
}

function classifyAccount(raw) {
  const str = (v) => String(v ?? "").trim().toUpperCase();
  const lifecycle = str(raw.lifecycleStatus ?? raw.accountStatus ?? raw.status);
  const approval = str(raw.approvalStatus);
  const payment = str(raw.paymentStatus ?? raw.subscriptionStatus);
  const isActiveFlag = raw.isActive ?? raw.active;
  const approvedFlag = raw.approved ?? raw.isApproved;
  const remainingTokens =
    typeof raw.remainingTokens === "number"
      ? raw.remainingTokens
      : typeof raw.tokenBalance === "number"
        ? raw.tokenBalance
        : null;
  const quota =
    typeof raw.monthlyTokenQuota === "number"
      ? raw.monthlyTokenQuota
      : typeof raw.totalLoadedTokens === "number"
        ? raw.totalLoadedTokens
        : null;
  const expiryRaw = raw.subscriptionEnd ?? raw.expiresAt;
  const expiryMs = typeof expiryRaw === "string" && expiryRaw.trim() ? Date.parse(expiryRaw) : NaN;
  const isExpired = !Number.isNaN(expiryMs) && expiryMs < Date.now();

  if (
    isActiveFlag === false ||
    /PASSIVE|PASIF|SUSPENDED|DISABLED|INACTIVE|BLOCKED|DEACTIVATED|BANNED/.test(lifecycle)
  ) {
    return { unifiedStatus: "Pasife Alınmış", statusReason: lifecycle || "Hesap pasife alınmış" };
  }

  const needsApproval =
    approvedFlag === false ||
    /PENDING|AWAITING|UNAPPROVED|WAITING/.test(approval) ||
    /PENDING|AWAITING/.test(lifecycle);
  const needsPayment = /AWAITING_PAYMENT|UNPAID|PENDING_PAYMENT|PAYMENT_REQUIRED/.test(payment);
  if (needsApproval || needsPayment) {
    const reasons = [];
    if (needsApproval) reasons.push("Hesap Onayı Bekliyor");
    if (needsPayment) reasons.push("Ödeme Onayı Bekliyor (" + payment + ")");
    return { unifiedStatus: "Onay Bekliyor", statusReason: reasons.join(" · ") };
  }

  const quotaDepleted = remainingTokens !== null && remainingTokens <= 0 && (quota === null || quota > 0);
  if (quotaDepleted || isExpired) {
    return {
      unifiedStatus: "Kullanım Kotası Bitmiş",
      statusReason: isExpired ? "Abonelik süresi dolmuş" : "Kalan kota 0"
    };
  }

  return { unifiedStatus: "Aktif", statusReason: "Onaylı, ödemesi tamam ve kotası aktif" };
}

function extractCompactLawyers(overviewData, ledgerData, usersData) {
  const ov = overviewData && typeof overviewData === "object" ? overviewData : {};
  const byKey = new Map();
  const mergeList = (list) => {
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const email = String(item.email || "").trim().toLowerCase();
      const id = String(item.lawyerId || item.id || item.userId || "").trim();
      const key = email || id;
      if (!key) continue;
      byKey.set(key, { ...(byKey.get(key) || {}), ...item });
    }
  };

  mergeList(toArray(usersData));
  mergeList(toArray(ov.lawyers ?? ov.data?.lawyers));
  mergeList(toArray(ledgerData));

  const accounts = [];
  for (const item of byKey.values()) {
    const cls = classifyAccount(item);
    accounts.push({
      ...compactRecord(item),
      paymentStatus: item.paymentStatus,
      approvalStatus: item.approvalStatus,
      lifecycleStatus: item.lifecycleStatus,
      remainingTokens: item.remainingTokens ?? item.tokenBalance,
      unifiedStatus: cls.unifiedStatus,
      statusReason: cls.statusReason
    });
  }

  return {
    ok: true,
    summaryCounts: {
      toplam: accounts.length,
      aktif: accounts.filter((a) => a.unifiedStatus === "Aktif").length,
      onayBekliyor: accounts.filter((a) => a.unifiedStatus === "Onay Bekliyor").length,
      pasifeAlinmis: accounts.filter((a) => a.unifiedStatus === "Pasife Alınmış").length,
      kullanimKotasiBitmis: accounts.filter((a) => a.unifiedStatus === "Kullanım Kotası Bitmiş").length
    },
    accounts
  };
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    model: GEMINI_MODEL,
    adminBridge: isBridgeReady(),
    modes: ["dilek", "alp"],
    fullAdminExec: true,
    capabilities: ["lawyers-compact", "lawyer-diagnostics", "visitor-analytics", "full-admin", "4digit-confirm", "unified-4state-status", "voice-in-out","whatsapp-live-call"]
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
  try {
    const _callEntries = Array.isArray(req.body?.entry) ? req.body.entry : [];
    for (const _e of _callEntries) {
      for (const _ch of (Array.isArray(_e?.changes) ? _e.changes : [])) {
        if (Array.isArray(_ch?.value?.calls) && _ch.value.calls.length > 0) {
          handleWhatsAppCallWebhook(_ch.value).catch((err) => console.error("[WA-CALL] Async hata:", err?.message || err));
        }
      }
    }
  } catch (err) {
    console.error("[WA-CALL] Parse hatasi:", err?.message || err);
  }
  res.sendStatus(200);

  let from = "";
  let userText = "";
  try {
    const message = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!message || (message.type !== "text" && message.type !== "audio")) return;

    from = message.from;
    const isVoiceInput = message.type === "audio";

    if (isVoiceInput) {
      const mediaId = message.audio?.id;
      if (!mediaId) return;
      const { buffer, mimeType } = await downloadWhatsAppMedia(mediaId);
      userText = await transcribeAudioWithGemini(buffer, mimeType);
      if (!userText) {
        await sendWhatsAppMessage(from, "Ses kaydınızı anlayamadım, lütfen tekrar gönderir misiniz?");
        return;
      }
      console.log("[SES->METIN]", from, userText);
    } else {
      userText = message.text?.body?.trim();
      if (!userText) return;
    }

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
              "DİLEK (Ultrahukuk Tam Yönetim) modu aktif. Avukat hesapları, hata teşhisi, aktif/pasif işlemleri, web ziyaretçi takibi ve tüm admin komutları hazır.\nKişisel asistana dönmek için 'ALP' yazın.";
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

    const wantsVoiceReply =
      isVoiceInput || /\bsesli\s+(yan[ıi]tla|oku|s[öo]yle|anlat|cevapla)\b/i.test(userText);
    if (wantsVoiceReply) {
      try {
        const mp3Buf = await synthesizeSpeechMp3(replyText, mode);
        if (mp3Buf && mp3Buf.length > 0) {
          await sendWhatsAppAudio(from, mp3Buf);
          console.log(`[SESLI-YANIT:${mode.toUpperCase()}]`, from, `${mp3Buf.length} byte`);
        }
      } catch (ttsErr) {
        console.error("[UYARI] Sesli yanit gonderilemedi (metin iletildi):", ttsErr.message);
      }
    }

    console.log(`[YANIT:${mode.toUpperCase()}]`, from, replyText);
    await logToSheet({
      from,
      userText: isVoiceInput ? `[SES] ${userText}` : userText,
      replyText,
      status: "Başarılı"
    });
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

  if (/^(iptal|İPTAL|cancel)[.,!?\s]*$/i.test(userText.trim())) {
    pendingActions.delete(cleanPhone);
    return "Bekleyen Ultrahukuk yönetim işlemi iptal edildi.";
  }

  const cleanedConfirm = userText.replace(/[*_`~.,!?]/g, "").trim();
  const match = cleanedConfirm.match(/^(?:onay\s*[:,-]?\s*)?(\d\s*\d\s*\d\s*\d)$/i);
  if (!match) return null;

  const normalizedCode = match[1].replace(/\s+/g, "");
  if (normalizedCode !== pending.code) {
    return `Onay kodu eşleşmedi. İşlemi tamamlamak için sadece ${pending.code} yazın veya 'IPTAL' gönderin.`;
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

async function execAdminGet(path, actorPhone) {
  return await callUltrahukukAdmin("/api/bot-admin/exec", {
    method: "POST",
    body: { method: "GET", path },
    actorPhone
  });
}

const ADMIN_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "ultrahukuk_diagnose_lawyer",
        description: "Belirli bir avukatin/kullanicinin neden hata aldigini, hesap detaylarini (abonelik suresi, donanim kilidi, onay/aktif durumu, token/kota bakiyesi, beyaz liste, Gemini kullanimi, denetim gunlugu ve sistem durumu) tek seferde derinlemesine inceler.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Avukatin adi, e-postasi, sicil numarasi veya ID'si (ornegin 'Osman Turgut 8109 av.osmanturgut@gmail.com')."
            }
          },
          required: ["query"]
        }
      },
      {
        name: "ultrahukuk_get_web_visitors",
        description: "Admin panelindeki web takip programindan siteye kac kisinin giris yaptigi, toplam ziyaret, tekil ziyaretci, toplam islem ve sayfa dagilimi verilerini getirir."
      },
      {
        name: "ultrahukuk_get_lawyers",
        description: "Tum avukat kullanici hesaplarini (ad soyad, e-posta, sicil, aktif/pasif/onay durumu, paket, abonelik, token) ve yeni kayitlari net liste halinde getirir."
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
            path: { type: "STRING", description: "Okunacak /api/admin/... rotasi." }
          },
          required: ["path"]
        }
      },
      {
        name: "ultrahukuk_request_lawyer_update",
        description: "Bir avukat hesabini onaylamak (approve), aktif/pasif yapmak veya bilgilerini duzeltmek (status), token yuklemek (load_tokens) ya da silmek (delete) icin 4 haneli ONAY kodu olusturur.",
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
            bannerMessage: { type: "STRING", description: "Duyuru bandi metni." }
          }
        }
      },
      {
        name: "ultrahukuk_request_admin_action",
        description: "Diger Ultrahukuk yazma/degisiklik admin rotalarini (POST/PUT/PATCH/DELETE) calistirmak icin 4 haneli ONAY kodu olusturur (ornegin extend-subscription, reset-hardware, whitelist, payments/:id/verify).",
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
  if (name === "ultrahukuk_diagnose_lawyer") {
    const queryStr = String(args?.query || "").trim().toLowerCase();
    const terms = queryStr.split(/[\s,|;:()]+/).map((t) => t.trim()).filter((t) => t.length >= 2);

    const [usersRes, overviewRes, ledgerRes, geminiRes, auditRes, whitelistRes, telemetryRes] =
      await Promise.all([
        execAdminGet("/api/admin/users", cleanPhone),
        execAdminGet("/api/admin/master-v41/overview", cleanPhone),
        execAdminGet("/api/admin/lawyers/usage-and-cost-ledger", cleanPhone),
        execAdminGet("/api/admin/gemini-usage", cleanPhone),
        execAdminGet("/api/admin/audit-log", cleanPhone),
        execAdminGet("/api/admin/whitelist", cleanPhone),
        execAdminGet("/api/admin/system-telemetry", cleanPhone)
      ]);

    const users = toArray(usersRes?.data ?? usersRes).filter((u) => matchesQuery(u, terms)).map(sanitizeRecord);
    const ov = overviewRes?.data ?? overviewRes ?? {};
    const ovLawyers = toArray(ov.lawyers ?? ov.data?.lawyers).filter((l) => matchesQuery(l, terms)).map(sanitizeRecord);
    const ledger = toArray(ledgerRes?.data ?? ledgerRes).filter((l) => matchesQuery(l, terms)).map(sanitizeRecord);
    const geminiUsage = toArray(geminiRes?.data ?? geminiRes).filter((g) => matchesQuery(g, terms)).slice(0, 15);
    const allAudit = toArray(auditRes?.data ?? auditRes);
    const matchingAudit = allAudit.filter((a) => matchesQuery(a, terms)).slice(0, 15);
    const recentErrors = allAudit
      .filter((a) => /hata|error|fail|red|engell|401|403|429|500|503|limit|kota|expired/i.test(JSON.stringify(a)))
      .slice(0, 10);
    const whitelistMatch = toArray(whitelistRes?.data ?? whitelistRes).filter((w) => matchesQuery(w, terms));

    return trimToolResult({
      ok: true,
      query: args?.query,
      matchedUsers: users,
      matchedOverviewLawyers: ovLawyers,
      matchedLedger: ledger,
      matchedWhitelist: whitelistMatch,
      matchedGeminiUsage: geminiUsage,
      matchedAuditLogs: matchingAudit,
      recentSystemErrorLogs: recentErrors,
      systemTelemetry: telemetryRes?.data ?? telemetryRes
    });
  }

  if (name === "ultrahukuk_get_web_visitors") {
    return trimToolResult(await execAdminGet("/api/admin/ops-hub/visitor-analytics", cleanPhone));
  }

  if (name === "ultrahukuk_get_lawyers") {
    const [overview, ledger, users] = await Promise.all([
      execAdminGet("/api/admin/master-v41/overview", cleanPhone),
      execAdminGet("/api/admin/lawyers/usage-and-cost-ledger", cleanPhone),
      execAdminGet("/api/admin/users", cleanPhone)
    ]);
    return trimToolResult(
      extractCompactLawyers(overview?.data ?? overview, ledger?.data ?? ledger, users?.data ?? users)
    );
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
    return trimToolResult(await execAdminGet(targetPath, cleanPhone));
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
      instruction: `Kullaniciya '${summary}' islemini ozetle ve 5 dk icinde sadece 4 haneli kodu (${code}) yazmasini (iptal icin IPTAL) iste. Yildiz veya ONAY kelimesi zorunlu degil.`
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
      instruction: `Kullaniciya degisikligi ozetle ve 5 dk icinde sadece 4 haneli kodu (${code}) yazmasini (iptal icin IPTAL) iste. Yildiz veya ONAY kelimesi zorunlu degil.`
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
      instruction: `Kullaniciya '${summary}' islemini ozetle ve 5 dk icinde sadece 4 haneli kodu (${code}) yazmasini (iptal icin IPTAL) iste. Yildiz veya ONAY kelimesi zorunlu degil.`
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
    ? "Sen DİLEK'sin — Ultrahukuk uygulamasının tam yetkili yönetici asistanısın. Kısa, net, operasyonel Türkçe yanıt ver. Yanıtlarında asla teknik araç/fonksiyon adı yazma. Bir avukatın neden hata aldığı veya hesap detayı sorulursa ultrahukuk_diagnose_lawyer kullan; bulduğun gerçek verileri (abonelik tarihi, donanım kilidi, token/kota, beyaz liste, log kayıtları, sistem telemetrisi) somut şekilde raporla ve çözüm öner. Web takip için ultrahukuk_get_web_visitors; avukat listesi için ultrahukuk_get_lawyers kullan ve her kullanıcıyı mutlaka 4 standart kategoriye göre (Aktif, Onay Bekliyor, Pasife Alınmış, Kullanım Kotası Bitmiş) unifiedStatus + statusReason alanlarıyla gruplayarak raporla. Bir avukatın hesap veya abonelik ödemesini manuel onaylamak için ASLA /api/admin/payments/:id/verify kullanma; bunun yerine ultrahukuk_request_lawyer_update aracını action=status ve patchJson={\"paymentStatus\":\"MANUAL_APPROVED\",\"approvalStatus\":\"APPROVED\",\"lifecycleStatus\":\"ACTIVE\"} ile kullan. /api/admin/payments/:id/verify sadece bekleyen ek token siparişleri içindir."
    : "Sen ALP'sin — kullanıcının kişisel WhatsApp asistanısın. Doğal, yardımsever ve öz Türkçe yanıt ver. Ultrahukuk yönetim komutları bu modda çalışmaz; kullanıcı Ultrahukuk işlemi isterse 'DİLEK' yazarak yönetim moduna geçebileceğini hatırlat.";

  const basePayload = {
    contents,
    systemInstruction: { parts: [{ text: systemText }] },
    ...(enableTools ? { tools: ADMIN_TOOLS } : {})
  };

  let runningContents = [...contents];

  for (let step = 0; step < 6; step++) {
    const data = await callGeminiApi({ ...basePayload, contents: runningContents });
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const fnCallParts = parts.filter((p) => p.functionCall);

    if (fnCallParts.length === 0 || !enableTools) {
      const textPart = parts.find((p) => typeof p.text === "string");
      return textPart?.text || "Şu an yanıt üretemedim, lütfen tekrar deneyin.";
    }

    const toolResponses = await Promise.all(
      fnCallParts.map(async (p) => {
        const { name, args } = p.functionCall;
        const toolResult = await executeAdminTool(name, args || {}, cleanPhone);
        return { functionResponse: { name, response: toolResult } };
      })
    );

    runningContents = [
      ...runningContents,
      { role: "model", parts },
      { role: "user", parts: toolResponses }
    ];
  }

  // Son guvenlik ozeti (arac cagrisi olmadan)
  const finalData = await callGeminiApi({
    contents: [
      ...runningContents,
      { role: "user", parts: [{ text: "Toplanan verilere gore kullaniciya net ve kisa Turkce ozet ver." }] }
    ],
    systemInstruction: { parts: [{ text: systemText }] }
  });
  const finalParts = finalData?.candidates?.[0]?.content?.parts || [];
  const finalText = finalParts.find((p) => typeof p.text === "string")?.text;
  return finalText || "Veriler toplandı ancak özet üretilemedi, lütfen tekrar deneyin.";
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

async function downloadWhatsAppMedia(mediaId) {
  const metaRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}`, {
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }
  });
  if (!metaRes.ok) {
    throw new Error(`WhatsApp medya bilgisi alinamadi: ${metaRes.status}`);
  }
  const meta = await metaRes.json();
  if (!meta?.url) throw new Error("WhatsApp medya URL bos.");

  const fileRes = await fetch(meta.url, {
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }
  });
  if (!fileRes.ok) {
    throw new Error(`WhatsApp medya indirilemedi: ${fileRes.status}`);
  }
  const arrayBuf = await fileRes.arrayBuffer();
  const mimeType = String(meta.mime_type || "audio/ogg").split(";")[0].trim();
  return { buffer: Buffer.from(arrayBuf), mimeType };
}

async function transcribeAudioWithGemini(buffer, mimeType) {
  const data = await callGeminiApi({
    contents: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: mimeType || "audio/ogg",
              data: buffer.toString("base64")
            }
          },
          {
            text: "Bu ses kaydini birebir Turkce metne cevir. Sadece konusulan metni yaz, ekstra aciklama ekleme. 4 haneli onay kodlarini rakam olarak yaz (ornek: 9992)."
          }
        ]
      }
    ]
  });
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts.find((p) => typeof p.text === "string")?.text || "";
  return text.trim();
}

function cleanTextForSpeech(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, "bağlantı")
    .replace(/[*_`~#]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 650);
}

async function pcmToMp3(pcmBuffer, sampleRate = 24000) {
  const lameMod = await import("@breezystack/lamejs");
  const Mp3Encoder = lameMod.Mp3Encoder || lameMod.default?.Mp3Encoder;
  if (!Mp3Encoder) throw new Error("Mp3Encoder yuklenemedi.");

  const aligned = Buffer.from(pcmBuffer);
  const sampleCount = Math.floor(aligned.byteLength / 2);
  const samples = new Int16Array(aligned.buffer, aligned.byteOffset, sampleCount);

  const encoder = new Mp3Encoder(1, sampleRate, 64);
  const chunks = [];
  const blockSize = 1152;

  for (let i = 0; i < samples.length; i += blockSize) {
    const slice = samples.subarray(i, i + blockSize);
    const mp3buf = encoder.encodeBuffer(slice);
    if (mp3buf.length > 0) chunks.push(Buffer.from(mp3buf));
  }
  const endBuf = encoder.flush();
  if (endBuf.length > 0) chunks.push(Buffer.from(endBuf));
  return Buffer.concat(chunks);
}

async function synthesizeSpeechMp3(replyText, mode) {
  const spoken = cleanTextForSpeech(replyText);
  if (!spoken) return null;

  const voiceName = mode === "dilek" ? GEMINI_TTS_VOICE_DILEK : GEMINI_TTS_VOICE_ALP;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: `Doğal, net ve profesyonel Türkçe ile oku: ${spoken}` }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName }
          }
        }
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini TTS hatasi: ${res.status} - ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const audioPart = parts.find((p) => p.inlineData?.data);
  if (!audioPart?.inlineData?.data) {
    throw new Error("Gemini TTS ses verisi dondurmedi.");
  }

  const rawBuf = Buffer.from(audioPart.inlineData.data, "base64");
  const mime = String(audioPart.inlineData.mimeType || "audio/L16;rate=24000");
  if (/audio\/mpeg/i.test(mime)) return rawBuf;

  const rateMatch = mime.match(/rate=(\d+)/i);
  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
  return await pcmToMp3(rawBuf, sampleRate);
}

async function sendWhatsAppAudio(to, mp3Buffer) {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", "audio/mpeg");
  form.append("file", new Blob([mp3Buffer], { type: "audio/mpeg" }), "yanit.mp3");

  const uploadUrl = `https://graph.facebook.com/v21.0/${WHATSAPP_PHONE_NUMBER_ID}/media`;
  const uploadRes = await fetch(uploadUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` },
    body: form
  });
  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    throw new Error(`WhatsApp medya yukleme hatasi: ${uploadRes.status} - ${errText}`);
  }
  const uploadData = await uploadRes.json();
  if (!uploadData?.id) throw new Error("WhatsApp medya ID alinamadi.");

  const msgUrl = `https://graph.facebook.com/v21.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const msgRes = await fetch(msgUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "audio",
      audio: { id: uploadData.id }
    })
  });
  if (!msgRes.ok) {
    const errText = await msgRes.text();
    throw new Error(`WhatsApp ses gonderme hatasi: ${msgRes.status} - ${errText}`);
  }
}


// === LIVEKIT VOICE AGENT READ-ONLY OVERVIEW TOOL (AUTO-ADDED) ===
app.get("/api/livekit/dilek-overview", async (req, res) => {
  try {
    const provided = String(req.headers["x-bot-admin-secret"] || "").trim();
    const expected = String(typeof ASISTAN_BOT_ADMIN_SECRET !== "undefined" ? ASISTAN_BOT_ADMIN_SECRET : (process.env.ASISTAN_BOT_ADMIN_SECRET || "")).trim();
    if (!expected || !provided || provided !== expected) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const [lawyersRes, statusRes] = await Promise.allSettled([
      execAdminGet("/api/admin/lawyers", "livekit-voice"),
      callUltrahukukAdmin("/api/bot-admin/status", { actorPhone: "livekit-voice" }),
    ]);

    const rawLawyers =
      lawyersRes.status === "fulfilled"
        ? (Array.isArray(lawyersRes.value?.lawyers)
            ? lawyersRes.value.lawyers
            : Array.isArray(lawyersRes.value?.data?.lawyers)
              ? lawyersRes.value.data.lawyers
              : Array.isArray(lawyersRes.value?.data)
                ? lawyersRes.value.data
                : Array.isArray(lawyersRes.value)
                  ? lawyersRes.value
                  : [])
        : [];

    const counts = { aktif: 0, onayBekliyor: 0, pasifeAlinmis: 0, kotasiBitmis: 0, toplam: rawLawyers.length };
    const summaryList = rawLawyers.map((u) => {
      let bucket = "aktif";
      if (typeof classifyAccount === "function") {
        const c = classifyAccount(u);
        const key = String(c?.key || c?.status || c || "").toLowerCase();
        if (key.includes("pending") || key.includes("onay")) bucket = "onayBekliyor";
        else if (key.includes("passive") || key.includes("pasif") || key.includes("suspend") || key.includes("reject")) bucket = "pasifeAlinmis";
        else if (key.includes("quota") || key.includes("kota") || key.includes("exhaust")) bucket = "kotasiBitmis";
        else bucket = "aktif";
      } else {
        const st = String(u?.status || u?.accountStatus || "").toUpperCase();
        const ap = String(u?.approvalStatus || "").toUpperCase();
        const remTok = Number(u?.remainingTokens ?? u?.tokenBalance ?? 1);
        const remDays = Number(u?.daysRemaining ?? 1);
        if (ap === "PENDING" || st === "PENDING") bucket = "onayBekliyor";
        else if (st === "SUSPENDED" || st === "PASSIVE" || st === "INACTIVE" || ap === "REJECTED") bucket = "pasifeAlinmis";
        else if (remTok <= 0 || remDays <= 0) bucket = "kotasiBitmis";
        else bucket = "aktif";
      }
      counts[bucket] += 1;
      return {
        adSoyad: u?.fullName || u?.name || u?.email || "Bilinmiyor",
        durum: bucket,
        paket: u?.planName || u?.subscriptionTier || u?.plan || "-",
        kalanGun: u?.daysRemaining ?? null,
        kalanToken: u?.remainingTokens ?? null,
      };
    });

    return res.json({
      ok: true,
      kaynak: "Ultra Hukuk Canli Veritabani",
      guncellemeZamani: new Date().toISOString(),
      kullaniciOzet: counts,
      avukatlar: summaryList,
      sistemDurumu: statusRes.status === "fulfilled" ? statusRes.value : { ok: false },
    });
  } catch (err) {
    console.error("[LIVEKIT-TOOL] Hata:", err?.message || err);
    return res.status(500).json({ ok: false, error: "Veri alinamadi" });
  }
});

app.listen(PORT, () => {
  console.log(`[READY] WhatsApp-Gemini Webhook portu: ${PORT}`);
});

// === LIVEKIT WHATSAPP CALLING CONNECTOR (AUTO-ADDED) ===
async function handleWhatsAppCallWebhook(value) {
  const calls = Array.isArray(value?.calls) ? value.calls : [];
  if (!calls.length) return;

  const lkUrl = (process.env.LIVEKIT_URL || "").trim();
  const lkKey = (process.env.LIVEKIT_API_KEY || "").trim();
  const lkSecret = (process.env.LIVEKIT_API_SECRET || "").trim();
  const lkAgent = (process.env.LIVEKIT_AGENT_NAME || "").trim();
  const waToken = (process.env.WHATSAPP_TOKEN || "").trim();
  const waPhoneId = (value?.metadata?.phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
  const waApiVer = (process.env.WHATSAPP_CALL_API_VERSION || "24.0").trim();

  if (!lkUrl || !lkKey || !lkSecret) {
    console.error("[WA-CALL] LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET eksik.");
    return;
  }

  const sdk = await import("livekit-server-sdk");
  const { LiveKitAPI, RoomAgentDispatch } = sdk;
  const api = new LiveKitAPI({ url: lkUrl, apiKey: lkKey, apiSecret: lkSecret });

  let userInitiatedReason = 2;
  try {
    const proto = await import("@livekit/protocol");
    if (proto?.DisconnectWhatsAppCallRequest_DisconnectReason?.USER_INITIATED !== undefined) {
      userInitiatedReason = proto.DisconnectWhatsAppCallRequest_DisconnectReason.USER_INITIATED;
    }
  } catch {}

  const contacts = Array.isArray(value?.contacts) ? value.contacts : [];
  const callerName = contacts[0]?.profile?.name || "WhatsApp Arayan";

  for (const call of calls) {
    const callId = call?.id;
    const ev = (call?.event || "").toLowerCase();
    const fromDigits = String(call?.from || "unknown").replace(/\D+/g, "") || "unknown";

    try {
      if (ev === "connect" && call?.session?.sdp) {
        const opts = {
          whatsappPhoneNumberId: waPhoneId,
          whatsappApiKey: waToken,
          whatsappCloudApiVersion: waApiVer,
          whatsappCallId: callId,
          sdp: { type: "offer", sdp: call.session.sdp },
          participantIdentity: `wa-${fromDigits}`,
          participantName: callerName,
          roomName: `wa-call-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        };
        if (lkAgent) {
          opts.agents = [new RoomAgentDispatch({ agentName: lkAgent })];
        }
        const res = await api.connector.acceptWhatsAppCall(opts);
        console.log("[WA-CALL] Baglandi:", { callId, from: fromDigits, roomName: res?.roomName || opts.roomName, agent: lkAgent || "(default)" });
      } else if (ev === "terminate" && callId) {
        await api.connector.disconnectWhatsAppCall(callId, "", userInitiatedReason);
        console.log("[WA-CALL] Sonlandirildi:", { callId, from: fromDigits });
      } else {
        console.log("[WA-CALL] Diger arama olayi:", { callId, event: ev, status: call?.status });
      }
    } catch (err) {
      console.error("[WA-CALL] Hata:", { callId, event: ev, message: err?.message || String(err) });
    }
  }
}