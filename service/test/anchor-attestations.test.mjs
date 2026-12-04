import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import chassis from "@sc/nest-common";
import anchorModule from "../dist/anchor-attestations.js";
import auditModule from "../dist/audit-service.js";

const { Repository } = chassis;
const { anchorDigest } = anchorModule;
const { AuditService } = auditModule;

test("the canonical batch matches the shared Signing digest", () => {
  const heads = [
    {
      source: "contract",
      seq: 12,
      hash: "c".repeat(64),
      merkleRoot: "d".repeat(64),
    },
    {
      source: "audit",
      seq: 7,
      hash: "a".repeat(64),
      merkleRoot: "b".repeat(64),
    },
  ];
  const anchor = {
    id: "00000000-0000-4000-8000-000000000006",
    createdAt: "2026-12-04T17:00:00+07:00",
    heads,
  };
  const digest =
    "6e79522f5fecf0a27083b8e3bf15ccd7bf4a5256a0528d36bcb8d5c47e6c65e4";
  assert.equal(anchorDigest(anchor), digest);
  assert.equal(
    anchorDigest({
      ...anchor,
      createdAt: "2026-12-04T10:00:00.000Z",
      heads: [...heads].reverse(),
    }),
    digest,
  );
});

test("Audit stores and verifies a signed anchor using the Signing key endpoint", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "scw-anchor-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyId = createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");
  const wrongKey = generateKeyPairSync("ed25519").publicKey;
  const path = "/api/v1/internal/audit/attestations";
  const calls = [];
  let lookup = "correct";

  const server = createServer(async (request, response) => {
    const { method, url, headers } = request;
    calls.push({
      method,
      url,
      authorized: headers["x-audit-key"] === "audit-test-key",
    });
    if (headers["x-audit-key"] !== "audit-test-key")
      return response.writeHead(401).end();
    let data;
    if (method === "POST" && url === path) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      calls.at(-1).body = body;
      data = {
        signature: sign(
          null,
          Buffer.from(body.digestSha256, "hex"),
          privateKey,
        ).toString("base64"),
        algorithm: "Ed25519",
        keyId,
      };
    } else if (method === "GET" && url === `${path}/keys/${keyId}`) {
      if (lookup === "down") return response.writeHead(503).end();
      const key = lookup === "wrong" ? wrongKey : publicKey;
      data = {
        publicKeyPem: key.export({ type: "spki", format: "pem" }),
        algorithm: "Ed25519",
        keyId,
      };
    } else {
      return response.writeHead(404).end();
    }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ success: true, data }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const env = {
    DATA_DIR: temporary,
    TRUST_DIR: join(temporary, "trust"),
    STORAGE_DRIVER: "file",
    SIGNING_URL: `http://127.0.0.1:${server.address().port}`,
    AUDIT_SIGNING_KEY: "audit-test-key",
  };
  const saved = Object.fromEntries(
    Object.keys(env).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(temporary, { recursive: true, force: true });
  });
  const repo = new Repository();
  await repo.init();
  const audit = new AuditService(repo);
  const at = "2026-12-04T10:00:00.000Z";
  await repo.mutate("audit", (items) =>
    items.push({
      id: "entry",
      version: 1,
      createdAt: at,
      updatedAt: at,
      action: "TEST",
      resource: "audit",
      organizationId: "OPS",
    }),
  );
  const report = async () =>
    (await audit.verify()).chains.find(({ source }) => source === "audit");

  const anchor = await audit.createAnchor();
  const { attestation } = anchor;
  assert.equal(attestation.digestSha256, anchorDigest(anchor));
  assert.deepEqual(calls[0], {
    method: "POST",
    url: path,
    authorized: true,
    body: { digestSha256: attestation.digestSha256 },
  });
  assert.deepEqual((await audit.listAnchors({})).items, [anchor]);
  assert.equal((await report()).attestation, "VERIFIED");

  lookup = "down";
  const unavailable = await report();
  assert.equal(unavailable.attestation, "UNAVAILABLE");
  assert.equal(unavailable.ok, false);
  await assert.rejects(audit.createAnchor(), /AUDIT_ATTESTATION_UNAVAILABLE/);
  assert.equal((await audit.listAnchors({})).total, 1);

  lookup = "wrong";
  assert.equal((await report()).attestation, "INVALID");
  lookup = "correct";
  await repo.mutate("anchor-jobs", (items) => {
    items[0].attestation.signature = Buffer.alloc(64).toString("base64");
  });
  const invalid = await report();
  assert.equal(invalid.anchor, "MATCH");
  assert.equal(invalid.attestation, "INVALID");
  assert.equal(invalid.ok, false);
  await repo.mutate("anchor-jobs", (items) => {
    items[0].attestation = attestation;
    items[0].heads[0].merkleRoot = "e".repeat(64);
  });
  assert.equal((await report()).attestation, "INVALID");
});
