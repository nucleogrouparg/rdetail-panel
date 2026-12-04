// TEMPORAL: lee la planilla vieja de Google directo (no via _lib.js, que ya
// apunta a Supabase) para comprobar que no haya quedado nada escrito ahi
// durante la ventana del cambio de backend. Borrar despues de usar.
const { settings, verify, google, json } = require("./_lib");

exports.handler = async (event) => {
  const s = settings();
  if (!s) return json(503, { error: "not_configured" });
  if (!verify(s, event.headers.authorization || event.headers.Authorization)) return json(401, { error: "auth" });
  const sheetId = process.env.SHEET_ID;
  if (!sheetId) return json(503, { error: "no_sheet_id" });
  try {
    const r = await google(s, "https://sheets.googleapis.com/v4/spreadsheets/" + sheetId + "/values/datos!A:D?majorDimension=ROWS");
    return json(200, { ok: true, rows: r.values || [] });
  } catch (e) {
    return json(502, { error: "sheet_unavailable", detail: String(e.message || e) });
  }
};
