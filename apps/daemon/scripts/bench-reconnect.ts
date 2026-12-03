import { join } from "node:path";
import { client, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { connectUnix } from "@cycle/client";
import { Daemon, listenUnix } from "../src/index.ts";
import { tempDir } from "../test/fake-ssh.ts";

const { dir, dispose } = await tempDir();
const path = join(dir, "d.sock");
const sessionId = "bench";
const count = 5000;
const ts = new Date().toISOString();
try {
  await Bun.write(
    join(dir, "index.json"),
    JSON.stringify({
      version: 1,
      sessions: {
        [sessionId]: {
          cwd: dir,
          agent: "bench",
          agentSessionId: sessionId,
          createdAt: ts,
          turnOpen: false,
          prompted: true,
        },
      },
    }),
  );
  await Bun.write(
    join(dir, "sessions", `${sessionId}.jsonl`),
    `${Array.from({ length: count }, (_, i) =>
      JSON.stringify({
        seq: i + 1,
        ts,
        kind: "update",
        data: {
          sessionUpdate: "agent_message_chunk",
          messageId: `reply-${i}`,
          content: { type: "text", text: "x".repeat(128) },
        },
      }),
    ).join("\n")}\n`,
  );
  const daemon = await Daemon.start({ dataDir: dir, agents: [] });
  const server = await listenUnix({ path, onConnection: ({ stream }) => daemon.accept(stream) });
  try {
    for (const behind of [0, 100, 1000]) {
      const times: number[] = [];
      for (let i = 0; i < 35; i++) {
        let chars = 0;
        const app = client({ name: "bench" }).onNotification(
          methods.client.session.update,
          ({ params }) => {
            if (
              params.update.sessionUpdate === "agent_message_chunk" &&
              params.update.content.type === "text"
            ) {
              chars += params.update.content.text.length;
            }
          },
        );
        const start = performance.now();
        const channel = await connectUnix(path);
        const conn = app.connect(channel.stream);
        try {
          await conn.agent.request(methods.agent.initialize, {
            protocolVersion: 2,
            info: { name: "bench", version: "0" },
          });
          await conn.agent.request(methods.agent.session.resume, {
            sessionId,
            cwd: dir,
            replayFrom: { type: "_cycle.seq", after: count - behind },
          });
          const elapsed = performance.now() - start;
          if (chars !== behind * 128)
            throw new Error(`expected ${behind * 128} chars, got ${chars}`);
          if (i >= 5) times.push(elapsed);
        } finally {
          conn.close();
          channel.close();
        }
      }
      times.sort((a, b) => a - b);
      console.log(
        JSON.stringify({ behind, samples: times.length, p50Ms: times[14], p95Ms: times[28] }),
      );
    }
  } finally {
    server.close();
    await daemon.close();
  }
} finally {
  await dispose();
}
