# 答题助手 · 考试刷题 / Exam helper（v2.0 · DSH 0.3.0-rc.2+ & DSH Go NA v1.5）

> **原作者致谢与社区声明**：本项目基于原作者 **JLTT（[`@aishenkiki`](https://github.com/aishenkiki)）** 的开源项目 [`aishenkiki/dsh-go-exam-helper`](https://github.com/aishenkiki/dsh-go-exam-helper)（MIT License）进行架构升级与二次开发，完整保留原作者版权与许可协议（见 [`LICENSE`](./LICENSE) 与 [`NOTICE.md`](./NOTICE.md)）。
> 本仓库为面向 **DSH `0.3.0-rc.2+` 与 DSH Go NA v1.5** 的非官方社区适配分支，与 DeepSeek 官方、DSH Go 官方及原作者无隶属关系。
> **合规提示**：本工具仅限**个人学习复习、自测练习、无障碍辅助阅读及插件架构技术研究**，严禁用于违反法律法规、考试纪律、学术诚信或平台规则的场景，使用者需自行承担全部合规责任。

原作者：JLTT · 上游仓库：<https://github.com/aishenkiki/dsh-go-exam-helper> · DSH Go 官网：<https://go.dshtui.com>

盯着屏幕，认出题目后把「第 N 题 · B」和答案原文弹成顶部通知。题库可选：查表约 1 秒，模型约 2 秒。

### v2.0 架构升级要点

- **DSH `0.3.0-rc.2` ~ `0.3.0-rc.4`（及 `0.3.x`）宿主适配**：
  - 模型鉴权迁移至宿主 `ctx.deepseekAuth.authorize(...)`，支持 DeepSeek 账号、DeepSeek API Key 与自定义模型路由，不再硬读 `.credentials.yaml`；
  - 网页路由（`/plugin-exam/status`、`POST /plugin-exam/ctl`、`POST /plugin-exam/import`）显式声明 `auth: 'required'`，对齐 `dsh-host-webserver` 鉴权规范；
  - 移除 `dsh.client.immediately: true`，兼容 React 19 与 `0.3.0` 客户端脚本隔离规范。
- **受管 IPC 运行时（零 shell、零凭据泄露）**：
  - 宿主通过 `child_process.fork()` 直接管理 `payload/watch.mjs`，彻底移除 `ctl.sh`、`spawnSync` 阻塞调用和 `watch.log` 正则轮询；
  - 子进程不持有任何凭据，所有文本与视觉请求通过 IPC RPC 委托宿主发起；
  - 插件停用、重载或卸载时通过 Cordis 4 `ctx.effect` 优雅关闭桥接，防止顶部悬浮条残留。
- **DSH Go NA v1.3 / v1.5 原生能力**：
  - 支持 **NA v1.3 `files` 系统文件选择器**（`pickFile` + `readPickedFile` 直接在内存解析题库，旧版 App 自动降级至目录扫描 / 路径导入）；
  - 新增 **NA v1.5 原生常驻 Dock（`composer.docks`）**、**设置中心集成（`settings.items`：模型凭据策略 / 仅用本地题库）** 与 **私有 KV 存储（`ctx.dshGo.storage`）**。

**同一个包，两端都能用：**

| 环境 | 界面 |
|---|---|
| **DSH Go 手机 App（原生）** | 主面板（系统选文件导入 / 自检 / 最近作答）+ 原生常驻 Dock + 设置中心开关 + 输入框「+」与胶囊入口 |
| **DSH 网页端**（手机浏览器、电脑浏览器） | 输入框上方小胶囊「● 答题」，点开可查看题库、切换「仅题库」、导入文件与开始 / 停止 |

## 运行前提（很重要）

| 前提 | 说明 |
|---|---|
| **DSH 版本** | `>=0.3.0-rc.2 <0.4.0-0`（Node.js `^24.22.3 \|\| >=26.13.1`） |
| **安卓手机 + 本地 DSH Go 引擎** | 读屏依赖本地安卓桥接，iOS / PC / 远程无头容器不支持 |
| **手机操控已开启** | 设置 → 手机操控（无障碍 / Shizuku / 自连 ADB 任一） |
| **用时保持亮屏、解锁** | 熄屏会自动暂停读屏并推送故障提示 |

## 安装与验证

本地开发校验与单测：

```sh
npm run preflight
npm test
```

打包并安装到本机 DSH Go 引擎：

```sh
npm pack
dsh plugin add ./dsh-go-exam-helper-2.0.0.tgz
```

## 隐私与社区声明

- 截图只用于识别题目，经宿主 `ctx.deepseekAuth` 只发给**你自己配置的模型**，子进程不保存凭据
- 偏好配置存储在插件私有 KV 空间（`ctx.dshGo.storage`），卸载自动回收
- 仓库不含任何第三方题库、个人凭据或私有数据
- 完整原作者致谢与社区合规条款见 [`NOTICE.md`](./NOTICE.md)

## 许可

[MIT License](./LICENSE) — 完整保留原作者 `Copyright (c) 2026 aishenkiki` 声明。
