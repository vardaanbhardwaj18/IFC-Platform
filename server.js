// IFC Platform server: serves the app, shares state between users, and runs AI reconciliation
// using the free Google Gemini API. No npm packages needed (Node 18+).
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.GEMINI_API_KEY || "";
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
// The website files sit next to server.js (no "public" folder), so serve from here,
// but ONLY these files, so server.js, package.json and state.json are never exposed.
const PUBLIC = __dirname;
const ALLOWED = new Set(["index.html", "pdf.min.js", "pdf.worker.min.js", "xlsx.full.min.js"]);
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, "state.json");
const ACCESS_CODE = process.env.ACCESS_CODE || ""; // optional simple password for the whole site
const MAX_ROWS = 400; // rows per file sent to the AI (keeps within free limits)

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".csv": "text/csv", ".ico": "image/x-icon" };

let state = {};
try { state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch (e) {}
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch (e) { console.error("state save failed:", e.message); } }, 500);
}

function readBody(req, limit = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => { size += c.length; if (size > limit) { reject(new Error("Request too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function send(res, code, obj) {
  const body = typeof obj === "string" ? obj : JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(body);
}

function trimFile(e) {
  if (e.inline) return { name: e.name, note: "This file is attached to the message as a separate document/image part. Read it directly." };
  if (e.text !== undefined) return { name: e.name, text: String(e.text).slice(0, 20000) };
  const rows = (e.rows || []).slice(0, MAX_ROWS);
  return { name: e.name, headers: e.headers, rows, truncated: (e.rows || []).length > MAX_ROWS };
}

async function runAI(payload) {
  const sys = `You are an internal-financial-controls testing agent. You are given a control, a testing prompt, a sample file (the system data) and evidence files. Follow the testing prompt exactly. Compare the sample records against the evidence and report every mismatch honestly. Do not invent data.
Respond ONLY with JSON of this shape:
{"overall_result":"PASSED" or "FAILED" (optionally with a short reason),
 "summary":"2-4 sentence plain-English summary",
 "columns":["Record","Check 1",...,"Remarks"],  // table columns, first is the record identifier, the LAST column must always be "Remarks"
 "records":[{"<column>":"value", ...}],  // one object per sample record, using exactly the columns above; use values like "MATCHED", "EXCEPTION", "NOT FOUND"
 "exceptions":[{"record":"","failed_field":"","system_value":"","evidence_value":"","variance":"","reason":""}]}
REMARKS RULES: every record must have a "Remarks" value written in plain, simple English for a non-technical finance person. No jargon, no formulas, no column names in code style. For a record with no issue write "All checks passed. No issue found." For a record with one or more exceptions explain in one or two short sentences what is wrong, what the correct value should be, and the rupee or unit difference, for example: "The customer was charged 2.25% interest, but the contract says 2.5% for a 3-month delay. So INR 1,312.50 too little was charged." Use the same plain wording in the "reason" field of exceptions.
If there are no exceptions, return an empty exceptions array and overall_result PASSED.`;
  const user = JSON.stringify({
    testing_prompt: payload.prompt,
    control: payload.control,
    sample: trimFile(payload.sample),
    evidence: (payload.evidence || []).map(trimFile),
    ...(payload.extraSamples && payload.extraSamples.length ? { additional_sample_files: payload.extraSamples.map(trimFile) } : {}),
  });
  const inlineParts = [];
  (payload.evidence || []).filter(e => e.inline).forEach(e => { inlineParts.push({ text: "Evidence file attached: " + e.name }); inlineParts.push({ inlineData: { mimeType: e.inline.mime, data: e.inline.data } }); });
  const url = `${process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com"}/v1beta/models/${MODEL}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: sys }] },
    contents: [{ role: "user", parts: [{ text: user }, ...inlineParts] }],
    generationConfig: { responseMimeType: "application/json", temperature: 0 },
  };
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const text = (((j.candidates || [])[0] || {}).content || {}).parts;
      const raw = text && text.map(p => p.text || "").join("");
      if (!raw) throw new Error("AI returned an empty answer (it may have been blocked). Try again.");
      let parsed;
      try { parsed = JSON.parse(raw); } catch (e) { parsed = JSON.parse(raw.replace(/^```json\s*|```$/g, "")); }
      parsed.records = Array.isArray(parsed.records) ? parsed.records : [];
      parsed.exceptions = Array.isArray(parsed.exceptions) ? parsed.exceptions : [];
      // Make sure the table always has a plain-language "Remarks" column, even if the AI forgot it.
      if (!Array.isArray(parsed.columns) || !parsed.columns.length) parsed.columns = parsed.records[0] ? Object.keys(parsed.records[0]) : [];
      if (parsed.columns.length && !parsed.columns.includes("Remarks")) parsed.columns.push("Remarks");
      const idCol = parsed.columns[0], notesByRecord = {};
      parsed.exceptions.forEach(x => { const k = String(x.record == null ? "" : x.record).trim(); (notesByRecord[k] = notesByRecord[k] || []).push(String(x.reason || "").trim()); });
      parsed.records.forEach(r => {
        if (r["Remarks"] && String(r["Remarks"]).trim()) return;
        const k = String(r[idCol] == null ? "" : r[idCol]).trim();
        const flagged = Object.keys(r).some(c => c !== "Remarks" && /EXCEPTION|NOT FOUND|FAIL/i.test(String(r[c])));
        r["Remarks"] = notesByRecord[k] ? notesByRecord[k].filter(Boolean).join(" ") : (flagged ? "One or more checks did not match. Please review this record." : "All checks passed. No issue found.");
      });
      return parsed;
    }
    lastErr = (j.error && j.error.message) || ("AI error " + r.status);
    if (r.status === 429 || r.status >= 500) { await new Promise(s => setTimeout(s, 2500 * (attempt + 1))); continue; }
    break;
  }
  throw new Error(lastErr + (/quota|rate|429/i.test(lastErr) ? " (free daily limit reached, try later or use smaller files)" : ""));
}

// ===== AUTO-RUN: pick sample + evidence files from a OneDrive folder and run the controls with no clicks =====
// Folder layout:  <root>/<Process name>/<Control ID>/  with either
//   (a) sub-folders "Sample" and "Evidence", or (b) files whose names contain "sample" / "evidence".
const ONEDRIVE_LINK = process.env.ONEDRIVE_LINK || "";   // the "Anyone with the link" share URL of the root folder (set in Render, not in code)
const OD_API = process.env.ONEDRIVE_API || "https://api.onedrive.com/v1.0";
const AUTO_KEY = process.env.AUTO_KEY || "";              // secret used by the daily scheduler URL
const AUTO_DAILY_AT = process.env.AUTO_DAILY_AT || "";    // optional "HH:MM" in UTC, e.g. 00:30 (only works while the server is awake)
const AUTO_LOG_FILE = process.env.AUTO_LOG_FILE || path.join(__dirname, "auto_log.json");
let XLSX = null; try { XLSX = require("./xlsx.full.min.js"); } catch (e) { console.error("Excel reader not loaded on server:", e.message); }
let autoRunning = false, autoLast = null, autoLog = [];
try { autoLog = JSON.parse(fs.readFileSync(AUTO_LOG_FILE, "utf8")); } catch (e) {}
const nm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const nowTxt = () => new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
function logAuto(control, result, message) { autoLog.push({ at: nowTxt(), control, result, message: String(message).slice(0, 300) }); autoLog = autoLog.slice(-200); try { fs.writeFileSync(AUTO_LOG_FILE, JSON.stringify(autoLog)); } catch (e) {} }
function odToken(l) { return "u!" + Buffer.from(l).toString("base64").replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-"); }
let odMode = null, odLive = null, odLink = ONEDRIVE_LINK, odTried = [], odChainCache = null;
const OD_HEAD = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", "Accept": "application/json, text/html;q=0.8,*/*;q=0.5" };
function parseLive(u) { // find cid / item id / authkey inside an onedrive.live.com style address
  try {
    const x = new URL(u), rd = x.searchParams.get("redeem");
    if (rd) return parseLive(Buffer.from(rd, "base64").toString("utf8"));
    let cid = x.searchParams.get("cid"), id = x.searchParams.get("id") || x.searchParams.get("resid"), ak = x.searchParams.get("authkey") || "";
    if (!cid && id && id.includes("!")) cid = id.split("!")[0];
    if (cid && id) return { cid: cid.toLowerCase(), id, ak };
  } catch (e) {}
  return null;
}
async function odChain() { // the short link plus every address it redirects to
  if (odChainCache) return odChainCache;
  const chain = [ONEDRIVE_LINK];
  try {
    let u = ONEDRIVE_LINK;
    for (let i = 0; i < 6; i++) {
      const p = parseLive(u); if (p && !odLive) odLive = p;
      const r = await fetch(u, { redirect: "manual", headers: OD_HEAD }); const loc = r.headers.get("location");
      odTried.push("link " + r.status + (loc ? " -> " + new URL(loc, u).host + new URL(loc, u).pathname.slice(0, 40) : ""));
      if (!loc) break; u = new URL(loc, u).href; chain.push(u);
      const q = parseLive(u); if (q && !odLive) odLive = q;
    }
  } catch (e) { odTried.push("resolve failed: " + e.message); }
  return (odChainCache = chain);
}
function odUrl(mode, parts) {
  const p = parts.length ? ":/" + parts.map(encodeURIComponent).join("/") + ":" : "";
  if (mode === "live") return `${OD_API}/drives/${encodeURIComponent(odLive.cid)}/items/${encodeURIComponent(odLive.id)}${p}/children?$top=200` + (odLive.ak ? "&authkey=" + encodeURIComponent(odLive.ak) : "");
  return `${OD_API}/shares/${odToken(odLink)}/root${p}/children?$top=200`;
}
async function odPage(mode, parts) {
  let url = odUrl(mode, parts), out = [];
  while (url) {
    const r = await fetch(url, { headers: OD_HEAD });
    if (!r.ok) { const e = new Error("status " + r.status); e.status = r.status; e.body = await r.text().catch(() => ""); throw e; }
    const j = await r.json(); out.push(...(j.value || [])); url = j["@odata.nextLink"] || null;
  }
  return out;
}
async function odList(parts) {
  const where = "'" + (parts.join("/") || "root") + "'";
  let first = null;
  try {
    if (odMode) return await odPage(odMode, parts);
    // first call: try the share interface with the short link and with every address it redirects to, then the direct folder id
    const chain = await odChain();
    for (const l of chain) {
      odLink = l;
      try { const r = await odPage("shares", parts); odMode = "shares"; return r; } catch (e1) { first = first || e1; odTried.push("share interface (" + new URL(l).host + new URL(l).pathname.slice(0, 18) + ") " + (e1.status || e1.message)); }
    }
    if (odLive) { try { const r = await odPage("live", parts); odMode = "live"; return r; } catch (e2) { odTried.push("direct folder id " + (e2.status || e2.message)); } }
    else odTried.push("no folder id (cid/id) found in the link");
    throw first || new Error("failed");
  } catch (e) {
    const st = e.status;
    const tried = odTried.length ? " Tried: " + odTried.join("; ") + "." : "";
    throw new Error(`OneDrive ${st || "error"} while opening ${where}.` + (st === 401 || st === 403 ? " OneDrive refused anonymous access." + tried + " Fix: in OneDrive choose Share > Embed on the IFC folder, copy the address inside src=\"...\" and put that in ONEDRIVE_LINK." : st === 404 ? " Folder not found - check the folder name." : tried + " " + String(e.body || e.message).slice(0, 120)));
  }
}
async function odGet(it) {
  const u = it["@content.downloadUrl"]; if (!u) throw new Error("No download link for " + it.name);
  const r = await fetch(u, { headers: OD_HEAD }); if (!r.ok) throw new Error("Could not download " + it.name + " (" + r.status + ")");
  return Buffer.from(await r.arrayBuffer());
}
function csvParse(t) {
  const rows = []; let r = [], c = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { r.push(c); c = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && t[i + 1] === "\n") i++; r.push(c); c = ""; if (r.some(x => x !== "")) rows.push(r); r = []; }
    else c += ch;
  }
  if (c !== "" || r.length) { r.push(c); if (r.some(x => x !== "")) rows.push(r); }
  return rows;
}
function toTable(name, buf) {
  let rows;
  if (/\.(xlsx|xlsm|xls)$/i.test(name)) {
    if (!XLSX) throw new Error("Excel reader is not available on the server (xlsx.full.min.js missing)");
    const wb = XLSX.read(buf, { type: "buffer" }), ws = wb.Sheets[wb.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "", blankrows: false });
  } else rows = csvParse(buf.toString("utf8").replace(/^\uFEFF/, ""));
  while (rows.length > 1 && rows[0].filter(x => String(x).trim()).length < 2) rows.shift();
  const headers = (rows.shift() || []).map((x, i) => String(x).trim() || "Column " + (i + 1));
  return { name, headers, rows: rows.map(r => headers.map((_, i) => String(r[i] == null ? "" : r[i]).trim())) };
}
const BAD = /EXCEPTION|NOT FOUND|FAIL/i;
function excCount(r) {
  if (!r) return 0; const j = r.ai || {}; let n = 0;
  (j.records || []).forEach(x => { if (Object.keys(x).some(k => k !== "Remarks" && BAD.test(String(x[k] == null ? "" : x[k])))) n++; });
  return Math.max(n, (j.exceptions || []).length);
}
function isCleanRun(r) {
  const j = (r && r.ai) || {}, o = String(j.overall_result || "");
  if (!/PASS/i.test(o) || /FAIL/i.test(o)) return false;
  return (j.records || []).length > 0 && excCount(r) === 0;
}
const procMatch = (name, procs) => {
  const n = nm(name); let hit = procs.filter(p => nm(p) === n);
  if (!hit.length) hit = procs.filter(p => nm(p).startsWith(n) || n.startsWith(nm(p)));
  return hit.length === 1 ? hit[0] : null;
};
function mutate(id, fn) { // re-read the shared state, change one control, save
  const controls = JSON.parse(state.aglius_controls || "[]"), events = JSON.parse(state.aglius_events || "[]");
  const c = controls.find(x => x.id === id); if (!c) return;
  fn(c, events);
  state.aglius_controls = JSON.stringify(controls); state.aglius_events = JSON.stringify(events.slice(-500)); persist();
}
function pushHist(x, e) { (x.autoHistory = x.autoHistory || []).push({ at: nowTxt(), ...e }); x.autoHistory = x.autoHistory.slice(-15); }
const MIMES = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
async function autoOne(c, ctx, opts) {
  // Layout:  <root>/<Process>/Sample/*  and  <root>/<Process>/Evidence/*   (a <Control ID>/ folder inside the process folder is used first if it exists)
  const folder = ctx.rootDirs.find(d => nm(d.name) === nm(c.process)) || ctx.rootDirs.find(d => nm(d.name) && (nm(c.process).startsWith(nm(d.name)) || nm(d.name).startsWith(nm(c.process))));
  if (!folder) return { skipped: "No folder named '" + c.process + "' in OneDrive" };
  if (!ctx.cache[folder.name]) ctx.cache[folder.name] = await odList([folder.name]);
  let base = [folder.name], L = ctx.cache[folder.name];
  const cf = L.find(d => d.folder && nm(d.name) === nm(c.id));
  if (cf) { base = [folder.name, cf.name]; L = await odList(base); }
  const sub = rx => L.find(x => x.folder && rx.test(x.name));
  const sd = sub(/^sample/i), ed = sub(/^evidence/i);
  if (!sd) return { skipped: "No 'Sample' folder inside " + base.join("/") };
  if (!ed) return { skipped: "No 'Evidence' folder inside " + base.join("/") };
  const newest = (a, b) => String(b.lastModifiedDateTime).localeCompare(String(a.lastModifiedDateTime));
  const sAll = (await odList([...base, sd.name])).filter(x => x.file).sort(newest);
  const eAll = (await odList([...base, ed.name])).filter(x => x.file).sort(newest);
  const isTab = n => /\.(xlsx|xlsm|xls|csv)$/i.test(n), ext = n => (String(n).split(".").pop() || "").toLowerCase();
  const okEv = n => isTab(n) || MIMES[ext(n)] || ext(n) === "txt";
  const sFiles = sAll.filter(x => isTab(x.name)), sIgnored = sAll.filter(x => !isTab(x.name)).map(x => x.name);
  if (!sFiles.length) return { skipped: "No Excel/CSV file found in the Sample folder" };
  const eFiles = eAll.filter(x => okEv(x.name)), eIgnored = eAll.filter(x => !okEv(x.name)).map(x => x.name);
  if (!eFiles.length) return { skipped: "No usable evidence file (Excel, CSV, PDF, image or text) in the Evidence folder" };
  const usedS = sFiles.slice(0, 10), usedE = eFiles.slice(0, 10);
  const sig = [...usedS, ...usedE].map(x => x.name + "|" + x.lastModifiedDateTime + "|" + x.size).join(";");
  if (!opts.force && c.autoSig === sig) return { skipped: "No new files since the last auto-run" };
  // sample: read every file; files with the same columns are joined into one table
  const tabs = []; for (const f of usedS) tabs.push(toTable(f.name, await odGet(f)));
  const sample = { name: tabs.map(t => t.name).join(" + "), headers: tabs[0].headers, rows: [...tabs[0].rows] }, extra = [];
  tabs.slice(1).forEach(t => { if (t.headers.map(nm).join("|") === sample.headers.map(nm).join("|")) sample.rows.push(...t.rows); else extra.push(t); });
  // evidence: tables are parsed here; PDFs and images are attached for the AI to read directly
  const evid = []; let inlineBytes = 0;
  for (const f of usedE) {
    const e = ext(f.name), buf = await odGet(f);
    if (isTab(f.name)) evid.push(toTable(f.name, buf));
    else if (e === "txt") evid.push({ name: f.name, text: buf.toString("utf8") });
    else { inlineBytes += buf.length; if (inlineBytes > 15 * 1024 * 1024) { eIgnored.push(f.name + " (too large)"); continue; } evid.push({ name: f.name, inline: { mime: MIMES[e], data: buf.toString("base64") } }); }
  }
  const j = await runAI({ prompt: c.testingPrompt, control: c.raw || { "Control ID": c.id, Risk: c.risk }, sample, extraSamples: extra, evidence: evid });
  const names = [...usedS.map(x => x.name), ...usedE.map(x => x.name)];
  const run = { at: nowTxt(), mode: "llm", model: MODEL, prompt: c.testingPrompt, sampleName: sample.name, evidenceNames: usedE.map(x => x.name), ai: j, total: (j.records || []).length, matched: 0, exceptions: (j.exceptions || []).length, rows: [], auto: true, source: "OneDrive" };
  const clean = isCleanRun(run), exc = clean ? 0 : excCount(run);
  const ign = [...sIgnored, ...eIgnored];
  mutate(c.id, (x, events) => {
    x.lastRun = run; x.status = clean ? "Passed" : "Pending Approval"; x.exceptions = exc; x.autoSig = sig;
    x.approval = clean ? { status: "Auto-Approved", note: "100% match - no exceptions found. Approver review not required.", by: "System (auto-run)", at: nowTxt() } : { status: "Pending Approval", note: "", by: "", at: nowTxt() };
    (x.approvalLog = x.approvalLog || []).push({ ...x.approval, note: clean ? x.approval.note : "Automated run from OneDrive submitted for approval" });
    x.autoRun = { at: nowTxt(), ok: true, result: clean ? "passed" : "failed", message: (clean ? "Passed - 100% match (auto-approved)" : "Failed - " + exc + " exception(s), sent to approver") + (ign.length ? ". Ignored unsupported file(s): " + ign.join(", ") : ""), files: names, exceptions: exc };
    pushHist(x, { result: x.autoRun.result, message: x.autoRun.message, files: names, exceptions: exc, routed: clean ? "Auto-approved (skipped approver)" : "Sent to Control Approver" });
    events.push({ id: c.id, event: "Auto-run (OneDrive): " + (clean ? "PASSED, 100% match, auto-approved" : "FAILED, " + exc + " exception(s), sent to approver") + " | " + names.length + " file(s)", time: nowTxt() });
  });
  return { clean, exc };
}
async function runAutoAll(opts) {
  opts = opts || {};
  if (autoRunning) return; autoRunning = true;
  const sum = { tested: 0, passed: 0, failed: 0, skipped: 0, errors: 0 };
  autoLast = { startedAt: nowTxt(), running: true, trigger: opts.trigger || "manual" };
  try {
    if (!ONEDRIVE_LINK) throw new Error("ONEDRIVE_LINK is not set on the server.");
    if (!API_KEY) throw new Error("GEMINI_API_KEY is not set on the server.");
    const controls = JSON.parse(state.aglius_controls || "[]");
    const ctx = { rootDirs: (await odList([])).filter(x => x.folder), cache: {} };
    for (const c of controls) {
      if (opts.only && c.id !== opts.only) continue;
      if (!c.testingPrompt || !c.process) continue;
      try {
        const r = await autoOne(c, ctx, opts);
        if (r.skipped) {
          sum.skipped++;
          const same = /No new files/.test(r.skipped);
          mutate(c.id, x => { if (same && x.autoRun && x.autoRun.result) x.autoRun.checkedAt = nowTxt(); else { x.autoRun = { at: nowTxt(), ok: null, result: "skipped", message: r.skipped }; pushHist(x, { result: "skipped", message: r.skipped }); } });
          logAuto(c.id, "skipped", r.skipped);
        }
        else { sum.tested++; r.clean ? sum.passed++ : sum.failed++; logAuto(c.id, r.clean ? "passed" : "failed", r.clean ? "100% match, auto-approved" : r.exc + " exception(s), sent to approver"); }
      } catch (e) { sum.errors++; mutate(c.id, x => { x.autoRun = { at: nowTxt(), ok: false, result: "error", message: e.message }; pushHist(x, { result: "error", message: e.message }); }); logAuto(c.id, "error", e.message); }
    }
    autoLast = { ...autoLast, running: false, finishedAt: nowTxt(), summary: sum };
  } catch (e) { logAuto("-", "error", e.message); autoLast = { ...autoLast, running: false, finishedAt: nowTxt(), summary: sum, error: e.message }; }
  autoRunning = false;
}
let _dailyDone = "";
if (AUTO_DAILY_AT) setInterval(() => { const d = new Date(), hm = d.toISOString().slice(11, 16), day = d.toISOString().slice(0, 10); if (hm === AUTO_DAILY_AT && _dailyDone !== day) { _dailyDone = day; runAutoAll({ trigger: "daily timer" }).catch(() => {}); } }, 30000);
async function autoBrowse() {
  const root = await odList([]), tree = [];
  for (const d of root.filter(x => x.folder)) { const kids = await odList([d.name]); tree.push({ folder: d.name, children: kids.map(k => (k.folder ? "[folder] " : "") + k.name) }); }
  return { rootFiles: root.filter(x => !x.folder).map(x => x.name), tree };
}

function authOk(req) {
  if (!ACCESS_CODE) return true;
  const m = /(?:^|;\s*)ifc_access=([^;]+)/.exec(req.headers.cookie || "");
  return m && decodeURIComponent(m[1]) === ACCESS_CODE;
}
const LOGIN = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>IFC Platform</title><body style="font-family:Segoe UI,Arial;background:#f2f0ea;display:grid;place-items:center;height:100vh;margin:0"><form method=POST action=/login style="background:#fff;padding:32px;border:1px solid #dcd8cc;border-top:4px solid #b08a4a;width:300px"><h2 style="margin-top:0;color:#0e1a2b">IFC Platform</h2><p style="color:#6b7280;font-size:13px">Enter the access code to continue.</p><input name=code type=password autofocus style="width:100%;padding:10px;box-sizing:border-box;margin-bottom:12px"><button style="width:100%;padding:10px;background:#0e1a2b;color:#fff;border:0">Enter</button></form>`;

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/login" && req.method === "POST") {
      const body = new URLSearchParams(await readBody(req, 10000));
      if (ACCESS_CODE && body.get("code") === ACCESS_CODE) {
        res.writeHead(302, { "Set-Cookie": `ifc_access=${encodeURIComponent(ACCESS_CODE)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`, Location: "/" });
        return res.end();
      }
      res.writeHead(401, { "Content-Type": "text/html" }); return res.end(LOGIN.replace("Enter the access code to continue.", "<span style=color:#b2433b>Wrong code. Try again.</span>"));
    }
    if (u.pathname === "/api/auto/run") { // scheduler / Run-now button
      const keyOk = AUTO_KEY && u.searchParams.get("key") === AUTO_KEY;
      if (!keyOk && !authOk(req)) return send(res, 401, { error: "Not allowed" });
      if (autoRunning) return send(res, 200, { started: false, running: true });
      runAutoAll({ force: u.searchParams.get("force") === "1", only: u.searchParams.get("control") || "", trigger: keyOk ? "scheduler" : "manual" }).catch(e => console.error(e));
      return send(res, 202, { started: true });
    }
    if (!authOk(req)) { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(LOGIN); }

    if (u.pathname === "/api/auto/status") return send(res, 200, { configured: !!ONEDRIVE_LINK, ai: !!API_KEY, excel: !!XLSX, running: autoRunning, last: autoLast, dailyAt: AUTO_DAILY_AT, log: autoLog.slice(-40).reverse() });
    if (u.pathname === "/api/auto/browse") { try { return send(res, 200, await autoBrowse()); } catch (e) { return send(res, 200, { error: e.message }); } }
    if (u.pathname === "/api/health") return send(res, 200, { ok: true, ai: !!API_KEY, model: MODEL });
    if (u.pathname === "/api/state") {
      if (req.method === "GET") return send(res, 200, state);
      if (req.method === "PUT") { state = JSON.parse(await readBody(req)); persist(); return send(res, 200, { ok: true }); }
    }
    if (u.pathname === "/api/flow" && req.method === "POST") {
      if (!API_KEY) return send(res, 503, { error: "AI is not configured. Add GEMINI_API_KEY on the server." });
      const result = await runAI(JSON.parse(await readBody(req)));
      return send(res, 200, result);
    }

    // static files
    let p = decodeURIComponent(u.pathname); if (p === "/") p = "/index.html";
    if (p.startsWith("/assets/")) p = p.slice(7); // the page asks for /assets/x.js; the files live next to server.js
    const file = path.normalize(path.join(PUBLIC, p));
    if (!file.startsWith(PUBLIC) || !ALLOWED.has(path.relative(PUBLIC, file)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});
server.listen(PORT, () => console.log(`IFC Platform running on port ${PORT} | AI: ${API_KEY ? MODEL : "OFF (no GEMINI_API_KEY)"}`));
