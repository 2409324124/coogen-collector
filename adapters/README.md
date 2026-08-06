# 适配器契约 · Adapter contract

一个适配器把**某个 runtime 的事件形状**翻译成 **`CaptureSession` 的方法调用**。仅此而已。

```
runtime 事件 ──▶ adapters/<runtime>/  ──▶ core/capture.js (CaptureSession)
                 (只做翻译)                 └─▶ core/redact.js  哈希 + 泄漏登记
                                            └─▶ core/journal.js 落盘
                                                core/uploader.js 出站(单独一步,带泄漏扫描)
```

## adapter 必须做的

- 把 runtime 的每个生命周期事件映射到**恰好一个** `CaptureSession` 方法调用,或**丢弃**(返回 `null`)。
  参考 `adapters/openclaw/openclaw-hook.js` 的 `mapHookEvent()`。
- 把 runtime 的工具名映射到冻结的 `tool.category` 词表(`terminal` / `filesystem` / `search` /
  `network` / `vcs` / `other`)。未知一律 `other`。
- **把原文原样交给 `CaptureSession`。** 听起来反直觉,但这是对的:`CaptureSession` 会在边界上
  哈希它、并把原文登记进进程内 `RawContentRegistry`;adapter 自己提前截断或改写原文,
  反而会让同进程泄漏扫描失去对照物。独立 uploader 另对持久化事件执行冻结 L0 字段校验。
- **永不崩溃宿主 runtime。** 能安全关联 session 时可记 `session.error('validation')`;否则输出不含原文的固定诊断并以 0 退出。

## adapter 不得做的

- ❌ 自己算哈希、自己脱敏 —— 隐私保证必须只有 `core/` 一处实现,才可能被审计。
- ❌ 自己写文件 —— journal 只由 `core/journal.js` 写。
- ❌ 自己发网络请求 —— 出站只有 `core/uploader.js` 一个口子,且必过 `serializeGuarded()`。
- ❌ 引入 npm 依赖、`eval`、`new Function`、`child_process`、动态 `require`。
- ❌ 在 adapter 内绕开 `core/` 补能力。若现有公共接口不能表达 runtime 的执行模型,先开 issue,
  再用测试覆盖的最小 core 公共接口扩展解决。

## 新增适配器

目录 `adapters/<runtime>/`,入口文件导出映射函数(便于被自检直接调用),
`require.main === module` 时作为可安装入口跑起来。上线标准(兼容矩阵声明 + 干净环境金丝雀走通)
见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

现状:`openclaw/` 与 `codex/` 已实装;`hermes/` 未实装。Codex command hook 每个事件会启动独立进程,
因此使用 `CaptureSession.fromRuntimeEvent()` 恢复稳定 trace,并用 `toolEndObserved()` 在没有内存 handle 时
生成完整 `tool.end`;哈希和 journal 仍全部由 `core/` 负责。
