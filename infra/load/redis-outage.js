// Test 4: Redis outage (fail-open) test.
// 50 users call /v1/check for ~80 seconds. A second script (redis-outage.ps1) stops the Redis container
// part-way through and starts it again later. This script only generates the load and reports what the
// callers experienced in each phase, so run it through that script, not on its own.
//
// Timeline (seconds after setup ends), all adjustable with -e:
//   0 - WARMUP_S                      warmup  (JVM + connections warm; not reported)
//   .. + BEFORE_S                     before  (normal, Redis up)         <- baseline for this test
//   .. + DURING_S                     during  (Redis stopped)
//   .. + AFTER_S                      after   (Redis started again)      <- does the service recover?
//
// What to read in the report:
//   status 200 %       fail open means callers still get 200 while Redis is down
//   degraded %         responses that carry "X-RateLimit-Status: degraded" = allowed WITHOUT being checked
//   p95 / p99          what the outage costs the callers in waiting time
//   5-second buckets   how fast it notices the outage and how fast it recovers
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://host.docker.internal:8080';
const ALGORITHM = __ENV.ALGORITHM || 'fixed_window';
const TENANTS = parseInt(__ENV.TENANTS || '50');
const VUS = parseInt(__ENV.VUS || '50');
const WARMUP_S = parseInt(__ENV.WARMUP_S || '10');
const BEFORE_S = parseInt(__ENV.BEFORE_S || '20');
const DURING_S = parseInt(__ENV.DURING_S || '20');
const AFTER_S = parseInt(__ENV.AFTER_S || '30');
const TOTAL_S = WARMUP_S + BEFORE_S + DURING_S + AFTER_S;
const RULE_LIMIT = 1000000;   // so high that a 429 would mean something is wrong
const WINDOW_SECONDS = 60;

http.setResponseCallback(http.expectedStatuses(200, 201, 429));

const degraded = new Counter('degraded_responses');
const non200 = new Counter('non_200_responses');

const PHASES = ['before', 'during', 'after'];
const BUCKET_S = 5;
const BUCKETS = [];
for (let s = 0; s < TOTAL_S; s += BUCKET_S) BUCKETS.push(bucketName(s));

function bucketName(startSecond) {
  return 't' + String(startSecond).padStart(3, '0');   // t000, t005, ...
}

function phaseAt(elapsedS) {
  if (elapsedS < WARMUP_S) return 'warmup';
  if (elapsedS < WARMUP_S + BEFORE_S) return 'before';
  if (elapsedS < WARMUP_S + BEFORE_S + DURING_S) return 'during';
  return 'after';
}

// Submetrics exist only when a threshold names them, so these always-true thresholds are what makes
// k6 collect the per-phase and per-bucket numbers that handleSummary prints below.
const thresholds = {
  'checks{phase:before}': ['rate==1'],   // sanity: the normal path must be healthy before we break anything
};
for (const p of PHASES) {
  thresholds[`http_req_duration{phase:${p}}`] = ['avg>=0'];
  thresholds[`http_reqs{phase:${p}}`] = ['count>=0'];
  thresholds[`degraded_responses{phase:${p}}`] = ['count>=0'];
  thresholds[`non_200_responses{phase:${p}}`] = ['count>=0'];
}
for (const b of BUCKETS) {
  thresholds[`http_req_duration{bucket:${b}}`] = ['avg>=0'];
  thresholds[`http_reqs{bucket:${b}}`] = ['count>=0'];
  thresholds[`degraded_responses{bucket:${b}}`] = ['count>=0'];
  thresholds[`non_200_responses{bucket:${b}}`] = ['count>=0'];
}

export const options = {
  setupTimeout: '180s',
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    outage: { executor: 'constant-vus', vus: VUS, duration: `${TOTAL_S}s` },
  },
  thresholds,
};

const JSON_HEADERS = { headers: { 'Content-Type': 'application/json' } };

export function setup() {
  const tags = { tags: { phase: 'setup' } };
  const runId = Date.now();
  const tenants = [];
  for (let i = 0; i < TENANTS; i++) {
    const t = http.post(`${BASE_URL}/admin/v1/tenants`,
      JSON.stringify({ name: `k6-outage-${runId}-${i}` }), { ...JSON_HEADERS, ...tags });
    if (t.status !== 201) throw new Error(`tenant ${i}: expected 201, got ${t.status} ${t.body}`);
    const tenant = t.json();
    const r = http.post(`${BASE_URL}/admin/v1/rules`, JSON.stringify({
      tenantId: tenant.id, endpoint: '/pay', method: 'POST',
      limit: RULE_LIMIT, windowSeconds: WINDOW_SECONDS, algorithm: ALGORITHM,
    }), { ...JSON_HEADERS, ...tags });
    if (r.status !== 201) throw new Error(`rule ${i}: expected 201, got ${r.status} ${r.body}`);
    tenants.push({ id: tenant.id, apiKey: tenant.apiKey });
  }
  // The orchestrating script waits for this exact line, then starts its own clock.
  console.log(`setup done: ${TENANTS} tenants, algorithm=${ALGORITHM}`);
  return { tenants, t0: Date.now() };
}

export default function (data) {
  const elapsedS = (Date.now() - data.t0) / 1000;
  const phase = phaseAt(elapsedS);
  const bucket = bucketName(Math.floor(elapsedS / BUCKET_S) * BUCKET_S);
  const tags = { phase, bucket };

  const tenant = data.tenants[Math.floor(Math.random() * data.tenants.length)];
  const res = http.post(`${BASE_URL}/v1/check`, JSON.stringify({
    tenantId: tenant.id, apiKey: tenant.apiKey, endpoint: '/pay', method: 'POST',
  }), { ...JSON_HEADERS, tags });

  const ok = res.status === 200;
  check(res, { 'status is 200': () => ok }, tags);
  if (!ok) non200.add(1, tags);
  if (isDegraded(res)) degraded.add(1, tags);
}

// k6 may change the case of header names, so look the header up without regard to case.
function isDegraded(res) {
  for (const name of Object.keys(res.headers)) {
    if (name.toLowerCase() === 'x-ratelimit-status') return res.headers[name] === 'degraded';
  }
  return false;
}

// ---- report -----------------------------------------------------------------------------------

function m(data, name) {
  const metric = data.metrics[name];
  return metric ? metric.values : null;
}
const n = (v) => (v === undefined || v === null ? 0 : v);
const ms = (v) => (v === undefined ? '-' : v.toFixed(0));

// seconds = how long the phase or bucket lasted. k6's own "rate" divides by the whole test, so it is not used.
function row(data, tag, label, seconds) {
  const dur = m(data, `http_req_duration{${tag}}`);
  const reqs = m(data, `http_reqs{${tag}}`);
  const deg = m(data, `degraded_responses{${tag}}`);
  const bad = m(data, `non_200_responses{${tag}}`);
  const count = reqs ? n(reqs.count) : 0;
  const pct = (x) => (count === 0 ? '-' : (100 * n(x) / count).toFixed(1) + '%');
  return [
    label.padEnd(9),
    String(count).padStart(7),
    (count / seconds).toFixed(0).padStart(8),
    pct(bad ? bad.count : 0).padStart(9),
    pct(deg ? deg.count : 0).padStart(9),
    (dur ? ms(dur['p(50)']) : '-').padStart(8),
    (dur ? ms(dur['p(95)']) : '-').padStart(8),
    (dur ? ms(dur['p(99)']) : '-').padStart(8),
    (dur ? ms(dur.max) : '-').padStart(8),
  ].join(' ');
}

const HEADER = 'phase     ' + ['requests', 'req/s', 'non-200', 'degraded', 'p50 ms', 'p95 ms', 'p99 ms', 'max ms']
  .map((h, i) => h.padStart(i === 0 ? 7 : 8)).join(' ');

export function handleSummary(data) {
  const lines = [];
  lines.push('');
  lines.push('=== Redis outage test: per phase ===');
  lines.push(HEADER);
  const phaseSeconds = { before: BEFORE_S, during: DURING_S, after: AFTER_S };
  for (const p of PHASES) lines.push(row(data, `phase:${p}`, p, phaseSeconds[p]));
  lines.push('');
  lines.push(`=== per ${BUCKET_S}-second bucket (seconds after setup; warmup = 0-${WARMUP_S}s, `
    + `Redis stopped at ${WARMUP_S + BEFORE_S}s, started again at ${WARMUP_S + BEFORE_S + DURING_S}s) ===`);
  lines.push(HEADER);
  for (const b of BUCKETS) lines.push(row(data, `bucket:${b}`, b, BUCKET_S));
  lines.push('');
  return { stdout: lines.join('\n') };
}
