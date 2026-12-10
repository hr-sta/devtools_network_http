# DevTools Network HTTP Bridge

把 Chrome 或 Edge DevTools **Network 面板已经记录的请求**同步到本机 HTTP 接口，方便脚本或 AI 工具读取请求与响应。

本项目包含一个零第三方依赖的 Python 服务和一个 Chromium DevTools 扩展。扩展读取 DevTools 提供的 HAR 记录及响应正文，再发送到仅监听 `127.0.0.1` 的服务。

## 功能

- 读取当前 Network 面板已有的记录，并同步之后完成的请求。
- 提供请求 URL、方法、请求头、请求体、响应状态、响应头和响应正文。
- 内置管理页面，支持标签页、URL、资源类型、方法、状态组合筛选，以及详情查看、勾选清除、筛选清除和全部清空。
- 可在扩展图标中勾选保留的资源类型，默认排除 Img 和 CSS；支持“仅 Fetch/XHR”和“全部”。
- 关闭 DevTools 后自动清理该会话；关闭通知丢失时，30 秒无心跳后清理。
- Python 服务仅使用标准库；不需要 Node.js、数据库或额外 Python 包。

## 使用
需要支持 `chrome.devtools.network` 的 Chrome、Edge 或其他 Chromium 浏览器，以及 Python 3.9 或更新版本。

### 1. 启动本地 HTTP 服务

在项目目录打开终端并运行：

```bash
python3 server.py
```

默认监听 `127.0.0.1:8765`。需要使用其他端口时，例如 9000：

```bash
python3 server.py --port 9000
```

更换端口时，同时修改 `extension/devtools.js` 中的 `base_url`，然后重新加载扩展。

### 2. 加载 DevTools 扩展

1. 打开 `chrome://extensions` 或 `edge://extensions`。
2. 开启“开发者模式”，选择“加载已解压的扩展程序”。
3. 选择本项目中的 `extension/` 目录。
4. 打开目标网页的 DevTools → Network，并保持 DevTools 打开。

扩展会读取当前 Network 记录，并继续同步新完成的请求。扩展安装前已打开的 DevTools 可能需要关闭后重新打开；DevTools 若未保留早先记录，扩展无法恢复这些记录。

### 选择保留的资源类型

点击浏览器工具栏中的扩展图标，勾选需要保留的类型：Fetch、XHR、HTML (Doc)、CSS、JS、Img、Media、Font、WS、Manifest、Other。默认保留除 Img 和 CSS 外的类型，点击“仅 Fetch/XHR”可专门保留接口请求；点击“JS / HTML / Fetch / XHR”可同时保留这四类。

设置自动保存，并应用到此扩展的所有 DevTools 页面。取消勾选会在下一次心跳时（正常约 2 秒）清除该类型的已有缓存；新请求在读取响应正文前就会被过滤。再次勾选会补读当前 HAR 仍然保留的记录；全部不勾选表示不保留任何请求。

分类优先使用 HAR 的 `_resourceType`，缺失时按 MIME 判断；无法区分时归为 Other。WS 仅指 HAR 提供的请求记录，不包含 WebSocket 帧。扩展的勾选与原生 Network 面板的显示筛选相互独立。

### 3. 使用管理页面

启动服务后，在浏览器打开 **http://127.0.0.1:8765/**，无需手动填写标签页 ID。

- 标签页下拉框自动列出已有记录的标签页；支持 URL 关键字、方法、状态码和资源类型组合筛选。
- 可快捷选择“仅 Fetch / XHR”或“JS / HTML / Fetch / XHR”；这里的选择只改变显示，实际保留类型仍在扩展图标中设置。
- 点击 URL 查看请求头、请求正文、响应头和响应正文。抓到的 HTML/JS 仅作为文本显示；Base64 正文标注编码并显示原文。
- 可清除勾选项、当前筛选结果或全部缓存，操作前会提示确认。筛选结果按操作时的记录 ID 删除，不会顺带删除后来到达的新 ID。
- 自动刷新可选关闭、2 秒、5 秒或 10 秒；默认关闭，切回隐藏的标签页后可手动刷新。
- 列表使用 `GET /requests?summary=1`，只读取摘要；点击 URL 后用 `GET /requests/{id}` 读取完整记录。
- 批量清除接口：`POST /requests/delete`，JSON 请求体为 `{"ids":["记录ID"]}`，返回 `{"deleted":1}`。允许 1 至 1000 个有效 ID；不存在的 ID 忽略，重复 ID 仅计一次。原有 DELETE 接口保留。

页面与 API 使用相同端口。更新后重启 Python 服务即可使用页面；页面文件 `ui/` 须与 `server.py` 一起保留。

### 4. 通过接口查询记录

浏览器打开 `http://127.0.0.1:8765/requests`，或使用命令行：

```bash
curl http://127.0.0.1:8765/health
curl http://127.0.0.1:8765/requests
curl --get http://127.0.0.1:8765/requests --data-urlencode 'url=/api/'
curl 'http://127.0.0.1:8765/requests?tab_id=17'
curl 'http://127.0.0.1:8765/requests?type=fetch,xhr'
curl 'http://127.0.0.1:8765/requests?type=js,html,fetch,xhr'
curl -X DELETE http://127.0.0.1:8765/requests
curl -X DELETE 'http://127.0.0.1:8765/requests?tab_id=17'
```

停止服务时，在终端按 `Ctrl+C`。

## HTTP API

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/` | 打开抓包管理页面 |
| `GET` | `/requests?summary=1` | 读取摘要列表，不含头部和正文；可与查询过滤组合 |
| `POST` | `/requests/delete` | 按 JSON `ids` 数组批量清除记录，返回 `deleted` |
| `GET` | `/health` | 查看当前记录数量和因容量上限被移除的数量 |
| `GET` | `/requests` | 读取所有记录；返回 `count` 和 `items` |
| `GET` | `/requests?url=关键字` | 按请求 URL 子串筛选 |
| `GET` | `/requests?tab_id=17` | 按标签页 ID 筛选；可与 `url` 同时使用 |
| `GET` | `/requests?type=fetch,xhr` | 只查询所列资源类型；可与 `url`、`tab_id` 组合 |
| `GET` | `/requests?type=js,html,fetch,xhr` | 查询 JS、HTML 和接口请求；`js/html` 分别对应 `script/document` |
| `GET` | `/requests/{id}` | 读取一条记录 |
| `DELETE` | `/requests` | 清空全部标签页的服务缓存，无需 `tab_id` |
| `DELETE` | `/requests?tab_id=17` | 手动清理指定标签页记录 |

清空全部缓存返回如 `{"deleted": 12, "tab_id": null}`；按标签页清理则返回对应的整数 `tab_id`。删除接口仅支持可选的单个整数 `tab_id`，空值、重复值或其他参数返回 400。清理保留抓包会话，进行中和后续请求仍可进入缓存；不会清空浏览器原生 Network 面板。

每条记录的主要字段：

| 字段 | 内容 |
| --- | --- |
| `entry.request` | HAR 请求字段，包括 URL、方法、请求头和可能存在的 `postData` |
| `entry.response` | HAR 响应字段，包括状态码、响应头和 MIME 类型 |
| `body.content` | 响应正文；无法读取时为 `null` |
| `body.encoding` | `base64` 表示正文使用 Base64 编码；空字符串表示文本 |
| `body.error` | 正文不可用时的原因；正常读取时为 `null` |
| `tab_id` | DevTools 当前检查的浏览器标签页 ID |
| `resource_type` | 规范化资源类型，如 `fetch`、`xhr`、`image`、`stylesheet` |
| `session_id` | 当前 DevTools 页面的会话 ID；重新打开会生成新会话 |

示例：

```bash
curl 'http://127.0.0.1:8765/requests?url=example'
```

AI 工具如何读取和解释 API 返回值，见 [`skills/devtools-network-http/SKILL.md`](skills/devtools-network-http/SKILL.md)。

## 限制与隐私

- 只提供 DevTools API 已记录的数据；不捕获 DevTools 打开之前未记录的请求。
- WebSocket 帧、未完成的长连接及 DevTools 已清除的响应正文不在支持范围内。
- 服务最多保留最近 1000 条记录；数据只保存在内存中，服务停止后清空。
- 服务只监听回环地址，但本机其他程序仍可以访问接口。抓包可能包含 Cookie、Authorization 和业务正文；不要将服务端口转发到公网，也不要上传未脱敏的抓包数据。
- 扩展每 2 秒更新会话心跳。关闭整个 DevTools 时清理本会话；若浏览器退出或关闭通知丢失，服务在最后一次成功心跳约 30 秒后清理。切换 Network、Console 等面板不会关闭会话；浏览器长时间挂起导致心跳过期时也会清理，恢复后重新同步当前 HAR。
- 为避免普通网页跨域读取，CORS 响应只允许扩展来源；命令行和浏览器地址栏可直接访问本地接口。

## 项目文件

```text
server.py                              本地 HTTP 服务
ui/index.html                          管理页面
ui/app.js                              筛选、详情与清理交互
ui/style.css                           管理页面样式
extension/manifest.json                Chromium 扩展清单
extension/devtools.html                DevTools 扩展页面
extension/devtools.js                  读取 HAR 并上报到本地服务
extension/resource_types.js            类型分类与默认选择
extension/popup.html                   类型选择面板
extension/popup.js                     保存勾选设置
skills/devtools-network-http/SKILL.md  给 AI 助手的接口使用说明
README.md                              项目简介与使用文档
```

本发布目录不包含测试、回滚脚本或开发过程记录。发布前请为项目选择并添加合适的开源许可证；当前版本未声明许可证。

升级此版本后，请停止旧 Python 服务并重新启动，在扩展管理页重新加载扩展，再重新打开目标网页的 DevTools。新版扩展与服务通过 `/sessions` 管理心跳，需一同升级。
