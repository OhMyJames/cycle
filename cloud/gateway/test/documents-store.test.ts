import { describe, expect, spyOn, test } from "bun:test";
import {
  buildDocumentObjectKey,
  createS3ObjectStoreFromEnv,
  MemoryObjectStore,
  ObjectStoreError,
  S3ObjectStore,
} from "../src/documents-objects.ts";

const ACCESS_KEY = "AKIA_TEST_ACCESS_KEY_987654321";
const SECRET_KEY = "SECRET_TEST_VALUE_abc+def/123=xyz";
const SESSION_TOKEN = "SESSION_TOKEN_TEST_999888777";

function startMockS3Server(handlers?: {
  onRequest?: (req: Request, path: string) => Response | undefined;
}) {
  const objects = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; contentType: string; etag: string }
  >();
  const requests: { method: string; path: string }[] = [];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname });
      const custom = handlers?.onRequest?.(req, url.pathname);
      if (custom) return custom;

      const key = url.pathname.replace(/^\/+/, "");
      if (req.method === "PUT") {
        const bytes = new Uint8Array(await req.arrayBuffer());
        const contentType = req.headers.get("content-type") ?? "application/octet-stream";
        const etag = `"etag-${bytes.byteLength}"`;
        objects.set(key, { bytes, contentType, etag });
        return new Response(null, { status: 200, headers: { ETag: etag } });
      }
      if (req.method === "HEAD") {
        const hit = objects.get(key);
        if (!hit) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Length": String(hit.bytes.byteLength),
            "Content-Type": hit.contentType,
            ETag: hit.etag,
          },
        });
      }
      if (req.method === "GET") {
        const hit = objects.get(key);
        if (!hit) {
          return new Response(
            "<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>",
            { status: 404, headers: { "Content-Type": "application/xml" } },
          );
        }
        return new Response(hit.bytes, {
          status: 200,
          headers: { "Content-Type": hit.contentType, ETag: hit.etag },
        });
      }
      return new Response(null, { status: 405 });
    },
  });

  return {
    endpoint: server.url.toString().replace(/\/$/, ""),
    objects,
    requests,
    stop: () => server.stop(true),
  };
}

function assertNoSecrets(text: string) {
  expect(text).not.toContain(ACCESS_KEY);
  expect(text).not.toContain(SECRET_KEY);
  expect(text).not.toContain(SESSION_TOKEN);
  expect(text).not.toContain(encodeURIComponent(SECRET_KEY));
  expect(text).not.toContain(encodeURIComponent(SESSION_TOKEN));
}

describe("buildDocumentObjectKey", () => {
  test("builds key strictly from projectKey, documentId, and version", () => {
    expect(buildDocumentObjectKey("cycle", "doc_abc-123", 1)).toBe("docs/cycle/doc_abc-123/v1");
    expect(buildDocumentObjectKey("proj.1", "AbCdEf0123_-", 42)).toBe(
      "docs/proj.1/AbCdEf0123_-/v42",
    );
  });

  test("rejects invalid projectKey, documentId, or version", () => {
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a..b/c", "has space", "line\nbreak"]) {
      expect(() => buildDocumentObjectKey(bad, "doc1", 1)).toThrow();
      expect(() => buildDocumentObjectKey("proj", bad, 1)).toThrow();
    }
    for (const badVer of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildDocumentObjectKey("proj", "doc1", badVer)).toThrow();
    }
  });

  test("user-supplied document paths never appear in generated object keys", () => {
    const userPath = "notes/2026/secret-plan.md";
    const key = buildDocumentObjectKey("cycle", "opaqueId123", 3);
    expect(key).toBe("docs/cycle/opaqueId123/v3");
    expect(key).not.toContain(userPath);
    expect(key).not.toContain("secret-plan");
    expect(key).not.toContain(".md");
  });
});

describe("MemoryObjectStore", () => {
  test("put, get, head round-trip and defensive copies", async () => {
    const store = new MemoryObjectStore();
    const key = buildDocumentObjectKey("cycle", "doc1", 1);

    expect(await store.get(key)).toBeNull();
    expect(await store.head(key)).toBeNull();

    const payload = new Uint8Array([0, 1, 2, 255]);
    await store.put(key, payload, { contentType: "application/octet-stream" });
    payload[0] = 99;

    const got = await store.get(key);
    expect(got).toEqual(new Uint8Array([0, 1, 2, 255]));
    if (got) got[1] = 88;
    expect(await store.get(key)).toEqual(new Uint8Array([0, 1, 2, 255]));

    const head = await store.head(key);
    expect(head).not.toBeNull();
    expect(head?.size).toBe(4);
    expect(head?.contentType).toBe("application/octet-stream");
    expect(store.keys()).toEqual([key]);
  });

  test("supports empty byte payloads", async () => {
    const store = new MemoryObjectStore();
    const key = buildDocumentObjectKey("cycle", "emptyDoc", 1);
    await store.put(key, new Uint8Array(0));
    expect(await store.get(key)).toEqual(new Uint8Array(0));
    expect((await store.head(key))?.size).toBe(0);
  });
});

describe("S3ObjectStore", () => {
  test("put, get, head round-trip and 404 returns null", async () => {
    const mock = startMockS3Server();
    try {
      const store = new S3ObjectStore({
        bucket: "cycle-docs",
        endpoint: mock.endpoint,
        region: "us-east-1",
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
      });

      const key = buildDocumentObjectKey("cycle", "opaqueDoc99", 1);
      expect(await store.get(key)).toBeNull();
      expect(await store.head(key)).toBeNull();

      const body = new TextEncoder().encode("# Spec\nhello world");
      await store.put(key, body, { contentType: "text/markdown" });

      expect(await store.get(key)).toEqual(body);
      const head = await store.head(key);
      expect(head).not.toBeNull();
      expect(head?.size).toBe(body.byteLength);
      expect(head?.contentType).toBe("text/markdown");

      for (const req of mock.requests) {
        expect(req.path).toBe(`/cycle-docs/${key}`);
      }
    } finally {
      mock.stop();
    }
  });

  test("throws ObjectStoreError on S3 failure and unreachable endpoint", async () => {
    const mock = startMockS3Server({
      onRequest() {
        return new Response("upstream unavailable", { status: 503 });
      },
    });
    try {
      const store = new S3ObjectStore({
        bucket: "cycle-docs",
        endpoint: mock.endpoint,
        region: "us-east-1",
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
      });
      const key = buildDocumentObjectKey("cycle", "docErr", 1);
      await expect(store.put(key, new Uint8Array([1, 2]))).rejects.toBeInstanceOf(ObjectStoreError);
      await expect(store.get(key)).rejects.toBeInstanceOf(ObjectStoreError);
      await expect(store.head(key)).rejects.toBeInstanceOf(ObjectStoreError);
    } finally {
      mock.stop();
    }

    const unreachable = new S3ObjectStore({
      bucket: "cycle-docs",
      endpoint: "http://127.0.0.1:1",
      region: "us-east-1",
      accessKeyId: ACCESS_KEY,
      secretAccessKey: SECRET_KEY,
    });
    await expect(
      unreachable.put(buildDocumentObjectKey("cycle", "docDead", 1), new Uint8Array([1])),
    ).rejects.toBeInstanceOf(ObjectStoreError);
  });

  test("credentials never appear in errors, serialized store, or console logs", async () => {
    const mock = startMockS3Server({
      onRequest() {
        return new Response(
          `<Error><Code>SignatureDoesNotMatch</Code><Message>bad ${ACCESS_KEY} ${SECRET_KEY} ${encodeURIComponent(SECRET_KEY)} ${SESSION_TOKEN} Credential=${ACCESS_KEY}/20261208/us-east-1/s3/aws4_request Signature=deadbeef1234</Message></Error>`,
          { status: 403, headers: { "Content-Type": "application/xml" } },
        );
      },
    });

    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    try {
      const store = createS3ObjectStoreFromEnv(
        {
          bucket: "cycle-docs",
          endpoint: mock.endpoint,
          region: "us-east-1",
          accessKeyIdEnv: "TEST_DOCS_KEY_ID",
          secretAccessKeyEnv: "TEST_DOCS_SECRET_KEY",
          sessionTokenEnv: "TEST_DOCS_SESSION_TOKEN",
        },
        {
          TEST_DOCS_KEY_ID: ACCESS_KEY,
          TEST_DOCS_SECRET_KEY: SECRET_KEY,
          TEST_DOCS_SESSION_TOKEN: SESSION_TOKEN,
        },
      );

      assertNoSecrets(JSON.stringify(store));
      assertNoSecrets(String(store));
      assertNoSecrets(Bun.inspect(store));
      expect(Object.keys(store)).toEqual([]);

      const key = buildDocumentObjectKey("cycle", "docSecret", 1);
      for (const op of [
        () => store.put(key, new Uint8Array([1])),
        () => store.get(key),
        () => store.head(key),
      ]) {
        let caught: unknown;
        try {
          await op();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ObjectStoreError);
        const err = caught as ObjectStoreError;
        assertNoSecrets(err.message);
        assertNoSecrets(err.stack ?? "");
        assertNoSecrets(String(err));
        assertNoSecrets(JSON.stringify(err));
        assertNoSecrets(Bun.inspect(err));
        expect(err.message).not.toContain("deadbeef1234");
      }

      const logged = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .flat()
        .map((v) => String(v))
        .join("\n");
      assertNoSecrets(logged);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      mock.stop();
    }
  });

  test("createS3ObjectStoreFromEnv validates required env vars without leaking present secrets", () => {
    let caught: unknown;
    try {
      createS3ObjectStoreFromEnv(
        {
          bucket: "cycle-docs",
          accessKeyIdEnv: "CUSTOM_KEY_ID",
          secretAccessKeyEnv: "CUSTOM_SECRET_KEY",
        },
        { CUSTOM_KEY_ID: ACCESS_KEY },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toContain("CUSTOM_SECRET_KEY");
    assertNoSecrets(msg);

    expect(() =>
      createS3ObjectStoreFromEnv(
        { bucket: "  " },
        {
          CYCLE_GATEWAY_DOCS_S3_ACCESS_KEY_ID: ACCESS_KEY,
          CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY: SECRET_KEY,
        },
      ),
    ).toThrow(/bucket/i);
  });
});
