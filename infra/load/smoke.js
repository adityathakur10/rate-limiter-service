// Test 1: smoke test. One virtual user sends 10 requests to a rule that allows 5 per 60 seconds.
// Expected: the first 5 return 200, the next 5 return 429, and nothing returns 5xx.
// This tests the TEST SETUP as much as the service: right URL, tenant and rule created, 429 handled.
//
//   docker run --rm -v "<repo>/infra/load:/scripts" grafana/k6 run /scripts/smoke.js
//
// Optional: -e BASE_URL=http://host.docker.internal:8080  -e ALGORITHM=fixed_window
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

// From inside the k6 container, "localhost" is the container itself. host.docker.internal is the host machine.
const BASE_URL = __ENV.BASE_URL || 'http://host.docker.internal:8080';
const ALGORITHM = __ENV.ALGORITHM || 'sliding_window_log';

const LIMIT = 5;
const WINDOW_SECONDS = 60;
const REQUESTS = 10;

// For a rate limiter, 429 is a correct answer, not a failure. 201 is what setup() gets when it creates
// the tenant and the rule. Only other statuses (5xx...) count as failed.
http.setResponseCallback(http.expectedStatuses(200, 201, 429));

const allowed = new Counter('limiter_allowed_200');
const denied = new Counter('limiter_denied_429');

export const options = {
  vus: 1,                // one virtual user
  iterations: REQUESTS,  // run the default function exactly 10 times, then stop
  thresholds: {
    http_req_failed: ['rate==0'],               // no network errors, no 5xx
    checks: ['rate==1'],                        // every check passed
    limiter_allowed_200: [`count==${LIMIT}`],   // exactly the limit was allowed
    limiter_denied_429: [`count==${REQUESTS - LIMIT}`],
  },
};

const JSON_HEADERS = { headers: { 'Content-Type': 'application/json' } };

// Runs once before the test: make a fresh tenant and a rule. Rules are cached for 5 minutes after a
// tenant's first check, so they must exist before the test starts.
export function setup() {
  const tenantRes = http.post(`${BASE_URL}/admin/v1/tenants`,
    JSON.stringify({ name: `k6-smoke-${Date.now()}` }), JSON_HEADERS);
  if (!check(tenantRes, { 'tenant created (201)': (r) => r.status === 201 })) {
    throw new Error(`could not create tenant: ${tenantRes.status} ${tenantRes.body}`);
  }
  const tenant = tenantRes.json();

  const ruleRes = http.post(`${BASE_URL}/admin/v1/rules`, JSON.stringify({
    tenantId: tenant.id,
    endpoint: '/pay',
    method: 'POST',
    limit: LIMIT,
    windowSeconds: WINDOW_SECONDS,
    algorithm: ALGORITHM,
  }), JSON_HEADERS);
  if (!check(ruleRes, { 'rule created (201)': (r) => r.status === 201 })) {
    throw new Error(`could not create rule: ${ruleRes.status} ${ruleRes.body}`);
  }

  return { tenantId: tenant.id, apiKey: tenant.apiKey };
}

// Runs REQUESTS times: one rate-limit check each.
export default function (data) {
  const res = http.post(`${BASE_URL}/v1/check`, JSON.stringify({
    tenantId: data.tenantId,
    apiKey: data.apiKey,
    endpoint: '/pay',
    method: 'POST',
  }), JSON_HEADERS);

  console.log(`request #${__ITER + 1}: HTTP ${res.status}`);

  check(res, { 'status is 200 or 429': (r) => r.status === 200 || r.status === 429 });

  if (res.status === 200) {
    allowed.add(1);
  } else if (res.status === 429) {
    denied.add(1);
    check(res, { '429 has a Retry-After header': (r) => r.headers['Retry-After'] !== undefined });
  }
}
