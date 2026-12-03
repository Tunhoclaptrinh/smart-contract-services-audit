import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { contract: { type: "string" }, out: { type: "string" } },
});
assert.ok(
  values.contract,
  "Pass --contract with a freshly signed E2E demo contract ID",
);
const port = process.env.TV6_GATEWAY_PORT ?? "3000";
assert.match(port, /^\d+$/);
const gateway = `http://127.0.0.1:${port}/api/v1`;

async function request(path, { token, method = "GET", body } = {}) {
  const response = await fetch(`${gateway}${path}`, {
    method,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body && { "content-type": "application/json" }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return {
    ok: response.ok,
    status: response.status,
    requestId: response.headers.get("x-request-id"),
    payload: await response.json(),
  };
}

async function api(path, options) {
  const result = await request(path, options);
  assert.ok(
    result.ok,
    `${path}: HTTP ${result.status} ${result.payload.code ?? ""}`,
  );
  return { data: result.payload.data, requestId: result.requestId };
}

async function login(email) {
  const { data } = await api("/auth/demo-login", {
    method: "POST",
    body: { email },
  });
  return { id: data.user.id, token: data.accessToken };
}

const [owner, supplier, controller, outsider] = await Promise.all([
  login("owner@novaan.vn"),
  login("supplier@phuminh.vn"),
  login("controller@novaan.vn"),
  login("admin@novaan.vn"),
]);
const members = [owner, supplier, controller];
const contractPath = encodeURIComponent(values.contract);
const { data: contract } = await api(`/contracts/${contractPath}`, {
  token: owner.token,
});
assert.equal(contract.state, "ACTIVE");
assert.deepEqual(
  new Set(contract.members.map(({ userId }) => userId)),
  new Set(members.map(({ id }) => id)),
);
assert.equal(
  contract.members.some(({ userId }) => userId === outsider.id),
  false,
);

const { data: execution } = await api(`/executions/${contractPath}`, {
  token: owner.token,
});
const milestoneId = execution.milestones[0]?.id;
assert.ok(milestoneId, "The contract has no imported milestones");
const disputePath = `/milestones/${encodeURIComponent(milestoneId)}/disputes`;
const { data: disputes } = await api(disputePath, { token: owner.token });
assert.equal(disputes.length, 0, "Use a fresh demo milestone without disputes");

async function countNotifications({ token }, type) {
  let matches = 0;
  for (let page = 1; ; page++) {
    const { data } = await api(`/notifications?limit=100&page=${page}`, {
      token,
    });
    matches += data.items.filter(
      (item) => item.type === type && item.subject.id === milestoneId,
    ).length;
    if (page >= data.totalPages) return matches;
  }
}

async function verifyDelivery(type, requestId) {
  const deadline = performance.now() + 30_000;
  let counts;
  do {
    counts = await Promise.all(
      members.map((member) => countNotifications(member, type)),
    );
    if (counts.every((count) => count > 0)) break;
    await setTimeout(500);
  } while (performance.now() < deadline);
  const outsiderCount = await countNotifications(outsider, type);
  assert.deepEqual(
    counts,
    [1, 1, 1],
    `${type}: expected one notification for each member`,
  );
  assert.equal(
    outsiderCount,
    0,
    `${type}: notification reached an account outside the contract`,
  );
  return { type, requestId, perMember: counts, outsider: outsiderCount };
}

const opened = await api(disputePath, {
  token: supplier.token,
  method: "POST",
  body: { note: "TV6 notification integration demo" },
});
const openingDelivery = await verifyDelivery(
  "dispute.opened",
  opened.requestId,
);
const resolutionPath = `/disputes/${encodeURIComponent(opened.data.id)}/resolution`;
const body = {
  option: "RESOLVE",
  note: "TV6 notification integration demo completed",
};
const denied = await request(resolutionPath, {
  token: supplier.token,
  method: "POST",
  body,
});
assert.equal(
  denied.status,
  403,
  "Supplier must not be allowed to resolve the dispute",
);
const resolved = await api(resolutionPath, {
  token: owner.token,
  method: "POST",
  body,
});
const resolutionDelivery = await verifyDelivery(
  "dispute.resolved",
  resolved.requestId,
);

const output = resolve(values.out ?? ".data/tv6-execution-notifications.json");
await mkdir(dirname(output), { recursive: true });
await writeFile(
  output,
  `${JSON.stringify(
    {
      contractId: values.contract,
      milestoneId,
      disputeId: opened.data.id,
      supplierResolutionStatus: denied.status,
      events: [openingDelivery, resolutionDelivery],
    },
    null,
    2,
  )}\n`,
);
console.log(`Verified both dispute notifications. Evidence saved in ${output}`);
