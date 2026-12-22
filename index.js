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
