# ChatGPT Reset

ChatGPT Reset 是一款中文 Chrome 扩展，跟踪 [Tibo（@thsottiaux）](https://x.com/thsottiaux) 在 X 上发布的 ChatGPT 和 Codex 额度消息。它会把预告换算为本地时间，并在有新消息时发送桌面通知。无需 API 密钥或自建服务器。

**[下载扩展 ZIP](https://github.com/shuo-huge/chatgpt-reset/releases/latest/download/ChatGPT-Reset.zip)** · [版本记录](https://github.com/shuo-huge/chatgpt-reset/releases) · [反馈问题](https://github.com/shuo-huge/chatgpt-reset/issues)

<img src="docs/preview.png" width="380" alt="ChatGPT Reset 弹窗示例，展示重置预告、推文原文及观测时间">

截图为历史示例。Data: [codex-reset.com](https://codex-reset.com/)

## 安装

1. 使用 Chrome 120 或更高版本。下载 `ChatGPT-Reset.zip` 并解压到固定文件夹。若已克隆仓库，可直接使用 `extension` 文件夹。
2. 在 Chrome 地址栏输入 `chrome://extensions/`，打开右上角的「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择直接含有 `manifest.json` 的文件夹。可在扩展程序菜单中固定「ChatGPT Reset」。

Chrome 会从这个文件夹读取扩展，请保留它。更新文件后，在扩展管理页点击重新加载。可参阅 [Chrome 安装说明](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)。

## 使用

- **自动检查**。安装时同步已有推文，此后默认每 5 分钟检查一次。首次同步静默处理。右上角可以刷新或调整检查频率、显示时区和桌面通知。为遵守数据源的请求限制，两次联网检查至少间隔一分钟。
- **桌面提醒**。默认提醒新的重置预告、进展、取消或完成。明确时刻和截止时间可额外开启提前 10 分钟提醒。已过期的预告不触发倒计时。Chrome 关闭、设备休眠、系统禁用通知或数据源延迟都可能造成延迟或漏报。
- **直接从 X 检查**。在 Tibo 的 X 主页或单条推文页加载好后，点击扩展图标。扩展在当前页查找已加载的本人推文，核对作者、时间和原帖链接，跳过其他账号的转发和引用。X 改版、折叠长文或要求登录可能导致漏读。这种情况下可以展开原文并使用「粘贴推文」。
- **粘贴推文**。输入英文原文，按设备本地时间填写真实发推时刻。可用 `We will reset usage within the next hour.` 试算。手动输入不会保存、上传、加入历史或发送提醒。
- **历史记录**。点击每条消息的时间可打开 X 原文。近 30 天的本地样本中有至少 3 个不同观测时间时，显示 3 小时一组的分布图。样本可能不全，历史分布不能保证下一次时间。

## 如何读结果

| 标记 | 含义 |
| --- | --- |
| 重置预告 | 识别出将要重置的表述。最晚表示截止时间，可能提前。约表示原文给出估计。仅给出日期时显示对应的本地日期范围。 |
| 正在重置 / 时间已过 | 仍在处理或预告已过期，等待新消息。 |
| 已宣布完成 | Tibo 在推文中表示已完成。 |
| 已观测 | 数据源对同一条推文给出了有时间戳的重置观测，无法证明每个账号都已到账。 |
| 重置卡 | 可自行使用的重置机会。收到卡片时额度不会自动恢复。 |
| 未确认 | 暗示、条件句或信息不足，不生成确定倒计时。 |

插件使用本机英文规则解析时间。相对表达按发推时间计算，PT 随美国太平洋夏令时变化，PST 和 PDT 按明确的 UTC−8、UTC−7 换算。未写时区时默认美国太平洋时间。EOD 按当日结束估算。无法确认的时区、跨帖指代、玩笑、复杂多时间表达可能被漏读或误判，请以原帖为准。

**个人额度请查看[用量页](https://chatgpt.com/codex/settings/usage)。** 额外重置的适用账号与范围取决于当次公告，和个人的日常刷新周期分开。扩展不会读取、兑换或更改任何额度。详见 [OpenAI 重置说明](https://help.openai.com/en/articles/20001498-how-resets-work-in-codex)。

## 数据来源与权限

Data: [codex-reset.com](https://codex-reset.com/) · [公开接口文档](https://codex-reset.com/developers)

后台只向 `https://codex-reset.com/api/feed` 发起不携带凭据的 GET 请求。第三方公开源会整理 X 推文，可能有延迟或遗漏。网络错误时保留上次缓存，限流时遵守 Retry-After。无需在后台打开 X，也不向数据源上传浏览记录、账号信息或手动输入的内容。

- `alarms` 定时检查和安排提醒。通知需要 `notifications` 权限。
- `storage` 将设置、同步状态和相关公开推文保存在本机，合并时只保留近 90 天内最多 60 条。
- `activeTab` 与 `scripting` 用于点击扩展时检查当前页面。仅当网址为 `https://x.com/thsottiaux` 或其子路径时执行页面读取。

本项目是独立工具，与 OpenAI、Tibo 及 X 无隶属关系。

## 开发检查

扩展使用 Manifest V3、原生 JavaScript 和本地图形资源，不需要打包工具或运行时依赖。

- 在项目根目录执行 `npm test`，使用 Node.js 22 或更高版本检查时间、分类、去重、数据源和提醒逻辑。
- 可选的离线浏览器测试依赖 Python、Playwright 和 Chromium。安装后执行 `python tests/browser.py`。测试使用临时浏览器配置、本机模拟数据源和模拟 X 页面，不向真实账号发送请求或通知。
- 运行 `python scripts/package.py` 生成可解压加载的 `ChatGPT-Reset.zip`。打包使用 Python 标准库，包含扩展文件及许可证。

## 开源许可

项目代码使用 [MIT 许可证](LICENSE)。第三方推文、数据及商标的权利归各自权利人所有。使用公开数据源时请保留来源链接，并遵守其[接口说明](https://codex-reset.com/developers)。
