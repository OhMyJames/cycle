import { type AgentContext, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { commandPrefixes } from "@cycle/harness/command-permissions";
import { RpcError } from "@cycle/harness/line-rpc";
import type * as W from "./wire.generated.ts";

export async function approval(
  method: string,
  raw: unknown,
  client: AgentContext | undefined,
  session: string | undefined,
  turnId: string | undefined,
  signal: AbortSignal | undefined,
  isChild: (threadId: string) => boolean = () => false,
  remembered: Set<string> = new Set(),
) {
  const p = raw as
    | W.CommandExecutionRequestApprovalParams
    | W.FileChangeRequestApprovalParams
    | W.PermissionsRequestApprovalParams;
  const [perms, files] = [
    method === "item/permissions/requestApproval",
    method === "item/fileChange/requestApproval",
  ];
  if (!perms && !files && method !== "item/commandExecution/requestApproval")
    throw new RpcError(-32601, `Unsupported server request: ${method}`);
  let decision: "accept" | "decline" | "cancel" = "cancel";
  const child = isChild(p.threadId);
  if (
    client &&
    session &&
    signal &&
    !signal.aborted &&
    (child || (p.threadId === session && (!turnId || p.turnId === turnId)))
  ) {
    const command = "command" in p ? p.command : undefined;
    const requested = "permissions" in p ? p.permissions : undefined;
    const cmd = p as W.CommandExecutionRequestApprovalParams;
    const rule =
      method === "item/commandExecution/requestApproval" &&
      command &&
      (cmd.kind === undefined || cmd.kind === "command") &&
      !cmd.networkApprovalContext &&
      !cmd.reason
        ? commandPrefixes(command)
        : undefined;
    if (rule?.every((px) => remembered.has(px))) return { decision: "accept" };
    const title = [
      perms ? "Grant permissions for this turn?" : files ? "Allow file change?" : "Allow command?",
      command ?? ("grantRoot" in p ? p.grantRoot : undefined),
      p.reason,
      requested ? JSON.stringify(requested) : undefined,
    ]
      .filter(Boolean)
      .join("\n");
    const toolCall = {
      toolCallId: p.itemId,
      name: perms ? "request_permissions" : files ? "apply_patch" : "exec_command",
      kind: (files ? "edit" : perms ? "other" : "execute") as "edit" | "other" | "execute",
      rawInput: {
        ...(command ? { command } : {}),
        ...(requested ? { permissions: requested } : {}),
      },
    };
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      ...(rule
        ? [
            {
              optionId: "allow_always",
              name: "Always allow in this session",
              kind: "allow_always" as const,
            },
          ]
        : []),
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ];
    const answer = await client
      .request(
        methods.client.session.requestPermission,
        {
          sessionId: child ? p.threadId : session,
          title,
          subject: { type: "tool_call", toolCall },
          options,
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      )
      .catch(() => undefined);
    if (!signal.aborted && answer?.outcome.outcome === "selected") {
      const id = answer.outcome.optionId;
      decision = id === "allow" || (id === "allow_always" && rule) ? "accept" : "decline";
      if (id === "allow_always" && rule) for (const px of rule) remembered.add(px);
    }
  }
  if (!perms) return { decision };
  const req = (p as W.PermissionsRequestApprovalParams).permissions;
  const permissions =
    decision === "accept"
      ? {
          ...(req.fileSystem ? { fileSystem: req.fileSystem } : {}),
          ...(req.network ? { network: req.network } : {}),
        }
      : {};
  return { permissions, scope: "turn" };
}
