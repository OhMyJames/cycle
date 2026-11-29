# Agent Note: 内置浏览器是独立内存 session 上的 WebContentsView,只开放 localhost

Status: accepted
Date: 2026-11-28
Basis: CYC-99 及所属 Epic CYC-63 的范围:「Electron 的 WebContentsView」「独立 session partition,不共享用户登录态」「默认只允许 localhost」;实现在 `apps/desktop/src/main/browser-view.ts`。

## Problem

内置浏览器要预览本机开发服务器,但不能带上用户在别处的登录态,也不能被页面带去任意网站:页面里的链接、重定向和 `window.open` 都可能离开 localhost。

## Decision

- 用 Electron 的 `WebContentsView`(CYC-63 已点名),不用 `<webview>` 标签或 iframe。
- session 用 `session.fromPartition("cycle-built-in-browser")`:名字不带 `persist:`,只在内存里,不写盘,退出即清空;也不是主窗口用的默认 session,所以 cookie、存储、缓存互不相通。页面的权限请求(摄像头、通知等)一律拒绝。视图关闭 Node 集成,开启沙箱和上下文隔离。
- 是否允许一个地址由纯函数 `isAllowedUrl` 决定:只有 http(s),主机只能是 `localhost`、`127.0.0.1`、`[::1]`,不带用户名密码。`load`、`will-navigate`、`will-redirect` 都用它;`setWindowOpenHandler` 恒为 deny(允许的地址改在本视图里打开)。
- 不做「用户显式放行的域名」:CYC-99 把它列为待确认,所以没有任何放行清单。要做时另起决定。

## Alternatives considered

- 不带 `persist:` 之外的做法:用 `persist:` 的独立 partition 可以跨重启保留开发服务器的登录,但会把登录态写盘;本单没有这个需求,先选不落盘。
- 没有记录其他被评估的方案。

## Consequences

- 重启后预览页的登录态丢失,这是有意的。
- 域名放行、远程开发服务器(CYC-368)和 agent 操作(CYC-100/101)都不在此内;agent 操作须另守[内置浏览器范围笔记](2026-11-19-browser-use-scope.md)。
- 只用假的 Electron 测过;真实窗口里的行为待人验收。
