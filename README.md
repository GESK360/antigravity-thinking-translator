# 思维链中文翻译插件 (`thought-cn`)

专为 **Google Antigravity** 打造的零依赖原生思维链（Chain-of-Thought）简体中文翻译插件，同时提供 **原生 Sidecar 侧边栏面板** 与 **可开关的主对话内联翻译 Hook**。

## 核心特性

1. **原生侧边栏实时面板（Sidecar UI）**
   - 实时读取当前会话的 `transcript_full.jsonl` / `transcript.jsonl`，提取每一步 `PLANNER_RESPONSE.thinking`。
   - 支持 **双语对照** 与 **纯中文** 切换（纯中文模式下可单条展开原文）、关键词搜索、一键复制、单条/全量重译。
   - 自动同步 Antigravity 宿主明暗主题，零第三方依赖。
2. **主对话内联翻译（`PostInvocation` Hook）**
   - 模型每次完成一轮思考后自动翻译最新思维链，通过 `PostInvocation` 的 `systemMessage` 在主对话流中直接展示中文思考过程。
   - 支持在侧边栏设置中一键开关（可配置“仅中文”/“中文 + 折叠原文”以及默认折叠状态）。
3. **多模式翻译引擎 + 自动系统代理**
   - **免配置免费翻译（默认）**：内置 `google-free`（使用 `client=at` 接口避免共享代理 IP 触发 `client=gtx` 429 限流，失败自动回退有道翻译）与 `youdao-free`（基于 `m.youdao.com/translate` 移动端通道，避免 `dict.youdao.com/webtranslate` 在部分代理 IP 下返回假语料的问题），并保留 `mymemory-free` 可选。
   - **OpenAI 兼容 API**：支持 DeepSeek、OpenAI、OpenRouter，以及无需 API Key 的本地 Ollama / LM Studio，可自定义系统提示词。
   - **代理支持**：自动读取环境变量及 Windows 系统代理设置，支持手动 HTTP 代理或禁用代理，自动对 `localhost` / `127.0.0.1` 直连绕过。
   - **一键诊断**：在设置面板内直接测试当前代理、引擎连通性与示例译文耗时。

## 目录结构

```text
thought-cn/
├── plugin.json                  # Antigravity 插件清单
├── hooks.json                   # PostInvocation 生命周期 Hook 配置
├── assets/logo.svg              # 插件图标
├── hooks/post-invocation.mjs    # 主对话内联思维链翻译 Hook
├── lib/                         # 共享配置、缓存、代理、日志解析与翻译引擎
└── sidecars/thought_panel/      # 原生 Sidecar 辅助面板前后端
```

## 安装与同步

在项目根目录执行：

```bash
npm run install:plugin
```

该命令会将插件同步安装到 `~/.gemini/config/plugins/thought-cn/`。配置、翻译缓存与去重状态保存在 `~/.gemini/config/thought-cn-data/`（重新同步插件时不会丢失配置）。

卸载插件：

```bash
npm run uninstall:plugin
```

## 测试

```bash
npm test
```
