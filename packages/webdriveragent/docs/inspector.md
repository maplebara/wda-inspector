# WDA Inspector：iPad/iPhone 内置网页版 UI 检查与交互面板

WDA Inspector 是由 WebDriverAgent 自己提供的网页版 UI 检查与交互页面，包含**查看**和
**交互**两种显式模式。iPad/iPhone 运行定制版 WDA 后，PC 浏览器访问 WDA 的 HTTP 地址即可看到
当前前台应用的截图和控件树；默认的查看模式是只读的，移动鼠标高亮控件、点击后在右侧查看
属性。切到交互模式后，可以用鼠标发送点按、滑动、长按，并通过操作栏输入文本或发送按键。
页面 HTML、CSS、JavaScript 全部由 WDA 通过 HTTP 返回，不需要额外 Web 服务、桌面客户端或
浏览器插件。

![WDA Inspector 浏览器界面：左侧控件树、中间吸附截图与选中框、右侧控件属性](images/inspector-browser-preview.png)

> 上图为**本地 mock 快照**的浏览器界面预览（非 iPad 真机截图），展示查看模式的三栏布局、鼠标
> 悬停选中框与属性联动；当前版本顶部还提供“查看/交互”模式切换和操作栏。真实界面内容来自
> iPad 上当前前台应用。

> **没有 Mac？** 如果只有 Windows、iPhone 和 iPad（iOS/iPadOS 18+、免费 Apple ID），参见
> [Windows 无 Mac 云端构建、Sideloadly 签名和 go-ios 启动说明](windows-without-mac.md)。
> 该路径已在 iPhone XR / iOS 18.6 上实测通过；仍请注意免费签名对嵌套 XCTest 包的限制。

## 工作方式

```text
PC 浏览器
  │  GET /inspector（HTML/CSS/JS）
  │  GET /inspector/api/screenshot.png（动作期间实时预览轮询）
  │  GET /inspector/api/snapshot（PNG + 控件树 JSON）
  │  POST /inspector/api/{tap,longPress,swipe,text,key}（交互模式）
  ▼
iPad 上的 WebDriverAgentRunner（XCTest 进程）
  ├─ FBScreenshot：截取原始分辨率 PNG
  ├─ XCUIApplication.fb_inspectorTree：采集辅助功能树（检查器专用可见性快路径）
  └─ 返回 JSON；页面 JavaScript 负责命中测试、高亮、树和属性面板
```

> **URL 提示**：请访问不带尾斜杠的 `/inspector`。当前 `FBRoute` 在合成带 session 的路由时会
> 去掉尾斜杠，因此已安装构建中的 `/inspector/` 会返回 404；源码已加入带尾斜杠的兼容路由，
> 但需重新构建并安装后才生效。

检查器接口不要求先创建 WebDriver session：

- 存在活跃 session 时，检查 `session.activeApplication`；
- 没有 session 时，检查当前前台应用；
- **查看模式**只读取与显示，不向设备发送点击、输入或修改，也不会创建/销毁 session；
- **交互模式**的动作接口同样不创建/销毁 session，而是作用于同一个目标 App；这些动作会真实
  改变设备状态。

> 动作路由只在 iOS 目标构建中注册（本项目面向 iPhone/iPad）；tvOS/watchOS 构建保持只读。

检查器只新增在仓库的 WebDriverAgentLib 中，会随 `WebDriverAgentRunner` 构建进 iPad 上
运行的测试包。它不是一个独立的 App，也不是系统 LaunchDaemon。

## 一、准备 Mac、iPad 与签名

需要一台装有 Xcode 的 Mac（Windows/Linux 无法编译、签名或启动 iOS XCTest），以及一台
已连接 iPad 的签名证书/Apple Developer Team。

1. 用数据线把 iPad 连接到 Mac，解锁 iPad，在“信任此电脑”弹窗中信任 Mac。
2. iPad 打开 **设置 → 隐私与安全性 → 开发者模式**，启用后按提示重启并确认。
3. 在 Mac 的 Xcode 中打开
   `packages/webdriveragent/WebDriverAgent.xcodeproj`。
4. 在 Xcode 的 **Settings → Accounts** 登录 Apple ID。个人免费 Team 也可以尝试签名，
   但有效期和可注册设备数受 Apple 限制；长期使用建议付费 Apple Developer Team。
5. 在项目目标列表中分别选择 `WebDriverAgentLib` 和 `WebDriverAgentRunner`：
   - 在 **Signing & Capabilities** 勾选 **Automatically manage signing**；
   - 选择你的 Team；
   - 为两者设置**你自己的、全局唯一**的 Bundle Identifier，例如
     `com.yourcompany.wda.WebDriverAgentLib` 和
     `com.yourcompany.wda.WebDriverAgentRunner`。
   - 不要使用默认的 `com.facebook.*`，它不属于你的 Team，无法签名。
6. 确认 Xcode 顶部目标为 `WebDriverAgentRunner`，运行目标选择你的 iPad，而不是模拟器。
   若设备未注册，按 Xcode 提示将 iPad 注册到 Team。
7. 保持 iPad 解锁并连接；首次启动后，如系统要求信任开发者，请到
   **设置 → 通用 → VPN 与设备管理** 信任对应开发者证书。

> 这里只列出直接使用本地仓库编译安装的步骤。不要把预编译的官方 WDA 文件拷进来替代这次
> 构建，否则不会包含 `/inspector` 新路由。第一次运行会编译并安装到 iPad；以后只要设备上
> 的签名仍有效，可以用 `test-without-building` 启动同一份构建产物（见下文）。

## 二、安装并启动到 iPad

### 方式 A：Xcode 图形界面（首次最简单）

1. 确认 Scheme 是 **WebDriverAgentRunner**，Destination 是你的 iPad。
2. 选择 **Product → Test**（默认快捷键 `⌘U`）。Xcode 会构建 `WebDriverAgentLib` 和
   `WebDriverAgentRunner`，通过 UI Testing Runner 安装并启动到 iPad。
3. 保持这个测试运行，查看 Xcode 控制台，等待出现类似输出：

   ```text
   ServerURLHere->http://192.168.1.23:8100<-ServerURLHere
   ```

   WDA 默认使用 8100；若端口被占用，会尝试 8101–8199。以日志里实际打印的地址/端口为准。
4. 不要点击停止按钮，也不要让 Mac 睡眠。关闭 Xcode 或停止测试会结束 WDA 进程。

### 方式 B：先在 Xcode 配好签名，再用终端启动

在 Mac 终端进入本仓库的 `packages/webdriveragent`：

```bash
xcodebuild test \
  -project WebDriverAgent.xcodeproj \
  -scheme WebDriverAgentRunner \
  -destination 'platform=iOS,id=<IPAD_UDID>' \
  -allowProvisioningUpdates
```

`IPAD_UDID` 可在 Xcode 的 **Window → Devices and Simulators** 中点击 iPad 后复制。
`xcodebuild` 会持续运行测试并保持 WDA HTTP 服务；请保留这个终端。日志格式与方式 A 相同。

如果要在 iPad 上查看调试日志，可在 Xcode 的 Devices and Simulators 选择设备后打开
Open Console；搜索 `ServerURLHere` 或 `WebDriverAgent`。

### “常驻”的实际边界与重启

- WDA 是 XCTest UI Test Runner，**必须在测试进程存活期间运行**。它没有 iOS 普通 App 的
  “开机自启”能力；重启 iPad、结束测试、撤销开发者证书或系统回收后，需要重新启动。
- 退出 App 或锁屏不一定会立即结束运行中的 XCTest，但会让后续截屏/取树失败；使用时机型
  保持 iPad 解锁、屏幕点亮，并关闭会抢占前台的锁屏/通知界面。
- 若已用 `build-for-testing` 得到 xctestrun 文件，可在签名有效时使用
  `xcodebuild test-without-building -xctestrun <path> -destination 'platform=iOS,id=<IPAD_UDID>'`
  重新启动，而无需重编译。
- 如果把 iPad 断开 USB 单独使用，只要 WDA 测试进程仍活着且网络可达，浏览器仍可访问。进程
  一旦结束，仍需用 Mac/Xcode 重新启动。
- 仅供开发/测试使用；没有越狱或 Apple 的专门授权，不能把它变成永久后台守护进程。

### 同一局域网访问

1. 让 iPad 与 PC 连接同一个 LAN/Wi-Fi（避免访客网络/AP 隔离）。
2. PC 浏览器打开：

   ```text
   http://<iPad 的 IP>:8100/inspector
   ```

   直接运行 `xcodebuild` 时 WDA 默认监听所有网卡。如果启动时设置了环境变量
   `USE_IP=127.0.0.1`，它就只监听回环地址，局域网无法访问；请去掉该限制后重启，或使用
   下面的 USB 转发。也可在 iPad 的 **设置 → Wi-Fi → 当前网络详情** 中确认 IP。
3. 首次连通可先验证：

   ```bash
   curl http://<iPad的IP>:8100/inspector/api/screenshot.png --output screen.png
   ```

   得到一张 PNG 即说明 WDA 与检查器路由已启动，不必依赖 PC 的 WebDriver 客户端。

若网络层禁止设备互访，可通过 USB 做本地端口转发。例如在连接 iPad 的电脑安装
libimobiledevice 后执行：

```bash
iproxy 8100 8100 -u <IPAD_UDID>
```

然后在同一台电脑用 `http://127.0.0.1:8100/inspector` 访问。若 WDA 实际日志端口不是 8100，
将上面第二个端口（设备端口）改成日志端口。不同版本的 `iproxy` 参数顺序可能略有差异，以
`iproxy --help` 为准。`iproxy` 只是 TCP 转发，不参与界面或控件逻辑。

## 三、在浏览器中使用

打开 `/inspector` 后，页面自动请求一次截图与控件树，默认处于 **查看模式**。顶部操作栏的
**查看 / 交互** 分段按钮和“交互模式 · 手势将发送到设备”徽标会标出当前模式。

### 查看模式（默认，只读）

- **中间区域**为当前前台应用截图：
  - 移动鼠标：按控件在屏幕上的逻辑点矩形做命中测试，框选最合适的可见控件并显示标签；
  - 鼠标左键点击：固定选中该控件，右侧显示属性，左侧树同步定位；
  - 点击截图空白区域或按 `Esc`：清除固定选中；
  - 截图区域可独立滚动；缩放按钮改变显示尺寸时叠框仍按截图坐标计算。
- **左侧**为控件层级树：
  - 点击三角按钮展开/折叠节点，或用全部展开/折叠操作；
  - 搜索框按类型、标签、名称、值、identifier 过滤，并保留匹配节点的祖先；
  - “隐藏不可见”只影响树列表，不会删除快照里的节点；
  - 悬停可预览截图高亮，点击节点会固定选中最准确的对应节点。节点较多时可折叠无关分支。
- **右侧**显示选中节点的层级路径、逻辑点坐标、`rect`、identifier、label、name、value、
  enabled、visible、accessible、focused、traits、placeholder 等快照属性；可复制选中节点
  JSON。
- 顶栏 **刷新**（或 `F5`）重新截图取树。**自动刷新**默认关闭，可按 1/2/5 秒自动刷新；
  刷新后若同一层级路径仍存在会保留选中，否则清除。取数失败时会保留上一次成功数据并显示
  错误和重试入口。
- 顶栏显示当前是“活跃会话”还是“当前前台应用（无会话）”。在 iPad 上手动切换 App 后，
  刷新（或开启自动刷新）即可检查新的前台 App。
- 查看模式严格只读：文本、清空、发送及所有按键按钮都禁用；在截图上的任何鼠标操作都只用于
  选择控件，不会向设备发送操作。

### 交互模式（鼠标操作设备）

点击操作栏的 **交互** 进入交互模式；点击 **查看** 回到只读模式。左侧树选择、右侧属性和手动
刷新在两种模式下仍可使用，但交互模式下点击截图执行的是设备手势，而不是选中控件。

- **左键单击**：在按下的屏幕逻辑点发送点按（`tap`）。
- **左键拖动**（移动至少 8 个 CSS 像素且逻辑距离 ≥1pt）：从按下点滑动到释放点（`swipe`），
  使用实际鼠标拖动耗时作为手势时长（限制在 0.05–10 秒）；终点超出截图时吸附到屏幕边缘内
  1pt。
- **左键按住不动约 0.6 秒**：发送 0.6 秒长按（`longPress`）。
- **右键单击**：发送 0.8 秒长按（`longPress`），并阻止浏览器右键菜单。
- 交互模式下悬停不会显示控件高亮，只保留选中框；按下时显示起点和拖动轨迹。动作请求进行
  期间会禁用操作栏并忽略新的拖动，避免并发输入；请求成功后即使控件树仍在后台同步，也可
  继续在实时画面上操作。

顶部交互操作栏（仅在交互模式可用）：

- **文本输入框 + 先清空 + 发送**：默认发送到设备当前聚焦的输入框。如果当前选中节点是可见的
  可输入控件（`TextField`、`SecureTextField`、`SearchField`、`TextView`、`ComboBox`）或其
  可输入祖先，会先点按该控件中心再输入。可先在查看模式选中文本框，再切到交互模式；也可在
  交互模式下通过左侧树选择。没有选中可输入控件时，先在交互模式单击输入框使其获得键盘焦点。
  “先清空”发送 `clear:true`；文本为空时只有勾选它才能发送（仅清空输入框）。
- **Home / 音量 + / 音量 −**：发送设备硬件按键。
- **回车 / 删除**：通过当前聚焦的文本输入发送回车／退格，需要输入框已聚焦。
- 操作成功后短暂提示，并在动作请求尚未返回时就轮询实时截图：设备画面一变化先把新画面显示
  出来；动作成功并等画面稳定后，在后台取一次新快照，用匹配的控件树替换旧树并恢复高亮/文本目标。
  失败会显示 WDA 返回的错误信息；若画面已变化但动作请求报错，页面仍会后台重取一次快照
  重新对齐。单次手势/按键超时 25 秒，文本操作超时 90 秒；动作进行期间操作栏显示忙碌状态。
  敏感文本不会回显到错误提示中。

> 交互模式向真实设备发送输入，可能修改 App 数据或导致页面跳转，请在发送前确认当前应用和
> 选中控件。动作接口和 WDA 其他接口一样没有认证；详见下方安全说明。

### 刷新与反馈

刷新、自动刷新和选中保留逻辑在两种模式下相同。交互模式发送动作后采用“先画面、后控件树”
的两段同步：

1. 动作请求进行中，页面约每 60ms 轮询一次 `/inspector/api/screenshot.png`；设备画面一旦
   变化就先用新截图刷新舞台（动作的 HTTP 响应此时可能仍在等待 XCTest 稳定），状态胶囊
   显示“正在点按… · 画面已更新”。舞台用两个 `img` 图层做双缓冲：新帧先在隐藏层加载并
   `decode()` 完成，再切换到可见层；动画过程中不会因为反复替换可见 `<img src>` 而出现
   黑帧或闪屏。
2. 动作响应成功后先等实时画面稳定（连续两帧一致；画面没有变化时只等短暂宽限），再发起
   `/inspector/api/snapshot`。这样不会在页面转场途中拿到新旧页面混合的过渡树。等待和取树
   期间显示“屏幕已更新 · 控件树同步中…”，暂时隐藏旧高亮并避免按旧树坐标发送文本（文本
   目标回退为当前键盘焦点），但交互模式仍可继续拖动/点按；后续动作会让旧快照按世代失效，
   不会覆盖新画面。
3. 与当前动作匹配的新快照到达后，恢复控件树、属性、高亮与文本目标。若画面已更新但快照
   失败，错误提示会说明控件树停留在旧状态，可点“重试”或按 `F5` 重新同步。

对会切换前台 App 的 **Home** 键，在等待画面稳定的基础上再延后约 600ms 才请求控件树快照，
确保系统切换完成后再解析新前台 App；否则立即取树可能仍解析到旧 App 并在 XCTest 等待稳定
时卡住队列。这期间实时截图轮询照常进行。

快照请求排队或同步期间，顶栏“刷新”显示“同步中”，自动刷新暂停；普通刷新失败时仍保留
上一次成功树与截图继续查看。若动作没有引起画面变化，同步会在短暂宽限后照常完成。

界面文案为中文；页面没有外链资源。使用 `contentSecurityPolicy` 仅加载 WDA 同源脚本/样式，
所有 WDA 返回的文本用 DOM API 作为纯文本渲染，避免把控件标签当成 HTML 执行。

## 四、HTTP 接口

以下只读接口均使用 `GET`，无需 WebDriver session，响应 `Cache-Control: no-store`。

| 路径 | 响应 |
| --- | --- |
| `/inspector` | 检查器 HTML（带 CSP）；后续构建也兼容 `/inspector/` |
| `/inspector/inspector.css` | 页面样式 |
| `/inspector/inspector.js` | 页面 ES module，含全部命中/高亮/树/详情逻辑 |
| `/inspector/api/snapshot` | 截图与控件树合并快照，`application/json; charset=utf-8` |
| `/inspector/api/screenshot.png` | 当前屏幕原始分辨率 PNG，`image/png`；交互动作期间用于实时预览轮询 |

`/inspector/api/snapshot` 的主要字段：

```jsonc
{
  "ok": true,
  "version": 1,
  "generatedAt": "2026-12-22T10:00:00.000Z",
  "generatedAtMs": 1797933600000,
  "sessionId": null,
  "application": {
    "name": "设置",
    "bundleId": "com.apple.Preferences",
    "pid": 123
  },
  "screen": { "width": 1024, "height": 1366, "scale": 2 },
  "screenshot": {
    "mimeType": "image/png",
    "width": 2048,
    "height": 2732,
    "base64": "<PNG 的 base64>"
  },
  "tree": {
    "type": "Application",
    "rawIdentifier": "com.apple.Preferences",
    "rect": { "x": 0, "y": 0, "width": 1024, "height": 1366 },
    "isVisible": "1",
    "children": ["…递归节点…"]
  },
  "stats": { "nodes": 123, "visible": 80, "maxDepth": 9 }
}
```

- `screen` 与节点 `rect` 使用 iOS 逻辑点；`screenshot.width/height` 是 PNG 像素尺寸。Retina
  iPad 上两者通常相差设备 scale，前端按逻辑点比例把 `rect` 投影到截图显示区域，不假定 1:1。
- `tree` 来自检查器专用的 `fb_inspectorTree` 快照，含 `type/rawIdentifier/name/label/value/rect/
  isVisible/isEnabled/.../children`。可访问元素沿用 `fb_tree` 的实时可见性；非可访问结构节点
  由快照缓存、可见后代、`visibleFrame` 与屏幕范围推导，避免每个节点一次实时 AX 查询。
  因此普通控件可见性一致，但个别非可访问的隐藏容器/装饰节点可能被多报为可见；
  `/source?format=json`（仍走原 `fb_tree`）可用于精确对照。`isVisible`、`isAccessible`、
  `isFocused` 等布尔属性在 WDA JSON 中可能是 `"1"`/`"0"`，也可能是 `"true"`/`"false"`；
  检查器两种编码都识别（真机通常返回 `"1"`/`"0"`）。节点没有稳定 ID；页面的选中状态按树路径
  （如 `0.1.3`）在连续快照间对齐，树变化后路径可能指向不同控件。
- 失败时返回非 2xx 的 WDA JSON 错误，例如
  `{"value":{"error":"unable to capture screen","message":"…"}}`。前端显示其中的 `message`。
- 截图和树分两次向 XCTest 请求，**不是跨两个请求的原子事务**；动画或转场中，两者可能来自
  略有差异的时刻。实时预览可能先显示动画中间帧，随后由匹配快照收束；页面用动作世代
  丢弃过期快照，并保证同一时刻只有一个更新中的快照请求。

### 操作接口（仅 iOS 构建）

以下 `POST` 接口供交互模式使用，同样不要求 WebDriver session；目标 App 与快照一致（存在活跃
session 时用其 `activeApplication`，否则用当前前台 App）。坐标是逻辑点，与快照的 `screen`
和节点 `rect` 一致。请求体必须是 JSON 对象；成功返回 `{"ok":true,"action":"...",...}` 且带
`Cache-Control: no-store`；错误返回标准 WDA 错误 JSON。

| 路径 | 请求体 | 行为 |
| --- | --- | --- |
| `/inspector/api/tap` | `{"x":number,"y":number}` | 在逻辑点 `(x,y)` 点按。 |
| `/inspector/api/longPress` | `{"x":number,"y":number,"duration"?:number}` | 长按；`duration` 为秒，默认 0.6，范围 0.1–10。 |
| `/inspector/api/swipe` | `{"fromX":number,"fromY":number,"toX":number,"toY":number,"duration"?:number}` | 从起点滑到终点；`duration` 为秒，可省略（按距离自动取 0.2–1.2），范围 0.05–10；起终点距离至少 1pt。 |
| `/inspector/api/text` | `{"text":string,"clear"?:boolean,"x"?:number,"y"?:number}` | 向聚焦的输入框输入文本；`clear:true` 先清空；`x/y` 成对提供时先点按该点。文本最长 4096 个 UTF-16 码元；空文本仅可与 `clear:true` 一起使用。 |
| `/inspector/api/key` | `{"key":string}` | 硬件键：`home`、`volume_up`/`volumeup`、`volume_down`/`volumedown`、`action`、`camera`、`lock`/`power`、`unlock`；输入键：`enter`/`return`、`delete`/`del`/`backspace`、`tab`、`escape`。大小写、空格、`_`、`-` 会被归一化。 |

补充约束：

- 坐标必须是有限数字（数字字符串或布尔值会被拒绝），并在当前屏幕范围内；`longPress`、
  `swipe` 的时长也必须是有限数字。
- `text` 的目标没有键盘焦点时会返回错误；用 `x/y` 或先在设备上点按输入框以获得焦点。
- 硬件键会检查设备是否报告对应按钮；`volume_up`、`volume_down` 等只有真机可用。
- 动作接口按路由串行执行，与快照及其他 WDA 路由共用队列。

例如，直接调用动作接口：

```bash
curl -X POST http://127.0.0.1:8100/inspector/api/tap \
  -H 'Content-Type: application/json' \
  --data '{"x":224,"y":747}'
```

## 五、构建配置与开发

页面源文件在 `WebDriverAgentLib/Inspector/`：

- `index.html`
- `inspector.css`
- `inspector.js`

为了不给 Xcode 工程的每个平台 target 都添加 Resources build phase，构建时把这三个文件
嵌进同一模块的文字常量头文件 `WebDriverAgentLib/Inspector/FBInspectorAssets.h`。该头文件
被 `Commands/FBDebugCommands.m` 引入；`FBDebugCommands` 的路由表新增以上只读与交互接口，
并实现快照、截图及手势/文本/按键的 HTTP 处理。头文件是生成文件，**改完任何 HTML/CSS/JS 后
必须重新生成并提交**：

```bash
node Scripts/build-inspector-assets.mjs
node Scripts/build-inspector-assets.mjs --check
```

纯 JavaScript 逻辑、安全约束和生成资源一致性的测试不依赖 Mac/Xcode，可在任意装有 Node.js
22.22.2+ 的机器上运行：

```bash
npm run check-inspector
npm run test:inspector
```

它们不能替代在 macOS 上编译 Objective-C、签名安装及真机交互验证。

不需要额外的 npm 依赖，也不需要修改 Xcode 的 Header Search Paths（相对 import 即可找到
生成头）。`FBDebugCommands.m` 已加入 iOS、tvOS、watchOS 的 WebDriverAgentLib target；
网页检查器主要面向 iOS/iPadOS；交互动作路由只在 `TARGET_OS_IOS` 下注册。

检查器后端的关键实现位置：

| 内容 | 位置 |
| --- | --- |
| 新路由注册 | `WebDriverAgentLib/Commands/FBDebugCommands.m` 的 `+routes` |
| 快照合成与 PNG 尺寸读取 | 同文件 `handleGetInspectorSnapshot:`、`FBInspectorPNGImageSize` |
| 检查器专用快速树（可见性推导） | `WebDriverAgentLib/Categories/XCUIApplication+FBHelpers.m` 的 `fb_inspectorTree`、`dictionaryForElement:...visibilityOverrides:` |
| 无 session 的前台 App 选择、屏幕逻辑尺寸 | 同文件 `handleGetInspectorSnapshot:`、`FBInspectorScreenMetrics` |
| 操作路由与手势/文本/按键处理 | 同文件 `handleInspectorTap:`、`handleInspectorLongPress:`、`handleInspectorSwipe:`、`handleInspectorText:`、`handleInspectorKey:` |
| HTML/CSS/JS 与安全响应头 | 同文件 `FBInspectorAssetPayload` |
| 资源生成器 | `Scripts/build-inspector-assets.mjs` |
| 页面与 JS 选中逻辑 | `WebDriverAgentLib/Inspector/index.html`、`inspector.css`、`inspector.js` |
| 页面与 JS 交互模式、指针手势、文本目标 | `WebDriverAgentLib/Inspector/inspector.js`（`ACTION_ENDPOINTS` 及 `classifyPointerGesture`、`resolveTextTarget` 等纯辅助函数） |

开发时可单独启动 mock WDA HTTP 服务加载页面，Chrome DevTools 的移动设备模式可改变可用
工作区宽度；真正 iPhone/iPad 截图只能由真机或模拟器上的 WDA `FBScreenshot` 产出。

## 六、限制与排查

| 现象 | 排查 |
| --- | --- |
| 浏览器连不上 | 确认 Mac 上 WDA 进程仍在运行；从 Xcode 日志取实际 IP/端口；PC 与 iPad 同一 LAN；没有设置 `USE_IP=127.0.0.1`；必要时用 `iproxy` 走 USB |
| `/inspector` 404，但 `/status` 正常 | 设备运行的还是旧的/另一个 WDA 构建。停止旧测试，用本仓库重新编译安装；确认 Xcode 选的是本地 `WebDriverAgent.xcodeproj` |
| `/inspector/` 404，但 `/inspector` 正常 | 已安装构建的 `FBRoute` 尾斜杠限制。使用不带尾斜杠的 `/inspector`；包含兼容路由的新构建两种写法均可。 |
| 页面没有“查看/交互”切换，或动作接口返回 404 | 设备运行的是不含交互功能的旧 WDA 构建。需要用当前源码重新构建并安装；仅刷新浏览器无法得到新页面/路由。 |
| 交互模式下点击无反应 / 动作报错 | 确认已切到“交互”且操作栏为“就绪”，设备解锁、App 在前台；查看动作接口返回的 `message`。点击/滑动要求快照可用，长按在按住时触发，拖动需超过阈值。 |
| 输入文本提示没有聚焦输入框 | 先在交互模式点按输入框，或在查看模式选中该 `TextField` 后切到交互再发送；回车/删除也需要输入框先获得焦点。 |
| 动作成功但页面仍显示旧界面 | 动作期间页面已轮询截图，画面变化即先更新；若控件树仍在同步，舞台右上角会显示“屏幕已更新 · 控件树同步中…”。确认 `/inspector/api/screenshot.png` 可访问；也可按 `F5` 重试同步。 |
| 页面打开但显示截图错误 | 保持 iPad 解锁并点亮；切到要检查的 App；关闭系统弹窗；稍后重试。某些 DRM/受保护画面拒绝截屏 |
| 截图正常但控件很少或点不中 | 只采集当前活动应用的辅助功能树；canvas/自绘控件若未暴露 accessibility 元素就无法选中；嵌套 WebView 取决于应用是否暴露其可访问性节点 |
| 坐标整体偏移 | 检查 `/inspector/api/snapshot` 中 `screen`、`screenshot` 和根 `rect`；确认前台 App 方向/分屏情况，并避免在截屏与取树之间旋转设备；极窄分屏/外接屏可能有 XCTest 自身坐标差异 |
| 刚改 UI 但浏览器仍是旧页面 | 重新运行 `node Scripts/build-inspector-assets.mjs`，重新编译安装 WDA；页面响应设置 `no-store`，普通刷新即可取新资产 |
| Xcode 签名/安装失败 | 两个 target 的 Team 和 Bundle Identifier 是否已设置且唯一；iPad 是否打开开发者模式并信任电脑/开发者证书；必要时在 Xcode 重新登录 Apple ID 或注册设备 |

这不是完整的桌面端自动化工具：它支持鼠标点按、滑动、长按、输入文本和少量按键，
但不具备完整的 W3C 自动化、元素定位、录制或断言能力；展示的是**当前活动 App 的辅助功能
快照**，不是整个 iPad 屏幕的所有像素内容，也不跨多窗口/多显示器合并树。交互模式发送的是
真实触摸/文本/按键，可能改变 App 数据或触发后续流程，请仅在受控测试环境使用。

WDA 的 HTTP 接口本身没有登录认证，交互动作接口也沿用这一信任模型；不要把 iPad 的 8100
端口暴露到不可信网络。需要更强隔离时，以 `USE_IP=127.0.0.1` 启动 WDA 使其只监听设备回环
地址，再在 Mac/PC 本机通过 USB `iproxy` 转发访问。用完交互模式后切回“查看”只会禁用页面
入口，不会关闭动作 HTTP 接口本身。

## 参考

- [go-ios](https://github.com/danielpaulus/go-ios)：在 Windows/macOS/Linux 上启动已安装的
  WDA，并提供 userspace 隧道和端口转发。
