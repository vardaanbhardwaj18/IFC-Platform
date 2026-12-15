// IFC Platform server: serves the app, shares state between users, and runs AI reconciliation
// using the free Google Gemini API. No npm packages needed (Node 18+).
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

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
function sendHtml(res, code, html) { res.writeHead(code, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); }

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
 "columns":["Record","<Field> (Sample)","<Field> (Evidence)", ... ,"Evidence File","Exception","Remarks"],  // the LAST two columns are always "Exception" then "Remarks"
 "records":[{"<column>":"value", ...}],  // one object per sample record, using exactly the columns above
 "exceptions":[{"record":"","failed_field":"","system_value":"","evidence_value":"","variance":"","reason":""}]}
COLUMN RULES: the first column is the record identifier (the linking key taken from the sample). After it, include only the valuable fields that were actually used or helped in the reconciliation, as pairs: the value from the sample file named "<Field> (Sample)" followed by the matching value found in the evidence named "<Field> (Evidence)", for example "Quantity (Sample)", "Quantity (Evidence)". Then an "Evidence File" column naming the evidence file(s) where the record was found. Leave out fields that were not used, long text and internal ids. Show the real values from the files, and write "NOT FOUND" where the evidence does not have it, so the reader can compare side by side.
EXCEPTION RULES: the "Exception" column is exactly "Yes" or "No" for each record. One record is one exception, however many of its checks fail: never count or list the individual errors inside a record as separate exceptions. The "exceptions" array must also have only ONE entry per failed record (put all failed fields in "failed_field", separated by commas, and the plain-English reason in "reason").
REMARKS RULES: "Remarks" is written for a non-technical finance person in very simple everyday English. No jargon, no formulas, no column names in code style. For "No" write "All checks passed." For "Yes" write short pointers, each on its own line starting with "• ", saying what is wrong, what the correct value should be and the rupee or unit difference, for example: "• Quantity billed is 108 but only 100 were received, so 8 extra units were billed." "• Invoice amount is INR 54,00,000 but the PO says INR 50,00,000, so INR 4,00,000 too much."
LINKING RULES: the evidence files were uploaded at about the same time as the sample file and belong to it. Work out yourself how each sample record links to the evidence for THIS control, using the control description and the testing prompt. For example in Accounts Payable each PO number in the sample must be found in the GRN and in the Invoice (PDF or image) and the vendor, quantity and amount must agree; in other controls the linking key will be different (item ID, contract number, customer, employee and so on). Identify the linking key(s), search every evidence file (Excel, PDF, image, text) for every sample record, check each type of document the control requires, and report NOT FOUND when a required document or record is missing. Ignore evidence files that are unrelated to the control.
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
      // Normalise: columns end with "Exception" then "Remarks"; one failed record = one exception.
      const EX = "Exception", RM = "Remarks";
      if (!Array.isArray(parsed.columns) || !parsed.columns.length) parsed.columns = parsed.records[0] ? Object.keys(parsed.records[0]) : [];
      parsed.columns = parsed.columns.filter(c => c !== EX && c !== RM).concat([EX, RM]);
      const idCol = parsed.columns[0], byRec = {};
      parsed.exceptions.forEach(x => { const k = String(x.record == null ? "" : x.record).trim(); (byRec[k] = byRec[k] || []).push(x); });
      const uniq = (l, sep) => Array.from(new Set(l.map(s => String(s == null ? "" : s).trim()).filter(Boolean))).join(sep);
      const out = [];
      parsed.records.forEach(r => {
        const k = String(r[idCol] == null ? "" : r[idCol]).trim(), list = byRec[k] || [];
        const given = r[EX] !== undefined && String(r[EX]).trim() !== "";
        const legacy = Object.keys(r).some(c => c !== RM && c !== EX && /^(EXCEPTION|NOT FOUND|FAIL)/i.test(String(r[c])));
        const flagged = (given && /^y/i.test(String(r[EX]))) || list.length > 0 || (!given && legacy);
        r[EX] = flagged ? "Yes" : "No";
        let text = String(r[RM] == null ? "" : r[RM]).trim();
        if (!text) text = flagged ? (uniq(list.map(x => x.reason), "\n") || "One or more checks did not match. Please review this record.") : "All checks passed.";
        r[RM] = flagged ? text.split(/\n|;\s+/).map(s => s.replace(/^[•\-*\s]+/, "").trim()).filter(Boolean).map(s => "• " + s).join("\n") : text;
        if (flagged) out.push({ record: k, failed_field: uniq(list.map(x => x.failed_field), ", "), system_value: uniq(list.map(x => x.system_value), " | "), evidence_value: uniq(list.map(x => x.evidence_value), " | "), variance: uniq(list.map(x => x.variance), " | "), reason: r[RM].replace(/\n/g, " ") });
      });
      parsed.exceptions = out;
      if (out.length && !/FAIL/i.test(String(parsed.overall_result || ""))) parsed.overall_result = "FAILED";
      return parsed;
    }
    lastErr = (j.error && j.error.message) || ("AI error " + r.status);
    if (r.status === 429 || r.status >= 500) { await new Promise(s => setTimeout(s, 2500 * (attempt + 1))); continue; }
    break;
  }
  throw new Error(lastErr + (/quota|rate|429/i.test(lastErr) ? " (free daily limit reached, try later or use smaller files)" : ""));
}

// ===== AUTO-RUN: pick sample + evidence files from OneDrive (Microsoft sign-in) and run the controls with no clicks =====
// Folder layout:  <OneDrive>/Documents/IFC/<Process name>/Sample/*  and  .../Evidence/*
// (an optional <Control ID>/ folder inside the process folder, with its own Sample and Evidence, is used first if it exists)
const AUTO_KEY = process.env.AUTO_KEY || "";              // secret used by the daily scheduler URL
const AUTO_DAILY_AT = process.env.AUTO_DAILY_AT || "";    // optional "HH:MM" in UTC, e.g. 00:30 (only works while the server is awake)
const AUTO_LOG_FILE = process.env.AUTO_LOG_FILE || path.join(__dirname, "auto_log.json");
let XLSX = null; try { XLSX = require("./xlsx.full.min.js"); } catch (e) { console.error("Excel reader not loaded on server:", e.message); }
let autoRunning = false, autoLast = null, autoLog = [];
try { autoLog = JSON.parse(fs.readFileSync(AUTO_LOG_FILE, "utf8")); } catch (e) {}
const nm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const nowTxt = () => new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
function logAuto(control, result, message) { const lm = String(message).slice(0, 300), lp = autoLog[autoLog.length - 1]; if (lp && lp.control === control && lp.result === result && lp.message === lm) return; autoLog.push({ at: nowTxt(), control, result, message: String(message).slice(0, 300) }); autoLog = autoLog.slice(-200); try { fs.writeFileSync(AUTO_LOG_FILE, JSON.stringify(autoLog)); } catch (e) {} }

// ---- Microsoft sign-in (OAuth) and Graph ----
const MS_ID = process.env.MS_CLIENT_ID || "", MS_SECRET = process.env.MS_CLIENT_SECRET || "";
const MS_TENANT = process.env.MS_TENANT || "common";
const MS_AUTH = process.env.MS_AUTH_BASE || "https://login.microsoftonline.com";
const GRAPH = process.env.MS_GRAPH_BASE || "https://graph.microsoft.com/v1.0";
const MS_SCOPE = "offline_access Files.Read.All";
const MS_TOKEN_FILE = process.env.MS_TOKEN_FILE || path.join(__dirname, "ms_token.json");
// where the IFC folder is inside OneDrive. By default tries Documents/IFC and then IFC. Set ONEDRIVE_PATH to force one.
const ROOT_PATHS = process.env.ONEDRIVE_PATH ? [process.env.ONEDRIVE_PATH.replace(/^\/+|\/+$/g, "")] : ["Documents/Internal Financial Controls", "Internal Financial Controls", "Documents/IFC", "IFC"];
let msRefresh = process.env.MS_REFRESH_TOKEN || "";   // optional: paste the token here (Render > Environment) so it survives restarts
try { const t = JSON.parse(fs.readFileSync(MS_TOKEN_FILE, "utf8")); if (t && t.refresh) msRefresh = t.refresh; } catch (e) {}
let msAccess = { token: "", exp: 0 }, odRoot = null;
const msStates = new Map();
function msRedirect(req) {
  const base = (process.env.PUBLIC_URL || (String(req.headers["x-forwarded-proto"] || "http").split(",")[0] + "://" + req.headers.host)).replace(/\/+$/, "");
  return base + "/api/auto/callback";
}
async function msTokenReq(params) {
  const r = await fetch(`${MS_AUTH}/${MS_TENANT}/oauth2/v2.0/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: MS_ID, client_secret: MS_SECRET, scope: MS_SCOPE, ...params }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Microsoft sign-in error: " + String(j.error_description || j.error || r.status).split(/\r|\n/)[0].slice(0, 220));
  if (j.refresh_token) { msRefresh = j.refresh_token; try { fs.writeFileSync(MS_TOKEN_FILE, JSON.stringify({ refresh: msRefresh, at: nowTxt() })); } catch (e) {} }
  msAccess = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 - 60000 };
  return j;
}
async function msToken() {
  if (!MS_ID || !MS_SECRET) throw new Error("Microsoft app is not set up. Add MS_CLIENT_ID and MS_CLIENT_SECRET in Render > Environment.");
  if (msAccess.token && Date.now() < msAccess.exp) return msAccess.token;
  if (!msRefresh) throw new Error("OneDrive is not connected. Open the Control Owner dashboard (or Automated Runs) and click Connect OneDrive.");
  await msTokenReq({ grant_type: "refresh_token", refresh_token: msRefresh });
  return msAccess.token;
}
async function gf(url, tries) {
  tries = tries || 0;
  const r = await fetch(url, { headers: { Authorization: "Bearer " + await msToken() } });
  if ((r.status === 429 || r.status >= 500) && tries < 2) { await new Promise(s => setTimeout(s, 2000 * (tries + 1))); return gf(url, tries + 1); }
  return r;
}
const segs = a => a.map(encodeURIComponent).join("/");
async function odPage(rootPath, parts) {
  const full = [...rootPath.split("/"), ...parts].filter(Boolean);
  let url = `${GRAPH}/me/drive/root:/${segs(full)}:/children?$top=200`, out = [];
  while (url) {
    const r = await gf(url);
    if (!r.ok) { const e = new Error("status " + r.status); e.status = r.status; e.body = await r.text().catch(() => ""); throw e; }
    const j = await r.json(); out.push(...(j.value || [])); url = j["@odata.nextLink"] || null;
  }
  return out;
}
async function odList(parts) {
  const where = "'" + (parts.join("/") || ROOT_PATHS[0]) + "'";
  try {
    if (odRoot !== null) return await odPage(odRoot, parts);
    let lastE;
    for (const rp of ROOT_PATHS) { try { const r = await odPage(rp, parts); odRoot = rp; return r; } catch (e) { lastE = e; if (e.status !== 404) throw e; } }
    throw lastE;
  } catch (e) {
    if (e.status === 401) msAccess = { token: "", exp: 0 };
    if (e.status) {
      const msg = e.status === 401 ? "Microsoft refused the saved sign-in. Click Connect OneDrive again."
        : e.status === 404 ? "Folder not found. Looked for: " + (odRoot !== null ? odRoot : ROOT_PATHS.join(" or ")) + (parts.length ? "/" + parts.join("/") : "") + ". Check the folder name, or set ONEDRIVE_PATH in Render."
        : "Microsoft returned " + e.status + ": " + String(e.body || "").slice(0, 160);
      throw new Error(`OneDrive ${e.status} while opening ${where}. ${msg}`);
    }
    throw e;
  }
}
async function odGet(it) {
  const u = it["@microsoft.graph.downloadUrl"] || it["@content.downloadUrl"];
  const r = u ? await fetch(u) : await gf(`${GRAPH}/me/drive/items/${encodeURIComponent(it.id)}/content`);
  if (!r.ok) throw new Error("Could not download " + it.name + " (" + r.status + ")");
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
  if (!r) return 0; const j = r.ai || {};
  if ((j.columns || []).includes("Exception")) return (j.records || []).filter(x => /^y/i.test(String(x.Exception || ""))).length;
  let n = 0; (j.records || []).forEach(x => { if (Object.keys(x).some(k => k !== "Remarks" && BAD.test(String(x[k] == null ? "" : x[k])))) n++; });
  return Math.max(n, (j.exceptions || []).length);
}
function isCleanRun(r) {
  const j = (r && r.ai) || {}, o = String(j.overall_result || "");
  if (!/PASS/i.test(o) || /FAIL/i.test(o)) return false;
  return (j.records || []).length > 0 && excCount(r) === 0;
}
// The page saves the whole state. Never let an older page copy erase results the server produced from automatic runs.
function mergeServerOwned(oldState, incoming) {
  try {
    const oc = JSON.parse(oldState.aglius_controls || "[]"), nc = JSON.parse(incoming.aglius_controls || "[]");
    if (!Array.isArray(nc) || !Array.isArray(oc)) return incoming;
    const ts = s => { const m = /(\d+)\/(\d+)\/(\d+),?\s*(\d+):(\d+):(\d+)\s*(am|pm)?/i.exec(String(s || "")); if (!m) return 0; let h = +m[4] % 12; if (/pm/i.test(m[7] || "")) h += 12; return new Date(+m[3], +m[2] - 1, +m[1], h, +m[5], +m[6]).getTime(); };
    nc.forEach(n => {
      const o = oc.find(x => x.id === n.id); if (!o) return;
      if (o.periodRuns) { n.periodRuns = n.periodRuns || {}; Object.keys(o.periodRuns).forEach(p => { const a = o.periodRuns[p], b = n.periodRuns[p]; if (!b || ts(a.at) > ts(b.at)) n.periodRuns[p] = a; }); }
      if (o.autoDone) n.autoDone = o.autoDone; if (o.autoFail) n.autoFail = o.autoFail; if (o.autoSig && !n.autoSig) n.autoSig = o.autoSig;
      if (o.autoRun && (!n.autoRun || ts(o.autoRun.at) > ts(n.autoRun.at))) ["autoRun", "autoHistory", "lastRun", "approval", "approvalLog", "status", "exceptions"].forEach(k => { if (o[k] !== undefined) n[k] = o[k]; });
    });
    incoming.aglius_controls = JSON.stringify(nc);
  } catch (e) {}
  return incoming;
}
function mutate(id, fn) { // re-read the shared state, change one control, save
  const controls = JSON.parse(state.aglius_controls || "[]"), events = JSON.parse(state.aglius_events || "[]");
  const c = controls.find(x => x.id === id); if (!c) return;
  fn(c, events);
  state.aglius_controls = JSON.stringify(controls); state.aglius_events = JSON.stringify(events.slice(-500)); persist();
}
function snapPeriod(x, period) { // keep every period's result, so a month can be viewed later
  if (!period || !x.lastRun) return; const a = x.lastRun.ai || {};
  (x.periodRuns = x.periodRuns || {})[period] = { period, at: x.lastRun.at, status: x.status, exceptions: x.exceptions || 0, approval: x.approval ? { status: x.approval.status, note: x.approval.note, by: x.approval.by, at: x.approval.at } : null, overall: a.overall_result || "", summary: a.summary || "", total: x.lastRun.total || (a.records || []).length, sampleName: x.lastRun.sampleName || "", evidenceNames: x.lastRun.evidenceNames || [] };
}
function pushHist(x, e) { (x.autoHistory = x.autoHistory || []).push({ at: nowTxt(), ...e }); x.autoHistory = x.autoHistory.slice(-30); }
const MIMES = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
async function autoOne(c, ctx, opts) {
  // Layout:  <root>/<Process>/Sample/*  and  <root>/<Process>/Evidence/*   (a <Control ID>/ folder inside the process folder is used first if it exists)
  const folder = ctx.rootDirs.find(d => nm(d.name) === nm(c.process)) || ctx.rootDirs.find(d => nm(d.name) && (nm(c.process).startsWith(nm(d.name)) || nm(d.name).startsWith(nm(c.process))));
  if (!folder) return { skipped: "No folder named '" + c.process + "' in OneDrive" };
  if (!ctx.cache[folder.name]) ctx.cache[folder.name] = await odList([...ctx.prefix, folder.name]);
  let base = [...ctx.prefix, folder.name], L = ctx.cache[folder.name], period = "";
  const cf = L.find(d => d.folder && nm(d.name) === nm(c.id));
  if (cf) { base = [...ctx.prefix, folder.name, cf.name]; L = await odList(base); }
  // New layout: <root>/<Process>/<Period, e.g. November 2026>/Sample and Evidence. If Sample/Evidence are not directly here, use the latest period folder.
  if (!hasSampleEvidence(L)) { const pf = periodsOf(L)[0]; if (pf) { base = [...base, pf.name]; period = pf.name; L = await odList(base); } }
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
  const usedE = eFiles.slice(0, 10);
  const created = x => String(x.createdDateTime || x.lastModifiedDateTime || "");
  const NONEW = "No new files since the last auto-run";
  // A control tested before this version: remember the Sample files already there, do not re-test them.
  if (!c.autoDone && c.autoSig && !opts.force) { mutate(c.id, x => { x.autoDone = {}; sFiles.forEach(f => { x.autoDone[f.id] = created(f); }); }); return { skipped: NONEW }; }
  const done = c.autoDone || {}, fail = c.autoFail || {}, nowMs = Date.now();
  let todo = opts.force
    ? [sFiles.slice().sort((p, q) => created(q).localeCompare(created(p)))[0]]
    : sFiles.filter(f => !done[f.id] && !(fail[f.id] && nowMs - fail[f.id] < 10 * 60 * 1000));
  todo.sort((p, q) => created(p).localeCompare(created(q)));   // oldest new file first
  todo = todo.slice(0, 5);                                       // max 5 new files per cycle (protects the free AI limit); the rest go next cycle
  if (!todo.length) return { skipped: NONEW };
  // Linking by time: a Sample file is tested with the Evidence files uploaded close to the same date and time (default +/- 6 hours).
  // It waits a few minutes after the last related upload (default 3) so late PDFs are included. If no evidence has arrived yet, it keeps waiting.
  const WIN = Number(process.env.EVIDENCE_WINDOW_HOURS || 6) * 3600000, SETTLE = Number(process.env.EVIDENCE_SETTLE_MINUTES || 3) * 60000;
  const tms = x => Date.parse(x.createdDateTime || x.lastModifiedDateTime) || 0;
  const evCache = new Map(), eIgn = [];
  async function loadEv(list) { // tables are parsed here; PDFs and images are attached for the AI to read directly
    const out = []; let inlineBytes = 0;
    for (const f of list) {
      if (!evCache.has(f.id)) { const e = ext(f.name), buf = await odGet(f); evCache.set(f.id, { e, buf, tab: isTab(f.name) ? toTable(f.name, buf) : null }); }
      const { e, buf, tab } = evCache.get(f.id);
      if (tab) out.push(tab);
      else if (e === "txt") out.push({ name: f.name, text: buf.toString("utf8") });
      else { inlineBytes += buf.length; if (inlineBytes > 15 * 1024 * 1024) { eIgn.push(f.name + " (too large)"); continue; } out.push({ name: f.name, inline: { mime: MIMES[e], data: buf.toString("base64") } }); }
    }
    return out;
  }
  const whenTxt = x => new Date(tms(x)).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
  let n = 0, passedN = 0, failedN = 0, lastExc = 0, lastClean = false; const waiting = [];
  for (const f of todo) {
    try {
      const st = tms(f);
      let near = eFiles.filter(e => Math.abs(tms(e) - st) <= WIN).sort((p, q) => Math.abs(tms(p) - st) - Math.abs(tms(q) - st)).slice(0, 10);
      if (opts.force && !near.length) near = usedE;
      if (!opts.force) {
        if (!near.length) { waiting.push(f.name + " (uploaded " + whenTxt(f) + "): waiting for evidence uploaded within " + (WIN / 3600000) + " hour(s) of it"); continue; }
        const last = Math.max(st, ...near.map(tms));
        if (nowMs - last < SETTLE && !opts.now) { waiting.push(f.name + " (uploaded " + whenTxt(f) + "): waiting a few minutes for more evidence to finish uploading"); continue; }
      }
      const evid = await loadEv(near);
      const ign = [...sIgnored, ...eIgnored, ...eIgn];
      const sample = toTable(f.name, await odGet(f));
      const j = await runAI({ prompt: c.testingPrompt, control: c.raw || { "Control ID": c.id, Risk: c.risk }, sample, extraSamples: [], evidence: evid });
      const names = [f.name, ...near.map(x => x.name)];
      const run = { at: nowTxt(), mode: "llm", model: MODEL, prompt: c.testingPrompt, sampleName: sample.name, evidenceNames: near.map(x => x.name), ai: j, total: (j.records || []).length, matched: 0, exceptions: (j.exceptions || []).length, rows: [], auto: true, source: "OneDrive", period: period || "" };
      const clean = isCleanRun(run), exc = clean ? 0 : excCount(run);
      mutate(c.id, (x, events) => {
        (x.autoDone = x.autoDone || {})[f.id] = created(f); if (x.autoFail) delete x.autoFail[f.id];
        x.lastRun = run; x.status = clean ? "Passed" : "Pending Approval"; x.exceptions = exc;
        x.approval = clean ? { status: "Auto-Approved", note: "100% match - no exceptions found. Approver review not required.", by: "System (auto-run)", at: nowTxt() } : { status: "Pending Approval", note: "", by: "", at: nowTxt() };
        (x.approvalLog = x.approvalLog || []).push({ ...x.approval, note: clean ? x.approval.note : "Automated run from OneDrive submitted for approval (" + f.name + ")" });
        snapPeriod(x, period);
        x.autoRun = { at: nowTxt(), ok: true, result: clean ? "passed" : "failed", message: (period ? "[" + period + "] " : "") + "Sample " + f.name + " (uploaded " + whenTxt(f) + ") tested with " + near.length + " evidence file(s) from the same time: " + (clean ? "Passed - 100% match (auto-approved)" : "Failed - " + exc + " exception(s), sent to approver") + (ign.length ? ". Ignored unsupported file(s): " + ign.join(", ") : ""), files: names, exceptions: exc };
        pushHist(x, { result: x.autoRun.result, message: x.autoRun.message, files: names, exceptions: exc, routed: clean ? "Auto-approved (skipped approver)" : "Sent to Control Approver" });
        events.push({ id: c.id, event: "Auto-run (OneDrive, file " + f.name + "): " + (clean ? "PASSED, 100% match, auto-approved" : "FAILED, " + exc + " exception(s), sent to approver") + " | " + names.length + " file(s)", time: nowTxt() });
      });
      n++; clean ? passedN++ : failedN++; lastExc = exc; lastClean = clean;
    } catch (err) {
      mutate(c.id, x => { (x.autoFail = x.autoFail || {})[f.id] = Date.now(); });   // retry this file after 10 minutes
      if (!n) throw err;
      break;
    }
  }
  if (!n && waiting.length) return { skipped: "Waiting: " + waiting.join(" | ") };
  return { clean: lastClean, exc: lastExc, n, passedN, failedN };
}

// ===== Period folders (e.g. "November 2026", "Nov-26", "2026-11") and the "Test prompt" check used from Manage Control =====
const MON3 = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
function parsePeriod(n) { // returns year*12+month, or 0 when the name is not a month + year
  const s = String(n || "").toLowerCase(); let mo = 0, yr = 0, m;
  if ((m = /(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s_\-.,']*((?:19|20)?\d{2})/.exec(s))) { mo = MON3.indexOf(m[1]) + 1; yr = +m[2]; }
  else if ((m = /((?:19|20)\d{2})[\s_\-./]*(\d{1,2})/.exec(s))) { yr = +m[1]; mo = +m[2]; }
  else if ((m = /(\d{1,2})[\s_\-./]*((?:19|20)\d{2})/.exec(s))) { mo = +m[1]; yr = +m[2]; }
  if (yr && yr < 100) yr += 2000;
  return mo >= 1 && mo <= 12 && yr ? yr * 12 + mo : 0;
}
const hasSampleEvidence = L => L.some(x => x.folder && /^sample/i.test(x.name)) && L.some(x => x.folder && /^evidence/i.test(x.name));
function periodsOf(L) { // period folders inside a process folder, latest first
  return L.filter(x => x.folder && !/^(sample|evidence)/i.test(x.name)).map(x => ({ name: x.name, key: parsePeriod(x.name) }))
    .sort((a, b) => b.key - a.key || String(b.name).localeCompare(String(a.name)));
}
function findProcFolder(dirs, process) {
  return dirs.find(d => nm(d.name) === nm(process)) || dirs.find(d => nm(d.name) && (nm(process).startsWith(nm(d.name)) || nm(d.name).startsWith(nm(process))));
}
const isTabF = n => /\.(xlsx|xlsm|xls|csv)$/i.test(n), extOf = n => (String(n).split(".").pop() || "").toLowerCase();
const okEvF = n => isTabF(n) || MIMES[extOf(n)] || extOf(n) === "txt";
async function processDirs() { // Internal Financial Controls / Processes / <process folders>. Falls back to process folders directly under the root.
  const top = (await odList([])).filter(x => x.folder), pr = top.find(d => /^process(es)?$/.test(nm(d.name)));
  if (pr) return { prefix: [pr.name], dirs: (await odList([pr.name])).filter(x => x.folder) };
  return { prefix: [], dirs: top };
}
async function processBase(process) { // opens the process folder; returns its folder item, listing and period folders
  await msToken();
  const pd = await processDirs(), pf = findProcFolder(pd.dirs, process);
  if (!pf) throw new Error("No folder for process '" + process + "' in OneDrive. Expected: Internal Financial Controls / Processes / " + process + " / <Month Year> / Sample and Evidence (looked in " + odRoot + (pd.prefix.length ? "/" + pd.prefix.join("/") : "") + ").");
  const L = await odList([...pd.prefix, pf.name]);
  return { pf, prefix: pd.prefix, L, periods: hasSampleEvidence(L) ? [] : periodsOf(L) };
}
async function testPrompt(b) {
  if (!API_KEY) throw new Error("AI is not configured. Add GEMINI_API_KEY on the server.");
  const prompt = String(b.prompt || "").trim();
  if (!prompt) throw new Error("Write the testing prompt first, then click Test prompt.");
  const { pf, prefix, L, periods } = await processBase(String(b.process || ""));
  let base = [...prefix, pf.name], period = "", lst = L;
  if (periods.length || !hasSampleEvidence(L)) {
    if (!periods.length) throw new Error("No period folder (like 'November 2026') found inside '" + pf.name + "'.");
    const want = String(b.period || "").trim(), ch = want ? periods.find(x => x.name === want || nm(x.name) === nm(want)) : periods[0];
    if (!ch) throw new Error("Period '" + want + "' was not found inside '" + pf.name + "'. Available: " + periods.map(x => x.name).join(", "));
    base = [...prefix, pf.name, ch.name]; period = ch.name; lst = await odList(base);
  }
  const where = base.join("/");
  const sd = lst.find(x => x.folder && /^sample/i.test(x.name)), ed = lst.find(x => x.folder && /^evidence/i.test(x.name));
  if (!sd) throw new Error("No 'Sample' folder inside " + where);
  if (!ed) throw new Error("No 'Evidence' folder inside " + where);
  const newest = (a, c) => String(c.lastModifiedDateTime).localeCompare(String(a.lastModifiedDateTime));
  const sAll = (await odList([...base, sd.name])).filter(x => x.file).sort(newest), eAll = (await odList([...base, ed.name])).filter(x => x.file).sort(newest);
  const sTabs = sAll.filter(x => isTabF(x.name)).slice(0, 5), evFiles = eAll.filter(x => okEvF(x.name)).slice(0, 10);
  if (!sTabs.length) throw new Error("No Excel/CSV file found in " + where + "/" + sd.name);
  if (!evFiles.length) throw new Error("No usable evidence file (Excel, CSV, PDF, image or text) in " + where + "/" + ed.name);
  const ignored = [...sAll.filter(x => !isTabF(x.name)).map(x => x.name), ...eAll.filter(x => !okEvF(x.name)).map(x => x.name)];
  const sample = toTable(sTabs[0].name, await odGet(sTabs[0])), extraSamples = [];
  for (const f of sTabs.slice(1)) extraSamples.push(toTable(f.name, await odGet(f)));
  const evidence = []; let inlineBytes = 0;
  for (const f of evFiles) {
    const e = extOf(f.name), buf = await odGet(f);
    if (isTabF(f.name)) evidence.push(toTable(f.name, buf));
    else if (e === "txt") evidence.push({ name: f.name, text: buf.toString("utf8") });
    else { inlineBytes += buf.length; if (inlineBytes > 15 * 1024 * 1024) { ignored.push(f.name + " (too large)"); continue; } evidence.push({ name: f.name, inline: { mime: MIMES[e], data: buf.toString("base64") } }); }
  }
  const ai = await runAI({ prompt, control: b.control || { "Control ID": b.controlId }, sample, extraSamples, evidence });
  return { process: pf.name, period, folder: (odRoot || "") + "/" + where, sampleFiles: sTabs.map(x => x.name), evidenceFiles: evFiles.map(x => x.name), ignored, ai };
}
async function runAutoAll(opts) {
  opts = opts || {};
  if (autoRunning) return; autoRunning = true;
  const sum = { tested: 0, passed: 0, failed: 0, skipped: 0, errors: 0 };
  const prevLast = autoLast;
  autoLast = { startedAt: nowTxt(), running: true, trigger: opts.trigger || "manual" };
  try {
    if (!API_KEY) throw new Error("GEMINI_API_KEY is not set on the server.");
    await msToken(); // fails with a clear message if the Microsoft app is not set up or OneDrive is not connected
    const controls = JSON.parse(state.aglius_controls || "[]");
    const pd = await processDirs(), ctx = { rootDirs: pd.dirs, prefix: pd.prefix, cache: {} };
    for (const c of controls) {
      if (opts.only && c.id !== opts.only) continue;
      if (!c.testingPrompt || !c.process) continue;
      try {
        const r = await autoOne(c, ctx, opts);
        if (r.skipped) {
          sum.skipped++;
          const same = /No new files/.test(r.skipped) || (c.autoRun && c.autoRun.result === "skipped" && c.autoRun.message === r.skipped);
          mutate(c.id, x => { if (same && x.autoRun && x.autoRun.result) x.autoRun.checkedAt = nowTxt(); else { x.autoRun = { at: nowTxt(), ok: null, result: "skipped", message: r.skipped }; pushHist(x, { result: "skipped", message: r.skipped }); } });
          logAuto(c.id, "skipped", r.skipped);
        }
        else { sum.tested += r.n; sum.passed += r.passedN; sum.failed += r.failedN; logAuto(c.id, r.clean ? "passed" : "failed", r.n + " new file(s) tested. Latest: " + (r.clean ? "100% match, auto-approved" : r.exc + " exception(s), sent to approver")); }
      } catch (e) { sum.errors++; if (c.autoRun && c.autoRun.result === "error" && c.autoRun.message === e.message) { mutate(c.id, x => { x.autoRun.checkedAt = nowTxt(); }); continue; } mutate(c.id, x => { x.autoRun = { at: nowTxt(), ok: false, result: "error", message: e.message }; pushHist(x, { result: "error", message: e.message }); }); logAuto(c.id, "error", e.message); }
    }
    autoLast = (opts.trigger === "auto-watch" && !sum.tested && !sum.errors && prevLast) ? prevLast : { ...autoLast, running: false, finishedAt: nowTxt(), summary: sum };
  } catch (e) { logAuto("-", "error", e.message); autoLast = { ...autoLast, running: false, finishedAt: nowTxt(), summary: sum, error: e.message }; }
  autoRunning = false;
}
let _dailyDone = "";
if (AUTO_DAILY_AT) setInterval(() => { const d = new Date(), hm = d.toISOString().slice(11, 16), day = d.toISOString().slice(0, 10); if (mode === "auto" && hm === AUTO_DAILY_AT && _dailyDone !== day) { _dailyDone = day; runAutoAll({ trigger: "daily timer" }).catch(() => {}); } }, 30000);
// Watcher: every AUTO_POLL_SECONDS (default 60) look for NEW sample files in OneDrive and test only those. Set to 0 to turn off.
const AUTO_POLL_S = Number(process.env.AUTO_POLL_SECONDS || 60);
const SETTINGS_FILE = process.env.AUTO_SETTINGS_FILE || path.join(__dirname, "auto_settings.json");
let mode = process.env.AUTO_MODE === "manual" ? "manual" : "auto";   // "manual": all automation is off. "auto": folder is scanned and tested automatically.
// The server always starts in Automatic mode (a saved Manual choice is no longer restored on restart).
function setMode(m) { mode = m === "auto" ? "auto" : "manual"; try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ mode })); } catch (e) {} }
if (AUTO_POLL_S > 0) setInterval(() => { if (mode !== "auto" || autoRunning || !MS_ID || !MS_SECRET || !msRefresh || !API_KEY) return; runAutoAll({ trigger: "auto-watch" }).catch(() => {}); }, AUTO_POLL_S * 1000);
async function autoBrowse() {
  const root = await odList([]), tree = [];
  for (const d of root.filter(x => x.folder)) { const kids = await odList([d.name]); tree.push({ folder: d.name, children: kids.map(k => (k.folder ? "[folder] " : "") + k.name) }); }
  return { oneDriveFolder: odRoot, rootFiles: root.filter(x => !x.folder).map(x => x.name), tree };
}

// Small script added to the page when it is served: shows "Connect OneDrive" / "connected" on the Automated Runs panel and page.
function pageAddon() {
  const f = function () {
    var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
    async function msBar() {
      var j; try { var r = await fetch("/api/auto/status"); j = await r.json(); } catch (e) { return; }
      var h;
      if (!j.msConfigured) h = '<b style="color:#b2433b">Microsoft app not set up.</b> Add <code>MS_CLIENT_ID</code> and <code>MS_CLIENT_SECRET</code> in Render, Environment, then redeploy.';
      else if (!j.msConnected) h = '<b style="color:#b2433b">OneDrive is not connected.</b> <button class="btn primary" style="padding:5px 12px;font-size:12px;margin-left:8px" onclick="location.href=\'/api/ms/login\'">Connect OneDrive</button>';
      else h = "";
      ["autoPanel", "autoruns"].forEach(function (id) {
        var t = document.getElementById(id); if (!t) return;
        var old = t.querySelector(".msBar"); if (old) old.remove();
        if (!h) return;
        var d = document.createElement("div"); d.className = "msBar";
        d.style.cssText = "background:#f7f4ea;border:1px solid #dcd8cc;border-left:4px solid #b08a4a;padding:10px 14px;margin:0 0 12px;font-size:13px";
        d.innerHTML = h;
        var body = id === "autoPanel" ? document.getElementById("autoBody") : null;
        if (body && body.parentNode) body.parentNode.insertBefore(d, body); else t.insertBefore(d, t.firstChild);
      });
    }
    function wrap(n) { var o = window[n]; if (typeof o !== "function") return; window[n] = async function () { var r = await o.apply(this, arguments); try { await msBar(); } catch (e) {} return r; }; }
    wrap("loadAuto"); wrap("renderAutoRuns");
    setTimeout(function () { msBar(); }, 1200);
  };
  return "<script>(" + f.toString() + ")();</script>";
}

function authOk(req) {
  if (!ACCESS_CODE) return true;
  const m = /(?:^|;\s*)ifc_access=([^;]+)/.exec(req.headers.cookie || "");
  return m && decodeURIComponent(m[1]) === ACCESS_CODE;
}
const LOGIN = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>IFC Platform</title><body style="font-family:Segoe UI,Arial;background:#f2f0ea;display:grid;place-items:center;height:100vh;margin:0"><form method=POST action=/login style="background:#fff;padding:32px;border:1px solid #dcd8cc;border-top:4px solid #b08a4a;width:300px"><h2 style="margin-top:0;color:#0e1a2b">IFC Platform</h2><p style="color:#6b7280;font-size:13px">Enter the access code to continue.</p><input name=code type=password autofocus style="width:100%;padding:10px;box-sizing:border-box;margin-bottom:12px"><button style="width:100%;padding:10px;background:#0e1a2b;color:#fff;border:0">Enter</button></form>`;
const pageWrap = body => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>IFC Platform</title><body style="font-family:Segoe UI,Arial;background:#f2f0ea;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:30px;border:1px solid #dcd8cc;border-top:4px solid #b08a4a;width:min(560px,92vw)">${body}</div>`;
const escH = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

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
      if (mode !== "auto") return send(res, 409, { error: "Manual mode is on, so automatic testing is off. Switch to Automatic mode first." });
      if (autoRunning) return send(res, 200, { started: false, running: true });
      runAutoAll({ now: u.searchParams.get("now") === "1", force: u.searchParams.get("force") === "1", only: u.searchParams.get("control") || "", trigger: keyOk ? "scheduler" : "manual" }).catch(e => console.error(e));
      return send(res, 202, { started: true });
    }
    if (!authOk(req)) { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(LOGIN); }

    // ---- Connect OneDrive (Microsoft sign-in) ----
    if (u.pathname === "/api/ms/login") {
      if (!MS_ID || !MS_SECRET) return sendHtml(res, 400, pageWrap("<h3>Microsoft app not set up</h3><p>Add <b>MS_CLIENT_ID</b> and <b>MS_CLIENT_SECRET</b> in Render, Environment, then redeploy and try again.</p>"));
      const st = crypto.randomBytes(16).toString("hex"); msStates.set(st, Date.now()); for (const [k, t] of msStates) if (Date.now() - t > 600000) msStates.delete(k);
      const q = new URLSearchParams({ client_id: MS_ID, response_type: "code", redirect_uri: msRedirect(req), response_mode: "query", scope: MS_SCOPE, state: st, prompt: "select_account" });
      res.writeHead(302, { Location: `${MS_AUTH}/${MS_TENANT}/oauth2/v2.0/authorize?${q}` }); return res.end();
    }
    if (u.pathname === "/api/auto/callback") {
      const err = u.searchParams.get("error");
      if (err) return sendHtml(res, 400, pageWrap(`<h3>Microsoft sign-in was not completed</h3><p>${escH(u.searchParams.get("error_description") || err)}</p><p><a href="/api/ms/login">Try again</a></p>`));
      const st = u.searchParams.get("state"), code = u.searchParams.get("code");
      if (!code || !st || !msStates.has(st)) return sendHtml(res, 400, pageWrap('<h3>Sign-in link expired</h3><p>Please go back to the app and click Connect OneDrive again.</p><p><a href="/api/ms/login">Connect OneDrive</a></p>'));
      msStates.delete(st);
      try {
        await msTokenReq({ grant_type: "authorization_code", code, redirect_uri: msRedirect(req) });
        odRoot = null;
        let where = "";
        try { await odList([]); where = "<p style='color:#2c7a58'>Found your IFC folder: <b>" + escH(odRoot) + "</b></p>"; } catch (e) { where = "<p style='color:#b2433b'>Connected, but: " + escH(e.message) + "</p>"; }
        return sendHtml(res, 200, pageWrap(`<h3 style="color:#2c7a58">OneDrive connected</h3>${where}<p><a href="/" style="background:#0e1a2b;color:#fff;padding:9px 16px;text-decoration:none">Back to my dashboard</a></p>${where.indexOf("b2433b") < 0 ? "<p style=\"font-size:12px;color:#6b7280\">Taking you back to your dashboard in a few seconds. Copy the token below first if you need it.</p><script>setTimeout(function(){location.href=\"/\"},8000)</script>" : ""}<hr><p style="font-size:12px;color:#6b7280"><b>Free-plan note:</b> Render erases files on restart, so you may need to click Connect again later. To make it permanent, add this value in Render, Environment, as <b>MS_REFRESH_TOKEN</b>. Keep it private:</p><textarea readonly style="width:100%;height:90px;font-size:11px" onclick="this.select()">${escH(msRefresh)}</textarea>`));
      } catch (e) { return sendHtml(res, 400, pageWrap(`<h3>Could not connect</h3><p>${escH(e.message)}</p><p style="font-size:12px;color:#6b7280">Check that the redirect address in Azure is exactly <b>${escH(msRedirect(req))}</b> and that MS_CLIENT_SECRET is the secret <i>Value</i> (not the Secret ID).</p>`)); }
    }

    if (u.pathname === "/api/auto/clearlog" && req.method === "POST") { autoLog = []; if (!autoRunning) autoLast = null; try { const cs = JSON.parse(state.aglius_controls || "[]"); cs.forEach(c => { ["lastRun", "approval", "approvalLog", "autoRun", "autoHistory", "periodRuns"].forEach(k => { delete c[k]; }); c.status = "Pending"; c.exceptions = 0; }); state.aglius_controls = JSON.stringify(cs); state.aglius_events = "[]"; persist(); } catch (e) {} try { fs.writeFileSync(AUTO_LOG_FILE, "[]"); } catch (e) {} return send(res, 200, { ok: true }); }
    if (u.pathname === "/api/auto/mode" && req.method === "POST") { setMode(u.searchParams.get("m")); return send(res, 200, { ok: true, mode }); }
    if (u.pathname === "/api/auto/status") return send(res, 200, { configured: true, msConfigured: !!(MS_ID && MS_SECRET), msConnected: !!msRefresh, msFolder: odRoot, ai: !!API_KEY, excel: !!XLSX, running: autoRunning, mode, last: autoLast, dailyAt: AUTO_DAILY_AT, log: autoLog.slice(-40).reverse() });
    if (u.pathname === "/api/auto/browse") { try { return send(res, 200, await autoBrowse()); } catch (e) { return send(res, 200, { error: e.message }); } }
    // ---- RCM from OneDrive: newest Excel/CSV inside <IFC>/RCM, returned as rows (header first) ----
    if (u.pathname === "/api/rcm/onedrive") {
      try {
        const top = (await odList([])).filter(x => x.folder);
        const rf = top.find(d => nm(d.name) === "rcm");
        if (!rf) return send(res, 404, { error: "No folder named 'RCM' inside your IFC folder in OneDrive (looked in " + odRoot + "). Create IFC/RCM and put the RCM file in it." });
        const files = (await odList([rf.name])).filter(x => x.file && /\.(xlsx|xlsm|xls|csv)$/i.test(x.name))
          .sort((a, b) => String(b.lastModifiedDateTime).localeCompare(String(a.lastModifiedDateTime)));
        if (!files.length) return send(res, 404, { error: "The RCM folder has no Excel or CSV file." });
        const t = toTable(files[0].name, await odGet(files[0]));
        return send(res, 200, { name: files[0].name, modified: files[0].lastModifiedDateTime, rows: [t.headers, ...t.rows] });
      } catch (e) { return send(res, 500, { error: e.message }); }
    }
    // ---- Prompt file from OneDrive: newest Excel/CSV inside <IFC>/Prompt Files, returned as rows (header first) ----
    if (u.pathname === "/api/prompts/onedrive") {
      try {
        const top = (await odList([])).filter(x => x.folder);
        const pf = top.find(d => nm(d.name) === "promptfiles");
        if (!pf) return send(res, 404, { error: "No folder named 'Prompt Files' inside your IFC folder in OneDrive (looked in " + odRoot + "). Create IFC/Prompt Files and put the prompt file in it." });
        const files = (await odList([pf.name])).filter(x => x.file && /\.(xlsx|xlsm|xls|csv)$/i.test(x.name))
          .sort((a, b) => String(b.lastModifiedDateTime).localeCompare(String(a.lastModifiedDateTime)));
        if (!files.length) return send(res, 404, { error: "The Prompt Files folder has no Excel or CSV file." });
        const t = toTable(files[0].name, await odGet(files[0]));
        return send(res, 200, { name: files[0].name, modified: files[0].lastModifiedDateTime, rows: [t.headers, ...t.rows] });
      } catch (e) { return send(res, 500, { error: e.message }); }
    }
    // ---- Manage Control: which period folders exist for a process, and "Test prompt" (reconcile Sample vs Evidence from OneDrive) ----
    if (u.pathname === "/api/test/periods") {
      try { const r = await processBase(u.searchParams.get("process") || ""); return send(res, 200, { process: r.pf.name, periods: r.periods.map(x => x.name), latest: r.periods[0] ? r.periods[0].name : "" }); }
      catch (e) { return send(res, 200, { error: e.message }); }
    }
    if (u.pathname === "/api/test/run" && req.method === "POST") {
      try { return send(res, 200, await testPrompt(JSON.parse(await readBody(req)))); }
      catch (e) { return send(res, 200, { error: e.message }); }
    }
    if (u.pathname === "/api/health") return send(res, 200, { ok: true, ai: !!API_KEY, model: MODEL });
    if (u.pathname === "/api/state") {
      if (req.method === "GET") return send(res, 200, state);
      if (req.method === "PUT") { state = mergeServerOwned(state, JSON.parse(await readBody(req))); persist(); return send(res, 200, { ok: true }); }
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
    if (path.basename(file) === "index.html") {
      let h = fs.readFileSync(file, "utf8"); const i = h.lastIndexOf("</body>");
      h = i >= 0 ? h.slice(0, i) + pageAddon() + h.slice(i) : h + pageAddon();
      res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-cache" }); return res.end(h);
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});
server.listen(PORT, () => console.log(`IFC Platform running on port ${PORT} | AI: ${API_KEY ? MODEL : "OFF (no GEMINI_API_KEY)"} | OneDrive: ${MS_ID && MS_SECRET ? (msRefresh ? "connected" : "needs Connect") : "Microsoft app not set up"}`));
