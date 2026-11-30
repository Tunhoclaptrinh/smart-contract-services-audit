import http from "k6/http";
import { check, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";

const scenario = __ENV.SCENARIO || "F4";
const base = (__ENV.BASE_URL || "http://127.0.0.1:3000/api/v1").replace(
  /\/$/,
  "",
);
const path = __ENV.WORKLOAD_PATH || "/audit-entries";
const method = __ENV.METHOD || "GET";
const statuses = (__ENV.EXPECTED_STATUSES || "200").split(",").map(Number);
const failures = new Rate("workload_failed");
const latency = new Trend("workload_ms", true);

if (!/^(F1|F2|F3|F4)$/.test(scenario))
  throw new Error("Choose SCENARIO=F1, F2, F3 or F4");
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(base + "/"))
  throw new Error("Use a local test gateway");
if (!path.startsWith("/") || path.startsWith("//"))
  throw new Error("WORKLOAD_PATH must be a relative API route");
if (!__ENV.ACCESS_TOKEN)
  throw new Error("Set ACCESS_TOKEN for a local fixture account");

export const options = {
  scenarios: {
    [scenario]: {
      executor: "constant-vus",
      vus: Number(__ENV.VUS || 2),
      duration: __ENV.DURATION || "20s",
    },
  },
  thresholds: {
    workload_failed: ["rate<0.01"],
    workload_ms: ["p(95)<" + (__ENV.P95_MS || "1000")],
  },
};

export default function () {
  const headers = { Authorization: "Bearer " + __ENV.ACCESS_TOKEN };
  const body = __ENV.REQUEST_BODY || null;
  if (body !== null) headers["Content-Type"] = "application/json";
  const response = http.request(method, base + path, body, {
    headers,
    tags: { name: path },
  });
  const expected = check(response, {
    "expected HTTP status": (result) => statuses.includes(result.status),
  });
  failures.add(!expected);
  latency.add(response.timings.duration);
  sleep(1);
}
