// Guarda y devuelve todos los datos del panel en una planilla de Google (hoja "datos").
// Cada fila: colección | id | JSON del registro | última modificación
const { settings, verify, json, sheetApply, sheetRows, google } = require("./_lib");

const COLS = ["clients", "turnos", "ingresos", "gastos", "follow", "ig_conversations", "ig_messages", "ig_comments", "precios"];

function recordFrom(rows, col, id) {
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r[0] === col && r[1] === id) { try { return JSON.parse(r[2]); } catch (e) { return null; } }
  }
  return null;
}

function eventoBody(t, cli) {
  const nombre = (cli && cli.name) || "Cliente";
  const [hh, mm] = String(t.time || "09:00").split(":");
  const hhFin = String((parseInt(hh, 10) + 1) % 24).padStart(2, "0");
  return {
    summary: (t.estado === "pend" ? "SEÑA PENDIENTE: " : "") + nombre + " · " + (t.service || "Turno"),
    description: "Cliente: " + nombre + "\nServicio: " + (t.service || "") + "\nVehículo: " + (t.veh === "camioneta" ? "Camioneta" : "Auto") + (cli && cli.phone ? "\nTeléfono: " + cli.phone : ""),
    start: { dateTime: t.date + "T" + hh + ":" + mm + ":00", timeZone: "America/Argentina/Buenos_Aires" },
    end: { dateTime: t.date + "T" + hhFin + ":" + mm + ":00", timeZone: "America/Argentina/Buenos_Aires" },
  };
}

// Mantiene en Google Calendar un espejo de los turnos que carga el bot o el
// panel: crea el evento la primera vez, y lo ACTUALIZA en cada escritura
// posterior (fecha, servicio, "seña pendiente" → confirmada, etc.), asi no
// queda una version vieja mostrada para siempre apenas cambia algo. No toca
// los turnos que vienen de una entrada hecha A MANO en Google Calendar (nota
// "Del calendario de Google..."): esos los escribio el dueño con sus propias
// palabras, no son nuestros para pisarlos. Si algo falla -sin permiso de
// edicion todavia, el evento se borro del lado de Calendar, etc- el turno se
// guarda igual en la planilla.
async function sincronizarCalendario(s, ops, rows) {
  if (!s.calendarId) return;
  const existentes = {};
  for (let i = 1; i < rows.length; i++) { const r = rows[i]; if (r[0] && r[1]) existentes[r[0] + "|" + r[1]] = true; }
  for (const op of ops) {
    if (!op || op.c !== "turnos" || !op.d) continue;
    const t = op.d, esNuevo = !existentes["turnos|" + op.id];
    const viejo = esNuevo ? null : recordFrom(rows, "turnos", op.id);
    if (!esNuevo && viejo && String(viejo.nota || "").indexOf("Del calendario de Google") === 0) continue;
    const eid = t.eid || (viejo && viejo.eid) || "";
    if (esNuevo && eid) continue; // vino de "Traer turnos de la web": ya tiene su evento
    const cli = recordFrom(rows, "clients", t.cid);
    try {
      if (eid) {
        await google(s, "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(s.calendarId) + "/events/" + encodeURIComponent(eid), { method: "PATCH", body: JSON.stringify(eventoBody(t, cli)) });
        if (!t.eid) t.eid = eid;
      } else if (esNuevo) {
        const ev = await google(s, "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(s.calendarId) + "/events", { method: "POST", body: JSON.stringify(eventoBody(t, cli)) });
        if (ev && ev.id) t.eid = ev.id;
      }
    } catch (e) { /* sin permiso de edicion todavia, u otro problema: no corta el guardado */ }
  }
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "method" });
  const s = settings();
  if (!s) return json(503, { error: "not_configured" });
  if (!verify(s, event.headers.authorization || event.headers.Authorization)) return json(401, { error: "auth" });
  let p;
  try { p = JSON.parse(event.body || "{}"); } catch (e) { return json(400, { error: "bad_json" }); }
  const ops = Array.isArray(p.ops) ? p.ops.slice(0, 500) : [];
  try {
    const rows = await sheetRows(s);
    await sincronizarCalendario(s, ops, rows);
    const { data } = await sheetApply(s, COLS, ops, rows);
    return json(200, { ok: true, data });
  } catch (e) {
    return json(502, { error: "sheet_unavailable", detail: String(e.message || e) });
  }
};
