# WDA Inspector：iPad 内置网页版 UI 检查器

WDA Inspector 是由 WebDriverAgent 自己提供的只读 UI 检查页面。iPad 运行定制版 WDA 后，
PC 浏览器访问 WDA 的 HTTP 地址即可看到当前前台应用的截图和控件树；移动鼠标高亮控件，
点击后可在右侧查看属性。页面 HTML、CSS、JavaScript 全部由 WDA 通过 HTTP 返回，不需要
Appium Inspector、额外 Web 服务或浏览器插件。

![WDA Inspector 浏览器界面：左侧控件树、中间吸附截图与选中框、右侧控件属性](images/inspector-browser-preview.png)

> 上图为**本地 mock 快照**的浏览器界面预览（非 iPad 真机截图）：用来说明三栏布局、鼠标悬停
> 选中框与属性联动。真实界面内容来自 iPad 上当前前台应用。

> **没有 Mac？** 如果只有 Windows、iPhone 和 iPad（iOS/iPadOS 18+、免费 Apple ID），参见
> [Windows 无 Mac 云端构建、Sideloadly 签名和 Appium 启动说明](windows-without-mac.md)。
> 该路径包含免费签名对嵌套 XCTest 包的限制，尚未在真机验证，请先阅读风险说明。

## 工作方式

```text
PC 浏览器
  │  GET /inspector/（HTML/CSS/JS）
  │  GET /inspector/api/snapshot（PNG + 控件树 JSON）
  ▼
iPad 上的 WebDriverAgentRunner（XCTest 进程）
  ├─ FBScreenshot：截取原始分辨率 PNG
  ├─ XCUIApplication.fb_tree：采集当前应用的辅助功能树
  └─ 返回 JSON；页面 JavaScript 负责命中测试、高亮、树和属性面板
```

检查器接口不要求先创建 WebDriver session：

- 存在活跃 session 时，检查 `session.activeApplication`；
- 没有 session 时，检查当前前台应用；
- 页面不会点击、输入或修改设备，也不会创建/销毁 session。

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
> 构建，否则不会包含 `/inspector/` 新路由。第一次运行会编译并安装到 iPad；以后只要设备上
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
   http://<iPad 的 IP>:8100/inspector/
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

然后在同一台电脑用 `http://127.0.0.1:8100/inspector/` 访问。若 WDA 实际日志端口不是 8100，
将上面第二个端口（设备端口）改成日志端口。不同版本的 `iproxy` 参数顺序可能略有差异，以
`iproxy --help` 为准。`iproxy` 只是 TCP 转发，不参与界面或控件逻辑。

## 三、在浏览器中使用

1. 打开 `/inspector/`，页面自动请求一次截图与控件树。
2. **中间区域**为当前前台应用截图：
   - 移动鼠标：按控件在屏幕上的逻辑点矩形做命中测试，框选最合适的可见控件并显示标签；
   - 鼠标左键点击：固定选中该控件，右侧显示属性，左侧树同步定位；
   - 点击截图空白区域或按 `Esc`：清除固定选中；
   - 截图区域可独立滚动；缩放按钮改变显示尺寸时叠框仍按截图坐标计算。
3. **左侧**为控件层级树：
   - 点击三角按钮展开/折叠节点，或用全部展开/折叠操作；
   - 搜索框按类型、标签、名称、值、identifier 过滤，并保留匹配节点的祖先；
   - “隐藏不可见”只影响树列表，不会删除快照里的节点；
   - 悬停可预览截图高亮，点击节点会固定选中最准确的对应节点。节点较多时可折叠无关分支。
4. **右侧**显示选中节点的层级路径、逻辑点坐标、`rect`、identifier、label、name、value、
   enabled、visible、accessible、focused、traits、placeholder 等快照属性；可复制选中节点
   JSON。
5. 顶栏 **刷新**（或 `F5`）重新截图取树。**自动刷新**默认关闭，可按 1/2/5 秒自动刷新；
   刷新后若同一层级路径仍存在会保留选中，否则清除。取数失败时会保留上一次成功数据并显示
   错误和重试入口。
6. 顶栏显示当前是“活跃会话”还是“当前前台应用（无会话）”。在 iPad 上手动切换 App 后，
   刷新（或开启自动刷新）即可检查新的前台 App。

界面文案为中文；页面没有外链资源。使用 `contentSecurityPolicy` 仅加载 WDA 同源脚本/样式，
所有 WDA 返回的文本用 DOM API 作为纯文本渲染，避免把控件标签当成 HTML 执行。

## 四、HTTP 接口

以下接口均使用 `GET`，无需 WebDriver session，响应 `Cache-Control: no-store`。

| 路径 | 响应 |
| --- | --- |
| `/inspector`、`/inspector/` | 检查器 HTML（带 CSP） |
| `/inspector/inspector.css` | 页面样式 |
| `/inspector/inspector.js` | 页面 ES module，含全部命中/高亮/树/详情逻辑 |
| `/inspector/api/snapshot` | 截图与控件树合并快照，`application/json; charset=utf-8` |
| `/inspector/api/screenshot.png` | 当前屏幕原始分辨率 PNG，`image/png` |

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
    "isVisible": "true",
    "children": ["…递归节点…"]
  },
  "stats": { "nodes": 123, "visible": 80, "maxDepth": 9 }
}
```

- `screen` 与节点 `rect` 使用 iOS 逻辑点；`screenshot.width/height` 是 PNG 像素尺寸。Retina
  iPad 上两者通常相差设备 scale，前端按逻辑点比例把 `rect` 投影到截图显示区域，不假定 1:1。
- `tree` 直接来自 WDA 的 `fb_tree` 快照，含 `type/rawIdentifier/name/label/value/rect/
  isVisible/isEnabled/.../children`。`isVisible` 等布尔属性在 WDA JSON 中是字符串
  `"true"`/`"false"`。节点没有稳定 ID；页面的选中状态按树路径（如 `0.1.3`）在连续快照间
  对齐，树变化后路径可能指向不同控件。
- 失败时返回非 2xx 的 WDA JSON 错误，例如
  `{"value":{"error":"unable to capture screen","message":"…"}}`。前端显示其中的 `message`。
- 截图和树分两次向 XCTest 请求，**不是跨两个请求的原子事务**；动画或转场中，两者可能来自
  略有差异的时刻。自动刷新应适度，页面一次只保留一个更新中的请求。

## 五、构建配置与开发

页面源文件在 `WebDriverAgentLib/Inspector/`：

- `index.html`
- `inspector.css`
- `inspector.js`

为了不给 Xcode 工程的每个平台 target 都添加 Resources build phase，构建时把这三个文件
嵌进同一模块的文字常量头文件 `WebDriverAgentLib/Inspector/FBInspectorAssets.h`。该头文件
被 `Commands/FBDebugCommands.m` 引入；`FBDebugCommands` 的路由表新增以上接口，并实现
快照/截图的 HTTP 处理。头文件是生成文件，**改完任何 HTML/CSS/JS 后必须重新生成并提交**：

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
网页检查器主要面向 iOS/iPadOS。

检查器后端的关键实现位置：

| 内容 | 位置 |
| --- | --- |
| 新路由注册 | `WebDriverAgentLib/Commands/FBDebugCommands.m` 的 `+routes` |
| 快照合成与 PNG 尺寸读取 | 同文件 `handleGetInspectorSnapshot:`、`FBInspectorPNGImageSize` |
| 无 session 的前台 App 选择、屏幕逻辑尺寸 | 同文件 `handleGetInspectorSnapshot:`、`FBInspectorScreenMetrics` |
| HTML/CSS/JS 与安全响应头 | 同文件 `FBInspectorAssetPayload` |
| 资源生成器 | `Scripts/build-inspector-assets.mjs` |
| 页面与 JS 选中逻辑 | `WebDriverAgentLib/Inspector/index.html`、`inspector.css`、`inspector.js` |

开发时可单独启动 mock WDA HTTP 服务加载页面，Chrome DevTools 的移动设备模式可改变可用
工作区宽度；真正 iPhone/iPad 截图只能由真机或模拟器上的 WDA `FBScreenshot` 产出。

## 六、限制与排查

| 现象 | 排查 |
| --- | --- |
| 浏览器连不上 | 确认 Mac 上 WDA 进程仍在运行；从 Xcode 日志取实际 IP/端口；PC 与 iPad 同一 LAN；没有设置 `USE_IP=127.0.0.1`；必要时用 `iproxy` 走 USB |
| `/inspector/` 404，但 `/status` 正常 | 设备运行的还是旧的/另一个 WDA 构建。停止旧测试，用本仓库重新编译安装；确认 Xcode 选的是本地 `WebDriverAgent.xcodeproj` |
| 页面打开但显示截图错误 | 保持 iPad 解锁并点亮；切到要检查的 App；关闭系统弹窗；稍后重试。某些 DRM/受保护画面拒绝截屏 |
| 截图正常但控件很少或点不中 | 只采集当前活动应用的辅助功能树；canvas/自绘控件若未暴露 accessibility 元素就无法选中；嵌套 WebView 取决于应用是否暴露其可访问性节点 |
| 坐标整体偏移 | 检查 `/inspector/api/snapshot` 中 `screen`、`screenshot` 和根 `rect`；确认前台 App 方向/分屏情况，并避免在截屏与取树之间旋转设备；极窄分屏/外接屏可能有 XCTest 自身坐标差异 |
| 刚改 UI 但浏览器仍是旧页面 | 重新运行 `node Scripts/build-inspector-assets.mjs`，重新编译安装 WDA；页面响应设置 `no-store`，普通刷新即可取新资产 |
| Xcode 签名/安装失败 | 两个 target 的 Team 和 Bundle Identifier 是否已设置且唯一；iPad 是否打开开发者模式并信任电脑/开发者证书；必要时在 Xcode 重新登录 Apple ID 或注册设备 |

这不是 Appium Inspector 的替代品：它只读、不发送操作；展示的是**当前活动 App 的辅助功能
快照**，不是整个 iPad 屏幕的所有像素内容，也不跨多窗口/多显示器合并树。WDA 的 HTTP 接口
本身没有登录认证，检查器也只是沿用这个可信开发网络模型；不要把 iPad 的 8100 端口暴露到
不可信网络。需要更强隔离时，以 `USE_IP=127.0.0.1` 启动 WDA 使其只监听设备回环地址，再在
Mac/PC 本机通过 USB `iproxy` 转发访问。

## 参考

- Appium XCUITest Driver：[Run Preinstalled WebDriverAgentRunner](https://appium.github.io/appium-xcuitest-driver/latest/guides/run-preinstalled-wda/)
  （Xcode 中选择 `WebDriverAgentRunner` Scheme 后执行 Product → Test 的官方步骤）
- Appium XCUITest Driver：[Real Device Provisioning Profile](https://appium.github.io/appium-xcuitest-driver/latest/getting-started/provisioning-profile/)
  （真机签名、Bundle Identifier 与 provisioning profile 说明）
