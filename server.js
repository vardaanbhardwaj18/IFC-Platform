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
