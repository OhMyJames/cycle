# Agent Note: An executor's owner allows the Loop's programs besides bun; install may carry a Project's command

Status: accepted
Date: 2026-12-01
Basis: connecting Python repositories (uv, pytest) to the cloud Loop, decided with the requester on 2026-12-01; `docs/protocol.md` §19, §20
Extends: [Loop daemon worktree exec and bundle boundary](2026-11-30-loop-daemon-worktree-exec-and-bundle-boundary.md)

## Problem

A cloud Project always runs in `"daemon"` mode: its verify commands and its install run on an executor daemon through `_cycle/worktree/*`. The daemon allowed only `bun` and always installed with `bun install`. A repository built with uv could not be verified or installed at all.

## Decision

- **Two gates stay two.** The Loop's `parseVerify` still decides which command shapes a Project may run. The daemon still decides which programs may run on its machine. The daemon's list is now `bun` plus `executor.verifyPrograms` from its own `config.json`.
  - Only the machine's owner can widen it. Nothing the control plane sends changes it.
  - It applies on the executor channel only. The desktop's own connection still allows `bun` alone.
- **Refused names.** `verifyPrograms` takes bare program names. It refuses `sh`, `bash`, `zsh`, `env`, `sudo`, `xargs`, `python` and `python3`, because each runs whatever it is handed. A Python test therefore runs through a launcher such as `uv`, whose arguments the Loop's shapes constrain.
- **`install` takes an optional `argv`,** checked against the same program list. Without `argv` it is `bun install`, byte for byte as before.
- **uv cache.** `uv` gets a shared `UV_CACHE_DIR` under `executor-cache/`, as bun has, so each run does not download everything again.
- **Capability.** The daemon declares it with the capability `worktreeExecPrograms`. An older daemon would drop the unknown `argv` and run `bun install` silently, so the client refuses to send `argv` to a daemon without it.

## Alternatives considered

- **Widen the daemon's list to anything and leave the Loop as the only gate.** Rejected: it drops the daemon-side layer of CYC-594's defence in depth. A Loop bug, or a compromised control plane, could then run any program on the executor.
- **Send the Project's allowed programs from the control plane.** Rejected for the same reason: the machine would run what the control plane says.

## Consequences

- An executor that should run Python work items needs `"verifyPrograms": ["uv"]` in its `executor` config.
- The daemon change ships with the daemon's release.
