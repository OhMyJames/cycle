// The cloud gateway credential (docs/protocol.md §18): `<dataDir>/gateway.json`, mode 0600, one per machine. The token
// is written and read back only inside the daemon; `readStatus` strips it, and nothing here logs a value or the file.
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type GatewaySetParams, GatewaySetParamsSchema, type GatewayStatus } from "@cycle/protocol";
import { secureConfigFile } from "./config.ts";
import { gatewayPath } from "./data-dir.ts";

export type StoredGatewayCredential = {
  version: 1;
  baseUrl: string;
  token: string;
  userId: string;
  email?: string | undefined;
  label: string;
  updatedAt: string;
};

export type GatewayCredentialChange = "set" | "clear";

type GatewayCredentialListener = (
  event: GatewayCredentialChange,
  credential?: StoredGatewayCredential,
) => void;

export class GatewayCredentialStore {
  /** Changes run one after another. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<GatewayCredentialListener>();

  constructor(readonly dataDir: string) {}

  /** Notified synchronously after `set()` writes `gateway.json` or `clear()` removes it. */
  onChange(listener: GatewayCredentialListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The whole credential, for the daemon's own later use; never given to a client. Undefined when none or unreadable. */
  async readCredential(): Promise<StoredGatewayCredential | undefined> {
    const path = gatewayPath(this.dataDir);
    try {
      await secureConfigFile(path);
      const raw: unknown = JSON.parse(await Bun.file(path).text());
      if (typeof raw !== "object" || raw === null) return undefined;
      const record = raw as Record<string, unknown>;
      const set = GatewaySetParamsSchema.safeParse(record);
      if (!set.success || record.version !== 1 || typeof record.updatedAt !== "string")
        return undefined;
      return {
        version: 1,
        ...set.data,
        ...(set.data.email === undefined ? {} : { email: set.data.email }),
        updatedAt: record.updatedAt,
      };
    } catch {
      return undefined;
    }
  }

  async readStatus(): Promise<GatewayStatus> {
    const credential = await this.readCredential();
    if (credential === undefined) return { configured: false };
    return {
      configured: true,
      baseUrl: credential.baseUrl,
      userId: credential.userId,
      ...(credential.email === undefined ? {} : { email: credential.email }),
      label: credential.label,
      updatedAt: credential.updatedAt,
    };
  }

  /** Writes the credential whole to a temporary file (0600) and renames it into place. Input is the parsed params. */
  set(input: GatewaySetParams): Promise<void> {
    return this.enqueue(async () => {
      const path = gatewayPath(this.dataDir);
      const stored: StoredGatewayCredential = {
        version: 1,
        ...input,
        updatedAt: new Date().toISOString(),
      };
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${process.pid}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
        await chmod(temporary, 0o600);
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      this.notify("set", stored);
    });
  }

  /** Removes the file; none is already removed. */
  clear(): Promise<void> {
    return this.enqueue(async () => {
      await rm(gatewayPath(this.dataDir), { force: true });
      this.notify("clear");
    });
  }

  private notify(event: GatewayCredentialChange, credential?: StoredGatewayCredential): void {
    for (const listener of [...this.listeners]) listener(event, credential);
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const run = this.queue.then(job);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
