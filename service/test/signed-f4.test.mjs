import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("F4 observes both queued activations and matches the invalid UUID in audit's DLQ", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "scw-f4-"));
  const output = join(temp, "f4.json");
  const e2eOutput = join(temp, "f4-e2e.json");
  const argsBefore = process.argv.slice();
  const observed = [];
  let paused = false;
  let pending = 0;
  let dead = 0;
  let contractReads = 0;
  let invalidEvent;

  const upstream = createServer(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    let body;
    if (path.endsWith("/execution.contracts.dlq")) {
      body = { messages_ready: dead };
    } else if (path.endsWith("/execution.contracts")) {
      body = { messages_ready: pending, consumers: paused ? 0 : 1 };
    } else if (path === "/api/exchanges/%2F/scw.events/publish") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const published = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      invalidEvent = JSON.parse(published.payload);
      observed.push(["publish", paused, published.routing_key]);
      pending++;
      body = { routed: true };
    } else if (path.endsWith("/steps/2/sign")) {
      observed.push(["sign", paused]);
      res.setHeader("x-request-id", "sign-request");
      body = { data: { status: "PENDING_PROVIDER" } };
    } else if (path.endsWith("/steps/2/challenge") && req.method === "POST") {
      observed.push(["approve", paused]);
      pending++;
      res.setHeader("x-request-id", "approve-request");
      body = { data: { status: "APPROVED" } };
    } else if (path === "/api/v1/contracts/demo") {
      const state = contractReads++ === 0 ? "SIGNING" : "ACTIVE";
      observed.push(["contract", state, paused]);
      body = {
        data: { id: "demo", state, milestones: [{ sequence: 1 }] },
      };
    } else if (path === "/api/v1/executions/demo") {
      observed.push(["read", paused]);
      body = { data: { milestones: [{ sequence: 1 }] } };
    } else if (path === "/api/v1/audit-entries") {
      body = {
        data: {
          items: [
            {
              id: "audit-entry",
              source: "execution",
              action: "IMPORT_SIGNED_CONTRACT",
              recordId: "demo",
            },
          ],
        },
      };
    } else if (path === "/api/v1/auth/login") {
      body = { data: { accessToken: "fixture" } };
    } else if (path === "/api/v1/dlq") {
      body = {
        data: {
          items: [
            {
              eventId: invalidEvent.id,
              queue: "execution.contracts",
              attempts: 3,
            },
          ],
          totalPages: 1,
        },
      };
    } else {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  });
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done));

  const originalExec = childProcess.execFile;
  childProcess.execFile = (program, args, _options, callback) => {
    async function run() {
      if (program === "docker") {
        if (args[3] === "port")
          return { stdout: `127.0.0.1:${upstream.address().port}` };
        assert.equal(args[2], "tv6-fixture");
        if (args[3] === "stop") {
          observed.push(["stop"]);
          paused = true;
        } else {
          assert.equal(args[3], "start");
          observed.push(["start", pending]);
          paused = false;
          pending = 0;
          dead++;
        }
        return { stdout: "" };
      }
      assert.equal(args[0], "scripts/e2e.mjs");
      for (const [method, path] of [
        ["POST", "/signing-sessions/demo/steps/2/sign"],
        ["POST", "/signing-sessions/demo/steps/2/challenge"],
        ["GET", "/contracts/demo"],
        ["GET", "/executions/demo"],
        ["GET", "/audit-entries"],
      ]) {
        const response = await fetch(args[1] + path, { method });
        await response.text();
        assert.equal(response.status, 200);
      }
      await writeFile(e2eOutput, JSON.stringify({ passed: 10 }));
      return { stdout: "" };
    }
    run().then((result) => callback(null, result), callback);
  };
  syncBuiltinESMExports();
  process.argv.splice(2, Infinity, "--project", "tv6-fixture", "--out", output);
  t.after(async () => {
    process.argv.splice(0, Infinity, ...argsBefore);
    childProcess.execFile = originalExec;
    syncBuiltinESMExports();
    upstream.close();
    for (const file of [output, e2eOutput]) {
      await unlink(file).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    await rmdir(temp);
  });

  await import("../experiments/signed-f4.mjs");
  assert.deepEqual(observed, [
    ["stop"],
    ["publish", true, "contract.activated"],
    ["sign", true],
    ["approve", true],
    ["contract", "SIGNING", true],
    ["contract", "ACTIVE", true],
    ["start", 2],
    ["read", false],
  ]);
  assert.equal(invalidEvent.data.package, null);
  const report = JSON.parse(await readFile(output, "utf8"));
  assert.equal(report.invalidEventId, invalidEvent.id);
  assert.equal(report.signatureRequestId, "sign-request");
  assert.equal(report.deviceApprovalRequestId, "approve-request");
  assert.equal(report.invalidEventAttempts, 3);
  assert.equal(report.queuedWhileStopped, 2);
  assert.equal(report.missingContracts, 0);
  assert.equal(report.newDeadLetters, 1);
});
