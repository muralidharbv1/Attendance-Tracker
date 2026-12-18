/**
 * Attendance Tracker backend.
 *
 * There is no database. Data comes straight from the college portal
 * (webprosindia.com/vignanit). Each API call does what a student does in a
 * browser:
 *   1. GET the login page (session cookie + ASP.NET viewstate),
 *   2. POST the roll number and the AES-encrypted password,
 *   3. GET the academic register (day-wise grid + per-subject totals) and/or
 *      the timetable report.
 *
 * Successful GET responses are cached. If the portal is down, the last saved
 * response (up to 30 days old) is returned instead of an error. Static files
 * are served with long cache headers so old builds keep working.
 */
const PORTAL_ORIGIN = "https://webprosindia.com";
const PORTAL_BASE = PORTAL_ORIGIN + "/vignanit/";
const LOGIN_URL = PORTAL_BASE + "Default.aspx?ReturnUrl=%2fvignanit%2f";
const REGISTER_PATH = "Academics/studentacadamicregister.aspx?scrid=2";
const TIMETABLE_PATH = "Academics/TimeTableReport.aspx?scrid=18";
const TIMETABLE_PROXY_FALLBACK = "ajax/Academics_TimeTableReport,App_Web_timetablereport.aspx.a2a1b31c.ashx";
const FEE_PATH = "FeePayments/studentpayments.aspx?scrid=11";
const FEE_PROXY_FALLBACK = "ajax/Feepayments_studentpayments,App_Web_studentpayments.aspx.c49df9d1.ashx";
const MARKS_PATH = "Academics/StudentMarksReport.aspx?scrid=15";
const MARKS_PROXY_FALLBACK = "ajax/Academics_StudentMarksReport,App_Web_studentmarksreport.aspx.a2a1b31c.ashx";
const PERFORMANCE_AJAX = "ajax/Academics_performance_present,App_Web_performance_present.aspx.a2a1b31c.ashx?_method=ShowPerformance&_session=no";
const DAYWISE_AJAX = "ajax/Academics_rptstudentdayattendance,App_Web_rptstudentdayattendance.aspx.a2a1b31c.ashx?_method=StudentDaywiseAttendance&_session=no";

// Student-shared study material library (notes / question banks).
const MATERIAL_ORIGIN = "https://database-9qqy.onrender.com";
const MATERIAL_CACHE_MAX_AGE = 6 * 60 * 60; // seconds

// The portal encrypts passwords client-side with AES-128-CBC and this fixed key/iv.
const PASSWORD_KEY = "8701661282118308";
const TARGET_PERCENT = 75;

const FETCH_TIMEOUT_MS = 15000;
const SCRAPE_ATTEMPTS = 2;
const API_CACHE_MAX_AGE = 30 * 24 * 60 * 60; // seconds
const API_CACHE_PREFIX = "/__viit_api_cache";
const MATERIAL_CACHE_PREFIX = "/__viit_material_cache";

const API_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, accept, authorization, x-requested-with",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

// caches.default is not available in every runtime (for example plain Node),
// so keep a small in-memory cache with the same put/match shape. Entries expire
// by the response max-age and the map stops at 200 entries.
function memoryCache() {
  const store = (globalThis.__viitCache ||= new Map());
  const keyOf = (req) => (typeof req === "string" ? req : req && req.url ? req.url : String(req));
  return {
    async put(req, res) {
      try {
        const buf = await res.clone().arrayBuffer();
        const headers = [...res.headers.entries()];
        const maxAge = Number(((res.headers.get("cache-control") || "").match(/max-age=(\d+)/) || [])[1] || 0);
        const key = keyOf(req);
        if (store.size >= 200 && !store.has(key)) store.delete(store.keys().next().value);
        store.set(key, { buf, headers, expires: Date.now() + maxAge * 1000 });
      } catch {}
    },
    async match(req) {
      const key = keyOf(req);
      const hit = store.get(key);
      if (!hit) return undefined;
      if (hit.expires && hit.expires < Date.now()) {
        store.delete(key);
        return undefined;
      }
      const headers = new Headers();
      for (const [k, v] of hit.headers) headers.set(k, v);
      return new Response(hit.buf.slice(0), { status: 200, headers });
    },
  };
}

const edgeCache = () => (typeof caches !== "undefined" && caches.default ? caches.default : memoryCache());

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders },
  });
}

function portalError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/* ---------------------------------------------------------------- network */

async function portalFetch(url, init = {}, timeout = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: init.redirect || "manual" });
  } catch (err) {
    throw portalError("portal_unreachable", err && err.name === "AbortError" ? "portal timeout" : String(err));
  } finally {
    clearTimeout(timer);
  }
}

const baseHeaders = () => ({
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
});

function setCookieLines(res) {
  if (typeof res.headers.getSetCookie === "function") {
    const list = res.headers.getSetCookie();
    if (list && list.length) return list;
  }
  const single = res.headers.get("set-cookie");
  return single ? single.split(/,(?=\s*[A-Za-z0-9_.-]+=)/) : [];
}

function createJar() {
  const jar = new Map();
  return {
    store(res) {
      for (const line of setCookieLines(res)) {
        const [pair] = String(line).split(";");
        const i = pair.indexOf("=");
        if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    },
    header() {
      return [...jar].filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join("; ");
    },
  };
}

/* ------------------------------------------------------------ auth / login */

function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

async function encryptPassword(password) {
  const keyBytes = new TextEncoder().encode(PASSWORD_KEY);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["encrypt"]);
  const plain = new TextEncoder().encode(password);
  const cipher = await crypto.subtle.encrypt({ name: "AES-CBC", iv: keyBytes }, key, plain);
  return toBase64(new Uint8Array(cipher));
}

function fieldValue(html, name) {
  const re = new RegExp(`(?:name|id)="${name}"[^>]*value="([^"]*)"`, "i");
  const m = html.match(re);
  return m ? m[1] : "";
}

async function portalLogin(roll, password) {
  const jar = createJar();

  const pageRes = await portalFetch(LOGIN_URL, { headers: baseHeaders() });
  jar.store(pageRes);
  const page = await pageRes.text();

  const encrypted = await encryptPassword(password);
  const body = new URLSearchParams({
    __VIEWSTATE: fieldValue(page, "__VIEWSTATE"),
    __VIEWSTATEGENERATOR: fieldValue(page, "__VIEWSTATEGENERATOR"),
    __EVENTVALIDATION: fieldValue(page, "__EVENTVALIDATION"),
    txtId2: roll,
    txtPwd2: encrypted,
    hdnpwd2: encrypted,
    imgBtn2: "Login",
    "imgBtn2.x": "30",
    "imgBtn2.y": "10",
  });

  const loginRes = await portalFetch(LOGIN_URL, {
    method: "POST",
    body: body.toString(),
    headers: {
      ...baseHeaders(),
      "content-type": "application/x-www-form-urlencoded",
      origin: PORTAL_ORIGIN,
      referer: LOGIN_URL,
      cookie: jar.header(),
    },
  });
  jar.store(loginRes);

  const location = loginRes.headers.get("location") || "";
  if (!(loginRes.status >= 300 && loginRes.status < 400) || !/StudentMaster\.aspx/i.test(location)) {
    throw portalError("invalid_credentials", "Wrong registration number or password");
  }
  return jar;
}

// Staff lookup account (set WEBPROS_EMP_ID and WEBPROS_EMP_PASSWORD on the server).
function envValue(env, name) {
  if (env && env[name]) return env[name];
  try {
    if (typeof process !== "undefined" && process.env && process.env[name]) return process.env[name];
  } catch {}
  return "";
}

async function portalStaffLogin(empId, empPassword) {
  const jar = createJar();
  const pageRes = await portalFetch(LOGIN_URL, { headers: baseHeaders() });
  jar.store(pageRes);
  const page = await pageRes.text();

  const encrypted = await encryptPassword(empPassword);
  const body = new URLSearchParams({
    __VIEWSTATE: fieldValue(page, "__VIEWSTATE"),
    __VIEWSTATEGENERATOR: fieldValue(page, "__VIEWSTATEGENERATOR"),
    __EVENTVALIDATION: fieldValue(page, "__EVENTVALIDATION"),
    txtId1: empId,
    txtPwd1: encrypted,
    hdnpwd1: encrypted,
    "imgBtn1.x": "15",
    "imgBtn1.y": "10",
  });

  const loginRes = await portalFetch(LOGIN_URL, {
    method: "POST",
    body: body.toString(),
    headers: {
      ...baseHeaders(),
      "content-type": "application/x-www-form-urlencoded",
      origin: PORTAL_ORIGIN,
      referer: LOGIN_URL,
      cookie: jar.header(),
    },
  });
  jar.store(loginRes);

  const location = loginRes.headers.get("location") || "";
  if (!(loginRes.status >= 300 && loginRes.status < 400) || !/main\.aspx/i.test(location)) {
    throw portalError("staff_login_failed", "Staff lookup login failed");
  }
  return jar;
}

let staffSession = null;

async function getStaffJar(empId, empPassword, forceRefresh) {
  const key = empId + "\u0000" + empPassword;
  const now = Date.now();
  if (!forceRefresh && staffSession && staffSession.key === key && now - staffSession.createdAt < 20 * 60 * 1000) {
    return staffSession.jar;
  }
  const jar = await portalStaffLogin(empId, empPassword);
  staffSession = { key, jar, createdAt: now };
  return jar;
}

async function withStaffSession(env, work) {
  const empId = envValue(env, "WEBPROS_EMP_ID");
  const empPassword = envValue(env, "WEBPROS_EMP_PASSWORD");
  if (!empId || !empPassword) throw portalError("missing_staff_credentials", "Staff lookup account is not configured");
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const jar = await getStaffJar(empId, empPassword, attempt > 0);
      return await work(jar);
    } catch (err) {
      lastError = err;
      if (err && err.code !== "session_lost") throw err;
    }
  }
  throw lastError || portalError("portal_unreachable", "The college portal could not be reached");
}

/* --------------------------------------------------------------- html bits */

function textOf(fragment) {
  return String(fragment)
    .replace(/<br\s*\/?>/gi, "")
    .replace(/&nbsp;|&#160;/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function htmlRows(html) {
  const rows = [];
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let row;
  while ((row = rowRe.exec(html))) {
    const cells = [];
    const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let cell;
    while ((cell = cellRe.exec(row[1]))) cells.push(textOf(cell[1]));
    if (cells.length) rows.push(cells);
  }
  return rows;
}

const isNumber = (value) => /^\d+$/.test(String(value || ""));

/* -------------------------------------------------------------- attendance */

const round2 = (value) => Math.round(value * 100) / 100;
const percentText = (attended, held) => (held > 0 ? String(round2((attended / held) * 100)) + "%" : "0%");

function skipAndNeeded(attended, held) {
  const margin = attended - (TARGET_PERCENT / 100) * held;
  return {
    canSkip: margin > 0 ? Math.floor(margin / (TARGET_PERCENT / 100)) : 0,
    needed: margin < 0 ? Math.ceil(-margin / (1 - TARGET_PERCENT / 100)) : 0,
  };
}

function parseRegister(html, roll) {
  const rows = htmlRows(html);
  const headerIndex = rows.findIndex((cells) => /^sl\.?\s*no\.?$/i.test(cells[0] || "") && /^subject$/i.test(cells[1] || ""));
  if (headerIndex < 0) {
    throw portalError("portal_layout", "Attendance register could not be read");
  }
  const header = rows[headerIndex].slice();
  const table = [header];
  const subjects = [];

  for (let i = headerIndex + 1; i < rows.length; i++) {
    const cells = rows[i];
    if (!isNumber(cells[0])) break;
    const attendedHeld = cells[cells.length - 2] || "";
    const match = attendedHeld.match(/(\d+)\s*\/\s*(\d+)/);
    if (!match) continue;
    const attended = Number(match[1]);
    const held = Number(match[2]);
    table.push(cells.slice());
    if (held > 0) subjects.push({ subject_name: cells[1] || "", attended, held });
  }

  if (!subjects.length) {
    throw portalError("portal_layout", "Attendance register is empty");
  }

  let totalAttended = 0;
  let totalHeld = 0;
  const subjectwise = subjects.map((subject) => {
    totalAttended += subject.attended;
    totalHeld += subject.held;
    const { canSkip, needed } = skipAndNeeded(subject.attended, subject.held);
    return {
      subject_name: subject.subject_name,
      attended: subject.attended,
      held: subject.held,
      percentage: percentText(subject.attended, subject.held),
      hours_can_skip: canSkip,
      hours_needed: needed,
    };
  });

  const totals = skipAndNeeded(totalAttended, totalHeld);

  return {
    roll_number: roll,
    total_info: {
      total_attended: totalAttended,
      total_held: totalHeld,
      total_percentage: percentText(totalAttended, totalHeld),
      hours_can_skip: totals.canSkip,
      additional_hours_needed: totals.needed,
    },
    subjectwise_summary: subjectwise,
    attendance_table: { headers: header, rows: table },
  };
}

/* --------------------------------------------------------------- timetable */

function parseTimetable(html) {
  const rows = htmlRows(html);
  const dayIndex = rows.findIndex((cells) => /^day of week$/i.test(cells[0] || ""));
  const subjectIndex = rows.findIndex((cells) => /^subject code$/i.test(cells[0] || ""));

  const timetable = [];
  if (dayIndex >= 0) {
    timetable.push(rows[dayIndex].slice());
    for (let i = dayIndex + 1; i < rows.length; i++) {
      const cells = rows[i];
      if (!/^(mon|tue|wed|thu|fri|sat|sun)/i.test(cells[0] || "")) break;
      timetable.push(cells.slice());
    }
  }

  const subjectAllocation = [];
  if (subjectIndex >= 0) {
    subjectAllocation.push(rows[subjectIndex].slice());
    for (let i = subjectIndex + 1; i < rows.length; i++) {
      const cells = rows[i];
      if (!cells[0] || /^day of week$/i.test(cells[0])) break;
      subjectAllocation.push(cells.slice());
    }
  }

  if (!timetable.length) throw portalError("portal_layout", "Timetable could not be read");
  return { timetable, subject_allocation: subjectAllocation };
}

/* ---------------------------------------------------------------- fee card */

const toNumber = (value) => {
  const digits = String(value == null ? "" : value).replace(/[^0-9.-]/g, "");
  return digits === "" ? 0 : Number(digits);
};

/** The report endpoints answer with a JS string literal (`'<table ...>'`). */
function unwrapReport(raw) {
  let text = String(raw || "").trim();
  if (/r\.error\s*=/.test(text)) throw portalError("portal_layout", "Report failed on the portal");
  if (text.startsWith("'")) text = text.slice(1);
  if (text.endsWith("';")) text = text.slice(0, -2);
  else if (text.endsWith("'")) text = text.slice(0, -1);
  return text.replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function splitReceipts(value) {
  return String(value || "")
    .split(/\s*,\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function totalsFromFeeRow(cells) {
  const tail = cells.slice(-9);
  return {
    fee_amount: toNumber(tail[0]),
    concession: toNumber(tail[1]),
    payable: toNumber(tail[2]),
    paid: toNumber(tail[3]),
    due: toNumber(tail[6]),
    excess_paid: toNumber(tail[7]),
    refund: toNumber(tail[8]),
  };
}

function parseFeeReport(html) {
  const rows = htmlRows(html);
  const headerIndex = rows.findIndex((cells) => /^sl\.?\s*no\.?$/i.test(cells[0] || "") && /fee/i.test(cells[1] || ""));
  if (headerIndex < 0) return null;

  const fee_items = {};
  const year_totals = {};
  let grand_total = null;
  let balance_in_words = "";
  let year = "";

  for (let i = headerIndex + 1; i < rows.length; i++) {
    const cells = rows[i];
    const first = (cells[0] || "").trim();
    if (!first) continue;

    if (/^balance$/i.test(first)) {
      balance_in_words = cells.slice(1).join(" ").replace(/\s+/g, " ").trim();
      continue;
    }
    if (/grand\s*totals?/i.test(first)) {
      grand_total = totalsFromFeeRow(cells.slice(1));
      continue;
    }
    if (/year\s*totals?/i.test(first)) {
      if (year) year_totals[year] = totalsFromFeeRow(cells.slice(1));
      continue;
    }
    if (cells.length === 1 && /^(i{1,3}|iv)\s*year$/i.test(first)) {
      year = first.replace(/\s+/g, " ");
      if (!fee_items[year]) fee_items[year] = [];
      continue;
    }
    if (/^\d+$/.test(first) && cells.length >= 9) {
      const middle = cells.slice(5, Math.max(5, cells.length - 3));
      const paidList = splitReceipts(middle[0]);
      const recList = splitReceipts(middle[1]);
      const dateList = splitReceipts(middle[2]);
      const payments = paidList.map((paid, index) => ({
        paid: toNumber(paid),
        rec_no: recList[index] || null,
        rec_date: dateList[index] || null,
      }));
      const item = {
        sl_no: toNumber(first),
        fee_name: (cells[1] || "").trim(),
        fee_amount: toNumber(cells[2]),
        concession: toNumber(cells[3]),
        payable: toNumber(cells[4]),
        paid: payments.reduce((sum, payment) => sum + payment.paid, 0),
        rec_no: payments.map((payment) => payment.rec_no).filter(Boolean).join(", "),
        rec_date: payments.map((payment) => payment.rec_date).filter(Boolean).join(", "),
        due: toNumber(cells[cells.length - 3]),
        payments,
      };
      if (!year) {
        year = "Year 1";
        fee_items[year] = [];
      }
      fee_items[year].push(item);
    }
  }

  if (!Object.values(fee_items).some((items) => items.length)) return null;
  return { fee_items, year_totals, grand_total, balance_in_words };
}

/* -------------------------------------------------------------- marks card */

const GRADE_RE = /^(O|A\+|A|B\+|B|C\+|C|D|E|F|P|NP|S|U|RA)$/i;
const SEMESTER_RE = /^(?:semester\s*[-:]?\s*([ivx]+|\d+)|([ivx]+|\d+)\s*semester)$/i;

function romanOrNumber(value) {
  const flag = String(value || "").toUpperCase();
  const map = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8 };
  return map[flag] || Number(flag) || 0;
}

function parseMarksReport(html) {
  const rows = htmlRows(html);
  const semesters = [];
  let current = null;
  let cgpa = null;
  let percentage = null;

  const captures = (text) => {
    const cgpaMatch = text.match(/cgpa\s*[:\-]?\s*([0-9]+(?:\.[0-9]+)?)/i);
    if (cgpaMatch) cgpa = Number(cgpaMatch[1]);
    const pctMatch = text.match(/percentage\s*[:\-]?\s*([0-9]+(?:\.[0-9]+)?)/i);
    if (pctMatch) percentage = Number(pctMatch[1]);
    return {
      sgpa: (text.match(/sgpa\s*[:\-]?\s*([0-9]+(?:\.[0-9]+)?)/i) || [])[1] || null,
      credits: (text.match(/credits?\s*[:\-]?\s*([0-9]+(?:\.[0-9]+)?)/i) || [])[1] || null,
    };
  };

  for (const cells of rows) {
    const joined = cells.join(" ").replace(/\s+/g, " ").trim();
    if (!joined) continue;
    captures(joined);

    const sem = joined.match(SEMESTER_RE);
    if (sem && cells.length <= 2) {
      const index = romanOrNumber(sem[1] || sem[2]);
      current = { semester: joined.replace(/\s+/g, " "), sgpa: null, credits: null, subjects: {}, _index: index };
      semesters.push(current);
      continue;
    }
    if (current && cells.length >= 3 && GRADE_RE.test((cells[1] || "").trim())) {
      const name = (cells[0] || "").replace(/\s+/g, " ").trim();
      if (name) {
        current.subjects[name] = { grade: cells[1].trim().toUpperCase(), credits: toNumber(cells[2]) || null };
      }
      continue;
    }
  }

  const filled = semesters.filter((semester) => Object.keys(semester.subjects).length);
  if (!filled.length) return null;

  return {
    cgpa: cgpa == null ? "NA" : cgpa,
    percentage: percentage == null ? "NA" : percentage,
    semesters: filled.sort((a, b) => a._index - b._index).map((semester) => ({
      semester: semester.semester.replace(/\s+/g, " "),
      sgpa: semester.sgpa || "NA",
      credits: semester.credits || "NA",
      subjects: semester.subjects,
    })),
  };
}

/* --------------------------------------------------- performance / daywise */

function parsePerformance(html, roll) {
  const rows = htmlRows(html);
  let student_name = "";
  let course = "";
  let semester = "";
  let branch = "";

  for (const cells of rows) {
    for (let i = 0; i < cells.length - 1; i++) {
      const label = String(cells[i] || "").replace(/\s+/g, " ").trim().toLowerCase();
      const value = String(cells[i + 1] || "").replace(/\s+/g, " ").trim();
      if (!value) continue;
      if (label === "name:") student_name = value;
      else if (label === "course:") course = value;
      else if (label === "semester:") semester = value;
      else if (label === "branch:") branch = value;
    }
  }

  const headerIndex = rows.findIndex((cells) => /^sl\.?\s*no\.?$/i.test(cells[0] || "") && /^subject$/i.test(cells[1] || ""));
  const subjects = [];
  let totalHeld = null;
  let totalAttended = null;

  if (headerIndex >= 0) {
    for (let i = headerIndex + 1; i < rows.length; i++) {
      const cells = rows[i];
      const first = String(cells[0] || "").trim();
      if (/^total$/i.test(first)) {
        totalHeld = Number(cells[1]) || 0;
        totalAttended = Number(cells[2]) || 0;
        break;
      }
      if (!isNumber(first) || cells.length < 5) continue;
      const held = Number(cells[2]) || 0;
      const attended = Number(cells[3]) || 0;
      if (held > 0) subjects.push({ subject_name: String(cells[1] || "").trim(), attended, held });
    }
  }

  if (!subjects.length) throw portalError("portal_layout", "Performance report is empty");

  let sumAttended = 0;
  let sumHeld = 0;
  const subjectwise = subjects.map((subject) => {
    sumAttended += subject.attended;
    sumHeld += subject.held;
    const { canSkip, needed } = skipAndNeeded(subject.attended, subject.held);
    return {
      subject_name: subject.subject_name,
      attended: subject.attended,
      held: subject.held,
      percentage: percentText(subject.attended, subject.held),
      hours_can_skip: canSkip,
      hours_needed: needed,
    };
  });

  const held = totalHeld == null ? sumHeld : totalHeld;
  const attended = totalAttended == null ? sumAttended : totalAttended;
  const totals = skipAndNeeded(attended, held);

  return {
    roll_number: roll,
    student_name,
    course,
    semester,
    branch,
    total_info: {
      total_attended: attended,
      total_held: held,
      total_percentage: percentText(attended, held),
      hours_can_skip: totals.canSkip,
      additional_hours_needed: totals.needed,
    },
    subjectwise_summary: subjectwise,
  };
}

function todayIstanbul() {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date());
  } catch {
    const now = new Date();
    return `${String(now.getDate()).padStart(2, "0")}/${String(now.getMonth() + 1).padStart(2, "0")}/${now.getFullYear()}`;
  }
}

function parseDaywise(html, roll) {
  const rows = htmlRows(html);
  const headerIndex = rows.findIndex((cells) => cells.some((c) => /^p1$/i.test(c)) && cells.some((c) => /^date$/i.test(c)));
  if (headerIndex < 0) throw portalError("portal_layout", "Day-wise attendance could not be read");

  const header = rows[headerIndex];
  const dateCol = header.findIndex((c) => /^date$/i.test(c));
  const dayCol = header.findIndex((c) => /^day$/i.test(c));
  const periodCols = [];
  for (let i = 0; i < header.length; i++) {
    if (/^p\d+$/i.test(header[i])) periodCols.push(i);
  }

  let student_name = "";
  let semester_start = "";
  let semester_end = "";
  let academic_year = "";
  let report_date = "";
  for (const cells of rows) {
    for (const cell of cells) {
      const text = String(cell || "").replace(/\s+/g, " ").trim();
      if (/^name of the student\s*:/i.test(text)) student_name = text.split(":").slice(1).join(":").trim();
      else if (/^semester starting date\s*:/i.test(text)) semester_start = text.split(":").slice(1).join(":").trim();
      else if (/^semester ending date\s*:/i.test(text)) semester_end = text.split(":").slice(1).join(":").trim();
      else if (/^acad?amic year\s*:/i.test(text)) academic_year = text.split(":").slice(1).join(":").trim();
      else if (/^report generated on\s*:/i.test(text)) report_date = text.split(":").slice(1).join(":").trim();
    }
  }

  const days = [];
  for (let i = headerIndex + 1; i < rows.length; i++) {
    const cells = rows[i];
    if (!cells || !/^\d+$/.test(cells[0] || "")) continue;
    const date = String(cells[dateCol] || "").trim();
    if (!/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(date)) continue;
    const periods = periodCols.map((col) => {
      const mark = String(cells[col] || "").trim().toUpperCase();
      return mark === "P" ? "P" : mark === "A" ? "A" : "-";
    });
    days.push({ sl: Number(cells[0]) || 0, date, day: String(cells[dayCol] || "").trim(), periods });
  }

  const count = Math.max(8, periodCols.length);
  const periodwise = [];
  for (let p = 0; p < count; p++) {
    let attended = 0;
    let held = 0;
    for (const day of days) {
      const mark = day.periods[p];
      if (mark === "P") {
        attended++;
        held++;
      } else if (mark === "A") {
        held++;
      }
    }
    periodwise.push({ period: p + 1, attended, held, percentage: percentText(attended, held) });
  }

  const todayDate = todayIstanbul();
  const todayDay = days.find((day) => day.date === todayDate) || null;
  const today = todayDay
    ? {
        date: todayDay.date,
        day: todayDay.day,
        periods: todayDay.periods,
        present: todayDay.periods.filter((mark) => mark === "P").length,
        absent: todayDay.periods.filter((mark) => mark === "A").length,
      }
    : null;

  return {
    student_name,
    roll_number: roll,
    semester_start,
    semester_end,
    academic_year,
    report_date,
    todayDate,
    today,
    periodwise,
    days,
  };
}

async function fetchPortalReports(jar, roll) {
  const headers = {
    ...baseHeaders(),
    "content-type": "text/plain; charset=UTF-8",
    "x-requested-with": "XMLHttpRequest",
    origin: PORTAL_ORIGIN,
    referer: PORTAL_BASE + "main.aspx",
    cookie: jar.header(),
  };
  const [perfRes, dayRes] = await Promise.all([
    portalFetch(PORTAL_BASE + PERFORMANCE_AJAX, { method: "POST", body: "RollNo=" + encodeURIComponent(roll), headers }),
    portalFetch(PORTAL_BASE + DAYWISE_AJAX, { method: "POST", body: "rollno=" + encodeURIComponent(roll), headers }),
  ]);
  if (perfRes.status >= 300 || dayRes.status >= 300) throw portalError("session_lost", "Portal session expired");
  return { perfHtml: unwrapReport(await perfRes.text()), dayHtml: unwrapReport(await dayRes.text()) };
}

function buildAttendanceFromReports(roll, perfHtml, dayHtml) {
  const performance = parsePerformance(perfHtml, roll);
  const daywise = parseDaywise(dayHtml, roll);
  const todayLabel = daywise.today ? daywise.today.date.slice(0, 5) : "";
  const tableHeader = ["Sl.No", "Subject", todayLabel, "Atted/Held", "%"];
  const table = [tableHeader];
  performance.subjectwise_summary.forEach((subject, index) => {
    table.push([String(index + 1), subject.subject_name, "-", subject.attended + "/" + subject.held, subject.percentage]);
  });
  return {
    ...performance,
    student_name: performance.student_name || daywise.student_name || "",
    attendance_table: { headers: tableHeader, rows: table },
    periodwise: daywise.periodwise,
    daywise,
  };
}

/* ----------------------------------------------------------------- scraping */

async function withSession(roll, password, work) {
  let lastError;
  for (let attempt = 0; attempt < SCRAPE_ATTEMPTS; attempt++) {
    try {
      const jar = await portalLogin(roll, password);
      return await work(jar);
    } catch (err) {
      lastError = err;
      if (err && err.code === "invalid_credentials") throw err;
      if (attempt < SCRAPE_ATTEMPTS - 1) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastError || portalError("portal_unreachable", "The college portal could not be reached");
}

async function fetchAttendance(roll, password, env) {
  const staffId = envValue(env, "WEBPROS_EMP_ID");
  const staffPassword = envValue(env, "WEBPROS_EMP_PASSWORD");

  if (!password && staffId && staffPassword) {
    return withStaffSession(env, async (jar) => {
      const { perfHtml, dayHtml } = await fetchPortalReports(jar, roll);
      return buildAttendanceFromReports(roll, perfHtml, dayHtml);
    });
  }

  return withSession(roll, password, async (jar) => {
    const res = await portalFetch(PORTAL_BASE + REGISTER_PATH, { headers: { ...baseHeaders(), cookie: jar.header(), referer: PORTAL_BASE + "StudentMaster.aspx" } });
    if (res.status >= 300) throw portalError("session_lost", "Portal session expired");
    const register = parseRegister(await res.text(), roll);
    let reports = null;
    try {
      const { perfHtml, dayHtml } = await fetchPortalReports(jar, roll);
      reports = buildAttendanceFromReports(roll, perfHtml, dayHtml);
    } catch {}
    return {
      ...register,
      student_name: reports ? reports.student_name : "",
      course: reports ? reports.course : "",
      semester: reports ? reports.semester : "",
      branch: reports ? reports.branch : "",
      periodwise: reports ? reports.periodwise : [],
      daywise: reports ? reports.daywise : null,
    };
  });
}

async function fetchDetails(roll, password) {
  return withSession(roll, password, async (jar) => {
    const sessionHeaders = { ...baseHeaders(), cookie: jar.header(), referer: PORTAL_BASE + "StudentMaster.aspx" };

    const feePageRes = await portalFetch(PORTAL_BASE + FEE_PATH, { headers: sessionHeaders });
    if (feePageRes.status >= 300) throw portalError("session_lost", "Portal session expired");
    const feePage = await feePageRes.text();
    const feeProxyMatch = feePage.match(/\/vignanit\/(ajax\/Feepayments_studentpayments[^"']+?\.ashx)/i);
    const feeProxy = feeProxyMatch ? feeProxyMatch[1] : FEE_PROXY_FALLBACK;

    const feeRes = await portalFetch(PORTAL_BASE + feeProxy + "?_method=ShowPaymentsReport&_session=no", {
      method: "POST",
      body: "rollNo=" + encodeURIComponent(roll),
      headers: {
        ...baseHeaders(),
        "content-type": "text/plain;charset=UTF-8",
        origin: PORTAL_ORIGIN,
        referer: PORTAL_BASE + FEE_PATH,
        cookie: jar.header(),
      },
    });
    if (feeRes.status >= 300) throw portalError("session_lost", "Portal session expired");
    const fee_details = parseFeeReport(unwrapReport(await feeRes.text()));

    let performance_past = null;
    try {
      const marksPageRes = await portalFetch(PORTAL_BASE + MARKS_PATH, { headers: sessionHeaders });
      const marksPage = await marksPageRes.text();
      const marksProxyMatch = marksPage.match(/\/vignanit\/(ajax\/Academics_StudentMarksReport[^"']+?\.ashx)/i);
      const marksProxy = marksProxyMatch ? marksProxyMatch[1] : MARKS_PROXY_FALLBACK;
      const marksRes = await portalFetch(PORTAL_BASE + marksProxy + "?_method=ShowMarks&_session=rw", {
        method: "POST",
        body: "",
        headers: {
          ...baseHeaders(),
          "content-type": "text/plain;charset=UTF-8",
          origin: PORTAL_ORIGIN,
          referer: PORTAL_BASE + MARKS_PATH,
          cookie: jar.header(),
        },
      });
      if (marksRes.status < 300) performance_past = parseMarksReport(unwrapReport(await marksRes.text()));
    } catch (err) {
      performance_past = null;
    }

    if (!fee_details && !performance_past) throw portalError("portal_layout", "Fee details could not be read");
    return { fee_details, performance_past };
  });
}

async function fetchTimetable(roll, password) {
  return withSession(roll, password, async (jar) => {
    const pageRes = await portalFetch(PORTAL_BASE + TIMETABLE_PATH, { headers: { ...baseHeaders(), cookie: jar.header(), referer: PORTAL_BASE + "StudentMaster.aspx" } });
    if (pageRes.status >= 300) throw portalError("session_lost", "Portal session expired");
    const page = await pageRes.text();

    const discovered = page.match(/\/vignanit\/(ajax\/Academics_TimeTableReport[^"']+?\.ashx)/i);
    const proxyPath = discovered ? discovered[1] : TIMETABLE_PROXY_FALLBACK;

    const res = await portalFetch(PORTAL_BASE + proxyPath + "?_method=getTimeTableReport&_session=r", {
      method: "POST",
      body: "",
      headers: {
        ...baseHeaders(),
        "content-type": "text/plain;charset=UTF-8",
        origin: PORTAL_ORIGIN,
        referer: PORTAL_BASE + TIMETABLE_PATH,
        cookie: jar.header(),
      },
    });
    if (res.status >= 300) throw portalError("session_lost", "Portal session expired");
    const raw = await res.text();
    if (/r\.error\s*=/.test(raw)) throw portalError("portal_layout", "Timetable report failed");
    const report = raw.match(/r\.value\s*=\s*'([\s\S]*?)';?\s*$/);
    return parseTimetable(report ? report[1] : raw);
  });
}

/* ---------------------------------------------------------------- api layer */

async function cacheKeyFor(pathname, roll, password) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(roll + "\u0000" + password + "\u0000" + pathname));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex;
}

async function handleApi(request, url, env) {
  const isRead = request.method === "GET" || request.method === "HEAD";
  const roll = (url.searchParams.get("student_id") || "").trim().toUpperCase();
  const password = url.searchParams.get("password") || "";
  const staffReady = !!(envValue(env, "WEBPROS_EMP_ID") && envValue(env, "WEBPROS_EMP_PASSWORD"));
  const kind = /\/timetable$/i.test(url.pathname)
    ? "timetable"
    : /\/details$/i.test(url.pathname)
      ? "details"
      : "attendance";

  if (!roll) {
    return json({ error: "missing_credentials", message: "Roll number is required." }, 400, API_CORS);
  }
  if (!password && (!staffReady || kind !== "attendance")) {
    return json({ error: "needs_password", message: "Enter your portal password (DOB)." }, 200, API_CORS);
  }

  const cache = edgeCache();
  const cacheUrl = cache ? new Request(url.origin + API_CACHE_PREFIX + "/" + (await cacheKeyFor(url.pathname, roll, password))) : null;

  try {
    const data =
      kind === "timetable"
        ? await fetchTimetable(roll, password)
        : kind === "details"
          ? await fetchDetails(roll, password)
          : await fetchAttendance(roll, password, env);
    const body = JSON.stringify(data);

    if (cache && cacheUrl && isRead) {
      const storable = new Headers({
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=" + API_CACHE_MAX_AGE,
        "x-viit-cached-at": String(Date.now()),
      });
      await cache.put(cacheUrl, new Response(body, { status: 200, headers: storable })).catch(() => null);
    }

    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-viit-source": "portal", ...API_CORS },
    });
  } catch (err) {
    if (err && err.code === "invalid_credentials") {
      return json({ error: "invalid_credentials", message: "Wrong password or registration number" }, 200, { ...API_CORS, "x-viit-source": "portal" });
    }

    if (cache && cacheUrl && isRead) {
      const saved = await cache.match(cacheUrl).catch(() => null);
      if (saved) {
        const cachedAt = Number(saved.headers.get("x-viit-cached-at") || 0);
        const age = cachedAt ? Date.now() - cachedAt : Infinity;
        if (age < API_CACHE_MAX_AGE * 1000) {
          const headers = new Headers(saved.headers);
          headers.set("cache-control", "no-store");
          headers.set("x-viit-source", "saved");
          headers.set("x-viit-saved-age-minutes", String(Math.round(age / 60000)));
          headers.set("x-viit-error", String((err && err.message) || err).slice(0, 120));
          Object.entries(API_CORS).forEach(([k, v]) => headers.set(k, v));
          return new Response(saved.body, { status: 200, headers });
        }
      }
    }

    return json(
      {
        error: (err && err.code) || "portal_unreachable",
        message: "The college attendance portal could not be reached. Your last saved attendance will be shown if it is available.",
        detail: String((err && err.message) || err).slice(0, 160),
      },
      503,
      { ...API_CORS, "x-viit-source": "error" }
    );
  }
}

/* --------------------------------------------------------------- materials */

async function handleMaterial(request, url) {
  const suffix = url.pathname.replace(/^\/api\/material/, "") || "/";
  const target = MATERIAL_ORIGIN + suffix + url.search;
  const isRead = request.method === "GET" || request.method === "HEAD";
  const cache = edgeCache();
  const cacheUrl =
    cache && isRead ? new Request("https://viit.local" + MATERIAL_CACHE_PREFIX + suffix + url.search) : null;

  const bodyBuffer = isRead ? null : await request.arrayBuffer();

  const attempt = async () => {
    const headers = { accept: request.headers.get("accept") || "application/json" };
    const init = { method: request.method, headers };
    if (!isRead) {
      headers["content-type"] = request.headers.get("content-type") || "application/octet-stream";
      init.body = bodyBuffer;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      return await fetch(target, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  let lastError;
  for (let i = 0; i < 2; i++) {
    try {
      const res = await attempt();
      if (res.status >= 500) throw new Error("material upstream " + res.status);
      const text = await res.text();
      if (cache && cacheUrl && res.ok) {
        const storable = new Headers({
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=" + MATERIAL_CACHE_MAX_AGE,
          "x-viit-cached-at": String(Date.now()),
        });
        await cache.put(cacheUrl, new Response(text, { status: 200, headers: storable })).catch(() => null);
      }
      return new Response(text, {
        status: res.status,
        headers: {
          "content-type": res.headers.get("content-type") || "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-viit-source": "material",
          ...API_CORS,
        },
      });
    } catch (err) {
      lastError = err;
      if (i === 0) await new Promise((r) => setTimeout(r, 500));
    }
  }

  if (cache && cacheUrl) {
    const saved = await cache.match(cacheUrl).catch(() => null);
    if (saved) {
      const cachedAt = Number(saved.headers.get("x-viit-cached-at") || 0);
      const age = cachedAt ? Date.now() - cachedAt : Infinity;
      if (age < API_CACHE_MAX_AGE * 1000) {
        const headers = new Headers(saved.headers);
        headers.set("cache-control", "no-store");
        headers.set("x-viit-source", "saved");
        Object.entries(API_CORS).forEach(([k, v]) => headers.set(k, v));
        return new Response(saved.body, { status: 200, headers });
      }
    }
  }

  return json(
    { success: false, data: [], message: "The study material library is not reachable right now.", detail: String((lastError && lastError.message) || lastError).slice(0, 120) },
    503,
    { ...API_CORS, "x-viit-source": "error" }
  );
}

/* ------------------------------------------------------------------- assets */

async function serveAsset(request, url, env) {
  let res = await env.ASSETS.fetch(request);
  const wantsHtml = request.mode === "navigate" || /text\/html/i.test(request.headers.get("accept") || "");
  if (res.status === 404 && wantsHtml && !url.pathname.startsWith("/assets/")) {
    res = await env.ASSETS.fetch(new Request(url.origin + "/index.html", { headers: { accept: "text/html" } }));
  }
  const out = new Headers(res.headers);

  if (url.pathname.startsWith("/assets/")) {
    out.set("cache-control", "public, max-age=31536000, immutable");
  } else if (url.pathname === "/sw.js" || url.pathname === "/manifest.webmanifest") {
    out.set("cache-control", "no-cache, must-revalidate");
  } else {
    out.set("cache-control", "no-cache, must-revalidate");
  }

  if (url.pathname === "/manifest.webmanifest") {
    out.set("content-type", "application/manifest+json; charset=utf-8");
  }
  if (url.pathname === "/sw.js") {
    out.set("service-worker-allowed", "/");
    out.set("content-type", "text/javascript; charset=utf-8");
  }
  if (out.get("content-type") && !/charset/i.test(out.get("content-type")) && /text\/|javascript|json/.test(out.get("content-type"))) {
    out.set("content-type", out.get("content-type") + "; charset=utf-8");
  }
  return new Response(res.body, { status: res.status, headers: out });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (
      url.pathname === "/__viit_api_cache" ||
      url.pathname.startsWith(API_CACHE_PREFIX) ||
      url.pathname.startsWith(MATERIAL_CACHE_PREFIX)
    ) {
      return new Response("Not found", { status: 404 });
    }

    if (url.pathname === "/api/material" || url.pathname.startsWith("/api/material/")) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: API_CORS });
      }
      return handleMaterial(request, url);
    }

    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: API_CORS });
      }
      return handleApi(request, url, env);
    }

    if (url.pathname === "/health") {
      let portal = { reachable: false, status: 0 };
      try {
        const probe = await portalFetch(LOGIN_URL, { headers: baseHeaders() }, 8000);
        portal = { reachable: probe.status > 0 && probe.status < 500, status: probe.status };
      } catch (err) {
        portal = { reachable: false, status: 0 };
      }
      return json({ ok: portal.reachable, service: "viit-attendance", backend: { source: "webprosindia", ...portal }, time: new Date().toISOString() });
    }

    return serveAsset(request, url, env);
  },
};
