// TEMPORAL: solo para la migracion a Supabase (ver conversacion). Devuelve
// las filas crudas de la planilla (coleccion|id|json|modificado) tal cual
// estan, sin el post-procesado de sync.js que pierde el id de las filas que
// no lo traen adentro del JSON (wa_messages, ig_messages, etc). Borrar este
// archivo despues de migrar.
const { settings, verify, json, sheetRows } = require("./_lib");

exports.handler = async (event) => {
  const s = settings();
  if (!s) return json(503, { error: "not_configured" });
  if (!verify(s, event.headers.authorization || event.headers.Authorization)) return json(401, { error: "auth" });
  try {
    const rows = await sheetRows(s);
    return json(200, { ok: true, rows });
  } catch (e) {
    return json(502, { error: "sheet_unavailable", detail: String(e.message || e) });
  }
};
