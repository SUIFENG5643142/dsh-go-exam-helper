# 原作者致谢与社区合规声明 / Attribution & Community Compliance Notice

## 1. 原作者与开源许可说明（Upstream Attribution）

- **原项目（Upstream）**：[`aishenkiki/dsh-go-exam-helper`](https://github.com/aishenkiki/dsh-go-exam-helper)
- **原作者（Original Author）**：**JLTT**（[`@aishenkiki`](https://github.com/aishenkiki)）
- **DSH Go 官网**：<https://go.dshtui.com>
- **开源协议（License）**：本项目完整继承并保留原项目的 **MIT License**（见根目录 [`LICENSE`](./LICENSE)，`Copyright (c) 2026 aishenkiki`）。

本仓库（[`SUIFENG5643142/dsh-go-exam-helper`](https://github.com/SUIFENG5643142/dsh-go-exam-helper)）是基于原项目 `v1.7.16` 派生的**社区架构升级分支（v2.0.0）**，主要面向 **DeepSeek Harness (`@deepseek-ai/dsh`) `0.3.0-rc.2` ~ `0.3.0-rc.4`（及 `0.3.x`）** 与 **DSH Go `2.2.0`（NA v1.5）** 进行宿主契约适配与工程现代化改造（包括 `ctx.deepseekAuth` 宿主模型代理、`dsh-host-webserver` 鉴权路由、受管 IPC 子进程、NA v1.3 `files` 文件选择器、NA v1.5 原生 Dock / 设置集成 / 私有 KV 存储与单元测试）。

本分支**并非** DeepSeek 官方、DSH Go 官方或原作者 JLTT 发布的官方版本；如与原项目产生差异，请勿将本分支问题归责于原作者。

---

## 2. 社区合规与合理使用声明（Acceptable Use & Disclaimer）

1. **合法与合规用途**：本插件源码仅用于**个人学习复习、自测练习、无障碍辅助阅读以及 DSH / DSH Go 插件架构技术研究**。
2. **禁止不当使用**：严禁将本项目用于任何违反国家法律法规、学术诚信规范、学校/考试机构纪律或第三方平台服务条款的场景（包括但不限于正式考试作弊、绕过监考或安全限制等）。
3. **责任自负**：本软件按 MIT 协议以“现状（AS IS）”提供，不提供任何明示或暗示的担保。因使用、修改或分发本项目产生的一切合规与法律责任，均由使用者自行承担。
4. **隐私与数据安全**：
   - 本仓库不包含任何第三方题库、个人凭据、API 密钥或私有数据；
   - 截图与文本仅通过用户自行配置的宿主模型服务（`ctx.deepseekAuth`）发送至用户指定的模型端点，不经过任何第三方中转；
   - 运行态偏好保存在插件私有 KV 空间，卸载插件时由宿主自动清理。

---

## English Summary

This repository is an unofficial community fork of [`aishenkiki/dsh-go-exam-helper`](https://github.com/aishenkiki/dsh-go-exam-helper) originally authored by **JLTT (`@aishenkiki`)** under the **MIT License** (see [`LICENSE`](./LICENSE)). All original copyright and license notices are preserved verbatim.

It upgrades the plugin architecture for **DeepSeek Harness (`@deepseek-ai/dsh`) `0.3.0-rc.2+`** and **DSH Go NA v1.5** and is not affiliated with DeepSeek, DSH Go, or the original author. This project is provided strictly for personal study, self-testing, accessibility assistance, and plugin architecture research; any use violating applicable laws, academic integrity policies, examination rules, or third-party terms of service is strictly prohibited. Users assume sole responsibility for compliance.
