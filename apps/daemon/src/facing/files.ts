// A session's files (docs/protocol.md §8 "文件"、"diff"): searching them, listing and reading them, and what git says
// has changed. Git runs only for a repository the person trusts (.agents/notes/2026-11-22-files-and-diff-sources.md).
import { isAbsolute } from "node:path";
import type { AgentApp } from "@agentclientprotocol/sdk/experimental/v2";
import {
  diffFile,
  diffStatus,
  filesSearch,
  foldersList,
  fsList,
  fsRead,
  SEARCH_LIMITS,
  search,
} from "@cycle/protocol";
import { workspaceFile, workspaceStatus } from "../diff.ts";
import { INVALID_PARAMS, RpcError, sessionNotFound } from "../errors.ts";
import { searchFiles } from "../files.ts";
import { listFolders } from "../folders.ts";
import { listFolder, readArtifactFile, readFile } from "../fs.ts";
import { ignoredNames, worktreeRootsOf } from "../git.ts";
import { type Core, cycleOn } from "./core.ts";

/** The session's read-only artifact directory, from the index without loading its log (docs/protocol.md §8). */
const artifactDirOf = (core: Core, sessionId: string): string | undefined => {
  const entry = core.index.get(sessionId);
  const loaded = core.sessions.get(sessionId);
  if (entry === undefined || loaded?.closed === true) throw sessionNotFound(sessionId);
  const active = loaded?.entry ?? entry;
  return core.agents.get(active.agent)?.sessionArtifactDir?.(active.agentSessionId);
};

export const registerFiles = (app: AgentApp, core: Core): void => {
  const cycle = cycleOn(app, core.log);
  const trusted = (repository: string) => core.trust.of(repository).trusted === true;
  cycle(filesSearch, async (params) => {
    // A conversation with no session yet looks in the folder it has chosen: the same search, the same bounds.
    let cwd: string;
    if (params.cwd !== undefined) {
      if (!isAbsolute(params.cwd) || params.cwd.includes("\0"))
        throw new RpcError(INVALID_PARAMS, "cwd must be an absolute path", { cwd: params.cwd });
      cwd = params.cwd;
    } else {
      cwd = (await core.session(params.sessionId as string)).entry.cwd;
    }
    const found = await searchFiles(cwd, params.query, params.limit);
    return { root: cwd, ...found };
  });
  cycle(search, (params) =>
    core.search.search(
      core.index.createdOrder().map(([, id]) => id),
      params.query,
      params.limit ?? SEARCH_LIMITS.defaultLimit,
    ),
  );
  cycle(foldersList, (params) => listFolders(params.path, params.hidden === true));
  cycle(fsList, (params) =>
    // Git says what it ignores only for a repository the person trusts, since it reads that repository's
    // configuration.
    listFolder(core.cwdOf(params.sessionId), params.path, (dir, names) =>
      ignoredNames(dir, names, trusted),
    ),
  );
  cycle(fsRead, (params) =>
    params.scope === "artifact"
      ? readArtifactFile(artifactDirOf(core, params.sessionId), params.path, params.offset)
      : readFile(core.cwdOf(params.sessionId), params.path, params.offset, (root) =>
          worktreeRootsOf(root, trusted),
        ),
  );
  cycle(diffStatus, (params) => workspaceStatus(core.cwdOf(params.sessionId), trusted));
  cycle(diffFile, (params) => workspaceFile(core.cwdOf(params.sessionId), params.path, trusted));
};
