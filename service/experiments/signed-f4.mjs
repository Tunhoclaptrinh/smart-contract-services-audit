import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const { values: options } = parseArgs({
  options: {
    project: { type: "string" },
    baseline: { type: "boolean" },
    out: { type: "string" },
  },
});
assert.ok(options.project, "Use --project to name the running Compose stack");
assert.ok(
  options.baseline || options.project !== "smart-contract",
  "Use a separate Compose project for the execution outage",
);

const parentRepo = fileURLToPath(
  new URL("../../../btl-backend/", import.meta.url),
);
const mode = options.baseline ? "baseline" : "outage";
const output = resolve(options.out ?? `.data/tv6-signed-f4-${mode}.json`);
const rawOutput = output.replace(/(?:\.json)?$/, "-e2e.json");

function compose(...args) {
  return exec("docker", ["compose", "-p", options.project, ...args], {
    cwd: parentRepo,
    timeout: 240_000,
  });
}

async function publishedPort(service, port) {
  const { stdout } = await compose("port", service, String(port));
  const address = stdout.trim();
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  return `http://${address}`;
}

const gateway = await publishedPort("gateway", 3000);
const rabbit = await publishedPort("rabbitmq", 15672);
const rabbitAuth = Buffer.from(
  `scw:${process.env.RABBITMQ_PASSWORD ?? "scw-dev"}`,
).toString("base64");

async function broker(path, body) {
  const response = await fetch(`${rabbit}/api/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Basic ${rabbitAuth}`,
      ...(body && { "content-type": "application/json" }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `RabbitMQ ${path}: HTTP ${response.status}`);
  return response.json();
}

async function queue(name) {
  const state = await broker(`queues/%2F/${name}`);
  assert.equal(
    typeof state.messages_ready,
    "number",
    `Missing ready count for ${name}`,
  );
  return state;
}

async function waitFor(read, ready, message) {
  const deadline = performance.now() + 30_000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await setTimeout(500);
  } while (performance.now() < deadline);
  throw new Error(message);
}

const executionQueue = "execution.contracts";
const deadQueue = `${executionQueue}.dlq`;
const [initialQueue, initialDeadQueue] = await Promise.all([
  queue(executionQueue),
  queue(deadQueue),
]);
const initialDlq = initialDeadQueue.messages_ready;
if (!options.baseline) {
  assert.equal(
    initialQueue.messages_ready + (initialQueue.messages_unacknowledged ?? 0),
    0,
    "Start F4 with an empty execution backlog",
  );
}

const observation = {};
const executionAuditIds = new Set();
let executionPaused = false;
let resumeStarted;
let proxyError;

async function handle(request, reply) {
  assert.ok(request.url.startsWith("/api/v1/"), "Expected a gateway API path");
  const { pathname } = new URL(request.url, "http://127.0.0.1");
  const parts = [];
  for await (const part of request) parts.push(part);
  const finalSignature =
    request.method === "POST" &&
    /^\/api\/v1\/signing-sessions\/[^/]+\/steps\/2\/sign$/.test(pathname);
  const finalDeviceApproval =
    request.method === "POST" &&
    /^\/api\/v1\/signing-sessions\/[^/]+\/steps\/2\/challenge$/.test(pathname);
  const contractRead =
    request.method === "GET" && /^\/api\/v1\/contracts\/[^/]+$/.test(pathname);
  const executionRead =
    request.method === "GET" && /^\/api\/v1\/executions\/[^/]+$/.test(pathname);

  if (finalSignature && !options.baseline) {
    executionPaused = true;
    await compose("stop", "execution");
    await waitFor(
      () => queue(executionQueue),
      (state) => state.consumers === 0,
      "Execution still has an active consumer",
    );
    const eventId = randomUUID();
    const publish = await broker("exchanges/%2F/scw.events/publish", {
      properties: {
        content_type: "application/json",
        delivery_mode: 2,
        message_id: eventId,
      },
      routing_key: "contract.activated",
      payload_encoding: "string",
      payload: JSON.stringify({
        id: eventId,
        type: "contract.activated",
        version: 1,
        occurredAt: new Date().toISOString(),
        source: "signing",
        organizationId: "OPS",
        subject: { resource: "contracts", id: eventId },
        data: { package: null },
      }),
    });
    assert.equal(
      publish.routed,
      true,
      "RabbitMQ did not route the invalid fixture",
    );
    observation.invalidEventId = eventId;
  }
  if (executionRead && executionPaused) {
    assert.equal(observation.contractState, "ACTIVE");
    observation.queuedWhileStopped = (
      await waitFor(
        () => queue(executionQueue),
        (state) => state.messages_ready >= initialQueue.messages_ready + 2,
        "Expected both the invalid fixture and the signed activation waiting for execution",
      )
    ).messages_ready;
    resumeStarted = performance.now();
    await compose("start", "execution");
    executionPaused = false;
    await waitFor(
      () => queue(executionQueue),
      (state) => state.consumers > 0,
      "Execution did not reconnect to RabbitMQ",
    );
  }

  const headers = new Headers();
  for (const key of [
    "authorization",
    "content-type",
    "idempotency-key",
    "x-request-id",
  ]) {
    if (request.headers[key]) headers.set(key, request.headers[key]);
  }
  const forward = () =>
    fetch(`${gateway}${request.url}`, {
      method: request.method,
      headers,
      body: parts.length ? Buffer.concat(parts) : undefined,
      signal: AbortSignal.timeout(25_000),
    });
  let result = await forward();
  let body = await result.text();
  if (contractRead && observation.deviceApprovalRequestId) {
    // The signing step can be SIGNED before Contract applies the activation.
    for (let retry = 0; retry < 10; retry++) {
      if (!result.ok || JSON.parse(body).data.state !== "SIGNING") break;
      await setTimeout(500);
      result = await forward();
      body = await result.text();
    }
  }
  if (result.ok) {
    const data = JSON.parse(body).data;
    if (finalSignature)
      observation.signatureRequestId = result.headers.get("x-request-id");
    if (finalDeviceApproval && data.status === "APPROVED")
      observation.deviceApprovalRequestId = result.headers.get("x-request-id");
    if (contractRead && data.state === "ACTIVE") {
      observation.contractId = data.id;
      observation.contractState = data.state;
      observation.expectedMilestones = data.milestones
        .map(({ sequence }) => sequence)
        .sort();
    }
    if (executionRead) {
      assert.equal(pathname, `/api/v1/executions/${observation.contractId}`);
      observation.importedMilestones = data.milestones
        .map(({ sequence }) => sequence)
        .sort();
      if (resumeStarted !== undefined)
        observation.recoveryMs = Math.round(performance.now() - resumeStarted);
    }
    if (pathname === "/api/v1/audit-entries") {
      for (const { id, action, source, recordId } of data.items) {
        if (
          source === "execution" &&
          action === "IMPORT_SIGNED_CONTRACT" &&
          recordId === observation.contractId
        ) {
          executionAuditIds.add(id);
        }
      }
    }
  }
  for (const key of ["content-type", "x-request-id"]) {
    const value = result.headers.get(key);
    if (value) reply.setHeader(key, value);
  }
  reply.writeHead(result.status);
  reply.end(body);
}

const proxy = createServer((request, reply) => {
  handle(request, reply).catch((error) => {
    proxyError ??= error;
    reply.writeHead(502);
    reply.end("F4 relay failed");
  });
});
await new Promise((done, fail) => {
  proxy.once("error", fail);
  proxy.listen(0, "127.0.0.1", done);
});

async function gatewayJson(path, options) {
  const response = await fetch(`${gateway}/api/v1${path}`, {
    ...options,
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `Gateway ${path}: HTTP ${response.status}`);
  return (await response.json()).data;
}

async function findParkedFixture(eventId) {
  const admin = await gatewayJson("/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "sysadmin@scw.vn",
      password: process.env.E2E_PASSWORD ?? "Passw0rd!",
    }),
  });
  for (let page = 1; ; page++) {
    const data = await gatewayJson(`/dlq?limit=100&page=${page}`, {
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const found = data.items.find(
      ({ eventId: id, queue: name }) =>
        id === eventId && name === executionQueue,
    );
    if (found) return found;
    if (page >= data.totalPages) return null;
  }
}

try {
  await mkdir(dirname(output), { recursive: true });
  const url = `http://127.0.0.1:${proxy.address().port}/api/v1`;
  const run = await exec(
    process.execPath,
    ["scripts/e2e.mjs", url, "--out", rawOutput],
    {
      cwd: parentRepo,
      env: { ...process.env, E2E_DOCKER_LOGS: "0" },
      timeout: 480_000,
    },
  ).catch((error) => ({ stdout: error.stdout, error }));
  if (run.stdout) process.stdout.write(run.stdout);
  const e2e = run.error ? null : JSON.parse(await readFile(rawOutput, "utf8"));
  let dlqError;
  if (observation.invalidEventId && !run.error) {
    try {
      await waitFor(
        () => queue(deadQueue),
        (state) => state.messages_ready > initialDlq,
        "No message arrived in the execution DLQ",
      );
      const parked = await findParkedFixture(observation.invalidEventId);
      assert.ok(parked, "Audit DLQ does not list the injected event UUID");
      observation.invalidEventAttempts = parked.attempts;
    } catch (error) {
      dlqError = error;
    }
  }
  const finalDlq = (await queue(deadQueue)).messages_ready;
  const report = {
    mode,
    project: options.project,
    e2ePassed: e2e?.passed ?? null,
    ...observation,
    executionAuditIds: [...executionAuditIds],
    missingContracts:
      observation.contractState === "ACTIVE"
        ? observation.importedMilestones
          ? 0
          : 1
        : null,
    newDeadLetters: finalDlq - initialDlq,
  };
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  if (proxyError) throw proxyError;
  if (run.error)
    throw new Error(`E2E did not finish successfully. See ${rawOutput}`);
  if (dlqError) throw dlqError;
  assert.equal(report.e2ePassed, 10);
  assert.equal(report.contractState, "ACTIVE");
  if (!options.baseline) {
    assert.equal(
      report.queuedWhileStopped,
      2,
      "Expected exactly the two activation messages during the outage",
    );
    assert.ok(
      Number.isFinite(report.recoveryMs),
      "Execution recovery was not measured",
    );
    assert.equal(
      report.invalidEventAttempts,
      3,
      "The invalid activation must park after three attempts",
    );
  }
  assert.ok(report.expectedMilestones?.length);
  assert.deepEqual(report.importedMilestones, report.expectedMilestones);
  assert.equal(
    executionAuditIds.size,
    1,
    "Expected one audit entry for this exact contract import",
  );
  assert.equal(
    report.newDeadLetters,
    options.baseline ? 0 : 1,
    `Unexpected DLQ delta. See ${output}`,
  );
  console.log(`Recorded ${mode} measurements in ${output}`);
} finally {
  proxy.close();
  if (executionPaused) await compose("start", "execution");
}
