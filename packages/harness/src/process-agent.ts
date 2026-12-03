import { ndJsonStream } from "@agentclientprotocol/sdk/experimental/v2";
import type { PromptCapabilities } from "@cycle/protocol";
import type {
  AgentDefinition,
  AgentTarget,
  HarnessProviderModel,
  LaunchContext,
} from "./agents.ts";
import type { Logger } from "./logger.ts";
import type { PluginProvider } from "./plugins.ts";
import type { AgentSetupProvider } from "./setup.ts";

export type ProcessAgentOptions = {
  id: string;
  name: string;
  configSchema?: Record<string, unknown>;
  newSession?: Record<string, string>;
  promptCapabilities?: PromptCapabilities;
  steer?: boolean;
  sessionPlugins?: boolean;
  worktreeTools?: boolean;
  command?: string[] | undefined;
  inProcess?: ((context: LaunchContext) => Promise<AgentTarget>) | undefined;
  env: Record<string, string> | ((context: LaunchContext) => Record<string, string>);
  cwd?: string;
  available?: () => boolean | Promise<boolean>;
  providerModels?: () => HarnessProviderModel[];
  maxAhead?: number | (() => number | undefined);
  standby?: boolean;
  usesLoopRole?: boolean;
  plugins?: PluginProvider;
  setup?: AgentSetupProvider;
  sessionArtifactDir?: (agentSessionId: string) => string | undefined;
  log?: Logger;
};

const STDERR_LINES = 200;

const eachLine = async (stream: ReadableStream<Uint8Array>, line: (text: string) => void) => {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });
    let at = rest.indexOf("\n");
    while (at !== -1) {
      line(rest.slice(0, at));
      rest = rest.slice(at + 1);
      at = rest.indexOf("\n");
    }
  }
  if (rest !== "") line(rest);
};

export const processAgent = (options: ProcessAgentOptions): AgentDefinition => ({
  id: options.id,
  name: options.name,
  configSchema: options.configSchema ?? { type: "object", properties: {} },
  ...(options.newSession !== undefined ? { newSession: options.newSession } : {}),
  ...(options.promptCapabilities !== undefined
    ? { promptCapabilities: options.promptCapabilities }
    : {}),
  ...(options.steer === true ? { steer: true } : {}),
  ...(options.sessionPlugins === true ? { sessionPlugins: true } : {}),
  ...(options.worktreeTools === true ? { worktreeTools: true } : {}),
  ...(options.providerModels !== undefined ? { providerModels: options.providerModels } : {}),
  ...(options.available !== undefined ? { available: options.available } : {}),
  ...(options.maxAhead !== undefined ? { maxAhead: options.maxAhead } : {}),
  ...(options.standby === true ? { standby: true } : {}),
  ...(options.usesLoopRole === true ? { usesLoopRole: true } : {}),
  ...(options.plugins !== undefined ? { plugins: options.plugins } : {}),
  ...(options.setup !== undefined ? { setup: options.setup } : {}),
  ...(options.sessionArtifactDir !== undefined
    ? { sessionArtifactDir: options.sessionArtifactDir }
    : {}),
  launch: async (context = { sessionId: "", sessionEnv: {} }) => {
    if (options.command === undefined) {
      if (options.inProcess === undefined) {
        throw new Error(`Agent ${options.id} requires either command or inProcess launch`);
      }
      return options.inProcess(context);
    }
    const env = typeof options.env === "function" ? options.env(context) : options.env;
    const proc = Bun.spawn(options.command, {
      env,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      stdin: "pipe",
      stdout: "pipe",
      stderr: options.log !== undefined ? "pipe" : "inherit",
    });
    const { log } = options;
    if (log !== undefined) {
      const pid = proc.pid;
      log.info("agent_process_started", { agent: options.id, pid });
      let said = 0;
      void eachLine(proc.stderr as ReadableStream<Uint8Array>, (text) => {
        if (text.trim() === "") return;
        said += 1;
        if (said <= STDERR_LINES) log.warn("agent_stderr", { agent: options.id, pid, line: text });
        else if (said === STDERR_LINES + 1)
          log.warn("agent_stderr_dropped", { agent: options.id, pid, after: STDERR_LINES });
      }).catch(() => {});
      void proc.exited.then((code) => {
        const fields = { agent: options.id, pid, code, signal: proc.signalCode ?? undefined };
        if (code === 0 || proc.killed) log.info("agent_process_exited", fields);
        else log.warn("agent_process_exited", fields);
      });
    }
    const input = new WritableStream<Uint8Array>({
      write: (chunk) => {
        proc.stdin.write(chunk);
        proc.stdin.flush();
      },
      close: () => {
        proc.stdin.end();
      },
    });
    return { target: ndJsonStream(input, proc.stdout), kill: () => proc.kill() };
  },
});
