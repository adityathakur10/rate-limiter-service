// Test 2: baseline load test.
// 50 virtual users call /v1/check for 60 seconds, spread randomly over 100 tenants. Every tenant's rule has a
// huge limit, so nothing is denied: this measures the normal "allowed" path, not how fast the limiter says no.
//
//   docker run --rm -v "<repo>/infra/load:/scripts" grafana/k6 run /scripts/baseline.js
//   (add  -e ALGORITHM=sliding_window_log  to compare, or  -e VUS=100  for more users)
//
// Phases, each tagged so the report separates them:
//   setup   - creating the tenants and rules (not part of the numbers)
//   warmup  - a short run at low load so the JVM and the connections are warm (not part of the numbers)
//   measure - the real test; the numbers to read and to put on a resume
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://host.docker.internal:8080';
const ALGORITHM = __ENV.ALGORITHM || 'fixed_window';
const TENANTS = parseInt(__ENV.TENANTS || '100');
const VUS = parseInt(__ENV.VUS || '50');
const DURATION = __ENV.DURATION || '60s';
const WARMUP = __ENV.WARMUP || '15s';
const WARMUP_VUS = 10;
const RULE_LIMIT = 1000000;   // so high that no request is ever denied
const WINDOW_SECONDS = 60;

// 201 is what setup gets for creating things. 429 is a correct limiter answer in general,
// but in THIS test it should never happen (see the limiter_denied_429 threshold below).
http.setResponseCallback(http.expectedStatuses(200, 201, 429));

const denied = new Counter('limiter_denied_429');

export const options = {
  setupTimeout: '180s',   // creating 100 tenants and rules one by one takes a few seconds
  scenarios: {
    warmup: {
      executor: 'constant-vus',
      vus: WARMUP_VUS,
      duration: WARMUP,
      tags: { phase: 'warmup' },
    },
    measure: {
      executor: 'constant-vus',
      vus: VUS,
      duration: DURATION,
      startTime: WARMUP,   // starts when the warm-up ends
      tags: { phase: 'measure' },
    },
  },
  thresholds: {
    // Hard rules, measure phase only:
    'http_req_failed{phase:measure}': ['rate==0'],   // no 5xx, no timeouts
    'checks{phase:measure}': ['rate==1'],            // every response was a 200
    limiter_denied_429: ['count==0'],                // a 429 here means the rule limits are too low: a test mistake
    // No latency pass/fail yet: we measure first and decide a sensible limit after.
    // These always-true rules only make k6 print the measure-phase numbers on their own:
    // k6 shows exactly the statistics a threshold names, so each one we want to read is listed.
    'http_req_duration{phase:measure}': ['avg>=0', 'p(50)>=0', 'p(95)>=0', 'p(99)>=0', 'max>=0'],
    'http_reqs{phase:measure}': ['count>=0', 'rate>=0'],
  },
};

const JSON_HEADERS = { headers: { 'Content-Type': 'application/json' } };

// Runs once: makes TENANTS tenants, each with one rule for POST /pay.
// Rules are cached for 5 minutes after a tenant's first check, so they must exist before any check.
export function setup() {
  const setupTags = { tags: { phase: 'setup' } };
  const runId = Date.now();
  const tenants = [];

  for (let i = 0; i < TENANTS; i++) {
    const tenantRes = http.post(`${BASE_URL}/admin/v1/tenants`,
      JSON.stringify({ name: `k6-baseline-${runId}-${i}` }),
      { ...JSON_HEADERS, ...setupTags });
    if (tenantRes.status !== 201) {
      throw new Error(`tenant ${i}: expected 201, got ${tenantRes.status} ${tenantRes.body}`);
    }
    const tenant = tenantRes.json();

    const ruleRes = http.post(`${BASE_URL}/admin/v1/rules`, JSON.stringify({
      tenantId: tenant.id,
      endpoint: '/pay',
      method: 'POST',
      limit: RULE_LIMIT,
      windowSeconds: WINDOW_SECONDS,
      algorithm: ALGORITHM,
    }), { ...JSON_HEADERS, ...setupTags });
    if (ruleRes.status !== 201) {
      throw new Error(`rule ${i}: expected 201, got ${ruleRes.status} ${ruleRes.body}`);
    }

    tenants.push({ id: tenant.id, apiKey: tenant.apiKey });
  }

  console.log(`setup done: ${TENANTS} tenants, algorithm=${ALGORITHM}, limit=${RULE_LIMIT}/${WINDOW_SECONDS}s`);
  return { tenants };
}

// Runs again and again for every virtual user: one rate-limit check against a random tenant.
export default function (data) {
  const tenant = data.tenants[Math.floor(Math.random() * data.tenants.length)];

  const res = http.post(`${BASE_URL}/v1/check`, JSON.stringify({
    tenantId: tenant.id,
    apiKey: tenant.apiKey,
    endpoint: '/pay',
    method: 'POST',
  }), JSON_HEADERS);

  if (res.status === 429) {
    denied.add(1);
  }
  check(res, { 'status is 200': (r) => r.status === 200 });
}
