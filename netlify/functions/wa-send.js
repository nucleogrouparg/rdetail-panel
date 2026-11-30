// Manda un mensaje de WhatsApp desde el panel, por el mismo numero/instancia
// de Evolution que ya usa el bot de RDETAIL (ver rdetail-bot/src/_comun.js).
const { settings, verify, json } = require("./_lib");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "method" });
  const s = settings();
  if (!s) return json(503, { error: "not_configured" });
  if (!verify(s, event.headers.authorization || event.headers.Authorization)) return json(401, { error: "auth" });
  if (!s.evolutionUrl || !s.evolutionApiKey) return json(503, { error: "wa_not_configured" });
  let p;
  try { p = JSON.parse(event.body || "{}"); } catch (e) { return json(400, { error: "bad_json" }); }
  const phone = String(p.phone || "").replace(/\D/g, ""), text = String(p.text || "").trim().slice(0, 1000);
  if (!phone || !text) return json(400, { error: "missing_fields" });
  try {
    const r = await fetch(`${s.evolutionUrl}/message/sendText/${s.evolutionInstancia}`, {
      method: "POST",
      headers: { apikey: s.evolutionApiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ number: phone + "@s.whatsapp.net", text }),
    });
    const j = await r.json();
    if (!r.ok) return json(502, { error: "wa_send_failed", detail: j });
    return json(200, { ok: true, mid: (j && j.key && j.key.id) || "" });
  } catch (e) {
    return json(502, { error: "wa_send_error", detail: String(e.message || e) });
  }
};
