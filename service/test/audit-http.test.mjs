import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import chassis from "@sc/nest-common";

test("audit HTTP routes enforce authentication and their permission matrix", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "scw-audit-http-"));
  const keys = process.env.JWT_KEY_DIR;
  process.env.JWT_KEY_DIR = join(data, "keys");
  t.after(async () => {
    if (keys === undefined) delete process.env.JWT_KEY_DIR;
    else process.env.JWT_KEY_DIR = keys;
    await rm(data, { recursive: true, force: true });
  });
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const sign = (role) =>
    chassis.signActorToken({
      id: role,
      role,
      organizationId: "OPS",
      displayName: "Fixture " + role,
      email: role.toLowerCase() + "@example.test",
      roleChipOrganization: "OPS",
      partyId: null,
      title: "",
      permissions: [],
    });
  const auditor = sign("AUDITOR");
  const admin = sign("SYSTEM_ADMIN");
  const controller = sign("ADMIN_AUDITOR");
  const child = spawn(process.execPath, ["dist/main.js"], {
    env: {
      ...process.env,
      API_PORT: String(port),
      PORT: String(port),
      STORAGE_DRIVER: "file",
      DATA_DIR: data,
      BUS_URL: "",
      JWKS_URL: "",
      API_HOST: "127.0.0.1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const finished = once(child, "exit");
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  const url = "http://127.0.0.1:" + port + "/api/v1";
  const request = (route, token, method = "GET") =>
    fetch(url + route, {
      method,
      headers: token ? { Authorization: "Bearer " + token } : {},
      signal: AbortSignal.timeout(6000),
    });
  try {
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      ready = await request("/health").then(
        (res) => res.ok,
        () => false,
      );
      if (ready) break;
      await wait(100);
    }
    assert.ok(ready, "Audit HTTP server did not become ready");
    const problem = async (r, status, code) => {
      assert.equal(r.status, status);
      assert.match(r.headers.get("content-type"), /application\/problem\+json/);
      assert.equal((await r.json()).code, code);
    };
    const success = async (r, status = 200) => {
      assert.equal(r.status, status);
      const body = await r.json();
      assert.equal(body.success, true);
      return body.data;
    };
    await problem(
      await request("/audit-entries"),
      401,
      "AUTHENTICATION_REQUIRED",
    );
    assert.deepEqual(
      (
        await success(
          await request("/audit-entries?source=identity", controller),
        )
      ).items,
      [],
    );
    await problem(
      await request("/audit-entries", admin),
      403,
      "PERMISSION_DENIED",
    );
    await problem(
      await request("/audit-entries?limit=999", controller),
      400,
      "INVALID_PAGINATION",
    );
    const exported = await request(
      "/audit-entries/export?source=decision",
      auditor,
    );
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-type"), /^text\/csv/);
    assert.match(
      exported.headers.get("content-disposition"),
      /^attachment; filename="audit-entries_.*\.csv"/,
    );
    assert.match(await exported.text(), /^id,source,eventSource,seq,action/);
    await problem(
      await request("/audit-entries/export", admin),
      403,
      "PERMISSION_DENIED",
    );
    await problem(
      await request("/audit-entries/export", controller),
      403,
      "PERMISSION_DENIED",
    );
    await problem(
      await request("/audit-entries/export?source=other", auditor),
      400,
      "INVALID_OPTION",
    );
    assert.equal(
      (await success(await request("/audit/verify", auditor))).chains.length,
      7,
    );
    await problem(
      await request("/audit/verify", controller),
      403,
      "PERMISSION_DENIED",
    );
    assert.deepEqual(
      (await success(await request("/audit/anchors", auditor))).items,
      [],
    );
    await problem(
      await request("/audit/anchors", auditor, "POST"),
      403,
      "PERMISSION_DENIED",
    );
    assert.deepEqual(
      (await success(await request("/notifications", controller))).items,
      [],
    );
    await problem(
      await request("/notifications/missing/read", controller, "PATCH"),
      404,
      "NOTIFICATION_NOT_FOUND",
    );
    assert.deepEqual((await success(await request("/dlq", admin))).items, []);
    await problem(await request("/dlq", auditor), 403, "PERMISSION_DENIED");
    await problem(
      await request("/dlq/missing/replay", admin, "POST"),
      404,
      "DLQ_MESSAGE_NOT_FOUND",
    );
    assert.equal(
      (await success(await request("/audit/overview", controller))).deadLetters,
      null,
    );
  } catch (error) {
    throw new Error("Audit HTTP fixture failed\n" + logs, { cause: error });
  } finally {
    child.kill();
    await finished;
  }
});
