/**
 * 이름 또는 CAPS ID 값으로 사번(E_IDNO)이 비어 있던 과거 출입기록을 보충한다.
 *
 * 사용 예:
 *   node backfill_caps_manual.js --name 홍길동 --days 14 --dry-run
 *   node backfill_caps_manual.js --name 홍길동 --days 14
 *   node backfill_caps_manual.js --caps-id 1234 --emp-no 20260012 --days 14 --dry-run
 *   node backfill_caps_manual.js --emp-no 20260012 --days 14
 */

const { createMysqlConnection } = require('./mysqlClient');
const { createSyncSupabaseClient, COMPANY_CODE, CAPS_GROUP } = require('./supabaseClient');
const { loadSyncEnv } = require('./loadEnv');

loadSyncEnv();

const DEFAULT_DAYS = 14;
const CANDIDATE_ID_COLUMNS = ['E_ID', 'L_UID', 'E_UID', 'USER_ID', 'E_IDNO', 'E_CARD'];

function parseArgs(args = process.argv.slice(2)) {
  const opts = {
    name: '',
    capsId: '',
    idCol: '',
    empNo: '',
    days: DEFAULT_DAYS,
    from: '',
    to: '',
    group: CAPS_GROUP,
    allGroups: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--all-groups') {
      opts.allGroups = true;
    } else if (arg === '--name') {
      opts.name = String(args[++i] ?? '').trim();
    } else if (arg === '--caps-id') {
      opts.capsId = String(args[++i] ?? '').trim();
    } else if (arg === '--id-col') {
      opts.idCol = String(args[++i] ?? '').trim();
    } else if (arg === '--emp-no') {
      opts.empNo = String(args[++i] ?? '').trim();
    } else if (arg === '--days') {
      opts.days = Number(args[++i]);
    } else if (arg === '--from') {
      opts.from = String(args[++i] ?? '').replace(/\D/g, '');
    } else if (arg === '--to') {
      opts.to = String(args[++i] ?? '').replace(/\D/g, '');
    } else if (arg === '--group') {
      opts.group = String(args[++i] ?? '').trim();
    } else {
      throw new Error(`지원하지 않는 옵션입니다: ${arg}`);
    }
  }

  if (opts.help) return opts;

  if (!opts.name && !opts.capsId && !opts.empNo) {
    throw new Error('--name, --caps-id, --emp-no 중 최소 하나는 지정해야 합니다.');
  }
  if (!Number.isFinite(opts.days) || opts.days <= 0 || opts.days > 365) {
    throw new Error('--days는 1 이상 365 이하의 숫자여야 합니다.');
  }
  if (opts.from && !/^\d{8}$/.test(opts.from)) {
    throw new Error('--from은 YYYYMMDD 형식이어야 합니다.');
  }
  if (opts.to && !/^\d{8}$/.test(opts.to)) {
    throw new Error('--to는 YYYYMMDD 형식이어야 합니다.');
  }
  if (opts.from && opts.to && opts.from > opts.to) {
    throw new Error('--from은 --to보다 클 수 없습니다.');
  }
  if (opts.idCol && !opts.capsId) {
    throw new Error('--id-col은 --caps-id와 함께 사용해야 합니다.');
  }

  return opts;
}

function normalizeEmpNo(value, companyCode = COMPANY_CODE) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith(companyCode) && digits.length >= 12) {
    return digits.slice(companyCode.length).slice(-8).replace(/^0+/, '') || digits.slice(-8);
  }
  return digits.slice(-8).replace(/^0+/, '') || digits.slice(-8);
}

function formatSabun(empNo, companyCode = COMPANY_CODE) {
  const normalized = normalizeEmpNo(empNo, companyCode);
  if (!normalized) return '';
  return `${companyCode}${normalized.padStart(8, '0')}`;
}

function kstParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(date).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    time: `${parts.hour}${parts.minute}${parts.second}`,
  };
}

function compactDate(year, month, day) {
  return `${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
}

function computeWindow({ days = DEFAULT_DAYS, from = '', to = '', now = new Date() } = {}) {
  const current = kstParts(now);
  const todayStr = compactDate(current.year, current.month, current.day);

  if (from || to) {
    return {
      fromDate: from || to,
      fromTime: '000000',
      toDate: to || todayStr,
      toTime: to ? '235959' : current.time,
    };
  }

  const start = new Date(Date.UTC(current.year, current.month - 1, current.day - days));
  return {
    fromDate: compactDate(start.getUTCFullYear(), start.getUTCMonth() + 1, start.getUTCDate()),
    fromTime: '000000',
    toDate: todayStr,
    toTime: current.time,
  };
}

function parseATime(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length < 14) return null;
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}T${digits.slice(8, 10)}:${digits.slice(10, 12)}:${digits.slice(12, 14)}+09:00`;
}

function buildGateName(row) {
  const parts = [row.e_group, row.e_mode, row.e_type, row.e_result]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  return parts.length ? parts.join(' / ') : '출입';
}

function quoteCol(name) {
  return '`' + String(name).replace(/`/g, '``') + '`';
}

async function resolveTargetEmployee(conn, { name, empNo, capsId, companyCode = COMPANY_CODE }) {
  if (empNo) {
    const normalized = normalizeEmpNo(empNo, companyCode);
    if (!normalized) throw new Error(`유효한 사원번호가 아닙니다: ${empNo}`);
    const padded = normalized.padStart(8, '0');
    const [rows] = await conn.execute(
      `SELECT I_EMPLOY_NO AS emp_no, N_EMPLOY_NAME AS name
       FROM hr_employee
       WHERE I_COMPANY = ?
         AND (I_EMPLOY_NO = ? OR I_EMPLOY_NO = ?)
       LIMIT 2`,
      [companyCode, padded, normalized],
    );
    const matchedName = String(rows?.[0]?.name || '').trim();
    if (!name && !capsId && !matchedName) {
      throw new Error(`hr_employee에서 사번 '${empNo}' 직원을 찾지 못했습니다. --name 또는 --caps-id를 함께 지정하세요.`);
    }
    return { empNo: normalized, employeeName: name || matchedName };
  }

  if (name) {
    const [rows] = await conn.execute(
      `SELECT e.I_EMPLOY_NO AS emp_no, e.N_EMPLOY_NAME AS name, d.N_DEPT AS dept
       FROM hr_employee e
       LEFT JOIN hr_department d ON d.I_COMPANY = e.I_COMPANY AND d.I_DEPT = e.I_DEPT
       WHERE e.I_COMPANY = ? AND TRIM(e.N_EMPLOY_NAME) = ?`,
      [companyCode, name],
    );
    if (!rows || rows.length === 0) {
      throw new Error(`hr_employee에서 이름 '${name}' 직원을 찾지 못했습니다. --emp-no <사번>을 함께 지정하세요.`);
    }
    if (rows.length > 1) {
      const list = rows.map((r) => `${String(r.emp_no).trim()}(${String(r.dept || '소속미지정').trim()})`).join(', ');
      throw new Error(`동명이인(${rows.length}명)이 있습니다. --emp-no <사번>을 함께 지정하세요: ${list}`);
    }
    return { empNo: normalizeEmpNo(rows[0].emp_no, companyCode), employeeName: String(rows[0].name).trim() };
  }

  throw new Error('--caps-id만 사용할 때는 대상 사번 지정을 위해 --emp-no <사번> 또는 --name <이름>이 필요합니다.');
}

async function detectTenterColumns(conn) {
  const [rows] = await conn.execute(
    `SELECT COLUMN_NAME
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenter'
     ORDER BY ORDINAL_POSITION`,
  );
  return (rows || []).map((r) => r.COLUMN_NAME);
}

function buildTenterQuery({
  availableCols,
  matchName = '',
  capsId = '',
  idCol = '',
  empNo = '',
  companyCode = COMPANY_CODE,
  window,
  group = CAPS_GROUP,
  allGroups = false,
}) {
  const colLookup = new Map(availableCols.map((c) => [c.toUpperCase(), c]));
  const matchClauses = [];
  const matchParams = [];
  const usedCols = [];

  if (matchName) {
    const col = colLookup.get('E_NAME');
    if (!col) throw new Error(`tenter 테이블에 E_NAME 컬럼이 없습니다. 보유 컬럼: ${availableCols.join(', ')}`);
    matchClauses.push(`TRIM(${quoteCol(col)}) = ?`);
    matchParams.push(matchName);
    usedCols.push(col);
  }

  if (capsId) {
    if (idCol) {
      const col = colLookup.get(idCol.toUpperCase());
      if (!col) {
        throw new Error(`지정한 컬럼 '${idCol}'이 tenter에 없습니다. 보유 컬럼: ${availableCols.join(', ')}`);
      }
      matchClauses.push(`TRIM(CAST(${quoteCol(col)} AS CHAR)) = ?`);
      matchParams.push(capsId);
      usedCols.push(col);
    } else {
      const foundIdCols = CANDIDATE_ID_COLUMNS
        .map((name) => colLookup.get(name))
        .filter(Boolean);
      if (foundIdCols.length === 0) {
        throw new Error(`tenter에서 ID 매칭 컬럼을 찾지 못했습니다. --id-col을 지정하세요. 보유 컬럼: ${availableCols.join(', ')}`);
      }
      for (const col of foundIdCols) {
        matchClauses.push(`TRIM(CAST(${quoteCol(col)} AS CHAR)) = ?`);
        matchParams.push(capsId);
        usedCols.push(col);
      }
    }
  }

  if (empNo && colLookup.has('E_IDNO')) {
    const col = colLookup.get('E_IDNO');
    const padded = normalizeEmpNo(empNo, companyCode).padStart(8, '0');
    const fullSabun = `${companyCode}${padded}`;
    matchClauses.push(`${quoteCol(col)} = ?`);
    matchParams.push(fullSabun);
    if (!usedCols.includes(col)) usedCols.push(col);
  }

  if (matchClauses.length === 0) {
    throw new Error('tenter 조회 조건을 구성할 수 없습니다.');
  }

  const selectOptional = (name, alias) => {
    const col = colLookup.get(name.toUpperCase());
    return col ? `${quoteCol(col)} AS ${alias}` : `NULL AS ${alias}`;
  };

  const whereParts = [
    `(${matchClauses.join(' OR ')})`,
    'E_DATE >= ?',
    'E_DATE <= ?',
    "(E_DATE > ? OR LPAD(REPLACE(CAST(E_TIME AS CHAR), ':', ''), 6, '0') >= ?)",
    "(E_DATE < ? OR LPAD(REPLACE(CAST(E_TIME AS CHAR), ':', ''), 6, '0') <= ?)",
  ];
  const params = [
    ...matchParams,
    window.fromDate,
    window.toDate,
    window.fromDate,
    window.fromTime,
    window.toDate,
    window.toTime,
  ];

  if (!allGroups) {
    whereParts.push('E_GROUP = ?');
    params.push(group);
  }

  const sql = `
    SELECT
      ${selectOptional('E_IDNO', 'idno')},
      ${selectOptional('E_NAME', 'e_name')},
      ${selectOptional('E_CARD', 'card_no')},
      E_DATE AS e_date,
      E_TIME AS e_time,
      ${selectOptional('G_ID', 'gate_code')},
      ${selectOptional('E_GROUP', 'e_group')},
      ${selectOptional('E_MODE', 'e_mode')},
      ${selectOptional('E_TYPE', 'e_type')},
      ${selectOptional('E_RESULT', 'e_result')}
    FROM tenter
    WHERE ${whereParts.join(' AND ')}
    ORDER BY E_DATE ASC, E_TIME ASC
  `;

  return { sql, params, usedCols };
}

function buildAttendanceRecords(rows, { empNo, companyCode = COMPANY_CODE, syncedAt = new Date().toISOString() }) {
  const sabun = formatSabun(empNo, companyCode);
  const normalizedEmpNo = normalizeEmpNo(empNo, companyCode);
  if (!normalizedEmpNo || !/^1700\d{8}$/.test(sabun)) {
    throw new Error(`유효하지 않은 사번/사원번호입니다: ${empNo}`);
  }

  const deduped = new Map();
  for (const row of rows || []) {
    const rawDate = String(row.e_date || '').replace(/\D/g, '').slice(0, 8);
    const rawTime = String(row.e_time || '').replace(/\D/g, '').slice(0, 6).padStart(6, '0');
    const aTime = `${rawDate}${rawTime}`;
    const logTime = parseATime(aTime);
    if (!/^\d{14}$/.test(aTime) || !logTime || !Number.isFinite(Date.parse(logTime))) {
      continue;
    }
    const key = `${sabun}|${aTime}`;
    if (!deduped.has(key)) {
      deduped.set(key, {
        sabun,
        emp_no: normalizedEmpNo,
        card_no: row.card_no ? String(row.card_no) : null,
        a_time: aTime,
        log_time: logTime,
        eq_code: row.gate_code ? String(row.gate_code) : null,
        gate_name: buildGateName(row),
        flag1: null,
        event_type: '출입',
        source: 'caps',
        synced_at: syncedAt,
      });
    }
  }

  return [...deduped.values()];
}

function printHelp() {
  console.log(`사용법: node backfill_caps_manual.js [옵션]
  --name <이름>       tenter.E_NAME으로 조회 (사번 미지정 시 hr_employee에서 자동 조회)
  --caps-id <ID값>    tenter의 CAPS ID 컬럼(E_ID, L_UID, E_CARD 등)으로 조회
  --id-col <컬럼명>   --caps-id와 함께 사용할 정확한 tenter 컬럼명 지정
  --emp-no <사번>     저장할 대상 사번 (단독 사용 시 hr_employee 이름과 함께 조회)
  --days <일수>       오늘 기준 조회할 과거 일수 (기본값: 14)
  --from <YYYYMMDD>   조회 시작일
  --to <YYYYMMDD>     조회 종료일
  --group <코드>      E_GROUP 필터 (기본값: ${CAPS_GROUP})
  --all-groups        E_GROUP 필터 없이 전체 그룹 조회
  --dry-run           DB 저장 없이 조회 결과만 확인`);
}

async function main() {
  const opts = parseArgs();
  if (opts.help) {
    printHelp();
    return;
  }

  const window = computeWindow({ days: opts.days, from: opts.from, to: opts.to });
  let conn = null;

  try {
    conn = await createMysqlConnection({ connectTimeout: 20000 });
    const target = await resolveTargetEmployee(conn, {
      name: opts.name,
      empNo: opts.empNo,
      capsId: opts.capsId,
    });
    const availableCols = await detectTenterColumns(conn);
    const matchName = opts.name || (!opts.capsId ? target.employeeName : '');
    const query = buildTenterQuery({
      availableCols,
      matchName,
      capsId: opts.capsId,
      idCol: opts.idCol,
      empNo: target.empNo,
      window,
      group: opts.group,
      allGroups: opts.allGroups,
    });

    const [rows] = await conn.execute(query.sql, query.params);
    const records = buildAttendanceRecords(rows, { empNo: target.empNo });

    if (!opts.dryRun && records.length > 0) {
      const supabase = createSyncSupabaseClient();
      for (let i = 0; i < records.length; i += 500) {
        const { error } = await supabase
          .from('db_attendance')
          .upsert(records.slice(i, i + 500), { onConflict: 'sabun,a_time' });
        if (error) throw new Error(`db_attendance upsert 실패: ${error.message}`);
      }
    }

    console.log(JSON.stringify({
      ok: true,
      dryRun: opts.dryRun,
      company: COMPANY_CODE,
      targetEmpNo: target.empNo,
      targetSabun: formatSabun(target.empNo),
      targetName: target.employeeName || null,
      matchedColumns: query.usedCols,
      groupFilter: opts.allGroups ? 'ALL' : opts.group,
      from: `${window.fromDate}${window.fromTime}`,
      to: `${window.toDate}${window.toTime}`,
      sourceRows: rows.length,
      upsertedRows: opts.dryRun ? 0 : records.length,
      uniqueRecords: records.length,
      sample: rows.slice(0, 5).map((r) => ({
        e_date: r.e_date,
        e_time: r.e_time,
        e_name: r.e_name ?? null,
        idno: r.idno ?? null,
        e_group: r.e_group ?? null,
        eq_code: r.gate_code ?? null,
      })),
    }, null, 2));
  } finally {
    if (conn) await conn.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`수동 출입기록 보충 실패: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  normalizeEmpNo,
  formatSabun,
  computeWindow,
  resolveTargetEmployee,
  buildTenterQuery,
  buildAttendanceRecords,
};
