# dsh-qq-channel

**v0.2.3 正式版** · [下载插件安装包](https://github.com/LXhT-nxdxer/dsh-qq-channel/releases/download/v0.2.3/dsh-onebot-qq-0.2.3.tgz) · [发布说明及校验值](https://github.com/LXhT-nxdxer/dsh-qq-channel/releases/tag/v0.2.3) · [更新日志](CHANGELOG.md)

DSH插件式的QQ机器人，经 [NapCat](https://napcat.napneko.icu/) 的 OneBot v11 协议收发消息。
微内核 + 可插拔子插件，**Linux / Windows通用**，装完在控制台填几项就能用。

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D22-green) ![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.2-7c3aed)

> **先读**：[`docs/README.md`](docs/README.md)（功能手册总览：按「我要做什么」找文档 + 全部功能索引）。
> 日常用：[`docs/使用说明书.md`](docs/使用说明书.md)（安装 → 连接 → 各功能怎么用 → 人设怎么写）。
> 想自己装：本文「安装」；只想让 DSH 帮你装：把 [`docs/安装与卸载.md`](docs/安装与卸载.md)（Windows 用 [`docs/Windows安装.md`](docs/Windows安装.md)）整份甩给它。

## v0.2.3 更新重点

- **发布隐私**：清理示例和测试数据，扩展仓库检查范围，错误日志不再回显敏感内容。已有克隆请先保存自己的修改，再重新克隆。

- **原生识图**：使用支持图片输入的 DSH 模型时，将实例配置中的 `vision.mode` 设为 `native`。聊天图片直接随当前会话提交，旧实例未设置该项时沿用原路径。[图片限制与配置](docs/配置参考.md#vision识图)
- **人设与记忆**：每轮重新读取人设示范和锚点，按聊天场景调整措辞，保留精确转述。沿用分群口吻和记忆归档设置，不增加私聊命令。
- **消息可靠性**：修复启动回查漏读、转发图片解析和合批乱序。[更多功能](docs/v0.2.0-功能清单.md)

已安装旧版？先备份实例数据和原插件，再按[升级步骤](docs/安装与卸载.md#六升级)操作。重载后用一键诊断确认运行版本。

## 来源

本仓库基于 **[YUsaltyfish/dsh-onebot-qq](https://github.com/YUsaltyfish/dsh-onebot-qq)**（MIT）修改，
在原项目基础上重做/新增了：

- **办公线**：私聊 // 指令走独立的全工具会话，结果用她的口气转述
- **防攻略**：代码级工具门（群与陌生人碰不到文件/命令）+ 话术检测 + 记忆写入门
- **表情包体系**：采集 / 打标 / 按 lastUsed 挑图 / 存进 QQ 收藏表情（发真表情不是图）
- **控制台**：两级页签（1 运行 … 9 命令 / 0 其他），子插件按功能分堆
- **记忆 / 成长 / 关系**：事实层、日记注入、关系分
- **跨线发言**：主人可以让它去别的群/私聊发消息、自己查群号
- 35 次提交，+1.9 万行

上游版权与许可原文见 [LICENSE](LICENSE)。
## 特性

| 能力 | 说明 |
|---|---|
| **DSH 原生插件** | `dsh.bundle.patch` 随包声明、一行挂载；纯 in-process，无独立进程 / systemd |
| **高可塑性** | 想要什么功能自己向DSH许愿 |
| **微内核 + 自带 27 个子插件** | 门禁唤醒 / 命令 / 文件 / 人设句池 / 入群欢迎 / 生图 / 链接解析 / 表情包 / 群记忆 / 记忆事实层 / 关系 / 日记 / 自主循环 / 开机回查 / 补回复 / 读空气 / 防攻略 / 办公线 / 群里不认命令 …（19 默认开 + 8 默认关）；目录自动发现，坏一个不影响其他 |
| **唯一出站口** | 文本只走 `deliver()`、媒体只走 `sendMedia()`；自动抽 `[AT:]` → 六项脱敏 → 插件装饰 → 发送 + 留档 |
| **QQ 控制台** | 5 个固定页 + 每个子插件一页、配置热改（原子写 + 备份 + 回滚）；低频配置集中「其他」页，全部带悬停解释 |
| **开箱人设** | 内置「示例鲸鱼」+ `_模板.md`，首次启动自动投递；唤醒词与人设词合并生效，控制台可增删 |
| **QQ 侧能力** | 收发图片、生图/图生图（`openai-images` / `openai-chat`）、群头像、表情包自动收集、入群欢迎、群记忆注入、可选链接解析 |
| **跨平台** | 路径 / 临时目录 / CQ 文件引用 / 原子写 / 人设软链降级全在 `platform/` 收口 |
| **高扩展性** | 同“可塑性” |

## 加功能 / 删功能

一个功能 = plugins/ 下一个目录，**自动发现、零注册、互不依赖**（实测插件之间 0 处 import）。

```js
// plugins/weather/index.js
export default {
  id: 'weather',            // 必须等于目录名
  title: '天气查询',
  order: 75,                // 管线顺序
  configSchema: { enabled: { type: 'bool', default: true, group: '聊天', label: '天气查询' } },
  setup(bot) { bot.on('before-turn', (ev) => bot.cfg.enabled && ev.hint.push('[天气:用 web_search 查]')) },
}
```

- 建目录 → 控制台「子插件」多一行、「5 聊天」多一页；
- 删目录 → 功能消失，其它不受影响；
- 坏了（语法错/抛异常）只记一条日志，整个机器照跑。
## 前置要求

| 组件 | 要求 |
|---|---|
| Node.js | `>= 22` |
| DSH | `>= 0.2.1-rc.2 < 0.3.0`（`engines.dsh` 声明） |
| NapCat | QQNT 客户端 + OneBot v11；需开启**正向 WebSocket** 与 **HTTP API** |
| QQ 号 | NapCat 登录用（建议小号）；机器人靠它收发消息 |

## 安装

### ① 装插件（三选一）

```bash
# GitHub（推荐）
dsh plugin --profile web add github:LXhT-nxdxer/dsh-qq-channel#v0.2.3

# 本地 tgz（npm pack 产物）
dsh plugin --profile web add /abs/path/dsh-onebot-qq-0.2.3.tgz

# 本地目录（改动后需重载插件）
dsh plugin --profile web add link:/abs/path/dsh-onebot-qq
```

也可以在 DSH 桌面端的「设置 → 插件」里填 GitHub 仓库地址安装。

> 装完还要「建数据目录 → 启动 → 控制台新手向导连 NapCat」才算跑通：完整步骤、升级、卸载、回滚见 [`docs/安装与卸载.md`](docs/安装与卸载.md)；Windows 见 [`docs/Windows安装.md`](docs/Windows安装.md)。

> **可选**：想让 QQ 线连**全局工具**（`ops_*` / agent-team / MCP 资源）也挡住，再装配套的独立插件 `dsh-onebot-qq-opsgate`：
> `dsh plugin --profile web add github:YUsaltyfish/dsh-onebot-qq-opsgate`（必须装在 `dsh-onebot-qq` 之后）。
> 不装也能正常用，只是 QQ 会话的工具面更大，token消耗略微增加，可能导致群聊天时调用不该用的工具而产生风险。详见 [`docs/安装与卸载.md`](docs/安装与卸载.md)。

> **可选**：「看视频 / 看视频链接」需要另跑一个本地解析侧车（ffmpeg 抽帧，独立服务）；不装也完全不影响聊天，只是视频/链接按普通消息处理。

## 快速开始（4 步）

1. NapCat 登录 QQ，开启 WebSocket（默认 `ws://127.0.0.1:3001`）与 HTTP（默认 `http://127.0.0.1:3000`），记下 token（可空）。
2. DSH 设置 →「QQ 控制台」→「NapCat 连接」填地址/token → 点「测试 NapCat 连接」。
3. 「群聊」页顶部填**主人 QQ**（必填）→ 保存后自动连接。
4. 在 QQ 里 @ 机器人（或私聊）→ 有回复即可用。

> 首次启动缺 `adminQq` 会进入「待配置模式」：控制台和工具可用、不连 NapCat，填完自动连接。

## 控制台与人设

- **控制台**集成在 DSH 内置设置页，可配置程度高：16 个页签、热改即生效。
- **人设**可以直接让 AI 照随包的 `personas/_模板.md` 写一份；优秀程度看用心程度，推荐让模型多用示范对话。

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/README.md`](docs/README.md) | **功能手册总览（先看这个）**：按任务找文档 + 全部功能索引 |
| [`docs/使用说明书.md`](docs/使用说明书.md) | 功能怎么用：控制台、生图、表情、群记忆、人设与句池 |
| [`docs/安装与卸载.md`](docs/安装与卸载.md) | 安装 / 首次配置 / 升级 / 卸载 / 回滚 |
| [`docs/开发指南.md`](docs/开发指南.md) | 架构与子插件 SDK（贡献者 / 二次开发必读） |

其余文档（Windows、配置参考、排错、运维接口）统一从 [功能手册总览](docs/README.md) 进。

## 隐私

- 包内**不含**任何真实 QQ 号、群号、token、API Key 或服务器路径；示例都是占位值。
- 运行数据（配置、人设、表情库、群记忆、日志）都在你自己的数据目录，不进仓库、不进 npm 包。

## License

[MIT](LICENSE)

---

> 欢迎参与测试和维护。请先脱敏再提交问题，勿附真实配置、账号或会话数据。

> [!WARNING]
> 本插件和文档由 AI 生成，内容仅供参考，请仔细甄别。
