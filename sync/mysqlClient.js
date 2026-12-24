const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');

const dsnPlatformCache = new Map();

const POWERSHELL_ODBC_SCRIPT = [
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Data',
  '$raw = [Console]::In.ReadToEnd()',
  '$payload = $raw | ConvertFrom-Json',
  '$conn = $null',
  'try {',
  '  $conn = New-Object System.Data.Odbc.OdbcConnection($payload.connectionString)',
  '  $conn.Open()',
  '  $cmd = $conn.CreateCommand()',
  '  $cmd.CommandText = [string]$payload.sql',
  '  $timeoutSec = [int]([Math]::Max(5, [Math]::Ceiling(([double]$payload.timeoutMs) / 1000)))',
  '  $cmd.CommandTimeout = $timeoutSec',
  '  if ($null -ne $payload.params) {',
  '    foreach ($p in $payload.params) {',
  '      $param = $cmd.CreateParameter()',
  '      if ($null -eq $p) {',
  '        $param.Value = [DBNull]::Value',
  '      } elseif ($p -is [int] -or $p -is [long]) {',
  '        $num = [long]$p',
  '        if ($num -ge [int]::MinValue -and $num -le [int]::MaxValue) {',
  '          $param.OdbcType = [System.Data.Odbc.OdbcType]::Int',
  '          $param.Value = [int]$num',
  '        } else {',
  '          $param.OdbcType = [System.Data.Odbc.OdbcType]::BigInt',
  '          $param.Value = $num',
  '        }',
  '      } elseif ($p -is [double] -or $p -is [decimal]) {',
  '        $param.OdbcType = [System.Data.Odbc.OdbcType]::Double',
  '        $param.Value = [double]$p',
  '      } else {',
  '        $param.Value = [string]$p',
  '      }',
  '      [void]$cmd.Parameters.Add($param)',
  '    }',
  '  }',
  '  $reader = $cmd.ExecuteReader()',
  '  $rows = New-Object System.Collections.ArrayList',
  '  $fieldCount = $reader.FieldCount',
  '  $names = @()',
  '  for ($i = 0; $i -lt $fieldCount; $i++) { $names += $reader.GetName($i) }',
  '  while ($reader.Read()) {',
  '    $row = [ordered]@{}',
  '    for ($i = 0; $i -lt $fieldCount; $i++) {',
  '      $val = $reader.GetValue($i)',
  '      if ($val -is [DBNull]) {',
  '        $row[$names[$i]] = $null',
  '      } elseif ($val -is [DateTime]) {',
  '        $row[$names[$i]] = $val.ToString("yyyy-MM-dd HH:mm:ss")',
  '      } elseif ($val -is [byte[]]) {',
  '        $row[$names[$i]] = [System.Text.Encoding]::UTF8.GetString($val)',
  '      } else {',
  '        $row[$names[$i]] = $val',
  '      }',
  '    }',
  '    [void]$rows.Add($row)',
  '  }',
  '  $reader.Close()',
  '  $result = @{ ok = $true; rows = @($rows.ToArray()) }',
  '  Write-Output (ConvertTo-Json -InputObject $result -Depth 6 -Compress)',
  '} catch {',
  '  $msg = $_.Exception.GetBaseException().Message',
  '  $err = @{ ok = $false; message = [string]$msg }',
  '  Write-Output (ConvertTo-Json -InputObject $err -Depth 3 -Compress)',
  '  exit 1',
  '} finally {',
  '  if ($null -ne $conn) { $conn.Dispose() }',
  '}',
].join('\n');

const ENCODED_ODBC_SCRIPT = Buffer.from(POWERSHELL_ODBC_SCRIPT, 'utf16le').toString('base64');

function validateOdbcToken(value, label) {
  const clean = String(value ?? '').trim();
  if (!clean) return '';
  if (/[;\r\n=]/.test(clean)) {
    throw new Error(`${label} 값에 허용되지 않는 문자가 포함되어 있습니다.`);
  }
  return clean;
}

function buildOdbcConnectionString({ dsn, database = '' } = {}) {
  const safeDsn = validateOdbcToken(dsn, 'MYSQL_ODBC_DSN');
  if (!safeDsn) {
    throw new Error('MYSQL_ODBC_DSN이 설정되지 않았습니다.');
  }
  const safeDb = validateOdbcToken(database, 'MYSQL_ODBC_DATABASE');
  return safeDb ? `DSN=${safeDsn};Database=${safeDb};` : `DSN=${safeDsn};`;
}

function getMysqlConnectionMode(env = process.env, explicitConfig = {}) {
  const dsn = String(explicitConfig.odbcDsn ?? env.MYSQL_ODBC_DSN ?? '').trim();
  const timeoutMs = Number(explicitConfig.connectTimeout || env.MYSQL_CONNECT_TIMEOUT) || 15_000;
  if (dsn) {
    const database = String(explicitConfig.odbcDatabase ?? env.MYSQL_ODBC_DATABASE ?? '').trim();
    return {
      mode: 'odbc',
      dsn,
      database,
      timeoutMs,
    };
  }

  const config = {
    ...explicitConfig,
    host: explicitConfig.host ?? env.MYSQL_HOST,
    user: explicitConfig.user ?? env.MYSQL_USER,
    password: explicitConfig.password ?? env.MYSQL_PASSWORD,
    database: explicitConfig.database ?? env.MYSQL_DATABASE,
    port: explicitConfig.port ?? (parseInt(env.MYSQL_PORT, 10) || 3306),
    connectTimeout: timeoutMs,
  };
  delete config.odbcDsn;
  delete config.odbcDatabase;
  return { mode: 'mysql2', config };
}

function normalizeQueryArgs(sqlOrOptions, params = [], defaultTimeoutMs = 15_000) {
  if (sqlOrOptions && typeof sqlOrOptions === 'object') {
    const timeout = Number(sqlOrOptions.timeout);
    return {
      sql: String(sqlOrOptions.sql || ''),
      params: Array.isArray(params) ? params : (Array.isArray(sqlOrOptions.values) ? sqlOrOptions.values : []),
      timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : defaultTimeoutMs,
    };
  }
  return {
    sql: String(sqlOrOptions || ''),
    params: Array.isArray(params) ? params : [],
    timeoutMs: defaultTimeoutMs,
  };
}

function getPowerShellExecutable(platform = '64-bit') {
  if (platform === '32-bit') {
    const winDir = process.env.WINDIR || 'C:\\Windows';
    const wow64 = path.join(winDir, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(wow64)) return wow64;
  }
  return 'powershell.exe';
}

function isArchitectureMismatchError(message = '') {
  const text = String(message || '');
  return (
    text.includes('IM014')
    || text.includes('아키텍처가 일치하지')
    || text.toLowerCase().includes('architecture mismatch')
  );
}

function parseOdbcOutput(stdout, stderr, code) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';

  if (lastLine) {
    try {
      const parsed = JSON.parse(lastLine);
      if (parsed && parsed.ok === true && Array.isArray(parsed.rows)) {
        return parsed.rows;
      }
      if (parsed && parsed.ok === false) {
        throw new Error(parsed.message || 'ODBC 실행 오류');
      }
    } catch (err) {
      if (err.message && !err.message.includes('JSON')) {
        throw err;
      }
    }
  }

  const errText = String(stderr || '').trim() || `ODBC 프로세스 종료 (code ${code})`;
  throw new Error(errText);
}

function runPowerShellOdbc({
  connectionString,
  sql,
  params = [],
  timeoutMs = 15_000,
  platform = '64-bit',
  activeChildren = null,
}) {
  return new Promise((resolve, reject) => {
    const exe = getPowerShellExecutable(platform);
    const child = spawn(
      exe,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED_ODBC_SCRIPT],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    if (activeChildren) activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (err, rows) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeChildren) activeChildren.delete(child);
      if (err) reject(err);
      else resolve(rows);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error('ODBC 쿼리 제한 시간 초과'));
    }, Math.max(timeoutMs + 5000, 10_000));

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      try {
        const rows = parseOdbcOutput(stdout, stderr, code);
        finish(null, rows);
      } catch (err) {
        finish(err);
      }
    });

    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({
      connectionString,
      sql: String(sql || ''),
      params: Array.isArray(params) ? params : [],
      timeoutMs,
    }), 'utf8');
  });
}

async function createOdbcConnection({ dsn, database = '', timeoutMs = 15_000 }) {
  if (process.platform !== 'win32') {
    throw new Error('Windows ODBC 연동(MYSQL_ODBC_DSN)은 Windows 서버 PC에서만 사용할 수 있습니다.');
  }

  const connectionString = buildOdbcConnectionString({ dsn, database });
  const activeChildren = new Set();
  let closed = false;

  async function runQuery(sqlOrOptions, params = []) {
    if (closed) {
      throw new Error('ODBC 연결이 이미 종료되었습니다.');
    }
    const queryArgs = normalizeQueryArgs(sqlOrOptions, params, timeoutMs);
    const cachedPlatform = dsnPlatformCache.get(dsn) || '64-bit';
    try {
      return await runPowerShellOdbc({
        connectionString,
        sql: queryArgs.sql,
        params: queryArgs.params,
        timeoutMs: queryArgs.timeoutMs,
        platform: cachedPlatform,
        activeChildren,
      });
    } catch (err) {
      if (cachedPlatform !== '32-bit' && isArchitectureMismatchError(err.message)) {
        dsnPlatformCache.set(dsn, '32-bit');
        return runPowerShellOdbc({
          connectionString,
          sql: queryArgs.sql,
          params: queryArgs.params,
          timeoutMs: queryArgs.timeoutMs,
          platform: '32-bit',
          activeChildren,
        });
      }
      throw err;
    }
  }

  // Validate connectivity on open just like mysql2.createConnection().
  await runQuery('SELECT 1 AS ok');

  return {
    async execute(sqlOrOptions, params = []) {
      const rows = await runQuery(sqlOrOptions, params);
      return [rows, []];
    },
    async query(sqlOrOptions, params = []) {
      const rows = await runQuery(sqlOrOptions, params);
      return [rows, []];
    },
    async end() {
      closed = true;
      for (const child of activeChildren) {
        try { child.kill(); } catch {}
      }
      activeChildren.clear();
    },
    destroy() {
      closed = true;
      for (const child of activeChildren) {
        try { child.kill(); } catch {}
      }
      activeChildren.clear();
    },
  };
}

async function createMysqlConnection(explicitConfig = {}, env = process.env) {
  const mode = getMysqlConnectionMode(env, explicitConfig);
  if (mode.mode === 'odbc') {
    return createOdbcConnection(mode);
  }
  return mysql.createConnection(mode.config);
}

module.exports = {
  buildOdbcConnectionString,
  createMysqlConnection,
  getMysqlConnectionMode,
  getPowerShellExecutable,
  isArchitectureMismatchError,
  normalizeQueryArgs,
  parseOdbcOutput,
};
