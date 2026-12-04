import {
  BadGatewayException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  canonical,
  ServiceClient,
  sha256,
  type ServiceName,
} from "@sc/nest-common";
import {
  createHash,
  createPublicKey,
  verify,
  type KeyObject,
} from "node:crypto";

export interface AnchorHead {
  source: ServiceName;
  seq: number;
  hash: string;
  merkleRoot?: string;
}

export interface AnchorProof {
  digestSha256: string;
  signature: string;
  algorithm: "Ed25519";
  keyId: string;
}

export interface AnchorSnapshot {
  id: string;
  createdAt: string;
  heads: AnchorHead[];
  attestation?: AnchorProof;
}

export type AttestationStatus =
  "UNSIGNED" | "VERIFIED" | "INVALID" | "UNAVAILABLE";
type KeyLookup = Map<string, Promise<KeyObject | null>>;
const DIGEST = /^[a-f0-9]{64}$/;
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;
const PATH = "/internal/audit/attestations";

export function anchorDigest({ id, createdAt, heads }: AnchorSnapshot) {
  return sha256(
    canonical({
      id,
      createdAt: new Date(createdAt).toISOString(),
      heads: heads
        .map(({ source, seq, hash, merkleRoot }) => ({
          source,
          seq,
          hash,
          merkleRoot,
        }))
        .sort((a, b) =>
          a.source < b.source ? -1 : a.source > b.source ? 1 : 0,
        ),
    }),
  );
}

export class AnchorAttestations {
  private readonly url = process.env.SIGNING_URL;
  private readonly key = process.env.AUDIT_SIGNING_KEY;
  private readonly signing = new ServiceClient("signing", this.url, {
    retries: 0,
  });

  private headers() {
    if (!this.key?.trim() || !this.url?.trim())
      throw new ServiceUnavailableException("AUDIT_ATTESTATION_UNAVAILABLE");
    return { "x-audit-key": this.key };
  }

  async attest(anchor: AnchorSnapshot) {
    if (!this.url && !this.key) return undefined;
    const digestSha256 = anchorDigest(anchor);
    const signed = await this.signing
      .post<Omit<AnchorProof, "digestSha256">>(PATH, {
        body: { digestSha256 },
        headers: this.headers(),
      })
      .catch(() => {
        throw new ServiceUnavailableException("AUDIT_ATTESTATION_UNAVAILABLE");
      });
    const proof = {
      digestSha256,
      signature: signed?.signature,
      algorithm: signed?.algorithm,
      keyId: signed?.keyId,
    };
    const status = await this.check(
      { ...anchor, attestation: proof },
      new Map(),
    );
    if (status === "UNAVAILABLE")
      throw new ServiceUnavailableException("AUDIT_ATTESTATION_UNAVAILABLE");
    if (status !== "VERIFIED")
      throw new BadGatewayException("AUDIT_ATTESTATION_INVALID");
    return proof;
  }

  async check(
    anchor: AnchorSnapshot,
    keys: KeyLookup,
  ): Promise<AttestationStatus> {
    const proof = anchor.attestation;
    if (proof === undefined) return "UNSIGNED";
    let digest: string;
    try {
      digest = anchorDigest(anchor);
    } catch {
      return "INVALID";
    }
    if (
      proof?.algorithm !== "Ed25519" ||
      typeof proof.signature !== "string" ||
      !SIGNATURE.test(proof.signature) ||
      typeof proof.keyId !== "string" ||
      !DIGEST.test(proof.keyId) ||
      proof.digestSha256 !== digest
    )
      return "INVALID";
    const signature = Buffer.from(proof.signature, "base64");
    if (signature.toString("base64") !== proof.signature) return "INVALID";

    let lookup = keys.get(proof.keyId);
    if (!lookup) {
      lookup = this.publicKey(proof.keyId);
      keys.set(proof.keyId, lookup);
    }
    try {
      const key = await lookup;
      return key && verify(null, Buffer.from(digest, "hex"), key, signature)
        ? "VERIFIED"
        : "INVALID";
    } catch {
      return "UNAVAILABLE";
    }
  }

  private async publicKey(keyId: string) {
    const payload = await this.signing.get<{
      keyId: string;
      algorithm: string;
      publicKeyPem: string;
    }>(`${PATH}/keys/${keyId}`, { headers: this.headers() });
    if (payload?.keyId !== keyId || payload.algorithm !== "Ed25519")
      return null;
    try {
      const key = createPublicKey(payload.publicKeyPem);
      if (key.asymmetricKeyType !== "ed25519") return null;
      const fingerprint = createHash("sha256")
        .update(key.export({ type: "spki", format: "der" }))
        .digest("hex");
      return fingerprint === keyId ? key : null;
    } catch {
      return null;
    }
  }
}
