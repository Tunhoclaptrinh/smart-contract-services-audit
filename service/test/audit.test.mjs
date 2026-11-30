import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import chassis from "@sc/nest-common";
import service from "../dist/audit-service.js";

const { MemoryBus, Repository, OutboxRelay, newEvent, can } = chassis;
const { AuditService } = service;
const auditor = { id: "auditor", organizationId: "OPS", role: "AUDITOR" };
const controller = {
  id: "controller",
  organizationId: "B010",
  role: "ADMIN_AUDITOR",
};
const signer = { id: "signer", organizationId: "B010", role: "SUPPLIER" };
const admin = {
  id: "administrator",
  organizationId: "OPS",
  role: "SYSTEM_ADMIN",
};
const at = "2026-11-28T00:00:00.000Z";

test("TV6 audit service with a real file repository and the chassis MemoryBus", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "scw-audit-"));
  const old = {
    dir: process.env.DATA_DIR,
    driver: process.env.STORAGE_DRIVER,
    trust: process.env.TRUST_DIR,
  };
  t.after(async () => {
    for (const [key, value] of Object.entries({
      DATA_DIR: old.dir,
      STORAGE_DRIVER: old.driver,
      TRUST_DIR: old.trust,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(temporary, { recursive: true, force: true });
  });
  process.env.STORAGE_DRIVER = "file";
  process.env.TRUST_DIR = join(temporary, "trust");
  process.env.DATA_DIR = join(temporary, "identity");
  const identity = new Repository();
  await identity.init();
  process.env.DATA_DIR = join(temporary, "audit");
  const repo = new Repository();
  await repo.init();
  const bus = new MemoryBus();
  const audit = new AuditService(repo);
  await audit.start(bus);
  t.after(() => audit.onApplicationShutdown());

  await t.test(
    "relay copies a sealed identity row once despite both forms of replay",
    async () => {
      await identity.mutate("audit", (items) =>
        items.push({
          id: "identity-entry",
          version: 1,
          createdAt: at,
          updatedAt: at,
          organizationId: "B010",
          action: "LOGIN",
          resource: "users",
          recordId: "signer",
          requestId: "req1",
        }),
      );
      await new OutboxRelay(identity, bus, "identity").tick();
      const event = bus.published.find((item) => item.type === "audit.entry");
      assert.ok(event);
      await bus.publish(event);
      await bus.publish(newEvent(event));
      const listed = await audit.listEntries(auditor, { source: "identity" });
      assert.equal(listed.total, 1);
      assert.equal(listed.items[0].requestId, "req1");
      assert.equal(listed.items[0].action, "LOGIN");
      assert.equal(
        (await audit.listEntries(controller, { source: "identity" })).total,
        1,
      );
      assert.equal(
        (
          await audit.listEntries(
            { ...controller, organizationId: "B999" },
            { source: "identity" },
          )
        ).total,
        0,
      );
      await assert.rejects(
        audit.listEntries(auditor, { limit: -1 }),
        /INVALID_PAGINATION/,
      );
      await assert.rejects(
        audit.listEntries(auditor, { source: "other" }),
        /INVALID_OPTION/,
      );
      assert.equal(can("AUDITOR", "audit-entries:verify"), true);
      assert.equal(can("ADMIN_AUDITOR", "audit-entries:verify"), false);
      await identity.mutate("audit", (items) =>
        items.push({
          id: "failed-login",
          version: 1,
          createdAt: at,
          updatedAt: at,
          organizationId: "OPS",
          action: "REQUEST_FAILED",
          resource: "auth",
          recordId: "",
        }),
      );
      await new OutboxRelay(identity, bus, "identity").tick();
      assert.ok(
        (await audit.listEntries(auditor, { source: "identity" })).items.some(
          (entry) => entry.id === "failed-login",
        ),
      );
    },
  );

  await t.test(
    "an anchor matches before mutation and verification flags later content changes",
    async () => {
      const anchor = await audit.createAnchor();
      const head = anchor.heads.find((item) => item.source === "identity");
      assert.match(head.merkleRoot, /^[a-f0-9]{64}$/);
      const identityReport = async () =>
        (await audit.verify()).chains.find(
          (chain) => chain.source === "identity",
        );
      assert.equal((await identityReport()).anchor, "MATCH");
      await repo.mutate("audit-copies", (items) => {
        items[0].entry.action = "CORRUPTED";
      });
      assert.equal((await identityReport()).ok, false);
      assert.equal(
        (await identityReport()).firstBroken.problem,
        "CONTENT_CHANGED",
      );
      await assert.rejects(audit.createAnchor(), /AUDIT_CHAIN_INVALID/);
      await repo.mutate("audit-copies", (items) => {
        items.length = 0;
      });
      assert.equal((await identityReport()).anchor, "NOT_FOUND");
      assert.equal((await identityReport()).ok, false);
      await assert.rejects(audit.createAnchor(), /AUDIT_CHAIN_INVALID/);
    },
  );

  await t.test(
    "a bad audit entry parks after three attempts and the next event still executes",
    async () => {
      const bad = newEvent({
        type: "audit.entry",
        source: "identity",
        subject: { resource: "users", id: "bad" },
        data: {},
      });
      await bus.publish(bad);
      assert.equal((await bus.deadLetters("audit.all")).length, 1);
      const dead = (await audit.listDeadLetters({})).items[0];
      assert.equal(dead.eventId, bad.id);
      assert.equal(dead.attempts, 3);
      await assert.rejects(
        audit.replayDeadLetter(dead.id),
        /DLQ_REPLAY_UNAVAILABLE/,
      );
      await assert.rejects(
        audit.replayDeadLetter("absent"),
        /DLQ_MESSAGE_NOT_FOUND/,
      );

      const notify = newEvent({
        type: "signing.step_ready",
        source: "signing",
        organizationId: "B010",
        subject: { resource: "signing-sessions", id: "session1" },
        data: { signerId: signer.id },
      });
      await bus.publish(notify);
      await bus.publish(notify);
      const inbox = await audit.listNotifications(signer, {});
      assert.equal(inbox.total, 1);
      assert.equal(inbox.items[0].readAt, null);
      assert.equal((await audit.overview(signer)).unreadNotifications, 1);
      assert.equal((await audit.overview(admin)).deadLetters, 1);
      assert.equal((await audit.overview(signer)).deadLetters, null);
      assert.equal((await audit.listNotifications(controller, {})).total, 0);
      await assert.rejects(
        audit.readNotification(controller, notify.id),
        /NOTIFICATION_NOT_FOUND/,
      );
      const read = await audit.readNotification(signer, notify.id);
      assert.ok(read.readAt);
      assert.equal(
        (await audit.readNotification(signer, notify.id)).readAt,
        read.readAt,
      );
      assert.equal((await audit.overview(signer)).unreadNotifications, 0);
      assert.ok((await repo.list("notifications"))[0].simulatedEmailAt);
    },
  );
});
