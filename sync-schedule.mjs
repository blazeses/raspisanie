import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SCHEDULE_PATH = path.join(ROOT, 'schedule.json');
const CHANGES_PATH = path.join(ROOT, 'changes.json');
const BASE_URL = 'https://spo.rso23.ru';

const STD_BELLS = [
  ['09:00', '10:30'],
  ['10:45', '12:15'],
  ['12:30', '14:00'],
  ['14:40', '16:10'],
  ['16:25', '17:55'],
  ['18:10', '19:40'],
];

const LESSON_TYPES = {
  Lecture: 'лекция',
  PracticalTraining: 'практ. занятие',
  Practice: 'практика',
  Laboratory: 'лаб. работа',
  Lab: 'лаб. работа',
  Exam: 'экзамен',
  Test: 'зачёт',
  Credit: 'зачёт',
  DifferentiatedCredit: 'диф. зачёт',
  Consultation: 'консультация',
  CourseWork: 'курсовая',
  IndependentWork: 'сам. работа',
  ControlWork: 'контр. работа',
};

function getMskDate(offsetDays = 0) {
  const now = new Date();
  const msk = new Date(now.getTime() + 3 * 3600 * 1000 + offsetDays * 86400 * 1000);
  const y = msk.getUTCFullYear();
  const m = String(msk.getUTCMonth() + 1).padStart(2, '0');
  const d = String(msk.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getMskIsoNow() {
  const now = new Date();
  const msk = new Date(now.getTime() + 3 * 3600 * 1000);
  return msk.toISOString().replace('Z', '+03:00').replace(/\.\d+/, '');
}

function capitalize(str) {
  const s = String(str || '').trim();
  if (!s) return '';
  return s[0].toUpperCase() + s.slice(1);
}

function formatTeacher(t) {
  if (!t || !t.lastName) return '';
  const f = t.firstName ? t.firstName.trim()[0] + '.' : '';
  const m = t.middleName ? t.middleName.trim()[0] + '.' : '';
  return `${t.lastName.trim()} ${f}${m}`.trim();
}

function formatRoom(c) {
  if (!c) return '';
  const b = (c.buildingName || '').trim();
  const n = (c.name || '').trim();
  if (b && n) return `${b}-${n}`;
  return n || b;
}

function inferPair(startTime, fallbackIdx) {
  const idx = STD_BELLS.findIndex(([s]) => s === startTime);
  if (idx !== -1) return idx + 1;
  // Approximate by start minutes
  const m = /^(\d{1,2}):(\d{2})$/.exec(startTime || '');
  if (m) {
    const mins = Number(m[1]) * 60 + Number(m[2]);
    if (mins < 10 * 60 + 30) return 1;
    if (mins < 12 * 60 + 15) return 2;
    if (mins < 14 * 60 + 15) return 3;
    if (mins < 16 * 60 + 15) return 4;
    if (mins < 18 * 60) return 5;
    return 6;
  }
  return fallbackIdx + 1;
}

const COMMON_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Origin: BASE_URL,
  Referer: `${BASE_URL}/security/`,
};

async function fetchWithRetry(url, options = {}, maxAttempts = 5) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        headers: { ...COMMON_HEADERS, ...(options.headers || {}) },
        signal: AbortSignal.timeout(20000),
      });
      if (res.status >= 500 || res.status === 429) {
        const body = await res.text().catch(() => '');
        lastErr = new Error(`HTTP ${res.status} on ${url}: ${body.slice(0, 120)}`);
        if (attempt < maxAttempts) {
          const waitMs = attempt * 5000;
          console.warn(`Attempt ${attempt}/${maxAttempts} got HTTP ${res.status}, retrying in ${waitMs / 1000}s...`);
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw lastErr;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        const waitMs = attempt * 5000;
        console.warn(`Attempt ${attempt}/${maxAttempts} failed (${err.message}), retrying in ${waitMs / 1000}s...`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}

async function login(username, password) {
  const hash = crypto.createHash('sha256').update(password, 'utf8').digest('base64');
  const res = await fetchWithRetry(`${BASE_URL}/services/security/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    body: JSON.stringify({ login: username, password: hash, isRemember: false }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Login failed (${res.status}): ${body.slice(0, 200)}`);
  }

  const rawCookies = res.headers.getSetCookie
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  const cookieHeader = rawCookies.map((c) => c.split(';')[0]).join('; ');
  const data = await res.json();
  const tenant = data?.tenants?.[data.tenantName];
  const studentId = tenant?.studentRole?.id || tenant?.studentRole?.students?.[0]?.id;
  if (!studentId) {
    throw new Error('Could not find studentId in login response');
  }
  return { cookieHeader, studentId };
}

async function fetchLessons(cookieHeader, studentId, fromDate, toDate) {
  const url = `${BASE_URL}/services/students/${studentId}/lessons/${fromDate}/${toDate}`;
  const res = await fetchWithRetry(url, {
    headers: { Cookie: cookieHeader },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch lessons (${res.status}) from ${url}`);
  }
  return res.json();
}

function normalizeDays(apiDays) {
  const result = {};
  for (const day of apiDays) {
    const dateKey = String(day.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;

    const rawLessons = Array.isArray(day.lessons) ? day.lessons : [];
    const items = [];
    for (const l of rawLessons) {
      if (!l || !l.name || !String(l.name).trim()) continue;
      const start = String(l.startTime || '').trim();
      const end = String(l.endTime || '').trim();
      if (!start || !end) continue;

      const room = formatRoom(l.timetable?.classroom);
      const teacher = formatTeacher(l.timetable?.teacher);
      const type = LESSON_TYPES[l.gradebook?.lessonType] || '';
      const pair = inferPair(start, items.length);

      items.push({
        pair,
        name: capitalize(l.name),
        type,
        room,
        teacher,
        start,
        end,
      });
    }

    items.sort((a, b) => a.start.localeCompare(b.start) || a.pair - b.pair);
    result[dateKey] = items;
  }
  return result;
}

function lessonTime(l) {
  if (l.start && l.end) return `${l.start}–${l.end}`;
  const b = STD_BELLS[(l.pair || 1) - 1];
  return b ? `${b[0]}–${b[1]}` : `${l.pair}-я пара`;
}

function lessonSignature(l) {
  return JSON.stringify([
    l.start || '',
    l.end || '',
    (l.name || '').trim().toLowerCase(),
    (l.room || '').trim().toLowerCase(),
    (l.teacher || '').trim().toLowerCase(),
    (l.type || '').trim().toLowerCase(),
  ]);
}

function computeDiff(oldSched, newSched, fromDate) {
  const changes = [];
  const dates = Array.from(
    new Set([...Object.keys(oldSched), ...Object.keys(newSched)])
  )
    .filter((d) => d >= fromDate)
    .sort();

  for (const date of dates) {
    const oldList = Array.isArray(oldSched[date]) ? oldSched[date] : [];
    const newList = Array.isArray(newSched[date]) ? newSched[date] : [];

    // Skip if identical
    if (
      oldList.length === newList.length &&
      oldList.every((item, idx) => lessonSignature(item) === lessonSignature(newList[idx]))
    ) {
      continue;
    }

    // If the day previously didn't exist in schedule at all and now has lessons -> new day schedule added
    if (!(date in oldSched) && newList.length > 0) {
      const names = newList.map((l) => `${lessonTime(l)} ${l.name}`).join('; ');
      changes.push({
        date,
        kind: 'added_day',
        summary: `${newList.length} ${pluralPairs(newList.length)}: ${names}`,
      });
      continue;
    }

    // Match lessons by start time / pair, or by name
    const usedOld = new Set();
    const usedNew = new Set();

    // Exact matches first
    for (let i = 0; i < newList.length; i++) {
      for (let j = 0; j < oldList.length; j++) {
        if (usedOld.has(j)) continue;
        if (lessonSignature(newList[i]) === lessonSignature(oldList[j])) {
          usedNew.add(i);
          usedOld.add(j);
          break;
        }
      }
    }

    // Match modified lessons at the same time slot or same pair number
    for (let i = 0; i < newList.length; i++) {
      if (usedNew.has(i)) continue;
      const nl = newList[i];
      const matchIdx = oldList.findIndex(
        (ol, j) =>
          !usedOld.has(j) &&
          ((nl.start && ol.start && nl.start === ol.start) ||
            (nl.pair && ol.pair && nl.pair === ol.pair))
      );
      if (matchIdx !== -1) {
        const ol = oldList[matchIdx];
        usedNew.add(i);
        usedOld.add(matchIdx);
        const diffs = [];
        if (ol.name.trim().toLowerCase() !== nl.name.trim().toLowerCase()) {
          diffs.push(`предмет: «${ol.name}» → «${nl.name}»`);
        }
        if (lessonTime(ol) !== lessonTime(nl)) {
          diffs.push(`время: ${lessonTime(ol)} → ${lessonTime(nl)}`);
        }
        if ((ol.room || '') !== (nl.room || '')) {
          diffs.push(`ауд.: ${ol.room || '—'} → ${nl.room || '—'}`);
        }
        if ((ol.teacher || '') !== (nl.teacher || '')) {
          diffs.push(`преп.: ${ol.teacher || '—'} → ${nl.teacher || '—'}`);
        }
        if ((ol.type || '') !== (nl.type || '') && nl.type) {
          diffs.push(`тип: ${ol.type || '—'} → ${nl.type}`);
        }
        if (diffs.length > 0) {
          changes.push({
            date,
            kind: 'changed',
            summary: `${lessonTime(nl)} · ${nl.name} — ${diffs.join(', ')}`,
          });
        }
      }
    }

    // Remaining unmatched in oldList -> removed
    for (let j = 0; j < oldList.length; j++) {
      if (usedOld.has(j)) continue;
      const ol = oldList[j];
      changes.push({
        date,
        kind: 'removed',
        summary: `Убрана пара: ${lessonTime(ol)} · ${ol.name}${ol.room ? ` (ауд. ${ol.room})` : ''}`,
      });
    }

    // Remaining unmatched in newList -> added
    for (let i = 0; i < newList.length; i++) {
      if (usedNew.has(i)) continue;
      const nl = newList[i];
      changes.push({
        date,
        kind: 'added',
        summary: `Добавлена пара: ${lessonTime(nl)} · ${nl.name}${nl.room ? ` (ауд. ${nl.room})` : ''}`,
      });
    }
  }

  return changes;
}

function pluralPairs(n) {
  const m = n % 100;
  if (m >= 11 && m <= 14) return 'пар';
  const k = n % 10;
  if (k === 1) return 'пара';
  if (k >= 2 && k <= 4) return 'пары';
  return 'пар';
}

async function main() {
  const username = process.env.RSO_LOGIN;
  const password = process.env.RSO_PASSWORD;
  if (!username || !password) {
    throw new Error('Missing RSO_LOGIN or RSO_PASSWORD environment variables');
  }

  const today = getMskDate(0);
  const fromDate = getMskDate(-7);
  const toDate = getMskDate(28);
  const nowIso = getMskIsoNow();

  console.log(`Syncing spo.rso23.ru schedule for ${fromDate} .. ${toDate} (MSK today: ${today})`);

  const { cookieHeader, studentId } = await login(username, password);
  console.log(`Authenticated as studentId=${studentId}`);

  const apiDays = await fetchLessons(cookieHeader, studentId, fromDate, toDate);
  const fetched = normalizeDays(apiDays);

  let oldSched = {};
  if (fs.existsSync(SCHEDULE_PATH)) {
    try {
      oldSched = JSON.parse(fs.readFileSync(SCHEDULE_PATH, 'utf8'));
    } catch {
      oldSched = {};
    }
  }

  // Merge: keep dates older than fromDate, overwrite [fromDate..toDate] with fresh data
  const merged = {};
  for (const [k, v] of Object.entries(oldSched)) {
    if (k < fromDate) merged[k] = v;
  }
  for (const [k, v] of Object.entries(fetched)) {
    // Only store non-empty days, or empty day if it previously existed (so cancellations are reflected)
    if (v.length > 0 || k in oldSched) {
      merged[k] = v;
    }
  }

  // Sort keys chronologically
  const sortedMerged = {};
  for (const k of Object.keys(merged).sort()) {
    sortedMerged[k] = merged[k];
  }

  const newDiffs = computeDiff(oldSched, sortedMerged, today);
  const oldJson = JSON.stringify(oldSched, null, 1);
  const newJson = JSON.stringify(sortedMerged, null, 1);
  const scheduleChanged = oldJson !== newJson;

  let prevChangesObj = { checkedAt: nowIso, updatedAt: null, changes: [] };
  if (fs.existsSync(CHANGES_PATH)) {
    try {
      prevChangesObj = JSON.parse(fs.readFileSync(CHANGES_PATH, 'utf8'));
    } catch {}
  }

  let nextChangesObj;
  if (newDiffs.length > 0) {
    nextChangesObj = {
      checkedAt: nowIso,
      updatedAt: nowIso,
      changes: newDiffs,
    };
  } else {
    // Keep previous changes only for dates >= today (so past changes auto-expire)
    const activePrev = (prevChangesObj.changes || []).filter((c) => c.date >= today);
    nextChangesObj = {
      checkedAt: nowIso,
      updatedAt: prevChangesObj.updatedAt || null,
      changes: activePrev,
    };
  }

  if (scheduleChanged) {
    fs.writeFileSync(SCHEDULE_PATH, newJson + '\n', 'utf8');
    console.log(`Updated schedule.json (${Object.keys(sortedMerged).length} days)`);
  } else {
    console.log('schedule.json is already up to date.');
  }

  fs.writeFileSync(CHANGES_PATH, JSON.stringify(nextChangesObj, null, 2) + '\n', 'utf8');
  console.log(`Updated changes.json (checkedAt=${nowIso}, active changes=${nextChangesObj.changes.length})`);
}

main().catch((err) => {
  console.error('Sync failed:', err);
  process.exit(1);
});
