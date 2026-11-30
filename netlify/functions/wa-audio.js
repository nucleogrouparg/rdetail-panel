// Sirve, bajo demanda, el audio de un mensaje de WhatsApp (nota de voz de un
// cliente) para poder escucharlo desde el CRM. No se guarda nada acá: cada
// vez que se pide se le vuelve a preguntar a Evolution por ese mismo
// mensaje (igual que bajarAudio() en rdetail-bot/src/_comun.js). Si Evolution
// ya no lo tiene cacheado (pasó mucho tiempo), devuelve 404.
//
// Un <audio src="..."> no puede mandar el header Authorization, así que acá
// el token de sesión viaja como query param ("tok") en vez de header.
const { settings, verify, json } = require("./_lib");

exports.handler = async (event) => {
  if (event.httpMethod !== "GET") return json(405, { error: "method" });
  const s = settings();
  if (!s) return json(503, { error: "not_configured" });
  const q = event.queryStringParameters || {};
  if (!verify(s, "Bearer " + (q.tok || ""))) return json(401, { error: "auth" });
  if (!s.evolutionUrl || !s.evolutionApiKey) return json(503, { error: "wa_not_configured" });
  const id = String(q.id || "").trim();
  if (!id || id.length > 100) return json(400, { error: "missing_id" });
  try {
    const r = await fetch(`${s.evolutionUrl}/chat/getBase64FromMediaMessage/${s.evolutionInstancia}`, {
      method: "POST",
      headers: { apikey: s.evolutionApiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { key: { id } }, convertToMp4: false }),
    });
    if (!r.ok) return json(r.status === 404 ? 404 : 502, { error: "evolution_" + r.status });
    const j = await r.json();
    const b64 = j && (j.base64 || j.media);
    if (!b64) return json(404, { error: "no_media" });
    const mime = (j && j.mimetype) || "audio/ogg";
    return { statusCode: 200, headers: { "Content-Type": mime, "Cache-Control": "private, max-age=600" }, body: b64, isBase64Encoded: true };
  } catch (e) {
    return json(502, { error: "wa_audio_error", detail: String(e.message || e) });
  }
};
