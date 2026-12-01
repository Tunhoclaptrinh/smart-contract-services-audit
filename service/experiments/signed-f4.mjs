import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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

async function queue(name) {
  const response = await fetch(`${rabbit}/api/queues/%2F/${name}`, {
    headers: { authorization: `Basic ${rabbitAuth}` },
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `RabbitMQ ${name}: HTTP ${response.status}`);
  const state = await response.json();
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
const initialQueue = await queue(executionQueue);
const initialDlq = (await queue(`${executionQueue}.dlq`)).messages_ready;
if (!options.baseline) {
  assert.equal(
    initialQueue.messages_ready,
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
  }
  if (executionRead && executionPaused) {
    assert.equal(observation.contractState, "ACTIVE");
    observation.queuedWhileStopped = (
      await waitFor(
        () => queue(executionQueue),
        (state) => state.messages_ready > initialQueue.messages_ready,
        "No activation event waiting for execution",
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
  const result = await fetch(`${gateway}${request.url}`, {
    method: request.method,
    headers,
    body: parts.length ? Buffer.concat(parts) : undefined,
    signal: AbortSignal.timeout(25_000),
  });
  const body = await result.text();
  if (result.ok) {
    const data = JSON.parse(body).data;
    if (finalSignature)
      observation.signatureRequestId = result.headers.get("x-request-id");
    if (
      request.method === "GET" &&
      /^\/api\/v1\/contracts\/[^/]+$/.test(pathname) &&
      data.state === "ACTIVE"
    ) {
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
  const finalDlq = (await queue(`${executionQueue}.dlq`)).messages_ready;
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
  assert.equal(report.e2ePassed, 10);
  assert.equal(report.contractState, "ACTIVE");
  if (!options.baseline) {
    assert.ok(
      report.queuedWhileStopped > 0,
      "No activation backlog observed during the outage",
    );
    assert.ok(
      Number.isFinite(report.recoveryMs),
      "Execution recovery was not measured",
    );
  }
  assert.ok(report.expectedMilestones?.length);
  assert.deepEqual(report.importedMilestones, report.expectedMilestones);
  assert.equal(
    executionAuditIds.size,
    1,
    "Expected one audit entry for this exact contract import",
  );
  assert.equal(report.newDeadLetters, 0, `Unexpected DLQ delta. See ${output}`);
  console.log(`Recorded ${mode} measurements in ${output}`);
} finally {
  proxy.close();
  if (executionPaused) await compose("start", "execution");
}
