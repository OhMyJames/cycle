# Agent Note: 远程(SSH)工作位置和本机一样提供 worktree,只看 daemon 的 `worktrees` 能力

Status: accepted
Date: 2026-11-30
Basis: 负责人 2026-11-30 在对话里指出 SSH 项目的新会话页没有 worktree 选项,并要求实现。读了 `packages/ui/src/store/{worktrees,blank}.ts` 和 `apps/desktop/src/main/actions.ts` 里三处 `local` 判断,以及 protocol.md §6 的"第一版不支持远程"。没有在真实的 SSH daemon 上跑过。

## Problem

[worktree 决定](2026-11-24-worktree-is-cycles.md)的第一版写明"不支持 SSH 位置",理由是 daemon 不知道自己是不是被远程连接的,所以由客户端不给远程位置发 `cycle/worktree`。结果 SSH 项目看不到分支和 Worktree 两个 chip,界面和主进程各有一处拦截。

## Decision

- 这条限制取消。worktree 由 daemon 在它自己的机器上建(仓库、`.agents/worktree/`、setup 脚本、agent 都在那里),本机和 SSH 位置的代码路径是同一条,"daemon 知不知道自己被谁连"和它无关。
- 客户端只看 daemon 的 `initialize` 能力 `worktrees: true`:界面读分支、显示两个 chip,主进程转发 `worktree`。老 daemon 没有这个能力,照旧不显示。
- 取代[worktree 决定](2026-11-24-worktree-is-cycles.md)的 Consequences 里"SSH locations are not supported in the first version"一句;其余不变。

## Alternatives considered

- **只放开界面,主进程仍拒绝:** 选了 worktree 的会话会在发送时报错,比不显示更糟。
- **让 daemon 判断自己是否被远程连接:** 没有需要,行为与连接方式无关。

## Consequences

- 在设置里给某个 agent 打开"新会话默认在 worktree 里"的人,在 SSH 位置的新会话也会默认建 worktree。
- 起始分支仍只列 daemon 机器上的本地分支,不 fetch(远端机器上同理)。
- **未验证:** 在真实 SSH daemon 上的建、删 worktree;测试用的是假 bridge 和本机 daemon。
