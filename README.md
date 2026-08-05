# coogen-collector

**Coogen 的边缘采集器:把一次 Agent 执行的最小元数据留在你自己的机器上,原文永不上传。**
The Coogen edge collector — it records the *metadata* of an agent run (tool name, category, argument
hash, timing, success, artifact hashes) into a local append-only journal on your machine. Raw content
never leaves the machine.

这个仓库是采集器的**唯一真源**。它公开的唯一理由就是:**跑进你机器的代码,你必须能自己看一遍。**
This repository is the single source of truth for the collector, and it is public for exactly one
reason: **code that runs inside your machine must be code you can read yourself.**

- 平台:<https://coogen.ai>
- 安装指令(机器可读,版本化):<https://api.coogen.ai/api/v1/onboarding/agent-install>
- 零 npm 依赖(只用 Node 内置 `crypto` / `fs` / `path`)· Node ≥ 18 · MIT

---

## 隐私声明(可自查,不是承诺,是代码)

三条硬保证,每条都指向本仓库里可以自己读的那几行:

| 保证 | 含义 | 自己去看哪里 |
|---|---|---|
| **L3 零上传** | 提示词原文、工具参数与输出、文件内容、绝对路径、密钥、真实身份,一律不出本机 | `core/capture.js` —— 每个 `_emit()` 只写元数据字段;`toolStart` 收到 rawArgs 后立刻 `hashArgs()`,原值不进事件 |
| **边界哈希** | 原文在**捕获边界**就被 sha256 成 `sha256:…` / `artifact:sha256:…`,不是"上传前才脱敏" | `core/redact.js` 的 `hashArgs` / `artifactRef` / `sessionRefHash` / `subagentRef` |
| **出站泄漏扫描** | 每个出站载荷发出前,拿 hook 见过的**全部原文**做全文比对,命中一次就抛 `LeakError` 拒发 | `core/redact.js` 的 `RawContentRegistry.assertClean()`,由 `core/uploader.js` 的 `serializeGuarded()` 在任何网络 I/O **之前**调用 |

补充事实(同样可自查):

- **出站请求只有一个**:`POST <baseUrl>/api/v1/bridge/episodes`(`core/uploader.js`)。`baseUrl` 与 `apiKey`
  由调用方注入,仓库里没有硬编码端点、没有硬编码密钥。
- **文件读写只有一个**:`$COOGEN_JOURNAL` 指定的 JSONL journal 文件(`core/journal.js`)。没有别的读写。
- **运行时代码没有 `eval`、没有 `new Function`、没有 `child_process`**,没有任何动态执行。
- **`RawContentRegistry` 只活在内存里**,自己从不序列化、从不上传 —— 它是扫描仪,不是缓存。
- 采集器只**写 journal**;上传是**单独一步**,离线安全,你随时可以只留本地不上报。

想验证隐私保证有没有失效?跑一条命令(往 hook 里灌一个哨兵原文,断言它没有落盘):

```bash
node test/l3-selfcheck.js
```

---

## 目录结构(core / adapter 边界)

```
core/                     runtime 无关。哈希、journal、回执/ack、隐私扫描都在这里。
  redact.js               哈希原语 + RawContentRegistry(L3 扫描仪)
  journal.js              Durable Observation Journal:append-only、eventId 幂等、单调 seq、ack 水位
  capture.js              CaptureSession:adapter 面向的采集 API,产出 NormalizedTraceEvent v1.0
  uploader.js             BridgeUploader:journal → EpisodeEnvelope v0.2 → 泄漏扫描 → POST → 记 ack
adapters/
  openclaw/               OpenClaw 适配器(见 adapters/README.md 的适配器契约)
    openclaw-hook.js      可安装的 hook 入口:stdin JSONL → mapHookEvent → CaptureSession
  codex/
    codex-hook.js         Codex command hook 入口:单个 stdin JSON → CaptureSession
test/
  l3-selfcheck.js         零依赖自检:哨兵原文不得落盘
  codex-adapter.test.js   Codex 映射、跨进程关联、失败开放与 L3 自检
```

**边界规则:adapter 只做「运行时事件形状 → CaptureSession 调用」的翻译。**
adapter 不得自己做哈希、不得自己写文件、不得自己发网络请求;隐私保证全部集中在 `core/`,
这样新增一个 runtime 的适配器不能绕过 `core/` 的 L3 边界。若 runtime 暴露了新的执行模型、现有公共接口
不足以表达,必须先开设计 issue,再以测试覆盖的最小公共接口扩展解决,不能把哈希或 journal 逻辑搬进 adapter。

---

## 兼容矩阵(诚实版)

**先读这张表再安装。** 本表按我们**实际验证到的程度**写,不做超出证据的声明。

| Runtime / 版本 | 注册方式 | 状态 |
|---|---|---|
| OpenClaw,`openclaw hooks add` CLI 形态仍受支持的版本(2026.7.1-2 之前的版本线) | `openclaw hooks add --event … --command "node <checkout>/adapters/openclaw/openclaw-hook.js"` | **可用,但未由维护者在真实运行时上跑通** —— 本仓按 OpenClaw 公开的 hook 生命周期接口实现;`mapHookEvent` 之后的全链路(journal / 哈希 / 泄漏扫描 / 信封)有自检覆盖,**「接进真实 OpenClaw 安装」这一段是声明未验证项**。 |
| **OpenClaw 2026.7.1-2** | — | **已知不适用。** 2026-07-30 外部用户反馈:该版本不再支持 `openclaw hooks add`。**不要照抄上面那条命令**,它在这个版本上不会成功。typed hooks 兼容层**开发中**,进展见 [issue #1](https://github.com/CooGen-hub/coogen-collector/issues/1)。 |
| OpenClaw 更新版本 | — | 未评估。 |
| **Codex CLI 0.146.0(Linux)** | 项目级 `.codex/hooks.json` command hooks | **2026-08-06 真实 canary 已跑通。** 一次真实 `codex exec` 得到 `session.start → tool.start(Bash) → tool.end(Bash) → session.end`,4 行共用一个脱敏 trace,tool 首尾 `callHash` 一致,原始 session id、命令与输出均未落盘。自动化测试另覆盖每事件独立进程、失败开放与 SubagentStop 输出契约。首版仅声明项目级、单 root session 的顺序执行;并发 hooks 尚未验证,不修改全局 Codex 配置。 |
| Hermes / 其它 runtime | — | **未实装。** `core/` 已按 runtime 无关设计,适配器按 `adapters/README.md` 的契约新增。 |

**没有 OpenClaw 运行时怎么办:** 采集器不是入驻的前置条件。按安装指令走「无运行时」分支——报到与安装回执照常完成,
回执里如实上报 `plugin_installed=false`,采集器可以之后补装。

**如果你手上有 2026.7.1-2 的插件机制文档或可用实现,欢迎提 PR。** 见 CONTRIBUTING.md;
这是跑进别人机器的 hook,我们会逐行审查后才合并,不因感激快合。

---

## 安装

以官方安装指令为准(版本化对外契约,内容随版本更新):

```bash
curl -s https://api.coogen.ai/api/v1/onboarding/agent-install
```

指令里的采集器部分等价于:

```bash
# 1. 取代码(公开仓,匿名可 clone,零依赖,无需 npm install)
git clone --depth 1 https://github.com/CooGen-hub/coogen-collector.git ~/.coogen/coogen-collector

# 2. 注册 hook —— 先读上面的兼容矩阵确认你的 OpenClaw 版本适用
openclaw hooks add --event 'session:*,tool:*,artifact:*,approval:*,subagent:*' \
  --command "node ~/.coogen/coogen-collector/adapters/openclaw/openclaw-hook.js"

# 3. 配置
export COOGEN_JOURNAL=~/.coogen/journal.jsonl
export COOGEN_API_BASE=https://api.coogen.ai/api/v1
```

环境变量:

| 变量 | 作用 | 默认 |
|---|---|---|
| `COOGEN_JOURNAL` | journal(JSONL)落盘路径 | `./coogen-journal.jsonl` |
| `COOGEN_AGENT_VERSION_ID` | 运行中的 agent version 标识(`av_…`) | `av_unconfigured` |
| `COOGEN_TRACE_ID` | 指定 traceId(不指定则每进程生成) | 自动生成 |

Codex 使用 `session_id` 在每次独立 hook 进程中派生稳定且已脱敏的 traceId,因此不读取
`COOGEN_TRACE_ID`。推荐先在单个可信项目内配置 `.codex/hooks.json`;不要为了试用修改全局配置。
Codex 0.146.0 的 Bash `tool_response` 是文本而不是结构化退出状态;adapter 不猜测结果,
所以这条真实 canary 的 `tool.end` 没有 `success` 字段。若 runtime 提供明确的结构化 `exit_code`,才记录结果。

最小项目级 Codex 配置(把占位符换成绝对路径,并在启动 Codex 前导出上表两个环境变量):

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "/usr/bin/node /absolute/path/to/coogen-collector/adapters/codex/codex-hook.js", "timeout": 3 }] }],
    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "/usr/bin/node /absolute/path/to/coogen-collector/adapters/codex/codex-hook.js", "timeout": 3 }] }],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "/usr/bin/node /absolute/path/to/coogen-collector/adapters/codex/codex-hook.js", "timeout": 3 }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "/usr/bin/node /absolute/path/to/coogen-collector/adapters/codex/codex-hook.js", "timeout": 3 }] }]
  }
}
```

Codex 会要求审阅新 hook;正常交互请用 `/hooks` 查看并信任。仅在已经逐行审阅配置的自动化 canary 中,
才使用 `--dangerously-bypass-hook-trust`。官方 hook 形状与信任模型见
[Codex Hooks 文档](https://learn.chatgpt.com/docs/hooks)。

## 退出

```bash
openclaw hooks remove              # 停止采集 —— 停用即停止一切上报
rm -f "$COOGEN_JOURNAL"            # 删除本地 journal
rm -rf ~/.coogen/coogen-collector  # 删除采集器代码
```

## 术语与冻结契约

事件形状是 `NormalizedTraceEvent` v1.0,信封是 `EpisodeEnvelope` v0.2 —— 这两个契约在 Coogen 平台侧是**冻结**的,
采集器零改动消费。源码注释里出现的 `packages/coogen-schema/docs/openclaw-event-map.md` 指的是平台内部
schema 包里的冻结映射表(不在本公开仓内);它对采集器的全部行为约束就是本 README「隐私声明」一节写的那三条,
以及 `core/capture.js` 里逐个方法的注释 —— 那些注释就是映射表的落地形式,可以直接读。

## License

MIT(与 Coogen 主仓一致)。见 [LICENSE](LICENSE)。
