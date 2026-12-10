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
  if (e.text !== undefined) return { name: e.name, text: String(e.text).slice(0, 20000) };
  const rows = (e.rows || []).slice(0, MAX_ROWS);
  return { name: e.name, headers: e.headers, rows, truncated: (e.rows || []).length > MAX_ROWS };
}

// ===================================================================================
// Exact calculator for "late-payment interest vs contractual rate matrix" tests.
// AI models are unreliable at table look-ups and arithmetic, so when the uploaded files
// look like this kind of test, every number is recomputed here with exact code. The AI
// still reads the files, but wherever it disagrees with the calculator, the calculator wins.
// ===================================================================================
const norm = s => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const num = v => { const n = parseFloat(String(v == null ? "" : v).replace(/INR|Rs\.?|₹|,|\s/gi, "")); return isNaN(n) ? null : n; };
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseDate(v) {
  const s = String(v == null ? "" : v).trim(); if (!s) return null;
  let m = /^(\d{1,2})[-\/ ]([A-Za-z]{3})[A-Za-z]*[-\/ ,]*(\d{4})$/.exec(s);
  if (m) { const mo = MON[m[2].toLowerCase()]; return mo === undefined ? null : Date.UTC(+m[3], mo, +m[1]); }
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s); if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/.exec(s); if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1]); // DD/MM/YYYY
  return null;
}
const findCol = (headers, res) => { for (const re of res) { const h = headers.find(x => re.test(norm(x))); if (h) return h; } return null; };
const money = n => "INR " + Math.abs(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
const verdict = v => { const m = /^(MATCHED|EXCEPTION|NOT FOUND|PASSED|FAILED)/i.exec(String(v == null ? "" : v).trim()); return m ? m[1].toUpperCase().replace("PASSED", "MATCHED").replace("FAILED", "EXCEPTION") : String(v).trim().toUpperCase(); };

function tryInterestEngine(payload) {
  try {
    const s = payload && payload.sample; if (!s || !Array.isArray(s.headers) || !Array.isArray(s.rows)) return null;
    const H = s.headers;
    const col = {
      id: H[0],
      company: findCol(H, [/company|customer|party/]),
      due: findCol(H, [/due date/]),
      paid: findCol(H, [/payment date|paid date|received date/]),
      principal: findCol(H, [/principal/]),
      days: findCol(H, [/days delayed|delay days/]),
      months: findCol(H, [/delay months?|months? delayed/]),
      rate: findCol(H, [/applied.*rate/, /interest rate/]),
      charged: findCol(H, [/interest charged/]),
      contract: findCol(H, [/contract/]),
    };
    if (!col.due || !col.paid || !col.principal || !col.rate || !col.charged) return null;

    // rate matrix from the evidence file(s)
    const brackets = [];
    for (const e of payload.evidence || []) {
      if (!e || !Array.isArray(e.headers) || !Array.isArray(e.rows)) continue;
      const eh = e.headers;
      const cFrom = findCol(eh, [/delay month from|^from/]), cTo = findCol(eh, [/delay month to|^to$/]), cRate = findCol(eh, [/monthly interest rate|interest rate|^rate/]), cCon = findCol(eh, [/contract/]);
      if (!cFrom || !cTo || !cRate) continue;
      const iF = eh.indexOf(cFrom), iT = eh.indexOf(cTo), iR = eh.indexOf(cRate), iC = cCon ? eh.indexOf(cCon) : -1;
      for (const r of e.rows) {
        const from = num(Array.isArray(r) ? r[iF] : r[cFrom]); const toRaw = Array.isArray(r) ? r[iT] : r[cTo];
        const to = num(toRaw) !== null ? num(toRaw) : (/above|more|\+|plus|onward|beyond/i.test(String(toRaw)) ? Infinity : null);
        const rate = num(Array.isArray(r) ? r[iR] : r[cRate]);
        if (from === null || to === null || rate === null) continue;
        brackets.push({ from, to, rate, contract: iC >= 0 ? norm(Array.isArray(r) ? r[iC] : r[cCon]) : "" });
      }
    }
    if (!brackets.length) return null;

    const idx = k => (k ? H.indexOf(k) : -1);
    const get = (r, k) => (k ? (Array.isArray(r) ? r[idx(k)] : r[k]) : "");
    const columns = [col.id, ...(col.company ? [col.company] : []), ...(col.days ? ["Days Check"] : []), ...(col.months ? ["Months Check"] : []), "Rate Check", "Interest Check", ...(col.contract ? ["Contract Check"] : []), "Remarks"];
    const records = [], exceptions = [], facts = [];
    let under = 0, over = 0, bad = 0;

    for (const r of s.rows) {
      const id = String(get(r, col.id) == null ? "" : get(r, col.id)).trim();
      if (!id && !String(get(r, col.principal) || "").trim()) continue; // skip empty rows
      const due = parseDate(get(r, col.due)), paid = parseDate(get(r, col.paid));
      const principal = num(get(r, col.principal)), applied = num(get(r, col.rate)), charged = num(get(r, col.charged));
      const statedDays = col.days ? num(get(r, col.days)) : null, statedMonths = col.months ? num(get(r, col.months)) : null;
      const rec = { [col.id]: id };
      if (col.company) rec[col.company] = String(get(r, col.company) || "").trim();
      const fail = []; const notes = [];
      const setCheck = (name, val) => { rec[name] = val; };

      if (due === null || paid === null || principal === null || applied === null || charged === null) {
        ["Days Check", "Months Check", "Rate Check", "Interest Check"].forEach(c => { if (columns.includes(c)) setCheck(c, "EXCEPTION"); });
        if (col.contract) setCheck("Contract Check", "EXCEPTION");
        rec["Remarks"] = "A date or amount in this row is missing or cannot be read, so it could not be tested. Please correct the source data.";
        records.push(rec); bad++;
        exceptions.push({ record: id, failed_field: "Source data", system_value: "Missing or unreadable", evidence_value: "Valid dates and amounts", variance: "", reason: rec["Remarks"] });
        continue;
      }

      const days = Math.round((paid - due) / 86400000);
      const months = days > 0 ? Math.floor(days / 30) : 0;
      if (col.days) { const ok = statedDays === days; setCheck("Days Check", ok ? "MATCHED" : "EXCEPTION"); if (!ok) { fail.push("Days Delayed"); notes.push(`The delay is shown as ${plural(statedDays === null ? 0 : statedDays, "day")}, but the due date and payment date give ${plural(days, "day")}.`); } }
      if (col.months) { const ok = statedMonths === months; setCheck("Months Check", ok ? "MATCHED" : "EXCEPTION"); if (!ok) { fail.push("Completed Delay Months"); notes.push(`The completed delay is shown as ${plural(statedMonths === null ? 0 : statedMonths, "month")}, but ${plural(days, "day")} is ${plural(months, "full month")}.`); } }

      const conVal = col.contract ? norm(get(r, col.contract)) : "";
      const pool = brackets.filter(b => !col.contract || !b.contract || b.contract === conVal);
      let expRate = null, expInt = null;
      if (col.contract) {
        if (!brackets.some(b => !b.contract || b.contract === conVal)) { setCheck("Contract Check", "NOT FOUND"); fail.push("Contract Reference"); notes.push(`The contract reference "${String(get(r, col.contract)).trim()}" is not in the interest rate matrix, so the rate could not be verified.`); }
        else setCheck("Contract Check", "MATCHED");
      }
      if (rec["Contract Check"] === "NOT FOUND") { setCheck("Rate Check", "NOT FOUND"); setCheck("Interest Check", "NOT FOUND"); }
      else {
        if (months < 1) expRate = 0; else { const b = pool.find(x => months >= x.from && months <= x.to); expRate = b ? b.rate : null; }
        if (expRate === null) { setCheck("Rate Check", "NOT FOUND"); setCheck("Interest Check", "NOT FOUND"); fail.push("Rate"); notes.push(`The contract has no interest rate for a ${plural(months, "month")} delay.`); }
        else {
          expInt = Math.round(principal * expRate / 100 * months * 100) / 100;
          const rateOk = Math.abs(applied - expRate) < 0.0001, intOk = Math.abs(charged - expInt) <= 1;
          setCheck("Rate Check", rateOk ? "MATCHED" : "EXCEPTION"); setCheck("Interest Check", intOk ? "MATCHED" : "EXCEPTION");
          const diff = Math.round((charged - expInt) * 100) / 100;
          if (!rateOk) { fail.push("Applied Rate"); notes.push(`The customer was charged ${applied}% interest, but the contract says ${expRate}% for a ${months}-month delay.`); }
          if (!intOk) {
            fail.push("Interest Charged");
            const dir = diff < 0 ? "little" : "much";
            notes.push(rateOk ? `The interest charged is ${money(charged)}, but it should be ${money(expInt)}. So ${money(diff)} too ${dir} was charged.` : `So ${money(diff)} too ${dir} was charged.`);
            if (diff < 0) under += -diff; else over += diff;
          }
          facts.push({ record: id, days_delayed: days, completed_months: months, expected_rate_percent: expRate, expected_interest_inr: expInt });
        }
      }
      const flagged = Object.keys(rec).some(c => c !== "Remarks" && /^(EXCEPTION|NOT FOUND)$/.test(rec[c]));
      rec["Remarks"] = flagged ? notes.join(" ") : "All checks passed. No issue found.";
      if (flagged) {
        bad++;
        const variance = expInt !== null ? Math.round((charged - expInt) * 100) / 100 : "";
        exceptions.push({ record: id, failed_field: fail.join(", "), system_value: `Rate ${applied}%, interest ${charged}`, evidence_value: expRate !== null ? `Rate ${expRate}%, interest ${expInt}` : "No matching rate", variance, reason: rec["Remarks"] });
      }
      records.push(rec);
    }
    if (!records.length) return null;
    const n = records.length;
    const summary = `${n} record${n === 1 ? " was" : "s were"} tested using exact calculations. ${n - bad} passed all checks and ${bad} ${bad === 1 ? "has" : "have"} exceptions.` +
      (under ? ` Total interest under-charged: ${money(under)}.` : "") + (over ? ` Total interest over-charged: ${money(over)}.` : "") + (!bad ? " No issues were found." : "");
    return { overall_result: bad ? `FAILED - ${bad} of ${n} records have exceptions` : "PASSED", summary, columns, records, exceptions, facts };
  } catch (e) { console.error("exact engine skipped:", e.message); return null; }
}

function mergeWithAI(ai, ex, aiNote) {
  let diffs = 0;
  if (ai && Array.isArray(ai.records) && ai.records.length) {
    const idc = ex.columns[0], aiId = (ai.columns && ai.columns[0]) || idc, byId = {};
    ai.records.forEach(r => { byId[String(r[aiId] == null ? "" : r[aiId]).trim()] = r; });
    ex.records.forEach(r => {
      const a = byId[String(r[idc]).trim()];
      if (!a) { diffs++; return; }
      ex.columns.forEach(c => { if (/check$/i.test(c) && a[c] !== undefined && verdict(a[c]) !== verdict(r[c])) diffs++; });
    });
  }
  const verification = aiNote ? aiNote
    : diffs ? `Every number was recalculated by an exact calculator. It disagreed with the AI on ${diffs} check${diffs === 1 ? "" : "s"}, and the calculator's answer is shown.`
    : "Every number was recalculated by an exact calculator and agrees with the AI.";
  const { facts, ...result } = ex;
  return { ...result, verification };
}

async function callGemini(payload, facts) {
  const sys = `You are an internal-financial-controls testing agent. You are given a control, a testing prompt, a sample file (the system data) and evidence files. Follow the testing prompt exactly. Compare the sample records against the evidence and report every mismatch honestly. Do not invent data.
Respond ONLY with JSON of this shape:
{"overall_result":"PASSED" or "FAILED" (optionally with a short reason),
 "summary":"2-4 sentence plain-English summary",
 "columns":["Record","Check 1",...,"Remarks"],  // table columns, first is the record identifier, the LAST column must always be "Remarks"
 "records":[{"<column>":"value", ...}],  // one object per sample record, using exactly the columns above; use values like "MATCHED", "EXCEPTION", "NOT FOUND"
 "exceptions":[{"record":"","failed_field":"","system_value":"","evidence_value":"","variance":"","reason":""}]}
REMARKS RULES: every record must have a "Remarks" value written in plain, simple English for a non-technical finance person. No jargon, no formulas, no column names in code style. For a record with no issue write "All checks passed. No issue found." For a record with one or more exceptions explain in one or two short sentences what is wrong, what the correct value should be, and the rupee or unit difference, for example: "The customer was charged 2.25% interest, but the contract says 2.5% for a 3-month delay. So INR 1,312.50 too little was charged." Use the same plain wording in the "reason" field of exceptions.
If there are no exceptions, return an empty exceptions array and overall_result PASSED.
If the input contains "verified_calculations", those numbers (days, months, expected rate, expected interest) were computed by software and are exactly correct: use them as they are and never redo table look-ups or arithmetic yourself; only compare them with the stated values.`;
  const user = JSON.stringify({
    testing_prompt: payload.prompt,
    control: payload.control,
    sample: trimFile(payload.sample),
    evidence: (payload.evidence || []).map(trimFile),
    ...(facts && facts.length ? { verified_calculations: facts } : {}),
  });
  const url = `${process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com"}/v1beta/models/${MODEL}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: sys }] },
    contents: [{ role: "user", parts: [{ text: user }] }],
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

async function runAI(payload) {
  const exact = tryInterestEngine(payload);
  if (!exact) return callGemini(payload);          // other kinds of tests: AI only
  let ai = null, note = "";
  if (!API_KEY) note = "The AI model is not configured, so this result was produced by the exact calculator alone.";
  else { try { ai = await callGemini(payload, exact.facts); } catch (e) { console.error("AI cross-check failed:", e.message); note = "The AI model could not be reached, so this result was produced by the exact calculator alone."; } }
  return mergeWithAI(ai, exact, note);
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
    if (!authOk(req)) { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(LOGIN); }

    if (u.pathname === "/api/health") return send(res, 200, { ok: true, ai: !!API_KEY, model: MODEL });
    if (u.pathname === "/api/state") {
      if (req.method === "GET") return send(res, 200, state);
      if (req.method === "PUT") { state = JSON.parse(await readBody(req)); persist(); return send(res, 200, { ok: true }); }
    }
    if (u.pathname === "/api/flow" && req.method === "POST") {
      const payload = JSON.parse(await readBody(req));
      if (!API_KEY && !tryInterestEngine(payload)) return send(res, 503, { error: "AI is not configured. Add GEMINI_API_KEY on the server." });
      const result = await runAI(payload);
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
