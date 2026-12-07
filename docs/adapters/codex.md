# Codex 适配器（`harness/codex`）

验证所用版本：**Codex CLI/app-server 0.174.0**（与 `harness/codex/package.json` 中的 `@openai/codex` 一致）。

## 版本相关行为结论

以下记录适配器依赖的 Codex CLI / `app-server` 行为核对结果：

- **Verbosity 枚举（已在 0.174.0 上验证）**：通过隔离 `CODEX_HOME` 运行 `codex debug models -c model_catalog_json=...` 复核，`default_verbosity` 仅接受 `low`、`medium`、`high`。
- **自定义 catalog 的 `supports_parallel_tool_calls`（已在 0.174.0 上验证）**：在临时 `model_catalog_json` 中写入 `supports_parallel_tool_calls: true` 后，0.174.0 的 `codex debug models` 能正常解析该 catalog，但输出 JSON 不含该字段（按字段读回为 `null`/缺失）。字段保留与官方 catalog 一致，当前版本运行时是否实际开启并行调用未在本地验证。
- **未知模型 272K 上下文兜底（在 0.171.0 上验证）**：Codex 对不认识的模型使用 272K fallback，并会将 `model_context_window` 裁到 272K（需真实回合返回 `thread/tokenUsage/updated`，无法仅用本地只读命令在 0.174.0 上复核）。适配器继续为自定义服务商模型生成线程级临时 `model_catalog_json` 以传入真实上下文窗口与元数据。
