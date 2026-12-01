import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const parentRepo = fileURLToPath(
  new URL("../../../btl-backend/", import.meta.url),
);
const override = fileURLToPath(
  new URL("identity-f4.compose.yaml", import.meta.url),
);
const project = `tv6-f4-${randomUUID()}`;
const env = {
  ...process.env,
  GATEWAY_PUBLISH_PORT: process.env.TV6_F4_GATEWAY_PORT ?? "13000",
  RABBITMQ_UI_PORT: process.env.TV6_F4_RABBIT_PORT ?? "15673",
  GATEWAY_RATE_LIMIT: "600",
  RABBITMQ_PASSWORD: "scw-dev",
  SEED_PASSWORD: "Passw0rd!",
};
const api = `http://127.0.0.1:${env.GATEWAY_PUBLISH_PORT}/api/v1`;
const rabbit = `http://127.0.0.1:${env.RABBITMQ_UI_PORT}/api/queues/%2F`;
const rabbitHeaders = {
  authorization: `Basic ${Buffer.from(`scw:${env.RABBITMQ_PASSWORD}`).toString("base64")}`,
};
const out = resolve(process.env.TV6_F4_OUT ?? ".data/tv6-f4-reproduced.json");
const totalLogins = 100;
const started = new Date().toISOString();

function compose(...args) {
  execFileSync(
    "docker",
    ["compose", "-p", project, "-f", "compose.yaml", "-f", override, ...args],
    {
      cwd: parentRepo,
      env,
      stdio: "inherit",
      timeout: 600_000,
    },
  );
}

async function json(base, path, options) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(
    response.ok,
    `${options?.method ?? "GET"} ${path}: HTTP ${response.status}`,
  );
  return response.json();
}

function login(email, requestId) {
  return json(api, "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": requestId },
    body: JSON.stringify({ email, password: env.SEED_PASSWORD }),
  });
}

function queue(name) {
  return json(rabbit, `/${name}`, { headers: rabbitHeaders });
}

function authorized(token) {
  assert.ok(token, "Login did not return an access token");
  return { headers: { authorization: `Bearer ${token}` } };
}

async function waitFor(read, ready, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (ready(value)) return value;
    await setTimeout(500);
  } while (performance.now() < deadline);
  return value;
}

async function matchingLogins(ids, auditor) {
  const matched = new Set();
  for (let page = 1; ; page++) {
    const { data } = await json(
      api,
      `/audit-entries?source=identity&limit=100&page=${page}`,
      auditor,
    );
    for (const item of data.items) {
      if (item.action === "LOGIN" && ids.has(item.requestId))
        matched.add(item.requestId);
    }
    if (page >= data.totalPages || matched.size === ids.size)
      return matched.size;
  }
}

const elapsed = (since) => Number((performance.now() - since).toFixed(2));

try {
  if (!process.argv.includes("--reuse-images")) {
    compose("--parallel", "1", "build", "identity", "audit", "gateway");
  }
  try {
    compose("up", "--no-build", "--wait", "--wait-timeout", "180", "gateway");
  } catch (error) {
    compose(
      "logs",
      "--no-color",
      "--tail",
      "30",
      "identity",
      "audit",
      "gateway",
    );
    throw error;
  }
  const admin = authorized(
    (await login("sysadmin@scw.vn", `${project}-admin`)).data.accessToken,
  );
  const auditor = authorized(
    (await login("auditor@scw.vn", `${project}-auditor`)).data.accessToken,
  );
  const ids = Array.from({ length: totalLogins }, (_, i) => `${project}-${i}`);

  compose("stop", "audit");
  const auditState = async () =>
    (await json(api, "/health")).data.upstreams.audit;
  assert.equal(
    await waitFor(auditState, (value) => value === "down", 15_000),
    "down",
  );
  const loginStart = performance.now();
  for (let offset = 0; offset < ids.length; offset += 4) {
    await Promise.all(
      ids.slice(offset, offset + 4).map((id) => login("sysadmin@scw.vn", id)),
    );
  }
  const loginDurationMs = elapsed(loginStart);
  const queuedWhileDown = await waitFor(
    async () => (await queue("audit.all")).messages_ready,
    (count) => count >= totalLogins,
    30_000,
  );
  assert.ok(queuedWhileDown >= totalLogins, "Expected a durable audit backlog");

  const restartStart = performance.now();
  compose("start", "audit");
  assert.equal(
    await waitFor(auditState, (value) => value === "ok", 60_000),
    "ok",
  );
  const auditRestartMs = elapsed(restartStart);
  const drainStart = performance.now();
  const expectedIds = new Set(ids);
  const deliveredAuditEntries = await waitFor(
    () => matchingLogins(expectedIds, auditor),
    (count) => count === totalLogins,
    60_000,
  );
  const outboxDrainMs = elapsed(drainStart);
  const lostEntries = totalLogins - deliveredAuditEntries;
  const rabbitDlqMessages = (await queue("audit.all.dlq")).messages;
  const auditApiDlqTotal = (await json(api, "/dlq", admin)).data.total;
  const result = {
    executedAt: started,
    F4: {
      passed:
        lostEntries === 0 && rabbitDlqMessages === 0 && auditApiDlqTotal === 0,
      totalLogins,
      deliveredAuditEntries,
      lostEntries,
      rabbitDlqMessages,
      auditApiDlqTotal,
      loginDurationMs,
      auditRestartMs,
      outboxDrainMs,
      queuedWhileDown,
    },
  };
  const report = `${JSON.stringify(result, null, 2)}\n`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, report);
  console.log(report);
  assert.ok(result.F4.passed, `F4 failed. Results: ${out}`);
} finally {
  compose("down", "--volumes", "--timeout", "10");
}
