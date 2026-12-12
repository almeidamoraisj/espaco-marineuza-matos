import webpush from "web-push";
export function setupPush(db) {
  db.exec("CREATE TABLE IF NOT EXISTS push_config (id INTEGER PRIMARY KEY, public_key TEXT, private_key TEXT); CREATE TABLE IF NOT EXISTS push_devices (endpoint TEXT PRIMARY KEY, subscription TEXT NOT NULL); CREATE TABLE IF NOT EXISTS push_sent (endpoint TEXT, code TEXT, PRIMARY KEY(endpoint,code))");
  let keys=db.prepare("SELECT * FROM push_config WHERE id=1").get();
  if(!keys){const k=webpush.generateVAPIDKeys();db.prepare("INSERT INTO push_config VALUES(1,?,?)").run(k.publicKey,k.privateKey);keys=db.prepare("SELECT * FROM push_config WHERE id=1").get()}
  webpush.setVapidDetails("https://espaco-marineuza-matos-production.up.railway.app",keys.public_key,keys.private_key);
  function valid(s){try{const u=new URL(s.endpoint);return u.protocol==="https:" && !u.username && !u.password && !u.port && ["fcm.googleapis.com","updates.push.services.mozilla.com","web.push.apple.com","notify.windows.com"].some(x=>u.hostname===x||u.hostname.endsWith("."+x)) && /^[A-Za-z0-9_-]{87}$/.test(s.keys.p256dh) && /^[A-Za-z0-9_-]{22}$/.test(s.keys.auth)}catch{return false}}
  async function send(s,payload){try{await webpush.sendNotification(s,JSON.stringify(payload),{TTL:300,timeout:10000});return true}catch(e){if([404,410].includes(e.statusCode))db.prepare("DELETE FROM push_devices WHERE endpoint=?").run(s.endpoint);return false}}
  db.exec("CREATE TABLE IF NOT EXISTS push_trials (endpoint TEXT PRIMARY KEY, due INTEGER NOT NULL)");
  let running=false;
  async function tick(){if(running)return;running=true;try{
    const now=Date.now();const day=new Date(now-4*3600000).toISOString().slice(0,10);
    for(const trial of db.prepare("SELECT * FROM push_trials WHERE due<=?").all(now)){
      const device=db.prepare("SELECT * FROM push_devices WHERE endpoint=?").get(trial.endpoint);
      if(!device || now-trial.due>300000 || await send(JSON.parse(device.subscription),{title:"Marineuza Matos",body:"Lembrete programado de teste recebido!",tag:"scheduled-test"}))db.prepare("DELETE FROM push_trials WHERE endpoint=? AND due=?").run(trial.endpoint,trial.due);
    }
    const rows=db.prepare("SELECT code,day,start FROM reservations WHERE expires IS NULL AND day=?").all(day);
    for(const r of rows){const time=Date.parse(r.day+"T00:00:00-04:00")+r.start*60000;if(time<=now||time-now>1800000)continue;
      for(const device of db.prepare("SELECT * FROM push_devices").all()){if(db.prepare("SELECT 1 FROM push_sent WHERE endpoint=? AND code=?").get(device.endpoint,r.code))continue;
        if(!db.prepare("SELECT 1 FROM reservations WHERE code=? AND expires IS NULL").get(r.code))continue;
        if(await send(JSON.parse(device.subscription),{title:"Próximo atendimento",body:"Você tem um atendimento às "+String(Math.floor(r.start/60)).padStart(2,"0")+":"+String(r.start%60).padStart(2,"0"),tag:r.code}))db.prepare("INSERT OR IGNORE INTO push_sent VALUES(?,?)").run(device.endpoint,r.code);
      }
    }
  }catch(e){console.error("Falha no lembrete",e.message)}finally{running=false}}
  return {key:keys.public_key,valid,subscribe(s){db.prepare("INSERT OR REPLACE INTO push_devices VALUES(?,?)").run(s.endpoint,JSON.stringify(s))},remove(endpoint){db.prepare("DELETE FROM push_trials WHERE endpoint=?").run(endpoint);db.prepare("DELETE FROM push_devices WHERE endpoint=?").run(endpoint)},schedule(s){this.subscribe(s);db.prepare("INSERT OR REPLACE INTO push_trials VALUES(?,?)").run(s.endpoint,Date.now()+120000)},test:send,start(){setInterval(tick,30000).unref();tick()}};
}
