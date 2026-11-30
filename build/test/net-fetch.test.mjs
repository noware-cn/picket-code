// Functional tests for build/net-fetch.sh. A fake `curl` on PATH decides the
// answers, so the retry policy is exercised without touching the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'net-fetch.sh');

/**
 * Installs a fake curl that answers with the given sequence of `{ code, rc, body, headers }`
 * entries, one per invocation, and returns the PATH plus a counter reader.
 */
function fakeCurl(answers) {
	const dir = mkdtempSync(join(tmpdir(), 'net-fetch-'));
	const counter = join(dir, 'calls');
	writeFileSync(counter, '0');
	const log = join(dir, 'calls.log');
	writeFileSync(log, '');
	const table = join(dir, 'answers.json');
	writeFileSync(table, JSON.stringify(answers));
	writeFileSync(join(dir, 'curl'), `#!/usr/bin/env bash
set -uo pipefail
n=$(cat "${counter}")
echo "$n" >> "${log}"
echo $((n + 1)) > "${counter}"
out=""; hdr=""
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  case "\${args[i]}" in
    -o) out="\${args[i+1]}" ;;
    -D) hdr="\${args[i+1]}" ;;
  esac
done
answer=$(python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); n=int(sys.argv[2]); print(json.dumps(a[min(n, len(a)-1)]))' "${table}" "$n")
code=$(printf '%s' "$answer" | python3 -c 'import json,sys; print(json.load(sys.stdin)["code"])')
rc=$(printf '%s' "$answer" | python3 -c 'import json,sys; print(json.load(sys.stdin)["rc"])')
body=$(printf '%s' "$answer" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("body",""))')
headers=$(printf '%s' "$answer" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("headers",""))')
[ -n "$out" ] && printf '%s' "$body" > "$out"
[ -n "$hdr" ] && printf '%s\\r\\n' "$headers" > "$hdr"
printf '%s' "$code"
exit "$rc"
`);
	chmodSync(join(dir, 'curl'), 0o755);
	return {
		path: `${dir}:${process.env.PATH}`,
		calls: () => Number(readFileSync(counter, 'utf8')),
	};
}

function run(fake, env = {}) {
	return spawnSync('bash', [script, '-fsSL', 'https://example.invalid/x'], {
		env: { ...process.env, PATH: fake.path, NET_FETCH_BASE_DELAY: '0', ...env },
		encoding: 'utf8',
	});
}

test('a 429 is retried and the body lands on stdout', () => {
	const fake = fakeCurl([
		{ code: '429', rc: 0, body: '{"message":"API rate limit exceeded"}' },
		{ code: '200', rc: 0, body: '{"tag_name":"1.143.1"}' },
	]);
	const result = run(fake);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, '{"tag_name":"1.143.1"}');
	assert.equal(fake.calls(), 2);
});

test('a 502 from the raw CDN is retried too', () => {
	const fake = fakeCurl([
		{ code: '502', rc: 0, body: '' },
		{ code: '200', rc: 0, body: '24.22.1' },
	]);
	const result = run(fake);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, '24.22.1');
	assert.equal(fake.calls(), 2);
});

test('an exhausted quota fails after the attempt budget, not forever', () => {
	const fake = fakeCurl([{ code: '429', rc: 0, body: 'rate limit' }]);
	const result = run(fake, { NET_FETCH_ATTEMPTS: '3' });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /giving up after 3 attempt/);
	assert.match(result.stderr, /http 429/);
	assert.equal(fake.calls(), 3);
});

test('a 404 fails on the first attempt', () => {
	const fake = fakeCurl([{ code: '404', rc: 0, body: 'Not Found' }]);
	const result = run(fake);
	assert.notEqual(result.status, 0);
	assert.equal(fake.calls(), 1);
	assert.match(result.stderr, /giving up after 1 attempt/);
});

test('a 403 without quota evidence is not retried', () => {
	const fake = fakeCurl([{ code: '403', rc: 0, body: 'Resource not accessible by integration' }]);
	const result = run(fake);
	assert.notEqual(result.status, 0);
	assert.equal(fake.calls(), 1);
});

test('a 403 with an exhausted quota header is retried', () => {
	const fake = fakeCurl([
		{ code: '403', rc: 0, body: 'API rate limit exceeded', headers: 'x-ratelimit-remaining: 0' },
		{ code: '200', rc: 0, body: 'ok' },
	]);
	const result = run(fake);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(fake.calls(), 2);
});

test('Retry-After is honoured over the computed backoff', () => {
	const fake = fakeCurl([
		{ code: '429', rc: 0, body: '', headers: 'Retry-After: 1' },
		{ code: '200', rc: 0, body: 'ok' },
	]);
	const started = Date.now();
	const result = run(fake);
	const elapsed = Date.now() - started;
	assert.equal(result.status, 0, result.stderr);
	assert.ok(elapsed >= 1000, `expected the Retry-After pause, waited ${elapsed} ms`);
});
