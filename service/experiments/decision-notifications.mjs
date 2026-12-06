import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

function localApiPort(name, defaultPort) {
  const port = process.env[name] ?? defaultPort;
  assert.match(port, /^\d+$/);
  return `http://127.0.0.1:${port}/api/v1`;
}

const gateway = localApiPort("TV6_GATEWAY_PORT", "13004");
const decision = localApiPort("TV6_DECISION_PORT", "13006");
const key = process.env.EXECUTION_DECISION_KEY;
assert.ok(key, "Set EXECUTION_DECISION_KEY for the local Decision preview");
assert.notEqual(gateway, decision, "Use a direct Decision port for this check");

async function api(base, path, { method = "GET", headers, body } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...headers,
      ...(body && { "content-type": "application/json" }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json().catch(() => undefined);
  assert.ok(
    response.ok && payload,
    `${method} ${path}: HTTP ${response.status} ${payload?.code ?? ""}`,
  );
  return payload.data;
}

async function login(email) {
  const { accessToken, user } = await api(gateway, "/auth/demo-login", {
    method: "POST",
    body: { email },
  });
  return { user, headers: { authorization: `Bearer ${accessToken}` } };
}

async function collect(path, actor, matches) {
  const found = [];
  for (let page = 1; ; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const data = await api(
      gateway,
      `${path}${separator}limit=100&page=${page}`,
      actor,
    );
    found.push(...data.items.filter(matches));
    if (page >= data.totalPages) return found;
  }
}

const health = await api(decision, "/health");
assert.equal(
  health.service,
  "decision",
  "TV6_DECISION_PORT must point directly to Decision",
);

const [owner, controller, supplier, auditor] = await Promise.all(
  [
    "owner@novaan.vn",
    "controller@novaan.vn",
    "supplier@phuminh.vn",
    "auditor@scw.vn",
  ].map(login),
);
const buyerId = owner.user.organizationId;
const supplierId = supplier.user.organizationId;
assert.ok(buyerId && supplierId && buyerId !== supplierId);

const requestId = randomUUID();
const contractId = `TV6-D-${requestId}`;
const milestoneId = `${contractId}:1`;
const facts = {
  schema: "SCW_MILESTONE_FACTS_V1",
  ruleSet: { id: "R_GOODS_STD", version: "1.0.0" },
  contract: {
    id: contractId,
    valueVnd: "500",
    signedOn: "2026-01-01",
    autoReleaseAllowed: false,
    buyerId,
    supplierId,
  },
  milestone: {
    id: milestoneId,
    sequence: 1,
    type: "DELIVERY",
    ruleScope: "R_GOODS_STD:DELIVERY",
    due: "2026-01-10",
    percent: "100",
    plannedVnd: "500",
    conditionLogic: "ALL",
    requiredEvents: ["DELIVERY"],
    requiredCondition: "EVENT:DELIVERY AND NO_OPEN_DISPUTE",
    invoiceRequired: false,
    approvalRequired: false,
    approvalQuorum: 0,
    approvalRoles: [],
    holdOnOpenDispute: true,
    latePenalty: true,
    graceDays: 5,
    penaltyRatePct: "0.10",
    maxPenaltyPct: "8.00",
  },
  events: [
    {
      id: randomUUID(),
      contractId,
      milestoneId,
      occurredAt: "2026-01-09T10:00:00+07:00",
      type: "DELIVERY",
      status: "CONFIRMED",
      actorPartyId: supplierId,
      documentId: "tv6-decision-fixture",
    },
  ],
  parties: [
    {
      id: buyerId,
      type: "BUYER",
      allowedEventTypes: ["ACCEPTANCE", "DISPUTE"],
    },
    {
      id: supplierId,
      type: "SUPPLIER",
      allowedEventTypes: ["DELIVERY", "DISPUTE"],
    },
  ].map((party) => ({
    ...party,
    approvalRole: "NONE",
    canApprovePayment: false,
    status: "ACTIVE",
  })),
};
const assigned = { userId: owner.user.id, side: "BUYER", milestones: [1] };
const submit = (members, traceId) =>
  api(decision, "/internal/execution/evaluations", {
    method: "POST",
    headers: { "x-execution-key": key, "x-request-id": traceId },
    body: { facts, notification: { members } },
  });

const first = await submit(
  [
    assigned,
    assigned,
    { userId: controller.user.id, side: "BUYER", milestones: null },
    { userId: supplier.user.id, side: "SUPPLIER", milestones: [1] },
  ],
  requestId,
);
assert.ok(first.persisted && first.evaluationId);
assert.equal(first.decision, "RELEASE");
for (const field of ["factsSha256", "decisionSha256"]) {
  assert.match(first.reproducibility[field], /^[a-f0-9]{64}$/);
}

const retry = await submit(
  [{ userId: controller.user.id, side: "BUYER", milestones: [1] }],
  randomUUID(),
);
assert.equal(retry.evaluationId, first.evaluationId);
assert.deepEqual(retry.reproducibility, first.reproducibility);

const matchesAudit = (item) =>
  item.action === "decision.made" &&
  item.eventSource === "decision" &&
  item.recordId === first.evaluationId;
const matchesNotice = (item) =>
  item.type === "decision.made" && item.subject.id === first.evaluationId;

let audit;
let notifications;
const deadline = Date.now() + 30_000;
do {
  [audit, notifications] = await Promise.all([
    collect("/audit-entries?source=audit", auditor, matchesAudit),
    collect("/notifications", owner, matchesNotice),
  ]);
  if (audit.length && notifications.length) break;
  await wait(500);
} while (Date.now() < deadline);

assert.equal(audit.length, 1);
assert.equal(audit[0].requestId, requestId);
assert.equal(notifications.length, 1);
assert.match(audit[0].id, /^event:[a-f0-9-]{36}$/i);
const eventId = audit[0].id.slice("event:".length);
assert.equal(notifications[0].id, `${eventId}:${owner.user.id}`);
const [controllerNotices, supplierNotices, integrity] = await Promise.all([
  collect("/notifications", controller, matchesNotice),
  collect("/notifications", supplier, matchesNotice),
  api(gateway, "/audit/verify", auditor),
]);
assert.equal(controllerNotices.length, 0);
assert.equal(supplierNotices.length, 0);
assert.equal(integrity.chains.length, 7);
assert.ok(integrity.chains.every(({ ok }) => ok));

const report = {
  contractId,
  milestoneId,
  evaluationId: first.evaluationId,
  eventId,
  requestId,
  decision: first.decision,
  factsSha256: first.reproducibility.factsSha256,
  decisionSha256: first.reproducibility.decisionSha256,
  auditEntryId: audit[0].id,
  notifications: {
    assignedBuyer: notifications.length,
    otherBuyer: 0,
    supplier: 0,
  },
  verifiedChains: integrity.chains.length,
};
const output = resolve(
  process.argv[2] ?? ".data/tv6-decision-notifications.json",
);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + "\n");
console.log(`Decision → Audit verified. Evidence saved in ${output}`);
