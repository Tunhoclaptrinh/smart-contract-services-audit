import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  auditDigest,
  canonical,
  chainHead,
  consume,
  createBus,
  entryHash,
  MAX_ATTEMPTS,
  merkleRoot,
  scopeOf,
  parsePage,
  Repository,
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
const QUEUE = "audit.all";
const COPY = "audit-copies";
const ANCHORS = "anchor-jobs";
const NOTIFICATIONS = "notifications";
const DEAD = "dlq";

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
export interface AnchorHead {
  source: ServiceName;
  seq: number;
  hash: string;
  merkleRoot?: string;
}
interface Anchor extends RecordEntity {
  heads: AnchorHead[];
}
interface DeadLetter extends RecordEntity {
  queue: string;
  eventId: string;
  eventType: string;
  attempts: number;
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
  constructor(@Inject(Repository) private readonly repo: Repository) {}

  async start(bus: EventBus = createBus()) {
    this.bus = bus;
    try {
      await consume(bus, this.repo, {
        queue: QUEUE,
        types: ["#"],
        handle: async (event, attempt) => {
          try {
            await this.receive(event);
          } catch (error) {
            if (attempt === MAX_ATTEMPTS)
              await this.recordDeadLetter(event, attempt);
            throw error;
          }
        },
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
    // signing.step_ready v1 is the shared event that identifies a person directly.
    if (
      event.type !== "signing.step_ready" ||
      event.source !== "signing" ||
      event.version !== 1
    )
      return;
    const recipientId = event.data.signerId;
    if (typeof recipientId !== "string" || !recipientId.trim())
      throw new Error("INVALID_NOTIFICATION_RECIPIENT");
    if (!Number.isFinite(Date.parse(event.occurredAt)))
      throw new Error("INVALID_EVENT_DATE");
    await this.repo.mutate(NOTIFICATIONS, (items) => {
      if (items.some((item) => item.id === event.id)) return;
      const entry: Notification = {
        ...row(event.id, event.occurredAt),
        recipientId,
        organizationId: event.organizationId,
        type: event.type,
        subject: event.subject,
        readAt: null,
        simulatedEmailAt: new Date().toISOString(),
      };
      items.push(entry);
    });
  }

  private async recordDeadLetter(event: EventEnvelope, attempts: number) {
    const id = JSON.stringify([QUEUE, event.id]);
    await this.repo.mutate(DEAD, (items) => {
      if (!items.some((item) => item.id === id))
        items.push({
          ...row(id),
          queue: QUEUE,
          eventId: event.id,
          eventType: event.type,
          attempts,
        } satisfies DeadLetter);
    });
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
    const scope = scopeOf(actor.role, "audit-entries:read");
    if (!scope) throw new ForbiddenException("PERMISSION_DENIED");
    if (
      query.source !== undefined &&
      !SOURCES.includes(query.source as ServiceName)
    )
      throw new BadRequestException("INVALID_OPTION");
    const items = (await this.records())
      .filter(
        ({ source, entry }) =>
          (!query.source || source === query.source) &&
          (scope === "all" || entry.organizationId === actor.organizationId) &&
          typeof entry.hash === "string",
      )
      .map(({ source, entry }) => ({
        ...auditDigest(entry),
        source,
        recordId:
          typeof entry.recordId === "string" ? entry.recordId : entry.id,
        requestId: typeof entry.requestId === "string" ? entry.requestId : null,
      }));
    return page(items.sort(newest), query);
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
    const latest = new Map<ServiceName, AnchorHead>();
    for (const anchor of stored.sort(newest))
      for (const head of anchor.heads)
        if (!latest.has(head.source)) latest.set(head.source, head);
    return latest;
  }

  async verify() {
    const [chains, witnesses] = await Promise.all([
      this.chains(),
      this.witnesses(),
    ]);
    return {
      chains: chains.map(({ source, records }) =>
        this.verifySource(source, records, witnesses.get(source)),
      ),
    };
  }

  private verifySource(
    source: ServiceName,
    records: RecordEntity[],
    witness?: AnchorHead,
  ) {
    const report = verifyChain(records, witness);
    return {
      source,
      ...report,
      ok: report.ok && (report.anchor === null || report.anchor === "MATCH"),
    };
  }

  async listAnchors(query: Record<string, unknown>) {
    return page(
      ((await this.repo.list(ANCHORS)) as Anchor[])
        .sort(newest)
        .map(({ id, createdAt, heads }) => ({ id, createdAt, heads })),
      query,
    );
  }

  async createAnchor() {
    const [chains, witnesses] = await Promise.all([
      this.chains(),
      this.witnesses(),
    ]);
    const heads = chains.flatMap(({ source, records }) => {
      if (!this.verifySource(source, records, witnesses.get(source)).ok)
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
    await this.repo.mutate(ANCHORS, (items) => {
      items.push(anchor);
    });
    return { id: anchor.id, createdAt: anchor.createdAt, heads };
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
        ? (await this.repo.list(DEAD)).length
        : null,
    };
  }

  async listDeadLetters(query: Record<string, unknown>) {
    return page(
      ((await this.repo.list(DEAD)) as DeadLetter[])
        .sort(newest)
        .map(({ id, queue, eventId, eventType, attempts, createdAt }) => ({
          id,
          queue,
          eventId,
          eventType,
          attempts,
          parkedAt: createdAt,
          replayable: false,
        })),
      query,
    );
  }

  async replayDeadLetter(id: string): Promise<never> {
    if (!(await this.repo.list(DEAD)).some((item) => item.id === id))
      throw new NotFoundException("DLQ_MESSAGE_NOT_FOUND");
    throw new ServiceUnavailableException("DLQ_REPLAY_UNAVAILABLE");
  }
}
