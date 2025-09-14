// server.js — RideMaster backend (single file)
// Deps: npm i express cors better-sqlite3 bcryptjs jsonwebtoken node-fetch expo-server-sdk dotenv
import express from "express";
import cors from "cors";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import fetch from "node-fetch";
import { Expo } from "expo-server-sdk";
import dotenv from "dotenv";
dotenv.config();

const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || "ridemaster_secret_change_me";

// === YOUR KEYS (kept server-side) ===
// (From your RiderUI.pdf; kept here exactly as requested) 
const TOMORROW_KEY = process.env.TOMORROW_KEY || "TNl8jcFrsijkmHd2lA3PArwYXYtMEQDK"; // :contentReference[oaicite:1]{index=1}
const GEMINI_KEY   = process.env.GEMINI_KEY   || "AIzaSyCcHo9yR48ZRIvqyXBbPnDTzTKxFB6Vm-4"; // :contentReference[oaicite:2]{index=2}

const app = express();
app.use(cors());
app.use(express.json());

// === DB (file-backed SQLite) ===
const db = new Database("ridemaster.db");
db.pragma("journal_mode = WAL");
db.exec(`
create table if not exists users(
  id integer primary key autoincrement,
  email text unique not null,
  name text,
  hash text not null,
  city text,
  phone text,
  created_at text default (datetime('now'))
);
create table if not exists rides(
  id text primary key,
  owner integer references users(id) on delete cascade,
  title text,
  from_label text, to_label text,
  from_lat real, from_lon real, to_lat real, to_lon real,
  distance_km real, duration_min integer,
  meet_at text, created_at text default (datetime('now'))
);
create table if not exists ride_members(
  ride_id text, user_id integer, role text default 'member',
  joined_at text default (datetime('now')),
  primary key (ride_id, user_id)
);
create table if not exists ride_checklist(
  id text primary key,
  ride_id text, label text, tag text, done integer default 0,
  created_by integer, created_at text default (datetime('now'))
);
create table if not exists ride_messages(
  id integer primary key autoincrement,
  ride_id text, user_id integer, body text, sent_at text default (datetime('now'))
);
create table if not exists reminders(
  id text primary key,
  ride_id text, user_id integer, title text, fire_at text, delivered integer default 0
);
create table if not exists device_tokens(
  token text primary key,
  user_id integer, last_seen text default (datetime('now'))
);
create table if not exists ride_invites(
  code text primary key, ride_id text, owner integer, created_at text default (datetime('now'))
);
`);

// === helpers ===
const expo = new Expo();
const uid = (p="id") => p+"_"+Math.random().toString(36).slice(2,10)+Date.now().toString(36);
const auth = (req,res,next)=>{
  const h = req.headers.authorization||"";
  const t = h.startsWith("Bearer ") ? h.slice(7) : null;
  try { req.user = jwt.verify(t, JWT_SECRET); next(); }
  catch { return res.status(401).json({error:"unauthorized"}); }
};
const me = (id)=> db.prepare("select id,email,name,city,phone from users where id=?").get(id);

// === AUTH ===
app.post("/auth/signup", (req,res)=>{
  const {email,password,name} = req.body||{};
  if(!email||!password) return res.status(400).json({error:"email/password required"});
  const hash = bcrypt.hashSync(password, 10);
  try{
    const info = db.prepare("insert into users(email,name,hash) values(?,?,?)").run(email, name||"", hash);
    const user = me(info.lastInsertRowid);
    const token = jwt.sign({id:user.id,email:user.email}, JWT_SECRET, {expiresIn:"30d"});
    res.json({token,user});
  }catch(e){
    res.status(400).json({error:"email_exists"});
  }
});
app.post("/auth/login", (req,res)=>{
  const {email,password} = req.body||{};
  const row = db.prepare("select * from users where email=?").get(email||"");
  if(!row || !bcrypt.compareSync(password||"", row.hash)) return res.status(401).json({error:"invalid"});
  const user = me(row.id);
  const token = jwt.sign({id:user.id,email:user.email}, JWT_SECRET, {expiresIn:"30d"});
  res.json({token,user});
});
app.get("/auth/me", auth, (req,res)=> res.json({user: me(req.user.id)}));

// === PROFILE ===
app.put("/users/me", auth, (req,res)=>{
  const {name,city,phone} = req.body||{};
  db.prepare("update users set name=?, city=?, phone=? where id=?").run(name||"", city||"", phone||"", req.user.id);
  res.json({user: me(req.user.id)});
});

// === WEATHER PROXY (Tomorrow.io) ===
app.get("/weather", auth, async (req,res)=>{
  try{
    const {lat,lon} = req.query;
    const url = `https://api.tomorrow.io/v4/weather/realtime?location=${lat},${lon}&units=metric&apikey=${TOMORROW_KEY}`;
    const r = await fetch(url); if(!r.ok) throw new Error("weather");
    const d = await r.json();
    const v = d?.data?.values || {};
    res.json({ temp: Math.round(v.temperature||0)+"°C", wind: Math.round(v.windSpeed||0)+" km/h", humidity: Math.round(v.humidity||0)+"%", code:v.weatherCode||0 });
  }catch{ res.status(502).json({error:"weather_unavailable"}); }
});

// === GEO/ROUTING (free public) ===
async function geocode(q){
  const u = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&limit=1`;
  const r = await fetch(u, {headers:{"User-Agent":"RideMaster/1.0"}});
  const js = await r.json();
  const g = js?.[0]; if(!g) throw new Error("geocode");
  return { name: g.display_name, lat: +g.lat, lon: +g.lon };
}
app.get("/route/summary", auth, async (req,res)=>{
  try{
    const {from,to} = req.query;
    const A = await geocode(from), B = await geocode(to);
    const url = `https://router.project-osrm.org/route/v1/driving/${A.lon},${A.lat};${B.lon},${B.lat}?overview=false&alternatives=false&steps=false`;
    const d = await (await fetch(url)).json();
    const r = d?.routes?.[0]; if(!r) throw new Error("no_route");
    res.json({
      from:A,to:B,
      distanceKm: +(r.distance/1000).toFixed(1),
      durationMin: Math.round(r.duration/60)
    });
  }catch(e){ res.status(502).json({error:"route_failed"}); }
});

// === FUEL NEARBY (Overpass) ===
app.get("/fuel", auth, async (req,res)=>{
  try{
    const {lat,lon} = req.query;
    const q = `[out:json][timeout:12];node["amenity"="fuel"](around:3000,${lat},${lon});out 15;`;
    const r = await fetch("https://overpass-api.de/api/interpreter",{method:"POST",headers:{"Content-Type":"text/plain"},body:q});
    const d = await r.json();
    const list = (d.elements||[]).map(e=> e.tags?.name || "Fuel Station").slice(0,10);
    res.json({stations: list});
  }catch{ res.json({stations:["Shell","HPCL","IOCL"]}); }
});

// === RIDES & GROUPS ===
app.post("/rides", auth, (req,res)=>{
  const id = uid("ride");
  const {title, from_label,to_label, from_lat,from_lon,to_lat,to_lon, distance_km, duration_min, meet_at} = req.body||{};
  db.prepare(`insert into rides(id,owner,title,from_label,to_label,from_lat,from_lon,to_lat,to_lon,distance_km,duration_min,meet_at)
              values(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, req.user.id, title||"", from_label||"", to_label||"", from_lat||0,from_lon||0,to_lat||0,to_lon||0, distance_km||0, duration_min||0, meet_at||null);
  db.prepare("insert into ride_members(ride_id,user_id,role) values(?,?,?)").run(id, req.user.id, "owner");
  res.json({id});
});
app.get("/rides", auth, (req,res)=>{
  const rows = db.prepare(`
    select r.*, (select count(*) from ride_members m where m.ride_id=r.id) as members
    from rides r
    where r.owner=? or exists(select 1 from ride_members m where m.ride_id=r.id and m.user_id=?)
    order by r.created_at desc
  `).all(req.user.id, req.user.id);
  res.json({rides: rows});
});
app.get("/rides/:id", auth, (req,res)=>{
  const r = db.prepare("select * from rides where id=?").get(req.params.id);
  if(!r) return res.status(404).json({error:"not_found"});
  const isMember = db.prepare("select 1 from ride_members where ride_id=? and user_id=?").get(req.params.id, req.user.id) ||
                   (r.owner===req.user.id);
  if(!isMember) return res.status(403).json({error:"forbidden"});
  const members = db.prepare("select u.id,u.name,u.email,m.role from ride_members m join users u on u.id=m.user_id where m.ride_id=?").all(req.params.id);
  const checklist = db.prepare("select * from ride_checklist where ride_id=? order by created_at asc").all(req.params.id);
  const chat = db.prepare("select m.*, u.name from ride_messages m left join users u on u.id=m.user_id where ride_id=? order by sent_at asc").all(req.params.id);
  res.json({ride:r, members, checklist, chat});
});
app.post("/rides/:id/invite", auth, (req,res)=>{
  const ride = db.prepare("select * from rides where id=?").get(req.params.id);
  if(!ride || ride.owner!==req.user.id) return res.status(403).json({error:"only_owner"});
  const code = Math.random().toString(36).slice(2,8).toUpperCase();
  db.prepare("insert into ride_invites(code,ride_id,owner) values(?,?,?)").run(code, ride.id, req.user.id);
  res.json({code}); // share this with friends
});
app.post("/rides/join", auth, (req,res)=>{
  const {code} = req.body||{};
  const inv = db.prepare("select * from ride_invites where code=?").get(code||"");
  if(!inv) return res.status(400).json({error:"bad_code"});
  try{
    db.prepare("insert into ride_members(ride_id,user_id,role) values(?,?,?)").run(inv.ride_id, req.user.id, "member");
  }catch{}
  res.json({ok:true, ride_id: inv.ride_id});
});

// Checklist
app.post("/rides/:id/checklist", auth, (req,res)=>{
  const {label, tag} = req.body||{};
  const id = uid("chk");
  db.prepare("insert into ride_checklist(id,ride_id,label,tag,created_by) values(?,?,?,?,?)")
    .run(id, req.params.id, label||"", tag||"other", req.user.id);
  res.json({id});
});
app.put("/rides/:id/checklist/:cid", auth, (req,res)=>{
  const {done} = req.body||{};
  db.prepare("update ride_checklist set done=? where id=? and ride_id=?").run(done?1:0, req.params.cid, req.params.id);
  res.json({ok:true});
});

// Chat
app.post("/rides/:id/chat", auth, (req,res)=>{
  const {body} = req.body||{};
  db.prepare("insert into ride_messages(ride_id,user_id,body) values(?,?,?)").run(req.params.id, req.user.id, body||"");
  res.json({ok:true});
});

// === Reminders & Devices ===
app.post("/devices/register", auth, (req,res)=>{
  const {token} = req.body||{};
  if(!Expo.isExpoPushToken(token)) return res.status(400).json({error:"bad_token"});
  db.prepare("insert or replace into device_tokens(token,user_id,last_seen) values(?,?,datetime('now'))").run(token, req.user.id);
  res.json({ok:true});
});
app.post("/reminders", auth, (req,res)=>{
  const id = uid("rem");
  const {ride_id,title,fire_at} = req.body||{};
  db.prepare("insert into reminders(id,ride_id,user_id,title,fire_at) values(?,?,?,?,?)")
    .run(id, ride_id||null, req.user.id, title||"Ride reminder", fire_at);
  res.json({id});
});

// === Chatbot (intent router + Gemini fallback) ===
app.post("/chat", auth, async (req,res)=>{
  const q = (req.body?.q||"").trim();
  // simple fuzzy/typo tolerance
  const norm = q.toLowerCase().replace(/[^a-z0-9\s]/g,"");
  const intent = (()=> {
    if(/(plan|route).*( to |-> )/.test(norm)) return {type:"plan", to: q.split(" to ").pop()};
    if(/weather/.test(norm)) return {type:"weather_city", city: q.split("weather").pop().trim() || "Bengaluru"};
    if(/add.*(stop|view|meet)/.test(norm)) return {type:"add", tag:"stop", text:q};
    if(/remind|alarm|notify/.test(norm)) return {type:"remind", text:q};
    return null;
  })();

  if(intent?.type==="remind"){
    const fireAt = new Date(Date.now()+ 30*60*1000).toISOString(); // naive: +30min
    db.prepare("insert into reminders(id,user_id,title,fire_at) values(?,?,?,?)")
      .run(uid("rem"), req.user.id, "Ride reminder: "+q, fireAt);
    return res.json({text:`Okay, I'll remind you at ${new Date(fireAt).toLocaleString()}.`});
  }
  if(intent?.type==="weather_city"){
    try{
      const g = await geocode(intent.city);
      const r = await (await fetch(`http://localhost:${PORT}/weather?lat=${g.lat}&lon=${g.lon}`, {headers:{Authorization:req.headers.authorization}})).json();
      return res.json({text:`${g.name}: ${r.temp}, wind ${r.wind}, humidity ${r.humidity}.`});
    }catch{ return res.json({text:`Couldn't fetch weather for ${intent.city}.`}); }
  }
  if(intent?.type==="plan"){
    return res.json({text:`Planning a ride to ${intent.to}. Add a 'from' or use the Planner card.`});
  }

  // Gemini fallback
  try{
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash-latest:generateContent?key=${GEMINI_KEY}`;
    const r = await fetch(url, {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body: JSON.stringify({contents:[{role:"user",parts:[{text:q}]}]})
    });
    const d = await r.json();
    const out = d?.candidates?.[0]?.content?.parts?.[0]?.text || "Sorry, I didn't get that.";
    return res.json({text: out});
  }catch{
    return res.json({text:"AI is unavailable right now. Try again shortly."});
  }
});

// === Reminder dispatcher (poll every 30s) ===
async function dispatchReminders(){
  const due = db.prepare("select * from reminders where delivered=0 and datetime(fire_at) <= datetime('now')").all();
  if(!due.length) return;
  for(const r of due){
    const tokens = db.prepare("select token from device_tokens where user_id=?").all(r.user_id).map(x=>x.token);
    const chunks = expo.chunkPushNotifications(tokens.map(t=>({
      to:t,title:"RideMaster",body:r.title||"Reminder",sound:"default"
    })));
    for(const ch of chunks){ try{ await expo.sendPushNotificationsAsync(ch); } catch{} }
    db.prepare("update reminders set delivered=1 where id=?").run(r.id);
  }
}
setInterval(dispatchReminders, 30000);

app.listen(PORT, ()=> console.log("RideMaster API on http://localhost:"+PORT));
