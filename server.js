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

function trimFile(e, textLimit) {
  if (e.inline) return { name: e.name, note: "This file is attached to the message as a separate document/image part. Read it directly." };
  if (e.text !== undefined) return { name: e.name, text: String(e.text).slice(0, textLimit || 20000) };
  const rows = (e.rows || []).slice(0, MAX_ROWS);
  return { name: e.name, headers: e.headers, rows, truncated: (e.rows || []).length > MAX_ROWS };
}

// Sample Size set by Admin on the control: "universe" (all records) or a whole number (that many records, picked at random)
function applySampleSize(sample, size) {
  const rows = sample.rows || [], tot = rows.length, n = typeof size === "number" && size >= 1 ? Math.floor(size) : null;
  if (n === null || n >= tot) return { sample, info: { mode: n === null ? "universe" : "number", requested: n, total: tot, tested: Math.min(tot, MAX_ROWS), picked: null, capped: tot > MAX_ROWS } };
  const idx = rows.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  const pick = idx.slice(0, n).sort((a, b) => a - b);
  return { sample: { ...sample, rows: pick.map(i => rows[i]) }, info: { mode: "number", requested: n, total: tot, tested: Math.min(n, MAX_ROWS), picked: pick.slice(0, MAX_ROWS).map(i => i + 1), capped: n > MAX_ROWS } };
}

// Split the admin's Rule Based Logic into numbered rules (one per line) so the AI checks each one separately
function rulesList(t) {
  const L = String(t || "").split(/\r?\n/).map(x => x.replace(/^\s*(?:rule\s*)?\d+\s*[.):\-]\s*/i, "").replace(/^[•\-*]\s*/, "").trim()).filter(Boolean);
  return L.map((x, i) => "R" + (i + 1) + ": " + x);
}

// ==== RULE ENGINE START ====
// Rule Based Logic is checked by CODE, not by the AI's judgement. The AI does only two narrow jobs:
//  1) read the admin's written rules ONCE and turn them into a fixed list of checks (the "rule spec", saved with the control);
//  2) read the evidence (PDF / Excel) and copy out the values for each sample record (it does not decide Match / Mismatch).
// The code then compares the values and decides Match / Mismatch / Not Found / Unable to Verify and PASS / FAIL / EXCEPTION,
// so every record is judged in exactly the same way, every run.
const RULE_BATCH = 12, RULE_PARALLEL = 3, RULE_TEXT_LIMIT = 250000;
async function callGemini(sys, userText, inlineParts, attempts) {
  const url = `${process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com"}/v1beta/models/${MODEL}:generateContent`;
  const body = { systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: "user", parts: [{ text: userText }, ...(inlineParts || [])] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } };
  let lastErr;
  for (let a = 0; a < (attempts || 5); a++) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const parts = (((j.candidates || [])[0] || {}).content || {}).parts, raw = parts && parts.map(p => p.text || "").join("");
      if (!raw) { lastErr = "AI returned an empty answer (it may have been blocked)"; continue; }
      try { return JSON.parse(raw); } catch (e) { try { return JSON.parse(raw.replace(/^```json\s*|```$/g, "")); } catch (e2) { lastErr = "AI returned an unreadable answer"; continue; } }
    }
    lastErr = (j.error && j.error.message) || ("AI error " + r.status);
    if (r.status === 429 || r.status >= 500) { await new Promise(s => setTimeout(s, 3000 * (a + 1))); continue; }
    break;
  }
  throw new Error(lastErr + (/quota|rate|429/i.test(lastErr) ? " (free daily limit reached, try later or use smaller files)" : ""));
}
const rBlank = v => v == null || String(v).trim() === "";
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function rNum(v) {
  if (typeof v === "number") return isFinite(v) ? v : null;
  const s = String(v == null ? "" : v).replace(/,/g, ""), neg = /^\s*\(.*\)\s*$/.test(s), m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null; const n = parseFloat(m[0]); return neg ? -Math.abs(n) : n;
}
function rDate(v) {
  if (v instanceof Date) return isNaN(v) ? null : v.toISOString().slice(0, 10);
  if (typeof v === "number") return v > 20000 && v < 80000 ? new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10) : null;
  const s = String(v == null ? "" : v).trim(); if (!s) return null;
  if (/^\d{5}$/.test(s)) return rDate(+s);
  const ymd = (y, mo, d) => { y = +y; mo = +mo; d = +d; if (y < 100) y += 2000; if (mo < 1 || mo > 12 || d < 1 || d > 31) return null; return y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0"); };
  let m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/); if (m) return ymd(m[1], m[2], m[3]);
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/); if (m) return ymd(m[3], m[2], m[1]);          // day first (dd/mm/yyyy)
  m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s\-\/.,]*([A-Za-z]{3,9})[\s\-\/.,]*(\d{2,4})/); if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return ymd(m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], m[1]);
  m = s.match(/^([A-Za-z]{3,9})[\s\-\/.,]*(\d{1,2})(?:st|nd|rd|th)?[\s,\-\/.]*(\d{2,4})/); if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return ymd(m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], m[2]);
  return null;
}
const rCode = v => String(v == null ? "" : v).toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^0+(?=.)/, "");
const rText = v => String(v == null ? "" : v).toLowerCase().replace(/\s+/g, " ").trim();
// returns "Match" | "Mismatch" | "Unable to Verify"
function rCompare(type, sv, ev, same) {
  if (type === "semantic") return same === true ? "Match" : same === false ? "Mismatch" : "Unable to Verify";
  if (type === "number") { const a = rNum(sv), b = rNum(ev); return a == null || b == null ? "Unable to Verify" : Math.abs(a - b) < 0.005 ? "Match" : "Mismatch"; }
  if (type === "date") { const a = rDate(sv), b = rDate(ev); return !a || !b ? "Unable to Verify" : a === b ? "Match" : "Mismatch"; }
  if (type === "code") return rCode(sv) === rCode(ev) ? "Match" : "Mismatch";
  return rText(sv) === rText(ev) ? "Match" : "Mismatch";
}
function ruleSpecOk(sp, headers) {
  if (!sp || !Array.isArray(sp.fields) || !Array.isArray(sp.rules) || !sp.rules.length) return false;
  const keys = new Set(sp.fields.map(f => f.key));
  return sp.fields.every(f => f.key && f.label && (!f.sample_column || headers.includes(f.sample_column))) && sp.rules.every(r => r.id && keys.has(r.field));
}
async function compileRules(rulesText, promptText, sample) {
  const sys = `You convert an internal control's written rules into a fixed, machine-checkable specification. You do NOT test any data. Respond ONLY with JSON:
{"id_column":"<exact sample header that best identifies a record, or ''>",
 "fields":[{"key":"snake_case_key","label":"short readable name","sample_column":"<EXACT sample header that holds the sample value, or '' if the sample has no such column>","evidence_label":"what to read in the evidence document","type":"text|code|number|date|semantic"}],
 "rules":[{"id":"R1","name":"short readable rule name","field":"<key of the field this rule compares>"}],
 "locate":"plain-English steps for finding, for ONE sample record, the exact place in the evidence to read from (for example which document, section, page or line item of the evidence applies to the record). Keep the admin's own steps and warnings, for example 'use the item line amount, not the order total'.",
 "notes":"anything in the rules that cannot be checked by comparing a sample value with an evidence value (or empty)"}
Rules: make one rule for every validation rule the admin wrote, in the same order, and keep the admin's own rule numbers and names when they exist (Rule 1 becomes R1). One rule compares exactly one field (the sample value against the evidence value). Field types: text = must be the same text; code = ids, codes and numbers that identify something; number = quantities and amounts; date = dates; semantic = wording may differ but the meaning must be the same (for example descriptions or terms written in different words). The "rule_based_logic" is the primary source; "additional_testing_prompt" may add further comparable checks, put them after the rules; it may also give guidance on how to find and read the documents (file naming, page layout, other names a value can have): put that guidance into "locate" and into each field's "evidence_label" (include the other names the value may appear under). Use only sample_column values that exist exactly in "sample_headers".`;
  const user = JSON.stringify({ rule_based_logic: rulesText, additional_testing_prompt: promptText || "(none)", sample_headers: sample.headers || [], sample_first_rows: (sample.rows || []).slice(0, 3) });
  const sp = await callGemini(sys, user, [], 4);
  return ruleSpecOk(sp, sample.headers || []) ? sp : null;
}
async function runRules(payload, ss, rulesText, promptText) {
  const sample = ss.sample, headers = sample.headers || [], rows = (sample.rows || []).slice(0, MAX_ROWS);
  const src = rulesText + "\n--\n" + promptText;
  let spec = payload.ruleSpec && payload.ruleSpecSrc === src && ruleSpecOk(payload.ruleSpec, headers) ? payload.ruleSpec : null;
  if (!spec) spec = await compileRules(rulesText, promptText, sample);
  if (!spec) return null;
  const cell = (r, col) => { if (!col) return ""; const v = Array.isArray(r) ? r[headers.indexOf(col)] : r[col]; return v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? "" : String(v).trim(); };
  const picked = ss.info.picked, rowNo = i => (picked ? picked[i] : i + 1) + 1;   // spreadsheet row number (header is row 1)
  const recs = rows.map((r, i) => ({ row: rowNo(i), id: cell(r, spec.id_column), values: Object.fromEntries(spec.fields.map(f => [f.key, cell(r, f.sample_column)])) }));
  // Every column of the SAP record goes to the AI (not only the compared ones), because ids such as a document number can be the evidence file name.
  recs.forEach((rc, i) => { const r = rows[i], o = {}; headers.forEach((h, k) => { const v = cell(r, h); if (v !== "") o[h] = v.slice(0, 200); }); rc.row_data = o; });
  // Code finds which evidence files mention a record's numbers (in the file name or inside the file), so the AI is told where to look
  const tokOf = v => (String(v).toUpperCase().match(/[A-Z0-9]+/g) || []).filter(t => t.length >= 5 && (t.match(/\d/g) || []).length >= 3);
  const evs = (payload.evidence || []).map(e => {
    const body = e.text !== undefined ? String(e.text) : (e.rows ? JSON.stringify(e.rows).slice(0, 400000) : "");
    return { e, name: e.name, nname: String(e.name).toUpperCase().replace(/\.[A-Z0-9]+$/i, "").replace(/[^A-Z0-9]/g, ""), toks: new Set(body.toUpperCase().match(/[A-Z0-9]+/g) || []), trim: null };
  });
  recs.forEach(rc => {
    const ids = new Set(); Object.values(rc.row_data).forEach(v => { if (rDate(v)) return; tokOf(v).forEach(t => ids.add(t)); });
    rc.cand = evs.filter(x => [...ids].some(t => x.nname.includes(t) || x.toks.has(t)));
  });
  const trimOf = x => x.trim || (x.trim = trimFile(x.e, RULE_TEXT_LIMIT));
  const sys = `You are a data-extraction assistant for an internal-controls test. Your ONLY job is to copy values out of the evidence. Do NOT judge whether anything matches and do NOT correct anything. Respond ONLY with JSON:
{"results":[{"row":<the row number given>,"ambiguous":false,"note":"","file":"name of the evidence file the values were read from","values":{"<field key>":{"found":true,"value":"exactly as written in the evidence","same_meaning":null}}}]}
Each record has "sample_row" (every column of the SAP record: use ANY of these values, for example a document number that is also an evidence file name, to find the right file) and "candidate_files" (evidence files that our code found mentioning the record's numbers: look there first). For each record in "records": follow "locate" to find the right place in the evidence for THAT record, then read every field in "fields" from that place. Use "extra_guidance_from_admin" as help for finding and reading the documents: the same value can be named differently in the evidence than in the sample (for example "Qty", "Quantity" and "quantity_received" would be the same thing), so identify each field by its meaning, and the evidence file for a record may be found by its file name. Copy the value exactly as written (keep dates, numbers, codes and wording as they appear). If the place cannot be found (for example the document or the line item for the record is not in any evidence file) or the field is not there, set found false and value "". Never use a value from another record, another line, or a document total in place of a line value. If more than one place could match the record and you cannot tell which, set ambiguous true and explain in note. For a field of type "semantic", also set same_meaning to true only if the evidence wording means the same as the record's sample value (same duration and same trigger/condition after ignoring wording and abbreviations), else false; for every other type same_meaning must be null. Return exactly one result for every record, using the same "row" number.`;
  const batches = []; for (let i = 0; i < recs.length; i += RULE_BATCH) batches.push(recs.slice(i, i + RULE_BATCH));
  const got = new Map(); let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const b = batches[next++];
      const noMatch = b.some(x => !x.cand.length);                       // a record we could not link by number: give the AI everything so it can still try
      const use = noMatch ? evs : evs.filter(x => b.some(r => r.cand.includes(x)));
      const evidence = use.map(trimOf), inlineParts = [];
      use.filter(x => x.e.inline).forEach(x => { inlineParts.push({ text: "Evidence file attached: " + x.name }); inlineParts.push({ inlineData: { mimeType: x.e.inline.mime, data: x.e.inline.data } }); });
      const user = JSON.stringify({ locate: spec.locate || "", full_rules_for_context: rulesText, extra_guidance_from_admin: promptText || "(none)", fields: spec.fields.map(f => ({ key: f.key, label: f.label, read_from_evidence: f.evidence_label, type: f.type })), records: b.map(x => ({ row: x.row, sample_row: x.row_data, sample_values: x.values, candidate_files: x.cand.map(c => c.name) })), evidence });
      const out = await callGemini(sys, user, inlineParts, 5);
      (Array.isArray(out.results) ? out.results : []).forEach(x => got.set(String(x.row), x));
    }
  };
  await Promise.all(Array.from({ length: Math.min(RULE_PARALLEL, batches.length) }, worker));
  // ---- the code decides ----
  const fmap = Object.fromEntries(spec.fields.map(f => [f.key, f]));
  const idHeader = "Record";
  const columns = [idHeader, "Sample Row"];
  spec.fields.forEach(f => columns.push(f.label + " (Sample)", f.label + " (Evidence)"));
  spec.rules.forEach(r => columns.push(r.id + " " + r.name));
  columns.push("Final Result", "Evidence File", "Exception", "Remarks");
  const records = [], exceptions = []; let np = 0, nf = 0, ne = 0;
  recs.forEach(rc => {
    const g = got.get(String(rc.row)), o = {}; o[idHeader] = rc.id || "Row " + rc.row; o["Sample Row"] = String(rc.row);
    spec.fields.forEach(f => { const ev = g && g.values && g.values[f.key]; o[f.label + " (Sample)"] = rc.values[f.key] || "—"; o[f.label + " (Evidence)"] = ev && ev.found && !rBlank(ev.value) ? String(ev.value) : (g ? "NOT FOUND" : "—"); });
    const res = [], bad = [];
    spec.rules.forEach(r => {
      const f = fmap[r.field], ev = g && g.values && g.values[r.field]; let v;
      if (!g || g.ambiguous) v = "Unable to Verify";
      else if (!ev || !ev.found) v = "Not Found";
      else if (rBlank(rc.values[r.field]) || rBlank(ev.value)) v = "Unable to Verify";
      else v = rCompare(f.type, rc.values[r.field], ev.value, ev.same_meaning);
      o[r.id + " " + r.name] = v; res.push(v);
      if (v !== "Match") bad.push({ r, f, v, sv: rc.values[r.field], ev: ev && ev.found ? ev.value : "" });
    });
    const final = res.includes("Mismatch") ? "FAIL" : (res.some(x => x !== "Match") ? "EXCEPTION" : "PASS");
    o["Final Result"] = final; o["Evidence File"] = (g && g.file) ? String(g.file) : (rc.cand.length ? rc.cand.map(c => c.name).slice(0, 3).join(", ") : "No file matched"); o.Exception = final === "PASS" ? "No" : "Yes";
    if (final === "PASS") { o.Remarks = "All checks passed."; np++; }
    else {
      if (final === "FAIL") nf++; else ne++;
      const lines = !g ? ["• The AI gave no answer for this record, so it could not be verified."] : g.ambiguous ? ["• More than one possible match was found in the evidence, so it is flagged for review." + (g.note ? " " + g.note : "")]
        : bad.every(b => b.v === "Not Found") ? ["• Nothing was found in the evidence for this record (" + bad.map(b => b.f.label).join(", ") + " not found)." + (rc.cand.length ? "" : " No evidence file name or content matched this record's numbers; check the file names and that the PDFs have readable text.")] : bad.map(b => b.v === "Mismatch" ? "• " + b.r.name + " (" + b.r.id + "): the sample shows " + b.sv + " but the evidence shows " + b.ev + "." : b.v === "Not Found" ? "• " + b.r.name + " (" + b.r.id + "): " + b.f.label + " was not found in the evidence." : "• " + b.r.name + " (" + b.r.id + "): the information is blank or unclear, so it could not be verified.");
      o.Remarks = lines.join("\n");
      exceptions.push({ record: o[idHeader] + " (row " + rc.row + ")", failed_field: bad.map(b => b.r.id + " " + b.r.name).join(", "), system_value: bad.map(b => b.sv).join(" | "), evidence_value: bad.map(b => b.ev || b.v).join(" | "), variance: "", reason: lines.join(" ").replace(/• /g, "") });
    }
    records.push(o);
  });
  const total = records.length, notes = String(spec.notes || "").trim();
  return { overall_result: nf + ne ? "FAILED - " + (nf + ne) + " of " + total + " record(s) did not pass" : "PASSED", columns, records, exceptions,
    summary: total + " record(s) checked against " + spec.rules.length + " rule(s) by fixed checks: " + np + " passed, " + nf + " failed, " + ne + " exception(s) (missing, unclear or ambiguous information)." + (notes ? " Not checked automatically: " + notes : ""),
    sample_info: ss.info, rule_spec: spec, rule_spec_src: src, engine: "rules" };
}
// ==== RULE ENGINE END ====

async function runAI(payload) {
  const ss = applySampleSize(payload.sample, payload.sampleSize);
  payload = { ...payload, sample: ss.sample };
  const rulesText = String(payload.ruleLogic || "").trim();
  if (rulesText) {   // Rule Based Logic present: checked by fixed code (see RULE ENGINE above)
    const rr = await runRules(payload, ss, rulesText, String(payload.prompt || "").trim());
    if (rr) return rr;
    payload._note = "Note: the rules could not be turned into automatic checks, so the AI read them directly (results may vary between runs). Try writing each rule on its own line, saying which two values must be compared.";
  }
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
RULE BASED LOGIC (MANDATORY when "numbered_rules" is not empty): "numbered_rules" are the fixed rules written by the admin (R1, R2, ...). They come together with the "testing_prompt", and you must apply BOTH in this order: FIRST apply the numbered rules, THEN apply the testing_prompt for everything else it asks (extra checks, linking, format of the answer). When only one of them is given, follow just that one. Do this for EVERY sample record, with no shortcuts: go through R1, R2, R3 ... one by one, find the data the rule needs in the sample and the evidence, and decide Pass or Fail for that rule using the exact wording of the rule. Do not skip a rule, do not merge rules, do not soften a rule, and do not use your own judgement in place of the rule. If the data a rule needs is missing, that rule FAILS. A record with even one failed rule has Exception = "Yes". Add a column named "Rule Results" (placed just before "Evidence File") whose value for each record lists every rule, for example "R1 Pass, R2 Fail, R3 Pass". In "Remarks" name each failed rule by its number, say in plain words what was wrong, what the value should have been, and the difference. After the rules, follow the testing_prompt as well; if it ever conflicts with a rule, apply the stricter one. When "numbered_rules" is empty, ignore this paragraph, follow only the testing_prompt and do not add a "Rule Results" column. When the testing_prompt says "(none given...)", follow only the rules.
LINKING RULES: all the evidence files given belong to this sample (they sit in the same month folder). Work out yourself how each sample record links to the evidence for THIS control, using the control description and the testing prompt. For example in Accounts Payable each PO number in the sample must be found in the GRN and in the Invoice (PDF or image) and the vendor, quantity and amount must agree; in other controls the linking key will be different (item ID, contract number, customer, employee and so on). Identify the linking key(s), search every evidence file (Excel, PDF, image, text) for every sample record, check each type of document the control requires, and report NOT FOUND when a required document or record is missing. Ignore evidence files that are unrelated to the control.
If there are no exceptions, return an empty exceptions array and overall_result PASSED.`;
  const user = JSON.stringify({
    rule_based_logic: String(payload.ruleLogic || "").trim() || "(none given - rely on the testing prompt)",
    numbered_rules: rulesList(payload.ruleLogic),
    testing_prompt: String(payload.prompt || "").trim() || "(none given - rely on rule_based_logic)",
    sample_size: ss.info.mode === "universe" ? "Universe - test every record in the sample file" : "Test exactly these " + ss.info.tested + " records (already selected from " + ss.info.total + ")",
    control: payload.control,
    sample: trimFile(payload.sample),
    evidence: (payload.evidence || []).map(e => trimFile(e)),
    ...(payload.extraSamples && payload.extraSamples.length ? { additional_sample_files: payload.extraSamples.map(e => trimFile(e)) } : {}),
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
      parsed.sample_info = ss.info;
      if (payload._note) parsed.summary = payload._note + " " + (parsed.summary || "");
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
      if (o.autoPeriodIssues !== undefined) n.autoPeriodIssues = o.autoPeriodIssues; if (o.autoDone) n.autoDone = o.autoDone; if (o.autoFail) n.autoFail = o.autoFail; if (o.autoSig && !n.autoSig) n.autoSig = o.autoSig;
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
  (x.periodRuns = x.periodRuns || {})[period] = { period, at: x.lastRun.at, status: x.status, exceptions: x.exceptions || 0, approval: x.approval ? { status: x.approval.status, note: x.approval.note, by: x.approval.by, at: x.approval.at } : null, overall: a.overall_result || "", summary: a.summary || "", ai: { overall_result: a.overall_result || "", summary: a.summary || "", sample_info: a.sample_info, rule_spec: a.rule_spec, columns: a.columns || [], records: (a.records || []).slice(0, 300), exceptions: (a.exceptions || []).slice(0, 200) }, model: x.lastRun.model || "", total: x.lastRun.total || (a.records || []).length, sampleName: x.lastRun.sampleName || "", evidenceNames: x.lastRun.evidenceNames || [], prompt: x.lastRun.prompt || "", ruleLogic: x.lastRun.ruleLogic || "" };
}
function pushHist(x, e) { (x.autoHistory = x.autoHistory || []).push({ at: nowTxt(), ...e }); x.autoHistory = x.autoHistory.slice(-30); }
const MIMES = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
async function autoOne(c, ctx, opts) {
  // Layout: Internal Financial Controls / Processes / <Process> / <Month Year> / Sample and Evidence
  // Every file in that month folder (any sub-folder) belongs to the same run. No upload-time pairing.
  const folder = ctx.rootDirs.find(d => nm(d.name) === nm(c.process)) || ctx.rootDirs.find(d => nm(d.name) && (nm(c.process).startsWith(nm(d.name)) || nm(d.name).startsWith(nm(c.process))));
  if (!folder) return { skipped: "Process folder '" + c.process + "' is not present in OneDrive.", missing: true };
  if (!ctx.cache[folder.name]) ctx.cache[folder.name] = await odList([...ctx.prefix, folder.name]);
  let base = [...ctx.prefix, folder.name], L = ctx.cache[folder.name];
  const cf = L.find(d => d.folder && nm(d.name) === nm(c.id));
  if (cf) { base = [...base, cf.name]; L = await odList(base); }
  // No month chosen -> test EVERY month folder found (oldest first, so the newest month ends up as the "latest" result).
  const R0 = await resolveFiles(base, L, opts.period || "", folder.name, !opts.period);
  if (R0.skipped) return { skipped: R0.skipped };
  const Rs = R0.list || [R0], tot = { clean: true, exc: 0, n: 0, passedN: 0, failedN: 0 }, skips = [], errs = [], issues = {};
  (R0.notes || []).forEach(n => { issues[n.period] = n.msg; });
  for (const R of Rs) {
    try {
      const r = await autoPeriod(c, R, opts, ctx);
      if (r.skipped) skips.push(r.skipped);
      else { tot.n += r.n; tot.passedN += r.passedN; tot.failedN += r.failedN; tot.exc += r.exc; if (!r.clean) tot.clean = false; }
    } catch (e) { e.message = "[" + (R.period || "-") + "] " + e.message; errs.push(e); issues[R.period || "-"] = e.message; }
  }
  mutate(c.id, x => { x.autoPeriodIssues = x.autoPeriodIssues || {}; Object.keys(issues).forEach(k => { x.autoPeriodIssues[k] = issues[k]; }); });
  if (!tot.n) { if (errs.length) throw errs[0]; return { skipped: skips[0] || "No new files since the last auto-run" }; }
  if (errs.length) mutate(c.id, x => { errs.forEach(e => pushHist(x, { result: "error", message: e.message })); });   // some months worked, some failed
  return tot;
}
async function autoPeriod(c, R, opts, ctx) {
  const key = R.period || "-", NONEW = "No new files since the last auto-run";
  if (!opts.force && (c.autoSigs || {})[key] === R.sig) return { skipped: NONEW };
  const lf = (c.autoFail || {})[key];
  if (!opts.force && !opts.now && typeof lf === "number" && Date.now() - lf < 10 * 60 * 1000) return { skipped: NONEW + " (the last attempt failed; it will retry after 10 minutes)" };
  if (!opts.force && ctx.ran >= (opts.now ? 100 : 6)) return { skipped: NONEW };   // max 6 AI runs per cycle (protects the free AI limit); the rest go next cycle
  ctx.ran++;
    try {
    const inp = await loadInputs(R);
    const j = await runAI({ prompt: c.testingPrompt, ruleLogic: c.ruleLogic || "", ruleSpec: c.ruleSpec, ruleSpecSrc: c.ruleSpecSrc, sampleSize: c.sampleSize === undefined ? "universe" : c.sampleSize, control: c.raw || { "Control ID": c.id, Risk: c.risk }, sample: inp.sample, extraSamples: inp.extraSamples, evidence: inp.evidence });
    const evNames = R.evid.map(x => x.name), names = [R.samples[0].name, ...evNames], period = R.period;
    const run = { at: nowTxt(), mode: "llm", model: MODEL, prompt: c.testingPrompt, ruleLogic: c.ruleLogic || "", sampleName: inp.sample.name, evidenceNames: evNames, ai: j, total: (j.records || []).length, matched: 0, exceptions: (j.exceptions || []).length, rows: [], auto: true, source: "OneDrive", period: period || "" };
    const clean = isCleanRun(run), exc = clean ? 0 : excCount(run);
    mutate(c.id, (x, events) => {
      (x.autoSigs = x.autoSigs || {})[key] = R.sig; if (x.autoFail) delete x.autoFail[key]; if (x.autoPeriodIssues) delete x.autoPeriodIssues[key];
      if (j.rule_spec) { x.ruleSpec = j.rule_spec; x.ruleSpecSrc = j.rule_spec_src; }
      x.lastRun = run; x.status = clean ? "Passed" : "Pending Approval"; x.exceptions = exc;
      x.approval = clean ? { status: "Auto-Approved", note: "100% match - no exceptions found. Approver review not required.", by: "System (auto-run)", at: nowTxt() } : { status: "Pending Approval", note: "", by: "", at: nowTxt() };
      (x.approvalLog = x.approvalLog || []).push({ ...x.approval, note: clean ? x.approval.note : "Automated run from OneDrive submitted for approval (" + R.samples[0].name + ")" });
      if (x.periodRuns) delete x.periodRuns["Period"];
      snapPeriod(x, period);
      x.autoRun = { at: nowTxt(), ok: true, result: clean ? "passed" : "failed", message: (period ? "[" + period + "] " : "") + "Sample " + R.samples[0].name + " tested with " + evNames.length + " evidence file(s) from " + R.where + ": " + (clean ? "Passed - 100% match (auto-approved)" : "Failed - " + exc + " exception(s), sent to approver") + (R.guessed ? ". Note: no file named 'Sample' was found, so " + R.samples[0].name + " was used as the sample" : "") + (inp.ignored.length ? ". Ignored unsupported file(s): " + inp.ignored.join(", ") : ""), files: names, exceptions: exc };
      pushHist(x, { result: x.autoRun.result, message: x.autoRun.message, files: names, exceptions: exc, routed: clean ? "Auto-approved (skipped approver)" : "Sent to Control Approver" });
      events.push({ id: c.id, event: "Auto-run (OneDrive, " + (period || R.where) + "): " + (clean ? "PASSED, 100% match, auto-approved" : "FAILED, " + exc + " exception(s), sent to approver") + " | " + names.length + " file(s)", time: nowTxt() });
    });
    return { clean, exc, n: 1, passedN: clean ? 1 : 0, failedN: clean ? 0 : 1 };
  } catch (err) {
    mutate(c.id, x => { (x.autoFail = x.autoFail || {})[key] = Date.now(); });   // retry after 10 minutes
    throw err;
  }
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
  const wrap = !hasSampleEvidence(L) && L.find(isPeriodWrap);
  return { pf, prefix: pd.prefix, L, periods: hasSampleEvidence(L) ? [] : periodsOf(wrap ? await odList([...pd.prefix, pf.name, wrap.name]) : L) };
}
// ---- Find the files of one run: everything inside <process>/<Month Year>/ (any sub-folder, e.g. "Sample and Evidence") ----
const tempF = n => /^(~\$|\.)/.test(String(n));
async function collectFiles(parts, dirs, depth, out) {
  const L = await odList(parts);
  for (const it of L) {
    if (it.file) { if (!tempF(it.name)) out.push({ it, dirs }); }
    else if (it.folder && depth < 3) await collectFiles([...parts, it.name], [...dirs, it.name], depth + 1, out);
  }
}
function classifyFiles(files) {
  const sDir = n => /sample/i.test(n) && !/evidence/i.test(n), eDir = n => /evidence/i.test(n) && !/sample/i.test(n);
  files = files.slice().sort((a, b) => String(b.it.lastModifiedDateTime).localeCompare(String(a.it.lastModifiedDateTime)));
  let samples = [], evid = [], ignored = [], rest = [], guessed = false;
  for (const f of files) {
    const n = f.it.name;
    if (f.dirs.some(sDir)) { if (isTabF(n)) samples.push(f); else ignored.push(n); }
    else if (f.dirs.some(eDir)) { if (okEvF(n)) evid.push(f); else ignored.push(n); }
    else rest.push(f);
  }
  const restTab = rest.filter(f => isTabF(f.it.name));
  samples = samples.concat(restTab.filter(f => /sample/i.test(f.it.name)));
  if (!samples.length && restTab.length) {   // no file is named "Sample": best guess = first Excel/CSV that does not look like evidence
    samples = [restTab.find(f => !/grn|invoice|receipt|evidence|statement|confirmation|bank/i.test(f.it.name)) || restTab[0]]; guessed = true;
  }
  const used = new Set(samples.map(f => f.it.id));
  for (const f of rest) if (!used.has(f.it.id)) { if (okEvF(f.it.name)) evid.push(f); else ignored.push(f.it.name); }
  return { samples: samples.slice(0, 5).map(f => f.it), evid: evid.slice(0, 20).map(f => f.it), ignored, guessed };
}
const isPeriodWrap = x => x.folder && /^periods?$/i.test(String(x.name).trim());
async function resolveFiles(base, L, want, label, multi) {
  const wrap = !hasSampleEvidence(L) && L.find(isPeriodWrap);   // layout: <process>/Period/<Month Year>/...  -> the month folders are INSIDE "Period"
  if (wrap) { base = [...base, wrap.name]; L = await odList(base); }
  let periods = hasSampleEvidence(L) ? [] : periodsOf(L);
  const parsed = periods.filter(p => p.key > 0); if (parsed.length) periods = parsed;
  const tryBase = async (parts, period) => {
    const files = []; await collectFiles(parts, [], 0, files);
    const where = parts.join("/"), at = (odRoot || "") + "/" + where, seen = files.map(f => (f.dirs.length ? f.dirs.join("/") + "/" : "") + f.it.name);
    const list = seen.slice(0, 8).join(", ") + (seen.length > 8 ? ", ... (+" + (seen.length - 8) + " more)" : "");
    if (!files.length) return { fail: "no files found in " + at };
    const c = classifyFiles(files);
    if (!c.samples.length) return { fail: "no Excel/CSV sample file in " + at + " (found: " + list + ")" };
    if (!c.evid.length) return { fail: "no usable evidence file (Excel, CSV, PDF, image or text) in " + at + " (found: " + list + ")" };
    const sig = crypto.createHash("md5").update(period + "|" + [...c.samples, ...c.evid].map(x => x.id + ":" + x.lastModifiedDateTime).sort().join(",")).digest("hex");
    return { ok: { base: parts, where, period, samples: c.samples, evid: c.evid, ignored: c.ignored, guessed: c.guessed, sig } };
  };
  if (!periods.length) { const r = await tryBase(base, ""); return r.ok || { skipped: label + ": " + r.fail }; }
  if (want) {
    const ch = periods.find(x => x.name === want || nm(x.name) === nm(want));
    if (!ch) return { skipped: "Period '" + want + "' was not found inside '" + label + "'. Available: " + periods.map(x => x.name).join(", ") };
    const r = await tryBase([...base, ch.name], ch.name); return r.ok || { skipped: "[" + ch.name + "] " + label + ": " + r.fail };
  }
  if (multi) {   // run every month folder that has a sample + evidence (max 36, oldest first)
    const list = [], why2 = [];
    const notes = [];
    for (const p of periods.slice(0, 36).reverse()) { const r = await tryBase([...base, p.name], p.name); if (r.ok) list.push(r.ok); else { why2.push(p.name + ": " + r.fail); notes.push({ period: p.name, msg: "[" + p.name + "] " + label + ": " + r.fail }); } }
    return list.length ? { list, notes } : { skipped: "No month folder under '" + label + "' has usable files. Checked " + why2.join(" | ") };
  }
  const why = [];   // no month chosen: newest month that really has a sample and evidence (empty folders are skipped)
  for (const p of periods.slice(0, 6)) { const r = await tryBase([...base, p.name], p.name); if (r.ok) return r.ok; why.push(p.name + ": " + r.fail); }
  return { skipped: "No month folder under '" + label + "' has usable files. Checked " + why.join(" | ") };
}
async function loadInputs(R) {
  const ignored = [...R.ignored];
  const sample = toTable(R.samples[0].name, await odGet(R.samples[0])), extraSamples = [];
  for (const f of R.samples.slice(1)) extraSamples.push(toTable(f.name, await odGet(f)));
  const evidence = []; let inlineBytes = 0;
  for (const f of R.evid) {
    const e = extOf(f.name), buf = await odGet(f);
    if (isTabF(f.name)) evidence.push(toTable(f.name, buf));
    else if (e === "txt") evidence.push({ name: f.name, text: buf.toString("utf8") });
    else { inlineBytes += buf.length; if (inlineBytes > 15 * 1024 * 1024) { ignored.push(f.name + " (too large)"); continue; } evidence.push({ name: f.name, inline: { mime: MIMES[e], data: buf.toString("base64") } }); }
  }
  return { sample, extraSamples, evidence, ignored };
}
async function testPrompt(b) {
  if (!API_KEY) throw new Error("AI is not configured. Add GEMINI_API_KEY on the server.");
  const prompt = String(b.prompt || "").trim();
  if (!prompt) throw new Error("Write the testing prompt first, then click Test prompt.");
  const { pf, prefix, L } = await processBase(String(b.process || ""));
  const R = await resolveFiles([...prefix, pf.name], L, String(b.period || "").trim(), pf.name);
  if (R.skipped) throw new Error(R.skipped);
  const inp = await loadInputs(R);
  const ai = await runAI({ prompt, control: b.control || { "Control ID": b.controlId }, sample: inp.sample, extraSamples: inp.extraSamples, evidence: inp.evidence });
  return { process: pf.name, period: R.period, folder: (odRoot || "") + "/" + R.where, sampleFiles: R.samples.map(x => x.name), evidenceFiles: R.evid.map(x => x.name), ignored: inp.ignored, ai };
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
    const pd = await processDirs(), ctx = { rootDirs: pd.dirs, prefix: pd.prefix, cache: {}, ran: 0 };
    for (const c of controls) {
      if (opts.only && c.id !== opts.only) continue;
      if (opts.procs && !opts.procs.has(c.process)) continue; // role-wise: only processes owned by the selected Control Owner role
      if (!c.testingPrompt || !c.process) continue;
      try {
        const r = c.sampleSize === undefined ? { skipped: "Sample Size is not set for this control. Ask Admin to set it in Control Library, Manage (Universe or a number)." } : await autoOne(c, ctx, opts);
        if (r.skipped) {
          sum.skipped++;
          const kind = r.missing ? "missing" : "skipped";
          const same = /No new files/.test(r.skipped) || (c.autoRun && c.autoRun.result === kind && c.autoRun.message === r.skipped);
          mutate(c.id, x => { if (same && x.autoRun && x.autoRun.result) x.autoRun.checkedAt = nowTxt(); else { x.autoRun = { at: nowTxt(), ok: null, result: kind, message: r.skipped }; pushHist(x, { result: kind, message: r.skipped }); } });
          logAuto(c.id, kind, r.skipped);
        }
        else { sum.tested += r.n; sum.passed += r.passedN; sum.failed += r.failedN; logAuto(c.id, r.clean ? "passed" : "failed", r.n + " period(s) tested. Overall: " + (r.clean ? "100% match, auto-approved" : r.exc + " exception(s), sent to approver")); }
      } catch (e) { sum.errors++; if (c.autoRun && c.autoRun.result === "error" && c.autoRun.message === e.message) { mutate(c.id, x => { x.autoRun.checkedAt = nowTxt(); }); continue; } mutate(c.id, x => { x.autoRun = { at: nowTxt(), ok: false, result: "error", message: e.message }; pushHist(x, { result: "error", message: e.message }); }); logAuto(c.id, "error", e.message); }
    }
    autoLast = (opts.trigger === "auto-watch" && !sum.tested && !sum.errors && prevLast) ? prevLast : { ...autoLast, running: false, finishedAt: nowTxt(), summary: sum };
  } catch (e) { logAuto("-", "error", e.message); autoLast = { ...autoLast, running: false, finishedAt: nowTxt(), summary: sum, error: e.message }; }
  autoRunning = false;
}
let _dailyDone = "";
if (AUTO_DAILY_AT) setInterval(() => { const d = new Date(), hm = d.toISOString().slice(11, 16), day = d.toISOString().slice(0, 10); if (hm === AUTO_DAILY_AT && _dailyDone !== day) { _dailyDone = day; const procs = autoProcs(); if (procs.size) runAutoAll({ trigger: "daily timer", procs }).catch(() => {}); } }, 30000);
// Watcher: every AUTO_POLL_SECONDS (default 60) look for NEW sample files in OneDrive and test only those. Set to 0 to turn off.
const AUTO_POLL_S = Number(process.env.AUTO_POLL_SECONDS || 60);
const SETTINGS_FILE = process.env.AUTO_SETTINGS_FILE || path.join(__dirname, "auto_settings.json");
// Run mode is kept PER Control Owner role. "manual": automation is off for that role. "auto": that role's processes are scanned and tested automatically.
// The server always starts in Automatic mode for every role.
const modes = {};
const DEFAULT_MODE = process.env.AUTO_MODE === "manual" ? "manual" : "auto";
function getMode(role) { return (role && modes[role]) || DEFAULT_MODE; }
function setMode(role, m) { if (!role) return; modes[role] = m === "auto" ? "auto" : "manual"; try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ modes })); } catch (e) {} }
function procObjs() { try { const v = JSON.parse(state.aglius_processes || "[]"); return Array.isArray(v) ? v.map(x => typeof x === "string" ? { name: x } : x) : []; } catch (e) { return []; } }
function procOwners(p) { return Array.isArray(p.owners) ? p.owners : (p.owner ? [p.owner] : []); }
function ownedProcs(role) { return new Set(procObjs().filter(p => procOwners(p).includes(role)).map(p => p.name)); }
function allRoles() { const r = new Set(); procObjs().forEach(p => procOwners(p).forEach(o => r.add(o))); return [...r]; }
// Processes of every role that is currently in Automatic mode (used by the watcher and the daily timer).
function autoProcs() { const out = new Set(); allRoles().forEach(r => { if (getMode(r) === "auto") ownedProcs(r).forEach(p => out.add(p)); }); return out; }
if (AUTO_POLL_S > 0) setInterval(() => { if (autoRunning || !MS_ID || !MS_SECRET || !msRefresh || !API_KEY) return; const procs = autoProcs(); if (!procs.size) return; runAutoAll({ trigger: "auto-watch", procs }).catch(() => {}); }, AUTO_POLL_S * 1000);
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
const LOGIN = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Internal Financial Controls</title><body style="font-family:Segoe UI,Arial;background:#f2f0ea;display:grid;place-items:center;height:100vh;margin:0"><form method=POST action=/login style="background:#fff;padding:32px;border:1px solid #dcd8cc;border-top:4px solid #b08a4a;width:300px"><h2 style="margin-top:0;color:#0e1a2b">IFC Platform</h2><p style="color:#6b7280;font-size:13px">Enter the access code to continue.</p><input name=code type=password autofocus style="width:100%;padding:10px;box-sizing:border-box;margin-bottom:12px"><button style="width:100%;padding:10px;background:#0e1a2b;color:#fff;border:0">Enter</button></form>`;
const pageWrap = body => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Internal Financial Controls</title><body style="font-family:Segoe UI,Arial;background:#f2f0ea;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:30px;border:1px solid #dcd8cc;border-top:4px solid #b08a4a;width:min(560px,92vw)">${body}</div>`;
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
      const role = u.searchParams.get("role") || "";
      let procs;
      if (keyOk && !role) procs = autoProcs(); // external scheduler: every role that is in Automatic mode, each only for its own processes
      else {
        if (!role || role === "All") return send(res, 400, { error: "Select a Control Owner role to run its processes." });
        if (getMode(role) !== "auto") return send(res, 409, { error: "Manual mode is on for " + role + ", so automatic testing is off. Switch to Automatic mode first." });
        procs = ownedProcs(role);
      }
      if (!procs.size) return send(res, 409, { error: "No processes are mapped to " + (role || "any role in Automatic mode") + "." });
      if (autoRunning) return send(res, 200, { started: false, running: true });
      runAutoAll({ procs, now: u.searchParams.get("now") === "1", force: u.searchParams.get("force") === "1", period: u.searchParams.get("period") || "", only: u.searchParams.get("control") || "", trigger: keyOk ? "scheduler" : "manual" }).catch(e => console.error(e));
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
    if (u.pathname === "/api/auto/mode" && req.method === "POST") { const role = u.searchParams.get("role") || ""; if (!role || role === "All") return send(res, 400, { error: "Select a Control Owner role first." }); setMode(role, u.searchParams.get("m")); return send(res, 200, { ok: true, role, mode: getMode(role) }); }
    if (u.pathname === "/api/auto/status") return send(res, 200, { configured: true, msConfigured: !!(MS_ID && MS_SECRET), msConnected: !!msRefresh, msFolder: odRoot, ai: !!API_KEY, excel: !!XLSX, running: autoRunning, mode: getMode(u.searchParams.get("role") || ""), last: autoLast, dailyAt: AUTO_DAILY_AT, log: autoLog.slice(-40).reverse() });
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
