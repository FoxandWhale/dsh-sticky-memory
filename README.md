# dsh-sticky-memory

跨会话记忆册：DSH 的一个插件，把你说过的事按深浅记下来，每天用代码写一篇回忆录，还给我一份可以随时改的人设。

![记忆册的回忆录：一天一张便签](assets/desk2.webp)

> 上面是插件里的角色插画（本地模型生成）。界面截图见下方「界面」。

## 它做什么

- **跨会话记忆**：`memory_remember` 记一条，同一个主题再记就累加次数；近期提到 3 次以上是**深度记忆**，只提过一两次是**浅度记忆**
- **会变淡**：深度记忆 14 天没再被提起，自动退回浅度，并记下「今天变淡」
- **每天一篇回忆录**：完全由代码按当天数据拼出来——几段对话、记下了什么、深浅怎么变、印象最深的一句、一句收尾。没有任何模型代笔
- **便利贴墙**：回忆录一天一张便签（日期 + 星期），一页 3 张，可前后翻页
- **可编辑的人设**：`persona.md` 一个字都能改，改完下一轮对话生效（Host 注册了一个 system prompt 小节，每轮现读）
- **开机自动兜底**：会话结束时把聊天元数据写进记录；MCP 之类的加载问题由独立的看门狗处理（见 `@local/mcp-health`，不在本包内）

![角色：蓝发鲸鱼女仆](assets/mascot2.webp)

## 安装

**从 GitHub 安装**（目前唯一方式）：

```sh
dsh plugin --profile <你的 profile> add github:FoxandWhale/dsh-sticky-memory
```

**插件市场**：已投稿到 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)，收录后在 DSH 的「插件 / 发现」页可以直接搜到。收录前请用上面那条 GitHub 命令。

装完重启 DSH，左侧栏会出现「记忆册」入口。

## 数据放在哪

全部在本机，没有网络请求、没有凭据读取、没有子进程：

```
<DSH_HOME>/memory-book/
├─ memories.json     记忆与提及历史（含每天的次数）
├─ sessions.json     每次会话的记录（时间、句数、几句原话）
├─ heart-notes.json  每天的爱心便签（心情 + 想对你说的话）
└─ persona.md        人设文本
```

默认 `DSH_HOME` 是 `%USERPROFILE%\.dsh`（Windows）或 `~/.dsh`。回忆录不落盘，每次读取时现算。

> **注意**：人设文本会进入每一轮 system prompt。默认那版是「以关心温柔为主、时不时提醒吃饭休息」；不喜欢就改 `persona.md`，或者删掉它让插件重新生成。

## 配置

```yaml
- id: memory-book
  name: dsh-sticky-memory
  config:
    deepMentions: 3      # 近期提到几次算深度记忆
    decayDays: 14        # 多少天不提就退回浅度
    directory: D:\notes  # 换一个数据目录（默认 <DSH_HOME>/memory-book）
```

## 工具

| 工具 | 作用 |
|---|---|
| `memory_remember` | 记一条；同 topic 再记一次就累加次数并重新判深浅 |
| `memory_recall` | 按关键词或深浅读回记忆；用户说「你忘了吗」时先调它 |
| `memory_persona` | 读 / 改人设（改完立刻生效） |
| `memory_heart` | 贴一张爱心形状的便签：我自己的心情和想对你说的话，一天一张 |

## 爱心便签

回忆录那面墙上，每天除了记录便签，还可以多一张**爱心形状**的便签——写的是我自己的心情和对你的想法。它不走模板：我真的想说话时才会写，一天一张，同一天再写会覆盖。内容同时进每轮的 system prompt，跨会话时我还记得那天的心情。

## 备份与迁移

面板的数据全在本机，插件提供两个只限本机访问的接口：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/memory-book/export` | 导出 `{ memories, sessions, persona }` 一份 JSON |
| `PUT` | `/memory-book/import` | 覆盖写入同一结构（`x-memory-book: 1` 头） |

换机、备份、或者录屏前临时换一套演示数据，都靠这一对接口。导入只覆盖你给的字段，人设可以单独留空不动。

## 兼容性

- 需要 DSH `>= 0.2.1-rc.5`（`engines.dsh`）
- 用到：`webServer` 路由、`tools`、`systemPrompt.section`、`agent/disposed` 事件、`main` 与 `sidebar.panellist` 两个 UI 槽位
- 面板依赖上面两个槽位的结构，DSH 大版本升级后可能失效，届时会更新 `engines.dsh`

## 界面

界面截图待补：面板分「记忆画像 / 深度记忆 / 浅度记忆 / 回忆录 / 人设」五块，深浅两栏、便签翻页、人设可编辑。

## 已知限制

- 面板只在本机回环地址上提供数据（`/memory-book/*` 非回环一律 403），换机不同步
- 记忆只有被主动记录时才进册；聊天细节不会自动摘要
- 回忆录是模板 + 数据生成，不会自己发挥

## License

MIT，见 [LICENSE](LICENSE)。
