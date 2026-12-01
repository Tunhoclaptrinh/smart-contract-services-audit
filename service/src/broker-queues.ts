// The event bus exposes operations on a named queue. The management API supplies
// the queue names in the same virtual host, including queues owned by other services.
export const AUDIT_QUEUE = "audit.all";

interface BrokerQueue {
  name: string;
  messages?: number;
}

export async function brokerQueues(): Promise<BrokerQueue[]> {
  if (!process.env.BUS_URL)
    return [{ name: AUDIT_QUEUE }, { name: AUDIT_QUEUE + ".dlq" }];

  const bus = new URL(process.env.BUS_URL);
  const management = new URL(
    process.env.AUDIT_RABBITMQ_MANAGEMENT_URL ??
      "http://" + bus.hostname + ":15672",
  );
  const vhost = decodeURIComponent(bus.pathname.slice(1)) || "/";
  const endpoint = new URL(
    "/api/queues/" + encodeURIComponent(vhost),
    management,
  );
  const authorization =
    "Basic " +
    Buffer.from(
      decodeURIComponent(bus.username) + ":" + decodeURIComponent(bus.password),
    ).toString("base64");
  const queues: BrokerQueue[] = [];
  endpoint.searchParams.set("pagination", "true");
  endpoint.searchParams.set("page_size", "100");
  for (let page = 1; ; page++) {
    endpoint.searchParams.set("page", String(page));
    const response = await fetch(endpoint, {
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(4000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("RabbitMQ queue catalogue unavailable");
    const data = (await response.json()) as {
      items?: BrokerQueue[];
      page_count?: number;
    };
    if (!Array.isArray(data.items) || !Number.isSafeInteger(data.page_count))
      throw new Error("Invalid RabbitMQ queue catalogue");
    for (const { name, messages } of data.items) {
      if (typeof name !== "string")
        throw new Error("Invalid RabbitMQ queue name");
      queues.push({
        name,
        messages: Number.isSafeInteger(messages) ? messages : undefined,
      });
    }
    if (page >= data.page_count!) return queues;
  }
}
