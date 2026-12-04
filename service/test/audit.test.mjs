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
  await audit.start(bus, async () =>
    [
      "audit.all",
      "audit.all.dlq",
      "execution.contracts",
      "execution.contracts.dlq",
    ].map((name) => ({ name })),
  );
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
      assert.equal((await audit.replayDeadLetter(dead.id)).queue, "audit.all");
      await assert.rejects(
        audit.replayDeadLetter("absent"),
        /DLQ_MESSAGE_NOT_FOUND/,
      );

      const notify = newEvent({
        type: "signing.step_ready",
        source: "signing",
        organizationId: "B010",
        subject: { resource: "signing-sessions", id: "session1" },
        data: {
          signerId: "ignored",
          recipientIds: [signer.id, "another-signer", signer.id],
        },
      });
      await bus.publish(notify);
      await bus.publish(notify);
      await bus.publish(newEvent({ ...notify, data: { signerId: signer.id } }));
      assert.equal(
        (await audit.listNotifications({ ...signer, id: "another-signer" }, {}))
          .total,
        1,
      );
      assert.equal(
        (await audit.listNotifications({ ...signer, id: "ignored" }, {})).total,
        0,
      );
      const inbox = await audit.listNotifications(signer, {});
      assert.equal(inbox.total, 1);
      assert.equal(inbox.items[0].readAt, null);
      assert.equal((await audit.overview(signer)).unreadNotifications, 1);
      assert.equal((await audit.overview(admin)).deadLetters, 1);
      assert.equal((await audit.overview(signer)).deadLetters, null);
      assert.equal((await audit.listNotifications(controller, {})).total, 0);
      await assert.rejects(
        audit.readNotification(controller, inbox.items[0].id),
        /NOTIFICATION_NOT_FOUND/,
      );
      const read = await audit.readNotification(signer, inbox.items[0].id);
      assert.ok(read.readAt);
      assert.equal(
        (await audit.readNotification(signer, inbox.items[0].id)).readAt,
        read.readAt,
      );
      assert.equal((await audit.overview(signer)).unreadNotifications, 0);
      assert.ok((await repo.list("notifications"))[0].simulatedEmailAt);
    },
  );
  await t.test(
    "records decision events on the local chain and exports only the filtered digest",
    async () => {
      const evaluated = newEvent({
        type: "decision.made",
        source: "decision",
        organizationId: "B010",
        subject: { resource: "evaluations", id: "=1+1" },
        data: {
          recipientIds: [controller.id, controller.id],
          payableVnd: "90123456789",
        },
      });
      const published = newEvent({
        type: "rule_set.published",
        source: "decision",
        organizationId: "B999",
        subject: { resource: "rule-sets", id: "rules-v2" },
        data: { ruleSetId: "rules-v2", version: "2" },
      });
      await bus.publish(evaluated);
      await bus.publish(published);
      await repo.mutate("processed-messages", (items) => {
        const index = items.findIndex(
          ({ id }) => id === `audit.all:${evaluated.id}`,
        );
        assert.notEqual(index, -1);
        items.splice(index, 1);
      });
      await bus.publish(evaluated);
      const journal = (await audit.listEntries(auditor, { source: "audit" }))
        .items;
      for (const event of [evaluated, published]) {
        const matches = journal.filter(({ id }) => id === `event:${event.id}`);
        assert.equal(matches.length, 1);
        assert.equal(matches[0].action, event.type);
        assert.equal(matches[0].eventSource, "decision");
      }
      const scoped = (await audit.listEntries(controller, { source: "audit" }))
        .items;
      assert.ok(scoped.some(({ id }) => id === `event:${evaluated.id}`));
      assert.ok(!scoped.some(({ id }) => id === `event:${published.id}`));
      assert.deepEqual(
        (await audit.listNotifications(controller, {})).items.map(
          ({ type }) => type,
        ),
        ["decision.made"],
      );
      assert.equal(
        (await audit.verify()).chains.find(({ source }) => source === "audit")
          .ok,
        true,
      );
      const csv = await audit.exportEntries(auditor, "audit");
      assert.match(csv, /decision\.made,evaluations,'=1\+1/);
      assert.match(csv, /rule_set\.published/);
      assert.doesNotMatch(csv, /90123456789/);
      assert.ok(
        chassis
          .parseCsv(csv)
          .slice(1)
          .every((columns) => columns[1] === "audit"),
      );
    },
  );

  await t.test(
    "audits decision hashes and payment outcomes without exporting payloads",
    async () => {
      const milestoneId = "contract-2026-01:2";
      const evaluationId = "evaluation-2026-01";
      const factsSha256 = "a".repeat(64);
      const decisionSha256 = "b".repeat(64);
      const paymentAmount = "9007199254740993";
      const decision = newEvent({
        type: "decision.made",
        source: "decision",
        organizationId: "B010",
        subject: { resource: "evaluations", id: evaluationId },
        data: {
          milestoneId,
          evaluationId,
          decision: "RELEASE",
          payableVnd: paymentAmount,
          penaltyVnd: "0",
          ruleSetVersion: "1.0.0",
          factsSha256,
          decisionSha256,
          recipientIds: [controller.id],
        },
      });
      const settled = newEvent({
        type: "payment.settled",
        source: "payment",
        organizationId: "B010",
        subject: { resource: "payments", id: "settled-order" },
        data: {
          milestoneId,
          orderId: "settled-order",
          amountVnd: paymentAmount,
          recipientIds: [controller.id, controller.id],
        },
      });
      const failed = newEvent({
        type: "payment.failed",
        source: "payment",
        organizationId: "B010",
        subject: { resource: "payments", id: "failed-order" },
        data: {
          milestoneId: "contract-2026-02:1",
          orderId: "failed-order",
          reason: "bank-fixture-rejection",
          recipientIds: [controller.id],
        },
      });
      const events = [decision, settled, failed].map((event) => ({
        ...event,
        requestId: `request-${event.subject.id}`,
      }));
      for (const event of events) {
        await bus.publish(event);
        await bus.publish(event);
      }

      const journal = (await audit.listEntries(auditor, { source: "audit" }))
        .items;
      const ownEntries = (
        await audit.listEntries(controller, { source: "audit" })
      ).items;
      const foreignEntries = (
        await audit.listEntries(
          { ...controller, organizationId: "B999" },
          { source: "audit" },
        )
      ).items;
      const recipient = (await audit.listNotifications(controller, {})).items;
      const outsider = (await audit.listNotifications(signer, {})).items;
      for (const event of events) {
        const id = `event:${event.id}`;
        const matches = journal.filter((entry) => entry.id === id);
        assert.equal(matches.length, 1);
        assert.equal(matches[0].action, event.type);
        assert.equal(matches[0].eventSource, event.source);
        assert.equal(matches[0].recordId, event.subject.id);
        assert.equal(matches[0].requestId, event.requestId);
        assert.ok(ownEntries.some((entry) => entry.id === id));
        assert.ok(!foreignEntries.some((entry) => entry.id === id));
        assert.equal(
          recipient.filter((item) => item.id === `${event.id}:${controller.id}`)
            .length,
          1,
          `${event.type} delivers exactly one notification after replay`,
        );
        assert.equal(
          outsider.some((item) => item.id === `${event.id}:${signer.id}`),
          false,
          `${event.type} skips a same-organization user outside recipientIds`,
        );
      }
      const csv = await audit.exportEntries(auditor, "audit");
      for (const event of events) {
        assert.ok(csv.includes(`event:${event.id}`));
      }
      for (const value of [
        factsSha256,
        decisionSha256,
        paymentAmount,
        failed.data.reason,
      ]) {
        assert.ok(!csv.includes(value));
      }
      assert.equal(
        (await audit.verify()).chains.find(({ source }) => source === "audit")
          .ok,
        true,
      );
    },
  );

  await t.test(
    "discovers execution DLQ and replays only to the original queue",
    async () => {
      let allowed = false;
      let processed = 0;
      await bus.subscribe(
        "execution.contracts",
        ["contract.activated"],
        async () => {
          if (!allowed) throw new Error("EXECUTION_UNAVAILABLE");
          processed++;
        },
      );
      const event = newEvent({
        type: "contract.activated",
        source: "signing",
        subject: { resource: "contracts", id: "test" },
        data: {},
      });
      await bus.publish(event);
      const entry = (await audit.listDeadLetters({})).items.find(
        (item) => item.queue === "execution.contracts",
      );
      assert.ok(entry?.replayable);
      assert.equal(entry.eventId, event.id);
      const published = bus.published.length;
      allowed = true;
      assert.equal(
        (await audit.replayDeadLetter(entry.id)).queue,
        "execution.contracts",
      );
      assert.equal(bus.published.length, published);
      assert.equal(processed, 1);
      assert.equal(
        (await audit.listDeadLetters({})).items.some(
          (row) => row.id === entry.id,
        ),
        false,
      );
    },
  );
});
