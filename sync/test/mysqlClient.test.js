const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildOdbcConnectionString,
  getMysqlConnectionMode,
  isArchitectureMismatchError,
  normalizeQueryArgs,
  parseOdbcOutput,
} = require('../mysqlClient');

test('MYSQL_ODBC_DSN selects ODBC mode without requiring MYSQL_HOST or MYSQL_PASSWORD', () => {
  const mode = getMysqlConnectionMode({ MYSQL_ODBC_DSN: 'Hecto_Live' });
  assert.deepEqual(mode, {
    mode: 'odbc',
    dsn: 'Hecto_Live',
    database: '',
    timeoutMs: 15000,
  });
});

test('absence of MYSQL_ODBC_DSN preserves mysql2 configuration from env', () => {
  const mode = getMysqlConnectionMode({
    MYSQL_HOST: 'db.internal',
    MYSQL_USER: 'whradmin',
    MYSQL_PASSWORD: 'pw',
    MYSQL_DATABASE: 'whr',
    MYSQL_PORT: '3307',
  });
  assert.equal(mode.mode, 'mysql2');
  assert.equal(mode.config.host, 'db.internal');
  assert.equal(mode.config.user, 'whradmin');
  assert.equal(mode.config.password, 'pw');
  assert.equal(mode.config.database, 'whr');
  assert.equal(mode.config.port, 3307);
});

test('buildOdbcConnectionString formats valid DSN and rejects delimiters', () => {
  assert.equal(buildOdbcConnectionString({ dsn: 'Hecto_Live' }), 'DSN=Hecto_Live;');
  assert.equal(
    buildOdbcConnectionString({ dsn: 'Hecto_Live', database: 'whr' }),
    'DSN=Hecto_Live;Database=whr;'
  );
  assert.throws(() => buildOdbcConnectionString({ dsn: 'Hecto_Live;Pwd=x' }), /허용되지 않는/);
  assert.throws(() => buildOdbcConnectionString({ dsn: '' }), /MYSQL_ODBC_DSN/);
});

test('normalizeQueryArgs handles both SQL string and mysql2 options object', () => {
  assert.deepEqual(normalizeQueryArgs('SELECT 1', [10], 15000), {
    sql: 'SELECT 1',
    params: [10],
    timeoutMs: 15000,
  });
  assert.deepEqual(normalizeQueryArgs({ sql: 'SELECT * FROM hr_employee', timeout: 60000 }, ['1700'], 15000), {
    sql: 'SELECT * FROM hr_employee',
    params: ['1700'],
    timeoutMs: 60000,
  });
});

test('parseOdbcOutput handles empty, single-row, Korean UTF-8 JSON and errors', () => {
  assert.deepEqual(parseOdbcOutput('{"ok":true,"rows":[]}\n', '', 0), []);
  assert.deepEqual(
    parseOdbcOutput('{"ok":true,"rows":[{"emp_no":"20250001","name":"홍길동"}]}\n', '', 0),
    [{ emp_no: '20250001', name: '홍길동' }]
  );
  assert.throws(
    () => parseOdbcOutput('{"ok":false,"message":"ERROR [IM014] mismatch"}\n', '', 1),
    /IM014/
  );
});

test('isArchitectureMismatchError detects IM014 in English and Korean ODBC messages', () => {
  assert.equal(isArchitectureMismatchError('ERROR [IM014] architecture mismatch'), true);
  assert.equal(isArchitectureMismatchError('지정된 DSN은 드라이버와 응용 프로그램 간의 아키텍처가 일치하지 않습니다.'), true);
  assert.equal(isArchitectureMismatchError('Access denied for user'), false);
});
