const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseArgs,
  normalizeEmpNo,
  formatSabun,
  computeWindow,
  resolveTargetEmployee,
  buildTenterQuery,
  buildAttendanceRecords,
} = require('../backfill_caps_manual');

test('parseArgs parses name, caps-id, emp-no, days and dry-run options', () => {
  const opts = parseArgs(['--name', '홍길동', '--days', '14', '--dry-run']);
  assert.equal(opts.name, '홍길동');
  assert.equal(opts.days, 14);
  assert.equal(opts.dryRun, true);

  const byId = parseArgs(['--caps-id', '42', '--id-col', 'E_ID', '--emp-no', '20260012']);
  assert.equal(byId.capsId, '42');
  assert.equal(byId.idCol, 'E_ID');
  assert.equal(byId.empNo, '20260012');

  assert.throws(() => parseArgs([]), /최소 하나는 지정/);
  assert.throws(() => parseArgs(['--id-col', 'E_ID', '--name', '홍길동']), /--caps-id와 함께/);
});

test('computeWindow computes 14-day KST window and explicit from/to window', () => {
  const now = new Date('2026-12-28T00:25:00Z'); // 2026-12-28 09:25:00 KST
  const win = computeWindow({ days: 14, now });
  assert.deepEqual(win, {
    fromDate: '20261214',
    fromTime: '000000',
    toDate: '20261228',
    toTime: '092500',
  });

  const explicit = computeWindow({ from: '20261214', to: '20261220', now });
  assert.deepEqual(explicit, {
    fromDate: '20261214',
    fromTime: '000000',
    toDate: '20261220',
    toTime: '235959',
  });
});

test('resolveTargetEmployee resolves unique name and rejects homonyms without emp-no', async () => {
  const uniqueConn = {
    async execute() {
      return [[{ emp_no: '20260012', name: '홍길동', dept: '개발팀' }]];
    },
  };
  const resolved = await resolveTargetEmployee(uniqueConn, { name: '홍길동' });
  assert.deepEqual(resolved, { empNo: '20260012', employeeName: '홍길동' });

  const dupConn = {
    async execute() {
      return [[
        { emp_no: '20260012', name: '홍길동', dept: '개발팀' },
        { emp_no: '20260099', name: '홍길동', dept: '영업팀' },
      ]];
    },
  };
  await assert.rejects(() => resolveTargetEmployee(dupConn, { name: '홍길동' }), /동명이인/);
});

test('buildTenterQuery supports name, detected caps-id columns, and group filters', () => {
  const query = buildTenterQuery({
    availableCols: ['E_ID', 'E_IDNO', 'E_NAME', 'E_CARD', 'E_DATE', 'E_TIME', 'G_ID', 'E_GROUP', 'E_RESULT'],
    matchName: '홍길동',
    capsId: '42',
    empNo: '20260012',
    window: { fromDate: '20261214', fromTime: '000000', toDate: '20261228', toTime: '092500' },
  });

  assert.match(query.sql, /TRIM\(`E_NAME`\) = \?/);
  assert.match(query.sql, /TRIM\(CAST\(`E_ID` AS CHAR\)\) = \?/);
  assert.match(query.sql, /`E_IDNO` = \?/);
  assert.doesNotMatch(query.sql, /RIGHT\(`E_IDNO`, 8\)/);
  assert.ok(query.params.includes('170020260012'));
  assert.ok(!query.params.includes('20260012'));
  assert.match(query.sql, /E_GROUP = \?/);
  assert.ok(query.usedCols.includes('E_NAME'));
  assert.ok(query.usedCols.includes('E_ID'));
  assert.ok(query.usedCols.includes('E_IDNO'));
});

test('buildAttendanceRecords formats 1700 sabun, normalizes empNo, and deduplicates same second', () => {
  assert.equal(normalizeEmpNo('170020260012'), '20260012');
  assert.equal(formatSabun('20260012'), '170020260012');

  const records = buildAttendanceRecords([
    { e_date: '20261215', e_time: '085910', gate_code: '4000', e_group: '09', e_result: '5' },
    { e_date: '20261215', e_time: '085910', gate_code: '4004', e_group: '09', e_result: '5' },
    { e_date: '20261215', e_time: '180501', gate_code: '4000', e_group: '09', e_result: '5' },
  ], { empNo: '20260012', syncedAt: '2026-12-28T00:25:00.000Z' });

  assert.equal(records.length, 2);
  assert.equal(records[0].sabun, '170020260012');
  assert.equal(records[0].emp_no, '20260012');
  assert.equal(records[0].log_time, '2026-12-15T08:59:10+09:00');
  assert.equal(records[0].source, 'caps');
});
