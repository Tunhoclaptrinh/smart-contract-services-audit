import { randomUUID } from "node:crypto";
import {
  AnchorAttestations,
  type AnchorSnapshot,
  type AnchorHead,
  type AttestationStatus,
} from "./anchor-attestations";
import { AUDIT_QUEUE, brokerQueues } from "./broker-queues";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnApplicationShutdown,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  auditDigest,
  canonical,
  chainHead,
  consume,
  createBus,
  entryHash,
  MAX_EXPORT,
  merkleRoot,
  scopeOf,
  parsePage,
  Repository,
  toCsv,
  verifyChain,
  type Actor,
  type EventBus,
  type EventEnvelope,
  type RecordEntity,
  type ServiceName,
} from "@sc/nest-common";

const SOURCES: readonly ServiceName[] = [
  "identity",
  "contract",
  "signing",
  "execution",
  "decision",
  "payment",
  "audit",
];
const HASH = /^[a-f0-9]{64}$/;

const COPY = "audit-copies";
const ANCHORS = "anchor-jobs";
const NOTIFICATIONS = "notifications";
const EXPORT_COLUMNS = [
  "id",
  "source",
  "eventSource",
  "seq",
  "action",
  "resource",
  "recordId",
  "createdAt",
  "requestId",
  "hash",
  "prevHash",
];

interface Copy extends RecordEntity {
  source: ServiceName;
  entry: RecordEntity;
}
interface Notification extends RecordEntity {
  recipientId: string;
  type: string;
  subject: EventEnvelope["subject"];
  readAt: string | null;
  simulatedEmailAt: string;
}
type Anchor = RecordEntity & AnchorSnapshot;

function anchorView({ id, createdAt, heads, attestation }: Anchor) {
  return { id, createdAt, heads, ...(attestation && { attestation }) };
}

function row(id: string, at = new Date().toISOString()): RecordEntity {
  return { id, version: 1, createdAt: at, updatedAt: at };
}

function page<T>(items: T[], query: Record<string, unknown>) {
  const { page, limit } = parsePage(query);
  return {
    items: items.slice((page - 1) * limit, page * limit),
    total: items.length,
    page,
    limit,
    totalPages: Math.ceil(items.length / limit),
  };
}

function newest(a: RecordEntity, b: RecordEntity) {
  return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

function validEntry(
  value: Record<string, unknown>,
  event: EventEnvelope,
): value is RecordEntity {
  return (
    ["id", "createdAt", "updatedAt", "action", "resource"].every(
      (key) => typeof value[key] === "string" && value[key] !== "",
    ) &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    typeof value.seq === "number" &&
    Number.isSafeInteger(value.seq) &&
    value.seq > 0 &&
    typeof value.version === "number" &&
    Number.isSafeInteger(value.version) &&
    typeof value.hash === "string" &&
    HASH.test(value.hash) &&
    typeof value.prevHash === "string" &&
    HASH.test(value.prevHash) &&
    value.resource === event.subject.resource &&
    (value.recordId === undefined || typeof value.recordId === "string") &&
    (value.recordId ?? value.id) === event.subject.id &&
    (value.organizationId ?? "OPS") === event.organizationId
  );
}

function publicNotification({
  id,
  type,
  subject,
  createdAt,
  readAt,
}: Notification) {
  return { id, type, subject, createdAt, readAt };
}

@Injectable()
export class AuditService implements OnApplicationShutdown {
  private bus?: EventBus;
  private readonly attestations = new AnchorAttestations();
  private readBrokerQueues = brokerQueues;
  constructor(@Inject(Repository) private readonly repo: Repository) {}

  async start(bus: EventBus = createBus(), readQueues = brokerQueues) {
    this.bus = bus;
    this.readBrokerQueues = readQueues;
    try {
      await consume(bus, this.repo, {
        queue: AUDIT_QUEUE,
        types: ["#"],
        handle: (event) => this.receive(event),
      });
    } catch (error) {
      await bus.close();
      throw error;
    }
  }

  async onApplicationShutdown() {
    await this.bus?.close();
  }

  private async receive(event: EventEnvelope) {
    if (!SOURCES.includes(event.source))
      throw new Error("INVALID_EVENT_SOURCE");
    if (event.type === "audit.entry") {
      // The local audit table already holds this service's chain. Copying it would feed the relay.
      if (event.source === "audit") return;
      const entry = event.data;
      if (
        event.version !== 1 ||
        !validEntry(entry, event) ||
        entryHash(entry) !== entry.hash
      )
        throw new Error("INVALID_AUDIT_ENTRY");
      const id = JSON.stringify([event.source, entry.id]);
      await this.repo.mutate(COPY, (items) => {
        const existing = (items as Copy[]).find((item) => item.id === id);
        if (existing) {
          if (canonical(existing.entry) !== canonical(entry))
            throw new Error("AUDIT_ENTRY_CONFLICT");
          return;
        }
        items.push({ ...row(id), source: event.source, entry } satisfies Copy);
      });
      return;
    }
    if (event.version !== 1) return;
    const recipients =
      event.data.recipientIds === undefined ? [] : event.data.recipientIds;
    if (
      !Array.isArray(recipients) ||
      recipients.some(
        (id) => typeof id !== "string" || id.trim() === "" || id.trim() !== id,
      )
    )
      throw new Error("INVALID_NOTIFICATION_RECIPIENT");
    if (!Number.isFinite(Date.parse(event.occurredAt)))
      throw new Error("INVALID_EVENT_DATE");
    await this.repo.transact(
      recipients.length ? ["audit", NOTIFICATIONS] : ["audit"],
      (tables) => {
        const auditId = `event:${event.id}`;
        if (!tables.audit.some(({ id }) => id === auditId)) {
          tables.audit.push({
            ...row(auditId, event.occurredAt),
            action: event.type,
            resource: event.subject.resource,
            recordId: event.subject.id,
            eventSource: event.source,
            organizationId: event.organizationId,
            requestId: event.requestId ?? null,
          });
        }
        for (const recipientId of new Set(recipients)) {
          const items = tables[NOTIFICATIONS];
          const id = event.id + ":" + recipientId;
          if (
            items.some(
              (item) =>
                item.id === id ||
                (item.id === event.id && item.recipientId === recipientId),
            )
          )
            continue;
          const entry: Notification = {
            ...row(id, event.occurredAt),
            recipientId,
            organizationId: event.organizationId,
            type: event.type,
            subject: event.subject,
            readAt: null,
            simulatedEmailAt: new Date().toISOString(),
          };
          items.push(entry);
        }
      },
    );
  }

  private async records(): Promise<Copy[]> {
    const [copies, local] = await Promise.all([
      this.repo.list(COPY),
      this.repo.list("audit"),
    ]);
    return [
      ...(copies as Copy[]),
      ...local.map((entry): Copy => ({
        ...row(entry.id, entry.createdAt),
        source: "audit",
        entry,
      })),
    ];
  }

  async listEntries(actor: Actor, query: Record<string, unknown>) {
    return page(await this.entryDigests(actor, query.source), query);
  }

  async exportEntries(actor: Actor, source?: unknown) {
    const exportScope = scopeOf(actor.role, "audit:export");
    if (!exportScope) throw new ForbiddenException("PERMISSION_DENIED");
    const entries = await this.entryDigests(
      actor,
      source,
      exportScope === "all",
    );
    if (entries.length > MAX_EXPORT)
      throw new PayloadTooLargeException("EXPORT_TOO_LARGE");
    return toCsv(EXPORT_COLUMNS, entries);
  }

  private async entryDigests(actor: Actor, filter: unknown, allowAll = true) {
    const scope = scopeOf(actor.role, "audit-entries:read");
    if (!scope) throw new ForbiddenException("PERMISSION_DENIED");
    if (filter !== undefined && !SOURCES.includes(filter as ServiceName))
      throw new BadRequestException("INVALID_OPTION");
    const items = (await this.records())
      .filter(
        ({ source, entry }) =>
          (filter === undefined || source === filter) &&
          ((allowAll && scope === "all") ||
            entry.organizationId === actor.organizationId) &&
          typeof entry.hash === "string",
      )
      .map(({ source, entry }) => ({
        ...auditDigest(entry),
        source,
        ...(typeof entry.eventSource === "string" && {
          eventSource: entry.eventSource,
        }),
        recordId:
          typeof entry.recordId === "string" ? entry.recordId : entry.id,
        requestId: typeof entry.requestId === "string" ? entry.requestId : null,
      }));
    return items.sort(newest);
  }

  private async chains() {
    const entries = await this.records();
    return SOURCES.map((source) => ({
      source,
      records: entries
        .filter((item) => item.source === source)
        .map((item) => item.entry),
    }));
  }

  private async witnesses() {
    const stored = (await this.repo.list(ANCHORS)) as Anchor[];
    const latest = new Map<ServiceName, { head: AnchorHead; anchor: Anchor }>();
    for (const anchor of stored.sort(newest))
      for (const head of anchor.heads) {
        const previous = latest.get(head.source);
        if (
          !previous ||
          (previous.anchor.attestation === undefined &&
            anchor.attestation !== undefined)
        )
          latest.set(head.source, { head, anchor });
      }
    const keys = new Map();
    const statuses = new Map<Anchor, Promise<AttestationStatus>>();
    return new Map(
      await Promise.all(
        [...latest].map(async ([source, { head, anchor }]) => {
          let verification = statuses.get(anchor);
          if (!verification) {
            verification = this.attestations.check(anchor, keys);
            statuses.set(anchor, verification);
          }
          return [source, { head, attestation: await verification }] as const;
        }),
      ),
    );
  }

  async verify() {
    const [chains, witnesses] = await Promise.all([
      this.chains(),
      this.witnesses(),
    ]);
    return {
      chains: chains.map(({ source, records }) => {
        const witness = witnesses.get(source);
        return this.verifySource(
          source,
          records,
          witness?.head,
          witness?.attestation,
        );
      }),
    };
  }

  private verifySource(
    source: ServiceName,
    records: RecordEntity[],
    witness?: AnchorHead,
    attestation: AttestationStatus | null = null,
  ) {
    const report = verifyChain(records, witness);
    return {
      source,
      ...report,
      attestation,
      ok:
        report.ok &&
        (report.anchor === null || report.anchor === "MATCH") &&
        attestation !== "INVALID" &&
        attestation !== "UNAVAILABLE",
    };
  }

  async listAnchors(query: Record<string, unknown>) {
    return page(
      ((await this.repo.list(ANCHORS)) as Anchor[])
        .sort(newest)
        .map(anchorView),
      query,
    );
  }

  async createAnchor() {
    const [chains, witnesses] = await Promise.all([
      this.chains(),
      this.witnesses(),
    ]);
    const heads = chains.flatMap(({ source, records }) => {
      const witness = witnesses.get(source);
      if (witness?.attestation === "UNAVAILABLE")
        throw new ServiceUnavailableException("AUDIT_ATTESTATION_UNAVAILABLE");
      if (
        !this.verifySource(source, records, witness?.head, witness?.attestation)
          .ok
      )
        throw new ConflictException("AUDIT_CHAIN_INVALID");
      const head = chainHead(records);
      if (!head) return [];
      const hashes = [...records]
        .sort((left, right) => Number(left.seq) - Number(right.seq))
        .map((entry) => String(entry.hash));
      return [
        {
          source,
          seq: Number(head.seq),
          hash: String(head.hash),
          merkleRoot: merkleRoot(hashes),
        },
      ];
    });
    if (!heads.length) throw new ConflictException("AUDIT_CHAIN_EMPTY");
    const anchor: Anchor = { ...row(randomUUID()), heads };
    const attestation = await this.attestations.attest(anchor);
    if (attestation) anchor.attestation = attestation;
    await this.repo.mutate(ANCHORS, (items) => {
      items.push(anchor);
    });
    return anchorView(anchor);
  }

  private ownNotifications(rows: RecordEntity[], actor: Actor) {
    return (rows as Notification[]).filter(
      (entry) => entry.recipientId === actor.id,
    );
  }

  async listNotifications(actor: Actor, query: Record<string, unknown>) {
    return page(
      this.ownNotifications(await this.repo.list(NOTIFICATIONS), actor)
        .sort(newest)
        .map(publicNotification),
      query,
    );
  }

  readNotification(actor: Actor, id: string) {
    return this.repo.mutate(NOTIFICATIONS, (items) => {
      const entry = this.ownNotifications(items, actor).find(
        (item) => item.id === id,
      );
      if (!entry) throw new NotFoundException("NOTIFICATION_NOT_FOUND");
      if (!entry.readAt) {
        entry.updatedAt = entry.readAt = new Date().toISOString();
        entry.version++;
      }
      return publicNotification(entry);
    });
  }

  async overview(actor: Actor) {
    const notifications = this.ownNotifications(
      await this.repo.list(NOTIFICATIONS),
      actor,
    );
    const visible = scopeOf(actor.role, "audit-entries:read");
    return {
      unreadNotifications: notifications.filter((item) => !item.readAt).length,
      auditEntries: visible
        ? (await this.listEntries(actor, { limit: 1 })).total
        : null,
      deadLetters: scopeOf(actor.role, "dlq:manage")
        ? await this.countDeadLetters()
        : null,
    };
  }

  private async queueCatalog() {
    try {
      return await this.readBrokerQueues();
    } catch {
      throw new ServiceUnavailableException("DLQ_BROKER_UNAVAILABLE");
    }
  }

  private async countDeadLetters() {
    const queues = (await this.queueCatalog()).filter(({ name }) =>
      name.endsWith(".dlq"),
    );
    const counts = await Promise.all(
      queues.map(
        async ({ name, messages }) =>
          messages ??
          (
            await this.brokerCall((bus) =>
              bus.listDead(name.slice(0, -4), 1000),
            )
          ).length,
      ),
    );
    return counts.reduce((total, count) => total + count, 0);
  }

  private async brokerCall<T>(operation: (bus: EventBus) => Promise<T>) {
    if (!this.bus)
      throw new ServiceUnavailableException("DLQ_BROKER_UNAVAILABLE");
    try {
      return await operation(this.bus);
    } catch {
      throw new ServiceUnavailableException("DLQ_BROKER_UNAVAILABLE");
    }
  }

  async listDeadLetters(query: Record<string, unknown>) {
    parsePage(query);
    const catalog = await this.queueCatalog();
    const names = new Set(catalog.map(({ name }) => name));
    const deadQueues = catalog.filter(({ name }) => name.endsWith(".dlq"));
    const items = [];
    for (const { name } of deadQueues) {
      const queue = name.slice(0, -4);
      const entries = await this.brokerCall((bus) => bus.listDead(queue, 1000));
      for (const [index, entry] of entries.entries()) {
        items.push({
          id: JSON.stringify(
            entry.id ? [queue, entry.id] : [queue, null, index],
          ),
          queue,
          eventId: entry.id || null,
          eventType: entry.type,
          attempts: entry.attempts,
          parkedAt: null,
          replayable: Boolean(entry.id) && names.has(queue),
        });
      }
    }
    return {
      ...page(items, query),
      truncated: deadQueues.some(({ messages }) => (messages ?? 0) > 1000),
    };
  }

  async replayDeadLetter(id: string) {
    let queue: string;
    let message: string;
    try {
      const key: unknown = JSON.parse(id);
      if (
        !Array.isArray(key) ||
        key.length !== 2 ||
        key.some((part) => typeof part !== "string" || !part)
      )
        throw new Error("Invalid DLQ identifier");
      [queue, message] = key;
    } catch {
      throw new NotFoundException("DLQ_MESSAGE_NOT_FOUND");
    }
    const names = new Set((await this.queueCatalog()).map(({ name }) => name));
    if (!names.has(queue + ".dlq"))
      throw new NotFoundException("DLQ_MESSAGE_NOT_FOUND");
    if (!names.has(queue))
      throw new ConflictException("DLQ_MESSAGE_NOT_REPLAYABLE");
    const found = await this.brokerCall((bus) =>
      bus.replayDead(queue, message),
    );
    if (!found) throw new NotFoundException("DLQ_MESSAGE_NOT_FOUND");
    return { id, queue };
  }
}
