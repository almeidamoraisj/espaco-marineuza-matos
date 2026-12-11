import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

test("agenda simples: backup, migração, horários, cliente, login, confirmação e cancelamento", { timeout: 25000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "marineuza-"));
  const data = join(folder, "data");
  mkdirSync(data);
  const app = join(folder, "app");
  mkdirSync(app);
  copyFileSync(new URL("../agenda.mjs", import.meta.url), join(app, "agenda.mjs"));
  copyFileSync(new URL("../duracoes.json", import.meta.url), join(app, "duracoes.json"));
  cpSync(new URL("../dist", import.meta.url), join(app, "dist"), { recursive: true });
  const databasePath = join(data, "agenda.sqlite");
  const original = new DatabaseSync(databasePath);
  original.exec("CREATE TABLE reservations (code TEXT PRIMARY KEY, day TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, expires INTEGER)");
  original.prepare("INSERT INTO reservations VALUES (?,?,?,?,?)").run("LEGACY01", "2030-06-01", 900, 975, null);
  original.close();

  const password = "Teste-Agenda-2026";
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["agenda.mjs"], {
    cwd: app,
    env: {
      ...process.env, PORT: String(port), RAILWAY_VOLUME_MOUNT_PATH: data,
      ADMIN_SESSION_SECRET: randomBytes(32).toString("hex"),
      ADMIN_PASSWORD_HASH: "scrypt:" + salt.toString("hex") + ":" + hash.toString("hex")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let logs = "";
  child.stdout.on("data", (data) => { logs += data.toString() });
  child.stderr.on("data", (data) => { logs += data.toString() });
  const base = "http://127.0.0.1:" + port;

  async function post(path, body, cookie = "") {
    return fetch(base + path, { method: "POST", headers: {
      "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {})
    }, body: JSON.stringify(body) });
  }
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(base + "/health")).ok) { ready = true; break } } catch {}
      if (child.exitCode !== null) break;
      await delay(150);
    }
    assert.ok(ready, "servidor não iniciou: " + logs);
    const backupPath = join(data, "agenda-pre-admin-2026-12-11.sqlite");
    assert.ok(existsSync(backupPath), "backup não foi criado");
    const saved = new DatabaseSync(backupPath, { readOnly: true });
    assert.equal(saved.prepare("SELECT COUNT(*) AS total FROM reservations").get().total, 1);
    assert.equal(saved.prepare("PRAGMA table_info(reservations)").all().length, 5);
    saved.close();

    const db = new DatabaseSync(databasePath, { readOnly: true });
    assert.equal(db.prepare("PRAGMA table_info(reservations)").all().length, 8);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM reservations").get().total, 1);
    db.close();

    const day = "2030-06-03";
    const service = "Cílios e sobrancelhas";
    let response = await fetch(base + "/api/horarios?" + new URLSearchParams({servico:service,data:day}));
    assert.equal(response.status,200);
    assert.ok((await response.json()).slots.includes(840));

    response = await post("/api/pedidos", { service, day, start:840, name:"Ana Teste", phone:"66999999999" });
    assert.equal(response.status,201);
    const {code} = await response.json();
    assert.ok(code.length === 8);
    response = await post("/api/pedidos", { service, day, start:840, name:"Outra", phone:"66999999999" });
    assert.equal(response.status,409,"não pode haver reserva dupla");

    response = await fetch(base + "/admin");
    assert.equal(response.status,200);
    assert.match(await response.text(),/Entrar na agenda/);
    response = await fetch(base + "/admin/api/reservas?data="+day);
    assert.equal(response.status,401,"lista deve exigir login");
    response = await post("/admin/api/login",{password:"incorreta"});
    assert.equal(response.status,401);
    response = await post("/admin/api/login",{password});
    assert.equal(response.status,200);
    const cookie=response.headers.get("set-cookie").split(";")[0];

    response = await fetch(base + "/admin/api/reservas?data="+day,{headers:{Cookie:cookie}});
    assert.equal(response.status,200);
    let list=(await response.json()).reservations;
    assert.equal(list.length,1);
    assert.equal(list[0].name,"Ana Teste");
    assert.equal(list[0].status,"Pendente");

    response=await post("/admin/api/confirmar",{code},cookie);
    assert.equal(response.status,200);
    response=await fetch(base + "/admin/api/reservas?data="+day,{headers:{Cookie:cookie}});
    assert.equal((await response.json()).reservations[0].status,"Confirmado");

    response=await post("/admin/api/reservas",{service,day,start:990,name:"Juliana Teste",phone:"66988888888"},cookie);
    assert.equal(response.status,201);
    const manual=(await response.json()).code;
    response=await post("/admin/api/cancelar",{code:manual},cookie);
    assert.equal(response.status,200);
    response=await fetch(base + "/admin/api/reservas?data="+day,{headers:{Cookie:cookie}});
    assert.equal((await response.json()).reservations.length,1);

    const landing=readFileSync(join(app,"dist/index.html"),"utf8");
    assert.match(landing,/href="\/admin"/);
    assert.match(landing,/booking-name/);
    assert.match(landing,/booking-phone/);
  } finally {
    child.kill("SIGTERM");
    await delay(200);
    rmSync(folder,{recursive:true,force:true});
  }
});
