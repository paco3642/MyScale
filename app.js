"use strict";
/* MyScale — suivi du poids et de l'IMC pour le pèse-personne Bewell BW-SC3 (MyScale Initial).
   Les poids sont stockés en kg ; l'affichage suit l'unité du profil (kg ou lb). */

const $ = id => document.getElementById(id);
const LB = 2.20462;
const COLORS = ["#3949c7", "#eb6834", "#1baf7a", "#d55181", "#eda100", "#6250d6", "#2a78d6", "#008300"];
const MAX_PROFILES = 10;

// =====================================================================
// Stockage (préfixe « myscale. » ; MyNutriScale utilise « balance. » sur le même site)
// =====================================================================
const store = {
  get(k, d, p = "myscale."){ try { const v = localStorage.getItem(p + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v, p = "myscale."){ localStorage.setItem(p + k, JSON.stringify(v)); }
};
let profiles = store.get("profiles", []);
let activeId = store.get("active", null);
let weights  = store.get("weights", []);    // [{id, pid, t, kg, src}]
let scaleUnit = store.get("scaleUnit", "kg");                       // unité affichée par la balance
let scaleMac  = store.get("scaleMac", "");                          // adresse Bluetooth de la BW-SC3 (exigée par ses commandes)

// État de la balance
let device = null, chars = [], current = null, stable = false, lastFrame = null, nativeSeen = false;
let session = {recordedId: null}, stableTimer = null;
let manualDisconnect = false;

// =====================================================================
// Utilitaires
// =====================================================================
const toHex = b => Array.from(b, x => x.toString(16).padStart(2, "0").toUpperCase()).join(" ");
const fromHex = s => {
  const c = s.replace(/0x/gi, "").replace(/[^0-9a-f]/gi, "");
  if (c.length % 2) throw new Error("Nombre de chiffres hexadécimaux impair");
  return new Uint8Array(c.match(/../g)?.map(h => parseInt(h, 16)) ?? []);
};
const shortUuid = u => /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/.test(u) ? u.slice(4, 8) : u;
const asciiOf = b => b.length && Array.from(b).every(x => (x >= 32 && x < 127) || x === 10 || x === 13) ? String.fromCharCode(...b).trim() : null;
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));
const nf = (v, d = 0) => v == null || !Number.isFinite(+v) ? "—" : Number(v).toLocaleString("fr-FR", {minimumFractionDigits: d, maximumFractionDigits: d});
const num = v => { const x = parseFloat(String(v ?? "").replace(",", ".")); return Number.isFinite(x) ? x : null; };
const icon = id => `<svg><use href="#i-${id}"/></svg>`;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const localDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const fmtDate = t => new Date(t).toLocaleDateString("fr-FR", {weekday: "short", day: "numeric", month: "short"});
const fmtDateTime = t => new Date(t).toLocaleString("fr-FR", {day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"});
let toastTimer;
function toast(msg){ const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 3500); }
function download(name, text, type){
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}

// =====================================================================
// Profils et calculs
// =====================================================================
const active = () => profiles.find(p => p.id === activeId) || profiles[0];
const unitOf = p => (p || active())?.unit === "lb" ? "lb" : "kg";
const show = (kg, p) => kg == null ? null : unitOf(p) === "lb" ? kg * LB : kg;
const fromUnit = (v, p) => unitOf(p) === "lb" ? v / LB : v;
const fmtW = (kg, p) => nf(show(kg, p), 1);
const initials = n => (n || "?").trim().split(/\s+/).map(w => w[0]).join("").slice(0, 2).toUpperCase();
const avatar = (p, cls = "") => `<span class="avatar ${cls}" style="background:${p.color}">${esc(initials(p.name))}</span>`;
const pWeights = pid => weights.filter(w => w.pid === pid).sort((a, b) => a.t - b.t);
const latest = pid => { const w = pWeights(pid); return w.length ? w[w.length - 1] : null; };
const ageOf = p => num(p.birth) ? new Date().getFullYear() - num(p.birth) : null;

function bmiOf(p, kg){ const h = num(p.height); return h && kg ? kg / (h / 100) ** 2 : null; }
function bmiClass(b){
  if (b == null) return null;
  if (b < 17) return {lbl: "Maigreur prononcée", st: "critical"};
  if (b < 18.5) return {lbl: "Insuffisance pondérale", st: "warning"};
  if (b < 25) return {lbl: "Poids normal", st: "good"};
  if (b < 30) return {lbl: "Surpoids", st: "warning"};
  if (b < 35) return {lbl: "Obésité modérée", st: "critical"};
  if (b < 40) return {lbl: "Obésité sévère", st: "critical"};
  return {lbl: "Obésité massive", st: "critical"};
}
function needsOf(p, kg){
  const h = num(p.height), a = ageOf(p), pal = num(p.pal) || 1.375;
  if (!h || !a || !kg) return null;
  const bmr = 10 * kg + 6.25 * h - 5 * a + (p.sex === "m" ? 5 : -161);   // Mifflin-St Jeor
  return {bmr, tdee: bmr * pal};
}

function ensureProfile(){
  if (profiles.length) { if (!profiles.some(p => p.id === activeId)) activeId = profiles[0].id; return; }
  // Premier lancement : on reprend le profil de MyNutriScale s'il existe sur ce site
  const n = store.get("profile", null, "balance.");
  const p = {id: uid(), name: "Moi", color: COLORS[0], sex: n?.sex || "f", birth: num(n?.age) ? new Date().getFullYear() - num(n.age) : "",
    height: n?.height || "", unit: "kg", target: "", targetStart: null, pal: n?.pal || "1.375", linkNutri: !!n};
  profiles = [p]; activeId = p.id;
  if (num(n?.weight)) weights.push({id: uid(), pid: p.id, t: Date.now(), kg: num(n.weight), src: "MyNutriScale"});
  saveAll();
}
function saveAll(){ store.set("profiles", profiles); store.set("active", activeId); store.set("weights", weights); }

// =====================================================================
// Rendu : en-tête et pesée
// =====================================================================
function renderTop(){
  const p = active();
  $("topAvatar").outerHTML = `<span class="avatar" id="topAvatar" style="background:${p.color}">${esc(initials(p.name))}</span>`;
  $("topName").textContent = p.name;
  $("weightUnit").textContent = unitOf();
  $("unitSeg").querySelectorAll("button").forEach(b => { b.classList.toggle("on", b.dataset.u === scaleUnit); b.setAttribute("aria-checked", b.dataset.u === scaleUnit); });
  document.querySelectorAll(".unitName").forEach(e => e.textContent = scaleUnit);
  $("calibWeight").placeholder = $("knownWeight").placeholder = `Poids affiché (${scaleUnit})`;
}
function showWeight(){
  const connected = !!device?.gatt?.connected;
  if (current === null) {
    $("weight").textContent = "--";
    $("weightSub").textContent = !connected ? "Connecte la balance puis monte dessus"
      : decoder || nativeSeen || isBW() ? "Monte sur la balance" : "Balance connectée — calibrage à faire ci-dessous";
  } else {
    $("weight").textContent = fmtW(current);
    $("weightSub").textContent = current < 2 ? "Monte sur la balance" : stable ? "Poids stabilisé" : "Reste immobile…";
  }
  const b = $("stableBadge");
  b.hidden = current === null || current < 2;
  b.textContent = stable ? "✓ Stable" : "Mesure en cours…";
  b.classList.toggle("ok", stable);
  $("calibCard").hidden = !(connected && !decoder && !nativeSeen && lastFrame);
}

function renderHome(){
  renderTop();
  const p = active(), last = latest(p.id), kg = last?.kg ?? null;
  const bmi = bmiOf(p, kg), cls = bmiClass(bmi), nd = needsOf(p, kg);
  $("kBmi").textContent = bmi ? nf(bmi, 1) : "—";
  $("kBmiLbl").innerHTML = cls ? `<span class="status st-${cls.st}">${cls.lbl}</span>` : (num(p.height) ? "Aucune pesée" : "Renseigne ta taille");
  $("kKcal").textContent = nd ? nf(Math.round(nd.tdee / 10) * 10) : "—";
  $("kKcalLbl").textContent = nd ? "kcal / jour" : "Complète le profil";

  // Jauge IMC
  $("bmiStatus").className = cls ? `status st-${cls.st}` : "status";
  $("bmiStatus").textContent = cls ? cls.lbl : "";
  $("bmiStatus").hidden = !cls;
  const min = 15, max = 40, pos = v => (Math.min(max, Math.max(min, v)) - min) / (max - min) * 100;
  const zones = [[15, 17, "critical"], [17, 18.5, "warning"], [18.5, 25, "good"], [25, 30, "warning"], [30, 40, "critical"]];
  $("bmiGauge").innerHTML = `<div class="gauge"><div class="zones">${zones.map(z => `<div style="width:${(z[1] - z[0]) / (max - min) * 100}%;background:var(--${z[2]});opacity:.85"></div>`).join("")}</div>`
    + (bmi ? `<div class="mk" style="left:${pos(bmi)}%"></div>` : "")
    + `<div class="ticks">${[18.5, 25, 30].map(v => `<span style="left:${pos(v)}%">${nf(v, v % 1 ? 1 : 0)}</span>`).join("")}</div></div>`;
  const h = num(p.height);
  $("bmiHint").textContent = h ? `Pour ${nf(h)} cm, le poids « normal » selon l'OMS va de ${fmtW(18.5 * (h / 100) ** 2)} à ${fmtW(24.9 * (h / 100) ** 2)} ${unitOf()}.`
    : "Indique ta taille dans le profil pour calculer l'IMC.";

  // Objectif
  const target = num(p.target);
  if (!target) {
    $("goalPct").hidden = true;
    $("goalBody").innerHTML = `<p class="hint">Aucun poids cible. Tu peux en définir un dans l'onglet Profils.</p>`;
  } else if (kg == null) {
    $("goalPct").hidden = true;
    $("goalBody").innerHTML = `<p class="hint">Objectif : ${fmtW(target)} ${unitOf()}. Pèse-toi pour voir ta progression.</p>`;
  } else {
    const start = p.targetStart ?? pWeights(p.id)[0].kg;
    const total = start - target, done = start - kg;
    const pct = Math.abs(total) < 0.05 ? (Math.abs(kg - target) < 0.05 ? 1 : 0) : Math.max(0, Math.min(1, done / total));
    const rest = kg - target, reached = Math.abs(rest) < 0.1 || (total > 0 ? kg <= target : kg >= target);
    $("goalPct").hidden = false; $("goalPct").textContent = `${nf(pct * 100)} %`;
    $("goalBody").innerHTML = `<div class="goalbar"><div style="width:${pct * 100}%"></div></div>`
      + `<div class="row" style="justify-content:space-between;margin:0"><span class="hint num">Départ ${fmtW(start)}</span><span class="hint num">Cible ${fmtW(target)} ${unitOf()}</span></div>`
      + `<p style="margin:8px 0 0">${reached ? "<b>Objectif atteint, bravo !</b>" : `Encore <b class="num">${fmtW(Math.abs(rest))} ${unitOf()}</b> à ${rest > 0 ? "perdre" : "prendre"}.`}</p>`;
  }

  // Lien avec MyNutriScale
  const journal = store.get("journal", null, "balance.");
  if (p.linkNutri && journal && journal.length) {
    const kcalOf = it => (it.kcal || 0) * it.grams / 100;
    const dayKcal = d => journal.filter(e => e.date === d).reduce((a, e) => a + e.items.reduce((s, it) => s + kcalOf(it), 0), 0);
    const today = dayKcal(localDate(new Date()));
    const days = []; for (let i = 0; i < 7; i++) { const d = new Date(); d.setDate(d.getDate() - i); const v = dayKcal(localDate(d)); if (v > 0) days.push(v); }
    const avg = days.length ? days.reduce((a, b) => a + b, 0) / days.length : null;
    $("nutriCard").hidden = false;
    $("nutriBody").innerHTML = `<div class="minis"><div><b>${nf(today)}</b><span>kcal aujourd'hui</span></div>`
      + `<div><b>${nf(avg)}</b><span>kcal/j (7 jours)</span></div><div><b>${nd ? nf(nd.tdee) : "—"}</b><span>besoin kcal/j</span></div></div>`
      + (avg && nd ? `<p class="hint">Sur 7 jours, tes apports sont ${avg < nd.tdee ? "inférieurs" : "supérieurs"} d'environ ${nf(Math.abs(avg - nd.tdee))} kcal/j à ton besoin estimé.</p>` : "");
  } else $("nutriCard").hidden = true;

  // Dernières pesées
  const list = pWeights(p.id).slice(-6).reverse();
  $("lastList").innerHTML = list.length ? list.map((w, i) => weightLine(w, list[i + 1])).join("")
    : `<li class="empty">Aucune pesée pour ${esc(p.name)}. Monte sur la balance ou saisis un poids à la main.</li>`;
}
function weightLine(w, prev){
  const d = prev ? show(w.kg) - show(prev.kg) : null;
  const delta = d == null || Math.abs(d) < 0.05 ? "" : `<small class="num" style="display:block;color:var(--mute)">${d > 0 ? "+" : "−"}${nf(Math.abs(d), 1)} ${unitOf()}</small>`;
  return `<li><span class="t"><b>${fmtDateTime(w.t)}</b><small>${w.src === "ble" ? "Balance" : esc(w.src || "Saisie manuelle")}</small></span>`
    + `<span class="num" style="text-align:right"><b>${fmtW(w.kg)} ${unitOf()}</b>${delta}</span>`
    + `<button class="del" data-delw="${w.id}" aria-label="Supprimer">${icon("x")}</button></li>`;
}

// =====================================================================
// Enregistrement automatique d'une pesée stabilisée
// =====================================================================
function guessProfile(kg){
  // Le profil dont la dernière pesée est la plus proche (à 4 kg près), sinon le profil actif
  let best = null, bestD = 4;
  for (const p of profiles) { const l = latest(p.id); if (l && Math.abs(l.kg - kg) < bestD) { best = p; bestD = Math.abs(l.kg - kg); } }
  const a = active(), la = latest(a.id);
  if (!la || Math.abs(la.kg - kg) < 4) return a;
  return best || a;
}
function recordStable(kg){
  kg = Math.round(kg * 10) / 10;
  if (session.recordedId) {
    const w = weights.find(x => x.id === session.recordedId);
    if (w && Math.abs(w.kg - kg) >= 0.1) { w.kg = kg; w.t = Date.now(); saveAll(); syncNutri(w); renderPending(); renderHome(); }
    return;
  }
  const p = guessProfile(kg);
  const w = {id: uid(), pid: p.id, t: Date.now(), kg, src: "ble"};
  weights.push(w); session.recordedId = w.id; saveAll(); syncNutri(w);
  if (navigator.vibrate) navigator.vibrate(60);
  renderPending(); renderHome();
}
function renderPending(){
  const w = weights.find(x => x.id === session.recordedId);
  if (!w) { $("pendingCard").hidden = true; return; }
  const p = profiles.find(x => x.id === w.pid), b = bmiOf(p, w.kg), c = bmiClass(b);
  $("pendingCard").hidden = false;
  $("pendingCard").innerHTML = `<div class="card-head"><h2>${icon("check")} Pesée enregistrée</h2><button class="del" id="pendClose" aria-label="Fermer">${icon("x")}</button></div>`
    + `<div class="row" style="margin:0;gap:12px">${avatar(p, "lg")}<div><div class="big">${fmtW(w.kg, p)} ${unitOf(p)}</div>`
    + `<div class="hint" style="margin:0">${esc(p.name)}${b ? ` · IMC ${nf(b, 1)} <span class="status st-${c.st}">${c.lbl}</span>` : ""}</div></div></div>`
    + (w.fat || w.water || w.muscle ? `<div class="minis">${[[w.fat, "% masse grasse", 1], [w.water, "% eau", 1], [w.muscle, "% muscles", 1], [w.bone, "kg d'os", 1], [w.bmr, "kcal métab. de base", 0]]
        .filter(x => x[0]).map(x => `<div><b>${nf(x[0], x[2])}</b><span>${x[1]}</span></div>`).join("")}</div>` : "")
    + (profiles.length > 1 ? `<p class="hint">Ce n'est pas ${esc(p.name)} ? Attribuer à :</p><div class="chips">${profiles.filter(x => x.id !== p.id)
        .map(x => `<button class="chip" data-assign="${x.id}">${avatar(x)}${esc(x.name)}</button>`).join("")}</div>` : "")
    + `<div class="actions"><button class="btn ghost" id="pendUndo">Annuler cette pesée</button></div>`;
}
function syncNutri(w){
  const p = profiles.find(x => x.id === w.pid);
  if (!p?.linkNutri) return;
  const n = store.get("profile", null, "balance.") || {sex: p.sex, age: "", height: p.height, weight: "", pal: p.pal, goal: ""};
  n.weight = String(w.kg);
  store.set("profile", n, "balance.");
}

// Détection de stabilité : indicateur « poids verrouillé » de la balance,
// sinon poids identique (± 50 g) pendant 1,5 s
let lastChangeT = 0, locked = false;
function onWeight(kg, lock = false){
  const now = Date.now();
  if (current === null || Math.abs(kg - current) >= 0.05) lastChangeT = now;
  current = kg; locked = lock;
  if (kg < 2) {                       // personne descendue : nouvelle session
    stable = false; session = {recordedId: null};
    clearTimeout(stableTimer); showWeight(); return;
  }
  const check = () => {
    stable = current >= 5 && (locked || Date.now() - lastChangeT >= 1400);
    if (stable) recordStable(current);
    showWeight();
  };
  check();
  clearTimeout(stableTimer);
  stableTimer = setTimeout(check, 1500);   // la balance peut n'envoyer qu'une seule trame
}

// =====================================================================
// Courbe
// =====================================================================
let periodDays = 30;
function periodWeights(){
  const all = pWeights(active().id);
  if (!periodDays) return all;
  const from = Date.now() - periodDays * 86400000;
  return all.filter(w => w.t >= from);
}
function niceStep(range){ for (const s of [0.2, 0.5, 1, 2, 5, 10, 20]) if (range / s <= 6) return s; return 50; }
function chartSvg(ws, W, p){
  const H = 240, ml = 42, mr = 10, mt = 16, mb = 30;
  const target = num(p.target);
  const vals = ws.map(w => show(w.kg, p)).concat(target ? [show(target, p)] : []);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi - lo < 2) { lo -= 1; hi += 1; }
  const step = niceStep(hi - lo); lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const t1 = Date.now(), t0 = periodDays ? t1 - periodDays * 86400000 : Math.min(ws[0].t, t1 - 86400000);
  const x = t => ml + (W - ml - mr) * (t - t0) / (t1 - t0), y = v => mt + (H - mt - mb) * (1 - (v - lo) / (hi - lo));
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Évolution du poids">`;
  for (let v = lo; v <= hi + 1e-9; v += step)
    s += `<line x1="${ml}" x2="${W - mr}" y1="${y(v)}" y2="${y(v)}" stroke="var(--grid)"/><text x="${ml - 6}" y="${y(v) + 4}" text-anchor="end">${nf(v, step < 1 ? 1 : 0)}</text>`;
  const nT = 4;
  for (let i = 0; i <= nT; i++) {
    const t = t0 + (t1 - t0) * i / nT;
    const lbl = new Date(t).toLocaleDateString("fr-FR", periodDays && periodDays <= 31 ? {day: "numeric", month: "short"} : {month: "short", year: "2-digit"});
    s += `<text x="${x(t)}" y="${H - 8}" text-anchor="${i === 0 ? "start" : i === nT ? "end" : "middle"}">${lbl}</text>`;
  }
  if (target) s += `<line x1="${ml}" x2="${W - mr}" y1="${y(show(target, p))}" y2="${y(show(target, p))}" stroke="var(--ink-2)" stroke-width="1.5" stroke-dasharray="5 4"/>`
    + `<text x="${W - mr}" y="${y(show(target, p)) - 6}" text-anchor="end" style="fill:var(--ink-2);font-weight:600">Cible ${fmtW(target, p)}</text>`;
  if (ws.length > 1) s += `<path d="${ws.map((w, i) => `${i ? "L" : "M"}${x(w.t).toFixed(1)},${y(show(w.kg, p)).toFixed(1)}`).join("")}" fill="none" stroke="var(--brand)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  const r = ws.length > 60 ? 2.5 : 4;
  s += ws.map((w, i) => `<circle cx="${x(w.t)}" cy="${y(show(w.kg, p))}" r="${r}" fill="var(--brand)" stroke="var(--surface)" stroke-width="2" data-i="${i}"/>`).join("");
  return {svg: s + `</svg>`, x, y};
}
function renderChart(){
  const p = active(), ws = periodWeights(), wrap = $("chartWrap");
  if (!ws.length) {
    wrap.innerHTML = `<ul class="list"><li class="empty">Aucune pesée sur cette période.</li></ul>`;
    $("chartNote").textContent = ""; $("periodKpis").innerHTML = ""; $("histList").innerHTML = ""; return;
  }
  const W = Math.max(300, Math.round(wrap.clientWidth || 600));
  const {svg, x, y} = chartSvg(ws, W, p);
  wrap.innerHTML = `<div id="tip"></div>` + svg;
  const el = wrap.querySelector("svg"), tip = $("tip");
  const move = e => {
    const rect = el.getBoundingClientRect(), px = (e.clientX - rect.left) * W / rect.width;
    let best = 0; ws.forEach((w, i) => { if (Math.abs(x(w.t) - px) < Math.abs(x(ws[best].t) - px)) best = i; });
    const w = ws[best];
    tip.innerHTML = `<b>${fmtW(w.kg)} ${unitOf()}</b><br>${fmtDateTime(w.t)}`;
    tip.style.display = "block";
    const left = x(w.t) * rect.width / W;
    tip.style.left = Math.max(0, Math.min(rect.width - tip.offsetWidth, left - tip.offsetWidth / 2)) + "px";
    tip.style.top = Math.max(0, y(show(w.kg)) * rect.height / 240 - tip.offsetHeight - 12) + "px";
  };
  el.addEventListener("pointermove", move); el.addEventListener("click", move);
  el.addEventListener("pointerleave", () => tip.style.display = "none");
  $("chartNote").textContent = `${ws.length} pesée(s) sur la période.`;

  const first = ws[0], last = ws[ws.length - 1], d = show(last.kg) - show(first.kg);
  const vals = ws.map(w => w.kg), avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  $("periodKpis").innerHTML = `<div class="kpi"><div class="k">Variation</div><div class="v">${d > 0 ? "+" : d < 0 ? "−" : ""}${nf(Math.abs(d), 1)}</div><div class="s">${unitOf()} sur la période</div></div>`
    + `<div class="kpi"><div class="k">Moyenne</div><div class="v">${fmtW(avg)}</div><div class="s">min ${fmtW(Math.min(...vals))} · max ${fmtW(Math.max(...vals))}</div></div>`;
  const rev = ws.slice().reverse();
  $("histList").innerHTML = rev.map((w, i) => weightLine(w, rev[i + 1])).join("");
}

function exportCsv(){
  const p = active(), ws = periodWeights();
  if (!ws.length) return toast("Aucune pesée sur cette période.");
  const f = (v, d) => nf(v, d).replace(/\s/g, "");
  const lines = ["Date;Heure;Poids (kg);Poids (lb);IMC;Source",
    ...ws.map(w => { const d = new Date(w.t); return [localDate(d), d.toLocaleTimeString("fr-FR", {hour: "2-digit", minute: "2-digit"}), f(w.kg, 1), f(w.kg * LB, 1), f(bmiOf(p, w.kg), 1), w.src === "ble" ? "Balance" : (w.src || "Manuel")].join(";"); })];
  download(`poids_${p.name}_${localDate(new Date())}.csv`, "﻿" + lines.join("\r\n"), "text/csv;charset=utf-8");
}
function printReport(){
  const p = active(), ws = periodWeights();
  if (!ws.length) return toast("Aucune pesée sur cette période.");
  const last = ws[ws.length - 1], b = bmiOf(p, last.kg), c = bmiClass(b), nd = needsOf(p, last.kg);
  const info = [p.sex === "m" ? "Homme" : "Femme", ageOf(p) && `${ageOf(p)} ans`, num(p.height) && `${p.height} cm`].filter(Boolean).join(", ");
  let h = `<h1>Suivi du poids — ${esc(p.name)}</h1><p>${esc(info)} · édité le ${new Date().toLocaleDateString("fr-FR")}</p>`
    + `<p>Dernière pesée : <b>${fmtW(last.kg)} ${unitOf()}</b> le ${fmtDateTime(last.t)}${b ? ` · IMC ${nf(b, 1)} (${c.lbl})` : ""}`
    + `${num(p.target) ? ` · Poids cible ${fmtW(num(p.target))} ${unitOf()}` : ""}${nd ? ` · Besoin estimé ${nf(nd.tdee)} kcal/j` : ""}</p>`
    + `<div style="max-width:680px">${chartSvg(ws, 680, p).svg}</div>`
    + `<h2>Pesées (${ws.length})</h2><table><tr><th>Date</th><th class="r">Poids (${unitOf()})</th><th class="r">IMC</th></tr>`
    + ws.slice().reverse().map(w => `<tr><td>${fmtDateTime(w.t)}</td><td class="r">${fmtW(w.kg)}</td><td class="r">${nf(bmiOf(p, w.kg), 1)}</td></tr>`).join("") + `</table>`
    + `<p style="margin-top:12px;font-size:8pt">IMC et seuils : OMS. Besoins caloriques : estimation Mifflin-St Jeor.</p>`;
  $("printArea").innerHTML = h;
  window.print();
}

// =====================================================================
// Profils
// =====================================================================
let editingId = null, editColor = COLORS[0];
function renderProfiles(){
  $("profList").innerHTML = profiles.map(p => {
    const l = latest(p.id);
    return `<li class="${p.id === activeId ? "active" : ""}" data-pid="${p.id}">${avatar(p, "lg")}<span class="t"><b>${esc(p.name)}</b>`
      + `<small>${l ? `${fmtW(l.kg, p)} ${unitOf(p)} · ${fmtDate(l.t)}` : "Aucune pesée"}${p.linkNutri ? " · MyNutriScale" : ""}</small></span>`
      + (p.id === activeId ? `<span class="ok">${icon("check")}</span>` : "") + `</li>`;
  }).join("");
  $("btnAddProfile").disabled = profiles.length >= MAX_PROFILES;
  fillForm(profiles.find(p => p.id === editingId) || active());
}
function fillForm(p){
  editingId = p ? p.id : null;
  $("profEditTitle").textContent = p ? `Profil de ${p.name}` : "Nouveau profil";
  $("fName").value = p?.name || ""; $("fSex").value = p?.sex || "f"; $("fBirth").value = p?.birth || "";
  $("fHeight").value = p?.height || ""; $("fUnit").value = p?.unit || "kg"; $("fPal").value = p?.pal || "1.375";
  $("fTarget").value = p && num(p.target) ? nf(show(num(p.target), p), 1).replace(/\s/g, "").replace(",", ".") : "";
  $("fLinkNutri").checked = !!p?.linkNutri;
  editColor = p?.color || COLORS[profiles.length % COLORS.length];
  $("fColors").innerHTML = COLORS.map(c => `<button style="background:${c}" data-color="${c}" class="${c === editColor ? "on" : ""}" aria-label="Couleur"></button>`).join("");
  $("btnDelProfile").hidden = !p || profiles.length < 2;
}

// =====================================================================
// Décodage de la balance (appris par calibrage)
// =====================================================================
const KNOWN_SERVICES = [0x181d, 0x181b, 0x180a, 0x180f, 0x1800, 0x1801, 0xffe0, 0xfff0, 0xffb0, 0xffc0, 0xffd0, 0xff00, 0xffa0,
  0xfee7, 0xae00, 0x1910, 0xfe59, 0x78b2, "6e400001-b5a3-f393-e0a9-e50e24dcca9e"];
let decoder = store.get("decoder", null);
let labels = store.get("labels", []).map(l => l.val == null ? {uuid: l.uuid, hex: l.hex, val: l.kg, unit: "kg"} : l);
// Deux interprétations comparées sans tenir compte de l'indicateur d'unité détecté
const sameDec = (a, b) => !!a && !!b && JSON.stringify({...a, unitFlag: 0, mode: a.mode || "kg"}) === JSON.stringify({...b, unitFlag: 0, mode: b.mode || "kg"});
const toKgFrom = (v, unit) => unit === "lb" ? v / LB : v;

function readInt(b, off, len, le, signed){
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + (le ? b[off + len - 1 - i] : b[off + i]);
  if (signed && v >= 2 ** (8 * len - 1)) v -= 2 ** (8 * len);
  return v;
}
function parseAscii(b){
  const s = asciiOf(b); if (!s) return null;
  const m = s.match(/[-+]?\s*\d+(?:[.,]\d+)?/); if (!m) return null;
  return parseFloat(m[0].replace(/\s/g, "").replace(",", "."));
}
function decodeWith(cfg, uuid, b){
  if (!cfg || cfg.charUuid !== uuid) return null;
  if (cfg.type === "ascii") return parseAscii(b);
  if (b.length < cfg.offset + cfg.len) return null;
  return readInt(b, cfg.offset, cfg.len, cfg.le, cfg.signed) / cfg.div;
}
function decode(uuid, b){
  // Caractéristique Bluetooth standard « Weight Measurement » (0x2A9D)
  if (shortUuid(uuid) === "2a9d" && b.length >= 3) {
    const raw = b[1] | (b[2] << 8);
    return (b[0] & 1) ? raw * 0.01 / LB : raw * 0.005;
  }
  const v = decodeWith(decoder, uuid, b);
  if (v === null) return null;
  if ((decoder.mode || "kg") === "kg") return v;          // la balance envoie toujours des kg
  return toKgFrom(v, frameUnit(b) || scaleUnit);           // la balance envoie la valeur affichée
}
// Unité indiquée dans la trame elle-même (détectée en calibrant une fois en kg et une fois en lb)
function frameUnit(b){
  const f = decoder?.unitFlag;
  if (!f || b.length <= f.index) return null;
  return b[f.index] === f.lb ? "lb" : b[f.index] === f.kg ? "kg" : null;
}
function detectUnitFlag(c){
  if (c.type !== "int" || c.mode !== "disp") return null;
  const L = labels.filter(l => l.uuid === c.charUuid).map(l => ({...l, bytes: fromHex(l.hex)}));
  const lbs = L.filter(l => l.unit === "lb"), kgs = L.filter(l => l.unit === "kg");
  if (!lbs.length || !kgs.length) return null;
  const n = Math.min(...L.map(l => l.bytes.length));
  for (let i = 0; i < n; i++) {
    if (i >= c.offset && i < c.offset + c.len) continue;
    const a = new Set(lbs.map(l => l.bytes[i])), k = new Set(kgs.map(l => l.bytes[i]));
    if (a.size === 1 && k.size === 1 && [...a][0] !== [...k][0]) return {index: i, lb: [...a][0], kg: [...k][0]};
  }
  return null;
}
function describe(c){
  const m = c.mode === "disp" ? " — valeur dans l'unité affichée" : " — valeur toujours en kg";
  if (c.type === "ascii") return "Texte ASCII contenant le nombre" + m;
  return `Octets ${c.offset}–${c.offset + c.len - 1}, ${c.len * 8} bits ${c.le ? "petit-boutiste" : "gros-boutiste"}${c.div > 1 ? ", ÷ " + c.div : ""}${m}`;
}
function findCandidates(){
  if (!labels.length) return [];
  const uuid = labels[labels.length - 1].uuid;
  const L = labels.filter(l => l.uuid === uuid).map(l => ({...l, bytes: fromHex(l.hex)}));
  const minLen = Math.min(...L.map(l => l.bytes.length));
  const fits = c => L.every(l => {
    const v = decodeWith(c, uuid, l.bytes); if (v === null) return false;
    const target = c.mode === "disp" ? l.val : toKgFrom(l.val, l.unit);
    return Math.abs(v - target) <= (l.unit === "lb" ? 0.12 : 0.06);
  });
  const out = [];
  for (const mode of ["disp", "kg"]) {
    const ascii = {charUuid: uuid, type: "ascii", mode};
    if (fits(ascii)) out.push(ascii);
    for (const len of [2, 3, 4])
      for (let off = 0; off + len <= minLen; off++)
        for (const le of [false, true])
          for (const div of [10, 100, 1000, 200, 20, 1]) {
            const c = {charUuid: uuid, type: "int", offset: off, len, le, signed: false, div, mode};
            if (fits(c)) out.push(c);
          }
  }
  return out;
}
function applyDecoder(c){
  decoder = {...c}; const f = detectUnitFlag(decoder); if (f) decoder.unitFlag = f;
  store.set("decoder", decoder);
}
function addLabel(val){
  if (!lastFrame) return toast("Aucune donnée reçue de la balance pour l'instant.");
  labels.push({uuid: lastFrame.uuid, hex: toHex(lastFrame.bytes), val, unit: scaleUnit});
  store.set("labels", labels);
  const c = findCandidates();
  if (c.length && (!decoder || !c.some(x => sameDec(x, decoder)))) {
    applyDecoder(c[0]);
    toast(labels.length < 2 ? "Décodage trouvé ✓ — confirme-le avec une 2e pesée d'un poids différent" : "Décodage confirmé ✓");
  } else if (!c.length) toast(`Aucune correspondance. Vérifie le poids saisi et que le bouton kg/lb correspond à l'écran de la balance.`);
  else { applyDecoder(c.find(x => sameDec(x, decoder))); toast("Décodage confirmé ✓"); }
  const v = decoder ? decode(lastFrame.uuid, lastFrame.bytes) : null; if (v !== null) onWeight(v);
  renderDecoder(); showWeight();
}

// =====================================================================
// Protocole BW-SC3 (« ScaleV2 » dans l'application BewellConnect)
// Service FFE0 : notifications sur FFE1, commandes écrites sur FFE3.
// Octet 0 : 08 = balance → appli, 09 = appli → balance ; octet 1 = longueur ; octet 3 = type.
//   08 07 07 B0 LL PP PP  pesée : poids = ⌈PPPP / 20⌉ × 0,1 kg (toujours en kg), LL = 00 quand verrouillé
//   08 11 07 B1 …         pesée avec composition corporelle (en 2 trames, à acquitter par 09 05 07 B1 nn)
// L'unité de l'écran est le dernier octet de « choisir le profil » (1 = kg, 2 = lb). L'appli d'origine
// envoie à chaque connexion : supprimer le profil 1 → l'enregistrer → le choisir avec l'unité.
// =====================================================================
const isBW = () => /^BW-SC/i.test(device?.name || store.get("deviceName", ""));
const u16 = (b, i) => b[i] * 256 + b[i + 1];
function nativeFrame(b){
  if (b.length >= 7 && b[0] === 0x08 && b[2] === 0x07 && b[3] === 0xB0)
    return {kg: Math.ceil(u16(b, 5) / 20) / 10, lock: b[4] === 0};
  if (b.length >= 17 && b[0] === 0x08 && b[2] === 0x07 && b[3] === 0xB1 && b[5] === 1)
    return {kg: Math.ceil(u16(b, 11) / 20) / 10, lock: true, part: 1,
            fat: u16(b, 13) / 10, water: u16(b, 15) / 10};
  if (b.length >= 12 && b[0] === 0x08 && b[2] === 0x07 && b[3] === 0xB1 && b[5] === 2)
    return {part: 2, muscle: u16(b, 7) / 10, bone: b[9] / 10, bmr: u16(b, 10)};
  return null;
}
function macBytes(){
  const m = (scaleMac || "").toUpperCase().match(/[0-9A-F]{2}/g);
  return m && m.length === 6 ? m.map(h => parseInt(h, 16)).reverse() : null;   // octets dans l'ordre inverse
}
function profileBytes(){
  const p = active();
  const h = Math.round(num(p.height) || 170), a = ageOf(p) || 30;
  return [1, Math.min(255, h), Math.min(99, Math.max(10, a)), p.sex === "m" ? 0 : 1];   // n° de profil, taille, âge, sexe
}
let ackWait = null;
function waitAck(type, ms = 2000){
  return new Promise(res => { const t = setTimeout(() => { ackWait = null; res(null); }, ms); ackWait = {type, res: v => { clearTimeout(t); ackWait = null; res(v); }}; });
}
const ffe3 = () => chars.find(x => shortUuid(x.c.uuid) === "ffe3")?.c.uuid;
async function sendUnitToScale(u){
  const mac = macBytes(), w = ffe3();
  if (!device?.gatt?.connected || !w) return "off";
  if (!mac) return "nomac";
  const [id, h, a, g] = profileBytes();
  const cmd = arr => toHex(arr);
  await writeCmd(w, cmd([0x09, 0x0B, 0x07, 0xA1, ...mac, id]));            // supprimer le profil 1
  await waitAck(0xA1);
  await writeCmd(w, cmd([0x09, 0x0E, 0x07, 0xA0, ...mac, id, h, a, g]));   // l'enregistrer
  await waitAck(0xA0);
  await writeCmd(w, cmd([0x09, 0x0F, 0x07, 0xA5, ...mac, id, h, a, g, u === "lb" ? 2 : 1]));  // le choisir + unité
  const st = await waitAck(0xA5);
  return st === 1 ? "ok" : st == null ? "noack" : "refused";
}
function unitResultMsg(r, u){
  return r === "ok" ? `Balance réglée en ${u} ✓`
    : r === "nomac" ? `L'appli affiche en ${u}. Pour changer aussi l'écran de la balance, saisis son adresse Bluetooth dans Réglages.`
    : r === "off" ? `L'appli affiche en ${u}. La balance passera en ${u} à la prochaine connexion.`
    : r === "refused" ? "La balance a refusé la commande : vérifie son adresse Bluetooth dans Réglages."
    : `Commande ${u} envoyée (pas de réponse de la balance : regarde son écran).`;
}

// Bouton kg / lb : affichage de l'appli et du profil actif + écran de la balance
async function setScaleUnit(u, send = true){
  scaleUnit = u; store.set("scaleUnit", u);
  const p = active(); p.unit = u; saveAll();
  renderTop(); renderHome(); showWeight();
  if ($("tab-chart").classList.contains("on")) renderChart();
  if (send) toast(unitResultMsg(await sendUnitToScale(u), u));
}
function renderDecoder(){
  $("decoderState").innerHTML = nativeSeen || (!decoder && isBW()) ? `<span class="ok">Protocole BW-SC3 reconnu :</span> le poids est lu directement, aucun calibrage nécessaire.`
    : decoder ? `<span class="ok">Décodage actif :</span> ${esc(describe(decoder))} (caractéristique ${esc(shortUuid(decoder.charUuid))})`
    : `<span class="bad">Décodage pas encore réglé.</span>`;
  $("calibState").textContent = labels.length ? `${labels.length} poids associé(s). ${decoder ? "Décodage actif." : ""}` : "";
  $("unitDetect").innerHTML = macBytes() ? `<span class="ok">Adresse enregistrée.</span> Unité actuelle : <b>${scaleUnit}</b>.`
    : `<span class="bad">Adresse pas encore saisie</span> : le bouton kg/lb ne change que l'affichage de l'appli.`;
  $("labels").innerHTML = labels.map((l, i) => `<li><span class="t"><b>${nf(l.val, 1)} ${l.unit}</b> <span class="mono">${esc(l.hex)}</span></span>`
    + `<button class="del" data-dellabel="${i}">${icon("x")}</button></li>`).join("");
  const cands = findCandidates(), lf = lastFrame;
  $("candidates").innerHTML = !labels.length ? `<li class="empty">Associe au moins un poids.</li>`
    : !cands.length ? `<li class="empty bad">Aucune interprétation ne colle à tous les poids.</li>`
    : cands.slice(0, 12).map((c, i) => {
        const now = lf ? decodeWith(c, lf.uuid, lf.bytes) : null, on = sameDec(decoder, c);
        return `<li><span class="t">${esc(describe(c))}${now !== null ? `<small>→ ${nf(now, 2)} maintenant</small>` : ""}</span>`
          + (on ? `<span class="ok">utilisée</span>` : `<button class="btn mini" data-cand="${i}">Utiliser</button>`) + `</li>`;
      }).join("");
  $("candidates")._cands = cands;
}

// ---------- Journal Bluetooth ----------
const logLines = [];
let lastLogKey = null;
function log(msg, key){
  if (key && key === lastLogKey) { const l = logLines[logLines.length - 1]; l.n++; l.text = l.base + `  (×${l.n})`; }
  else { const base = `${new Date().toLocaleTimeString("fr-FR")}  ${msg}`; logLines.push({base, text: base, n: 1}); if (logLines.length > 400) logLines.shift(); }
  lastLogKey = key || null;
  const el = $("log"), atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
  el.textContent = logLines.map(l => l.text).join("\n");
  if (atBottom) el.scrollTop = el.scrollHeight;
}

// =====================================================================
// Bluetooth
// =====================================================================
function setStatus(text, state){
  $("status").textContent = text;
  $("btnConnect").classList.toggle("on", state === "on");
  $("btnConnect").classList.toggle("busy", state === "busy");
}
function servicesList(){
  const list = [...KNOWN_SERVICES];
  for (const raw of $("extraUuid").value.toLowerCase().split(/[\s,;]+/)) {
    const x = raw.replace(/^0x/, "");
    if (!x) continue;
    if (/^[0-9a-f]{4}$|^[0-9a-f]{8}$/.test(x)) list.push(parseInt(x, 16));
    else if (/^[0-9a-f]{32}$/.test(x)) list.push(x.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"));
    else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x)) list.push(x);
    else log(`UUID ignoré (format non reconnu) : ${raw}`);
  }
  return list;
}
async function connect(){
  if (!navigator.bluetooth) { alert("Ce navigateur ne gère pas le Bluetooth web. Utilise Chrome (ou Brave avec l'option Web Bluetooth activée)."); return; }
  const opts = $("showAll").checked ? {acceptAllDevices: true, optionalServices: servicesList()}
    : {filters: [{namePrefix: "BW-"}, {services: [0x181d]}, {services: [0xffe0]}, {services: [0xfff0]}], optionalServices: servicesList()};
  try { device = await navigator.bluetooth.requestDevice(opts); }
  catch (e) { if (e.name !== "NotFoundError") log("Erreur : " + e.message); return; }
  store.set("deviceName", device.name || "");
  device.addEventListener("gattserverdisconnected", onDisconnected);
  await connectGatt();
}
function onValue(e){ const v = e.target.value; onFrame(e.target.uuid, new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength))); }
function onFrame(uuid, b){
  lastFrame = {uuid, bytes: b};
  const hex = toHex(b), a = asciiOf(b);
  log(`[${shortUuid(uuid)}] ${hex}${a ? `  "${a}"` : ""}`, uuid + hex);
  $("btnLabel").disabled = false;
  // Réponse à une commande (supprimer / enregistrer / choisir le profil)
  if (ackWait && b.length >= 5 && b[0] === 0x08 && b[3] === ackWait.type) { ackWait.res(b[4]); return; }
  // Protocole connu de la BW-SC3 : pas besoin de calibrage
  const n = nativeFrame(b);
  if (n) {
    nativeSeen = true;
    if (n.part) { const w = ffe3(); if (w) writeCmd(w, toHex([0x09, 0x05, 0x07, 0xB1, n.part])); }   // accusé de réception
    if (n.kg != null && n.kg < 300) onWeight(n.kg, n.lock); else showWeight();
    if (n.part) addComposition(n);
    if ($("setup").open) renderDecoder();
    return;
  }
  const fu = decoder ? frameUnit(b) : null;
  if (fu && fu !== scaleUnit) setScaleUnit(fu, false);    // la balance indique elle-même son unité
  const kg = decode(uuid, b);
  if (kg !== null && Number.isFinite(kg) && kg >= 0 && kg < 300) onWeight(kg);
  else showWeight();
  if ($("setup").open) renderDecoder();
}
// Composition corporelle (si la balance la mesure) ajoutée à la pesée en cours
function addComposition(n){
  const w = weights.find(x => x.id === session.recordedId); if (!w) return;
  const keys = n.part === 1 ? ["fat", "water"] : ["muscle", "bone", "bmr"];
  let changed = false;
  for (const k of keys) if (n[k] > 0) { w[k] = n[k]; changed = true; }
  if (changed) { saveAll(); renderPending(); }
}
async function connectGatt(){
  setStatus("Connexion…", "busy");
  try {
    const server = await device.gatt.connect();
    const services = await server.getPrimaryServices();
    chars = [];
    for (const s of services) { let cs = []; try { cs = await s.getCharacteristics(); } catch {} for (const c of cs) chars.push({svc: s.uuid, c}); }
    renderChars();
    if (!chars.length) log("Aucune caractéristique accessible. Indique l'UUID du service de la balance, puis reconnecte.");
    for (const {c} of chars) {
      if (c.properties.notify || c.properties.indicate) {
        c.addEventListener("characteristicvaluechanged", onValue);
        try { await c.startNotifications(); log(`Abonné à ${shortUuid(c.uuid)}`); } catch (e) { log(`Abonnement impossible à ${shortUuid(c.uuid)} : ${e.message}`); }
      }
    }
    for (const {c} of chars) {
      if (c.properties.read) {
        try { const v = await c.readValue(), b = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)), a = asciiOf(b);
              log(`Lecture ${shortUuid(c.uuid)} : ${toHex(b)}${a ? `  "${a}"` : ""}`); } catch {}
      }
    }
    setStatus(device.name || "Connectée", "on");
    const init = store.get("initCmd", null);
    if (init) await writeCmd(init.uuid, init.hex);
    // Comme l'appli d'origine : profil + unité envoyés à chaque connexion
    if (ffe3() && macBytes()) {
      const r = await sendUnitToScale(scaleUnit);
      log(r === "ok" ? `Balance réglée en ${scaleUnit}` : `Réglage de l'unité : ${r === "refused" ? "refusé (adresse incorrecte ?)" : "pas de réponse"}`);
    }
  } catch (e) { log("Erreur de connexion : " + e.message); setStatus("Connecter"); }
  showWeight();
}
async function onDisconnected(){
  setStatus("Connecter");
  current = null; stable = false; session = {recordedId: null}; showWeight();
  if (manualDisconnect) { manualDisconnect = false; return; }
  log("Connexion perdue (la balance s'éteint seule après ~10 s), nouvelle tentative…");
  for (let i = 0; i < 3 && device && !device.gatt.connected; i++) { await new Promise(r => setTimeout(r, 1500)); try { await connectGatt(); } catch {} }
  if (!device?.gatt?.connected) log("Reconnexion impossible : rallume la balance (monte dessus) puis appuie sur Connecter.");
}
function renderChars(){
  $("chars").innerHTML = chars.map(({svc, c}) => {
    const props = ["read", "write", "writeWithoutResponse", "notify", "indicate"].filter(k => c.properties[k]).join(", ");
    return `<li><span class="t">${esc(shortUuid(svc))} › ${esc(shortUuid(c.uuid))}</span><span class="hint">${props}</span></li>`;
  }).join("") || `<li class="empty">—</li>`;
  const w = chars.filter(({c}) => c.properties.write || c.properties.writeWithoutResponse);
  $("writeChar").innerHTML = w.map(({c}) => `<option value="${c.uuid}">${esc(shortUuid(c.uuid))}</option>`).join("") || `<option value="">Aucune caractéristique inscriptible</option>`;
  $("btnWrite").disabled = !w.length;
  const init = store.get("initCmd", null);
  if (init) { $("writeChar").value = init.uuid; $("writeHex").value = init.hex; $("sendOnConnect").checked = true; }
}
async function writeCmd(uuid, hex){
  const ch = chars.find(x => x.c.uuid === uuid)?.c;
  if (!ch) { log("Caractéristique introuvable pour l'envoi"); return; }
  try {
    const data = fromHex(hex);
    if (ch.properties.write) await ch.writeValueWithResponse(data); else await ch.writeValueWithoutResponse(data);
    log(`Envoyé à ${shortUuid(uuid)} : ${toHex(data)}`);
  } catch (e) { log("Échec de l'envoi : " + e.message); }
}

// =====================================================================
// Événements
// =====================================================================
function goTab(name){
  document.querySelectorAll(".tabbar button").forEach(x => x.classList.toggle("on", x.dataset.tab === name));
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("on", t.id === "tab-" + name));
  window.scrollTo(0, 0);
  if (name === "home") renderHome();
  if (name === "chart") renderChart();
  if (name === "profiles") { editingId = activeId; renderProfiles(); }
  if (name === "settings") renderDecoder();
}
document.querySelectorAll(".tabbar button").forEach(b => b.onclick = () => goTab(b.dataset.tab));
$("btnProfile").onclick = () => goTab("profiles");
$("btnConnect").onclick = () => { if (device?.gatt?.connected) { if (confirm("Déconnecter la balance ?")) { manualDisconnect = true; device.gatt.disconnect(); } } else connect(); };

$("btnCalib").onclick = () => { const kg = num($("calibWeight").value); if (kg === null) return toast("Saisis le poids affiché, en kg."); $("calibWeight").value = ""; addLabel(kg); };
$("pendingCard").onclick = e => {
  const w = weights.find(x => x.id === session.recordedId);
  if (e.target.closest("#pendClose")) { $("pendingCard").hidden = true; return; }
  if (!w) return;
  if (e.target.closest("#pendUndo")) { weights = weights.filter(x => x !== w); saveAll(); session.recordedId = "annulée"; $("pendingCard").hidden = true; renderHome(); toast("Pesée annulée"); return; }
  const pid = e.target.closest("[data-assign]")?.dataset.assign;
  if (pid) { w.pid = pid; activeId = pid; saveAll(); syncNutri(w); renderPending(); renderHome(); toast(`Pesée attribuée à ${profiles.find(p => p.id === pid).name}`); }
};

const delWeight = e => {
  const id = e.target.closest("[data-delw]")?.dataset.delw; if (!id) return;
  const w = weights.find(x => x.id === id); if (!w) return;
  if (!confirm(`Supprimer la pesée de ${fmtW(w.kg)} ${unitOf()} du ${fmtDateTime(w.t)} ?`)) return;
  weights = weights.filter(x => x !== w); saveAll(); renderHome(); if ($("tab-chart").classList.contains("on")) renderChart();
};
$("lastList").onclick = delWeight;
$("histList").onclick = delWeight;

$("btnManual").onclick = () => {
  $("manualForm").hidden = false;
  const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  $("mDate").value = d.toISOString().slice(0, 16);
  $("mWeight").placeholder = unitOf(); $("mWeight").focus();
};
$("btnManualCancel").onclick = () => $("manualForm").hidden = true;
$("btnManualSave").onclick = () => {
  const v = num($("mWeight").value), t = new Date($("mDate").value).getTime();
  if (!v || !(v > 0) || !Number.isFinite(t)) return toast("Indique un poids et une date.");
  const w = {id: uid(), pid: active().id, t, kg: Math.round(fromUnit(v) * 10) / 10, src: "Saisie manuelle"};
  weights.push(w); saveAll(); if (t >= latest(w.pid).t) syncNutri(w);
  $("mWeight").value = ""; $("manualForm").hidden = true; renderHome(); toast("Pesée enregistrée ✓");
};

$("period").onclick = e => {
  const p = e.target.dataset.p; if (p === undefined) return;
  periodDays = +p; $("period").querySelectorAll("button").forEach(b => b.classList.toggle("on", b === e.target)); renderChart();
};
$("btnCsv").onclick = exportCsv;
$("btnPrint").onclick = printReport;

$("profList").onclick = e => {
  const li = e.target.closest("[data-pid]"); if (!li) return;
  activeId = li.dataset.pid; editingId = activeId; saveAll(); renderTop(); renderProfiles();
  toast(`Profil actif : ${active().name}`);
};
$("btnAddProfile").onclick = () => { if (profiles.length >= MAX_PROFILES) return; fillForm(null); $("fName").focus(); $("profEdit").scrollIntoView({behavior: "smooth"}); };
$("fColors").onclick = e => { const c = e.target.dataset.color; if (!c) return; editColor = c; $("fColors").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.color === c)); };
$("btnSaveProfile").onclick = () => {
  const name = $("fName").value.trim();
  if (!name) return toast("Indique un prénom.");
  let p = profiles.find(x => x.id === editingId);
  const isNew = !p;
  if (isNew) { if (profiles.length >= MAX_PROFILES) return; p = {id: uid()}; profiles.push(p); }
  const oldTarget = num(p.target);
  Object.assign(p, {name, color: editColor, sex: $("fSex").value, birth: $("fBirth").value, height: $("fHeight").value, unit: $("fUnit").value, pal: $("fPal").value});
  const t = num($("fTarget").value);
  p.target = t ? Math.round(fromUnit(t, p) * 10) / 10 : "";
  if (p.target && Math.abs((oldTarget || 0) - p.target) > 0.05) p.targetStart = latest(p.id)?.kg ?? null;   // nouveau départ de l'objectif
  if ($("fLinkNutri").checked) { profiles.forEach(x => x.linkNutri = false); p.linkNutri = true; const l = latest(p.id); if (l) syncNutri(l); }
  else p.linkNutri = false;
  if (isNew) activeId = p.id;
  editingId = p.id; saveAll(); renderTop(); renderProfiles();
  toast(isNew ? `Profil ${name} créé ✓` : "Profil enregistré ✓");
};
$("btnDelProfile").onclick = () => {
  const p = profiles.find(x => x.id === editingId); if (!p || profiles.length < 2) return;
  const n = pWeights(p.id).length;
  if (!confirm(`Supprimer le profil ${p.name}${n ? ` et ses ${n} pesée(s)` : ""} ? Cette action est définitive.`)) return;
  profiles = profiles.filter(x => x !== p); weights = weights.filter(w => w.pid !== p.id);
  if (activeId === p.id) activeId = profiles[0].id;
  editingId = activeId; saveAll(); renderTop(); renderProfiles();
};

const BACKUP_KEYS = ["profiles", "active", "weights", "decoder", "labels", "initCmd", "extraUuid", "scaleUnit", "scaleMac"];
$("btnBackup").onclick = () => {
  const data = {app: "myscale", version: 1, date: new Date().toISOString()};
  for (const k of BACKUP_KEYS) data[k] = store.get(k, null);
  download(`myscale_sauvegarde_${localDate(new Date())}.json`, JSON.stringify(data, null, 1), "application/json");
};
$("btnRestore").onclick = () => $("restoreFile").click();
$("restoreFile").onchange = async () => {
  const file = $("restoreFile").files[0]; if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== "myscale") throw new Error();
    if (!confirm("Remplacer les données actuelles par celles de la sauvegarde ?")) return;
    for (const k of BACKUP_KEYS) if (k in data) store.set(k, data[k]);
    location.reload();
  } catch { toast("Ce fichier n'est pas une sauvegarde MyScale valide."); }
  $("restoreFile").value = "";
};

$("btnLabel").onclick = () => { const kg = num($("knownWeight").value); if (kg === null) return toast("Saisis le poids affiché, en kg."); $("knownWeight").value = ""; addLabel(kg); };
$("labels").onclick = e => { const i = e.target.closest("[data-dellabel]")?.dataset.dellabel; if (i === undefined) return; labels.splice(+i, 1); store.set("labels", labels); renderDecoder(); };
$("candidates").onclick = e => {
  const i = e.target.dataset.cand; if (i === undefined) return;
  applyDecoder($("candidates")._cands[+i]); renderDecoder(); showWeight();
};
$("unitSeg").onclick = e => { const u = e.target.dataset.u; if (u) setScaleUnit(u); };
$("scaleMac").value = scaleMac;
$("scaleMac").onchange = () => {
  const v = $("scaleMac").value.trim().toUpperCase();
  const m = v.match(/[0-9A-F]{2}/g);
  scaleMac = m && m.length === 6 && /^[0-9A-F:\-\s]+$/.test(v) ? m.join(":") : "";
  $("scaleMac").value = scaleMac || v;
  store.set("scaleMac", scaleMac);
  renderDecoder();
  if (v && !scaleMac) toast("Adresse non reconnue : il faut 6 paires de caractères (0-9, A-F) séparées par « : ».");
};
const testUnit = u => {
  if (!macBytes()) return toast("Saisis d'abord l'adresse Bluetooth de la balance.");
  if (!device?.gatt?.connected) return toast("Monte sur la balance pour l'allumer, puis appuie sur Connecter.");
  setScaleUnit(u);
};
$("ucTestKg").onclick = () => testUnit("kg");
$("ucTestLb").onclick = () => testUnit("lb");
$("btnResetDecoder").onclick = () => {
  if (!confirm("Oublier le décodage et les poids associés ?")) return;
  decoder = null; labels = []; store.set("decoder", null); store.set("labels", []); current = null; renderDecoder(); showWeight();
};
$("setup").ontoggle = () => { if ($("setup").open) renderDecoder(); };
$("extraUuid").value = store.get("extraUuid", "");
$("extraUuid").onchange = () => store.set("extraUuid", $("extraUuid").value.trim());
$("showAll").checked = !!store.get("showAll", false);
$("showAll").onchange = () => store.set("showAll", $("showAll").checked);
$("btnWrite").onclick = () => writeCmd($("writeChar").value, $("writeHex").value);
$("sendOnConnect").onchange = () => store.set("initCmd", $("sendOnConnect").checked ? {uuid: $("writeChar").value, hex: $("writeHex").value} : null);
$("btnClearLog").onclick = () => { logLines.length = 0; lastLogKey = null; $("log").textContent = ""; };
$("btnCopyLog").onclick = async () => {
  const report = ["Appareil : " + (device?.name || store.get("deviceName", "?")),
    "Caractéristiques :", ...chars.map(({svc, c}) => `  ${svc} › ${c.uuid} [${["read", "write", "writeWithoutResponse", "notify", "indicate"].filter(k => c.properties[k]).join(",")}]`),
    "Unité de la balance : " + scaleUnit,
    "Poids associés :", ...labels.map(l => `  ${l.val} ${l.unit}  [${shortUuid(l.uuid)}] ${l.hex}`),
    "Décodage : " + (decoder ? describe(decoder) : "aucun"), "Journal :", ...logLines.map(l => "  " + l.text)].join("\n");
  try { await navigator.clipboard.writeText(report); toast("Journal copié ✓"); } catch { prompt("Copie ce texte :", report); }
};

// =====================================================================
// Démarrage
// =====================================================================
ensureProfile();
renderHome(); showWeight();
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) navigator.serviceWorker.register("sw.js").catch(() => {});
