# dsh-tool-ai-assist

[![CI](https://github.com/LStar404/dsh-tool-ai-assist/actions/workflows/ci.yml/badge.svg)](https://github.com/LStar404/dsh-tool-ai-assist/actions/workflows/ci.yml)

DeepSeek Harness（DSH）双模型辅助插件：让主执行 Agent 保留全部本地工具，在需要架构决策、数学推导或编写非琐碎代码时，调用任意外部纯文本强模型（OpenAI / DeepSeek / Claude / OpenRouter / 本地模型等）协同完成，并可选开启**硬闸门**防止主模型擅自大改源码。

## 特性

- **任意 AI 提供商**：支持 3 种主流协议（`apiFormat`）：
  - `openai-chat`（默认）：`/chat/completions`，兼容 OpenAI、DeepSeek、OpenRouter、NewAPI、OneAPI、Ollama、vLLM 等。
  - `openai-responses`：`/responses`，兼容 OpenAI Responses API 及支持该格式的中转。
  - `anthropic`：`/messages`，兼容原生 Anthropic Claude API。
- **两个核心工具**：
  - `ask_ai(prompt)`（工具名可通过 `toolName` 自定义）：纯思考请教（架构选型、算法、根因排查、数学推导、代码 Review）。
  - `ask_ai_code(task, paths[])`：自动读取会话工作目录下的指定文件并连同任务发给外部模型，拿回完整文件或统一 diff 后由主模型落盘并验证。
- **硬闸门（可关闭或调参）**：
  - 按「开局基础额度 + 外部模型返回代码量 × 倍率」动态发放主模型自改额度；
  - 放行极琐碎修改（`<= trivialChars`）与 `.md` / `.txt` / 数据文件；
  - 限制连续无请教自改次数（`maxConsecutiveSelfEdits`）与周期性推导复核（`consultEveryActions`）；
  - **注意两者的关系**：谁先到谁触发。`consultEveryActions` 大于 `maxConsecutiveSelfEdits` 时，
    周期分支永远轮不到（出厂默认 25 > 12 即属此情形），插件会发一个 `ai-assist/config-warning` 事件提示。
  - 可选增强（默认关闭）：`shellDetection: "strict"` 补齐 `sed -i` / `git apply` / `cp` 覆盖源码等九类间接写法；
    `trivialBudgetChars` 给"≤60 字符微改永久免费"设一个会话级累计上界。
- **可选：策略引擎接管闸门（`policy.mode`，默认关闭）**：
  把上面那套固定语义的闸门替换成可插拔策略。**不写 `policy` 配置时行为逐位不变**。
  ```yaml
  policy:
    mode: legacy     # legacy（默认）| s0 s1 s2 s3 s3p s4 s5 s5b s6 s7 s9
    options: {}      # 仅 mode != legacy 时生效，留空 = 用策略自带默认值
  ```
  | mode | 含义 | 什么时候有用 |
  | --- | --- | --- |
  | `legacy` | 现有 `gate.*` 记账（默认） | 一切情况；与旧版行为完全一致 |
  | `s0` | 不咨询、不拦 | 想量一个"完全没有顾问"的基线 |
  | `s1` | 只记录，不拦 | 想先观察模型的自然求助行为 |
  | `s2` | 固定周期强制复核 | 执行模型几乎从不主动求助时 |
  | `s3` / `s3p` | 字符额度（+ 连续自改上限） | 与 `legacy` 语义最接近的等价物 |
  | `s4` | 风险感知 | 想按改动规模与近期出错率动态收紧 |
  | `s5` / `s5b` | 期望收益（s5b 带速率上界） | 按收益/成本比决定要不要问 |
  | `s6` | **范围绑定**：咨询只授权它覆盖的那些文件 | 想避免「问一次就解锁全仓库」 |
  | `s7` | 上述全部叠加 | — |
  | `s9` | **咨询速率上限**：短时间内问太多次会被拒绝并要求先干活 | 模型过度咨询、把预算烧在提问上 |

  **怎么选**（这些排序来自项目里的对照实验，详见 `results.md`）：
  1. **先看修复质量，别先看闸门**——"改错了却看起来改好了"是最大的一项，任何闸门都补不了它；
  2. **预算宽松（够跑完任务还有 50% 余量）就别开策略模式**，实测各模式无可测差异；
  3. **预算紧** → 试 `s9`（唯一在紧预算下显著提高成功率的机制）；
  4. **模型过度咨询**（把预算烧在提问上）→ `s9`；
  5. **想省成本且顾问便宜** → `s6`；**顾问很贵** → `s9`（它咨询最少）。
  ⚠️ 这些结论全部来自模拟，**没有在真实模型上验证过**；把默认的 `legacy` 换成任何策略前，建议先小范围试。

  ⚠️ **`s6`/`s7` 的编辑权只来自 `ask_ai_code`**（纯思考的 `ask_ai` 不产生任何文件授权）。
  只用 `ask_ai` 的用户在这两个模式下会持续被拦——拦阻信息里会明确要求改用 `ask_ai_code`。
  两种都已注册，所以不会真的锁死。

  开启后 `gate.freeChars` / `refillRatio` / `refillBase` / `maxConsecutiveSelfEdits` / `consultEveryActions`
  不再参与裁决（会发 `ai-assist/config-warning` 提示）；`gate.shellDetection` 仍然生效。

  **额度要写在 `policy.options` 里**：`gate.freeChars` 不迁移到策略模式。
  ```yaml
  policy:
    mode: s6
    options:
      freeChars: 1200      # 开局引导额度；不写就用策略默认值（也是 1200）
      refillRatio: 1.3     # 咨询返回的每个字符换多少额度
  ```
  这一点是刻意的：两套默认值同时存在会造出两个真相源，所以策略模式只用 `policy.options`。
- **默认配置下，真正限制你的是哪一条？**（实测，默认 `freeChars=1200` / `trivialChars=60` / `maxConsecutiveSelfEdits=12`）

  | 单次写入大小 | 连续可写次数 | 被哪条拦住 |
  | --- | --- | --- |
  | ≤ 60 字符 | 不限 | ——（琐碎修改永久免费） |
  | 100 字符 | 12 | **连续自改上限** |
  | 180 字符 | 6 | **字符额度** |
  | 600 字符 | 2 | 字符额度 |
  | 1500 字符 | **0**（第一次就拦） | 字符额度 |

  ⚠️ 也就是说：**整文件写入（真实写源码的常见形态）一上来就会被额度拦住**，`maxConsecutiveSelfEdits: 12`
  在这种情况下根本轮不到。想让它有意义，要么把 `freeChars` 调到大于你单次最大写入，要么接受
  「每次较大的改动前先 `ask_ai_code`」——后者正是这个闸门的原意。

  ⚠️ **更要注意的是策略模式**：信用类模式（`s3`/`s3p`/`s6`/`s7`）每次咨询买到的可写次数
  由 `refillBase(2000) + 返回代码量 × 1.3` 决定。**整文件写入时每次咨询只够约 2 次写入**，
  实测在 3000 字符动作下成功率会从 80%+ 掉到 **21%（s3）/ 38%（s6）**，而 `s1`/`s9` 不受影响。
  所以：**整文件工作流请用 `s1` 或 `s9`，不要用信用类模式**；确实要用，按下式配 `refillBase`：

  ```
  refillBase >= (2 - refillRatio) × 典型单次写入字符数
  默认 refillRatio=1.3 时  =>  refillBase >= 0.7 × 典型写入
  ```

  **默认 `refillBase=2000` 对应的上限约 2.8 KB/次写入**。超过它，一次咨询的额度只够 **1 次**写入
  而不是 2 次，于是**咨询次数接近写入次数**：实测步数消耗是自主咨询的约 **1.6 倍**。

  - 若上层 agent 的步数预算够（多数情况），表现为**更慢更贵**；
  - 若步数预算紧，实测成功率会从 85% 掉到 **21%**。
  两种情况都不划算，所以：**整文件工作流用 `s1` 或 `s9`**，或按上面的公式抬高 `refillBase`。

- **读取边界（默认安全）**：
  - `ask_ai_code` 默认**拒绝**读取工作区之外的路径，也**拒绝**密钥/凭据类文件（`.env`、`*.pem`、`*.key`、`id_rsa`、`.ssh/`、`.aws/`、`.npmrc` 等）——因为读到的内容会被原文发往外部端点；
  - 确实需要时显式打开 `allowSensitiveFiles` / `allowOutsideWorkspace`（见下方配置）。
  - `.env.example` / `.env.sample` / `.env.template` 这类模板不受影响。

## 安装

### 方式一：DSH 插件管理器 / 命令行

```bash
dsh plugin --profile desktop add github:LStar404/dsh-tool-ai-assist
```

或在 DSH 桌面版：**设置 → 插件 → 安装插件**，填入 `https://github.com/LStar404/dsh-tool-ai-assist`。

### 方式二：在 Agent 预设中启用

本插件默认不会污染普通会话（`cordis.patch.yml` 为空数组），建议在 profile 的 `cordis.patch.yml` 中新建一个预设（如 `AI 辅助`）并挂载 `dsh-tool-ai-assist`：

```yaml
- insert:
    - id: preset-ai-assist
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ai-assist
        name: AI 辅助
        description: 标准工具 + 外部强模型顾问（ask_ai / ask_ai_code）
        order: 2
        plugins:
          # ...标准预设插件...
          - id: tool-ai-assist
            name: 'dsh-tool-ai-assist'
            config:
              apiFormat: 'openai-chat' # openai-chat | openai-responses | anthropic
              baseUrl: 'https://api.deepseek.com/v1'
              model: 'deepseek-reasoner'
              keyRef: 'AI_ASSIST_API_KEY'
              toolName: 'ask_ai'
              assistantLabel: 'AI'
              maxTokens: 16384
              # 读取边界（可选，默认即安全）
              allowSensitiveFiles: false # 允许把 .env/私钥 发给外部模型
              allowOutsideWorkspace: false # 允许读取会话工作区之外的路径
              gate:
                enabled: true
                trivialChars: 60
                freeChars: 1200
                refillRatio: 1.3
                refillBase: 2000
                maxConsecutiveSelfEdits: 12
                consultEveryActions: 25
                # 可选增强（默认值即旧行为）
                shellDetection: 'legacy' # legacy | strict
                trivialBudgetChars: 0 # 0 = 不设累计上界
```

凭据可通过 DSH 凭据管理存入 `keyRef` 对应的键，或直接设置同名环境变量。

## 测试

```bash
npm install --no-save --no-package-lock @deepseek-ai/schemastery
node --test test/*.test.mjs
```

全部离线，不发任何真实网络请求（端到端用例用假 `fetch` 喂 SSE 流）：

- `config.test.mjs`：模块形状、三种 `apiFormat` 的接受与非法值拒绝、默认值与闸门参数、`toolName`/`assistantLabel` 覆盖。
- `stream.test.mjs`：SSE 分帧（LF / CRLF / 单独 CR、逐字节切分、多行 data、`[DONE]`、残留帧 flush）。
- `streaming-e2e.test.mjs`：驱动真实 `execute()`，覆盖 CRLF 网关、Anthropic `event:` 行、provider 错误帧。
- `truncation-e2e.test.mjs`：回答被 `max_tokens` 截断时必须显式失败、保留半截文本、**不发放编辑额度**。
- `security.test.mjs`：`.env` / 私钥 / 工作区外路径默认被拒且不发出请求；逃生口有效；正常源码不受影响。
- `gate-options.test.mjs`：`shellDetection=strict` 补齐九类绕过且不误伤构建命令；`trivialBudgetChars` 累计生效；
  默认档位与旧行为逐字一致；死配置（period > streak）会发警告。

CI 在 Node 20 与 22 上跑同一组测试。

## License

MIT
