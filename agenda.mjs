import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createReadStream, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const services = [
  "Cílios e sobrancelhas",
  "Massagem modeladora",
  "Drenagem linfática",
  "Depilação feminina",
  "Depilação masculina",
];
const settings = JSON.parse(readFileSync(new URL("./duracoes.json", import.meta.url), "utf8"));
const volumePath = process.env.RAILWAY_VOLUME_MOUNT_PATH;
if (process.env.RAILWAY_ENVIRONMENT_ID && !volumePath) {
  throw new Error("Anexe um volume persistente ao serviço antes de iniciar a agenda.");
}

const databasePath = volumePath
  ? join(volumePath, "agenda.sqlite")
  : new URL("./agenda.sqlite", import.meta.url);
const database = new DatabaseSync(databasePath);
// Cópia de segurança consistente no volume, antes de qualquer migração.
if (volumePath) {
  const savedPath = join(volumePath, "agenda-pre-admin-2026-12-11.sqlite");
  if (!existsSync(savedPath)) {
    await backup(database, savedPath);
  }
  const saved = new DatabaseSync(savedPath, { readOnly: true });
  try {
    const integrity = saved.prepare("PRAGMA integrity_check").get()?.integrity_check;
    if (integrity !== "ok") throw new Error("Backup SQLite inválido");
    const count = saved.prepare("SELECT COUNT(*) AS total FROM reservations").get().total;
    console.log(`Backup da agenda validado: ${savedPath}; registros: ${count}`);
  } finally {
    saved.close();
  }
}
database.exec(`
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS reservations (
    code TEXT PRIMARY KEY,
    day TEXT NOT NULL,
    start INTEGER NOT NULL,
    end INTEGER NOT NULL,
    expires INTEGER
  );
`);

const conflicts = database.prepare(`
  SELECT 1 FROM reservations
  WHERE day = ? AND start < ? AND end > ?
    AND (expires IS NULL OR expires > ?)
  LIMIT 1
`);
const save = database.prepare("INSERT INTO reservations VALUES (?, ?, ?, ?, ?)");
const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Cuiaba", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function getSlots(day, duration, now) {
  const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < today) return [];

  const date = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) return [];

  const weekday = date.getUTCDay();
  if (weekday === 0) return [];

  const opening = weekday === 6 ? 8 * 60 : 14 * 60;
  const closing = weekday === 6 ? 18 * 60 : 21 * 60;
  const elapsed = day === today ? Number(parts.hour) * 60 + Number(parts.minute) : -1;
  const slots = [];

  for (let start = opening; start + duration <= closing; start += 30) {
    if (start > elapsed && !conflicts.get(day, start + duration, start, now.getTime())) {
      slots.push(start);
    }
  }

  return slots;
}

export function hold(day, start, duration) {
  // A escrita fica bloqueada entre a segunda consulta e o registro do pedido.
  database.exec("BEGIN IMMEDIATE");
  try {
    const now = new Date();
    let code = null;
    if (getSlots(day, duration, now).includes(start)) {
      code = randomUUID().slice(0, 8).toUpperCase();
      save.run(code, day, start, start + duration, now.getTime() + 20 * 60_000);
    }
    database.exec("COMMIT");
    return code;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}

function json(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(payload));
}

const files = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/agendamento.js": ["agendamento.js", "text/javascript; charset=utf-8"],
  "/logo-marineuza-matos.png": ["logo-marineuza-matos.png", "image/png"],
  "/ritual.jpg": ["ritual.jpg", "image/jpeg"],
  "/olhar.jpg": ["olhar.jpg", "image/jpeg"],
  "/drenagem.jpg": ["drenagem.jpg", "image/jpeg"],
  "/depilacao.jpg": ["depilacao.jpg", "image/jpeg"],
};

async function handle(request, response) {
  const url = new URL(request.url, "http://localhost");
  const { pathname, searchParams } = url;
  if (pathname === "/health" && request.method === "GET") {
    database.prepare("SELECT 1").get();
    return json(response, 200, { ok: true });
  }

  if (pathname === "/api/horarios" && request.method === "GET") {
    const service = searchParams.get("servico");
    const day = searchParams.get("data");
    const duration = services.includes(service) ? settings[service] : null;
    if (!Number.isInteger(duration) || duration < 1 || duration > 600) {
      return json(response, 503, { error: "Consulte este serviço diretamente com o estúdio pelo WhatsApp." });
    }
    return json(response, 200, { slots: getSlots(day, duration, new Date()) });
  }

  if (pathname === "/api/pedidos" && request.method === "POST") {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 2048) return json(response, 413, {});
    }
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return json(response, 400, {});
    }
    const { service, day, start } = data ?? {};
    const duration = services.includes(service) ? settings[service] : null;
    if (!Number.isInteger(duration) || duration < 1 || duration > 600 || !Number.isInteger(start)) {
      return json(response, 400, {});
    }
    const code = hold(day, start, duration);
    return code ? json(response, 201, { code }) : json(response, 409, {});
  }

  const file = Object.hasOwn(files, pathname) && files[pathname];
  if (!file || request.method !== "GET") return json(response, 404, {});
  response.writeHead(200, { "Content-Type": file[1] });
  createReadStream(new URL(`./dist/${file[0]}`, import.meta.url)).pipe(response);
}

if (import.meta.main) {
  const [command, code] = process.argv.slice(2);
  if (command === "confirmar") {
    const result = database.prepare("UPDATE reservations SET expires = NULL WHERE code = ? AND expires > ?")
      .run(code ?? "", Date.now());
    console.log(result.changes ? "Horário confirmado na agenda." : "Pedido já confirmado, vencido ou inválido.");
    process.exitCode = result.changes ? 0 : 1;
  } else if (command === "cancelar") {
    const result = database.prepare("DELETE FROM reservations WHERE code = ?").run(code ?? "");
    console.log(result.changes ? "Horário liberado." : "Código desconhecido.");
    process.exitCode = result.changes ? 0 : 1;
  } else if (!command) {
    createServer((request, response) => {
      handle(request, response).catch((error) => {
        console.error(error);
        if (!response.headersSent) json(response, 500, {});
        else response.destroy();
      });
    }).listen(Number(process.env.PORT ?? 8787), () => {
      console.log(`Agenda disponível na porta ${process.env.PORT ?? 8787}.`);
    });
  } else {
    console.error("Use confirmar, cancelar ou inicie sem argumentos.");
    process.exitCode = 1;
  }
}
