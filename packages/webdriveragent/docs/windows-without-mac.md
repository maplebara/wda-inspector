# 无 Mac：Windows 上为 iPhone / iPad 安装并启动自定义 WDA

适用场景：

- 只有 Windows 电脑、iPhone 和 iPad，没有 Mac；
- iPhone 和 iPad 均为 **iOS/iPadOS 18 或更高版本**；
- 只有免费 Apple ID，没有付费开发者账号；
- 设备上要运行包含本仓库 `WDA Inspector` 的自定义 WDA。

核心分工：

```text
GitHub Actions 的 macOS runner
  └─ 用 Xcode 编译 WDA（不签名）→ WebDriverAgentRunner-Runner-unsigned.ipa
                              │
Windows                      ▼
  ├─ Sideloadly（免费 Apple ID）：签名并安装到 iPhone / iPad
  ├─ 启动已安装的 WDA：Appium XCUITest，或 go-ios（无需 Appium）
  └─ 浏览器：http://127.0.0.1:8100/inspector
```

Windows 和 iOS 设备都不能代替 macOS 编译 XCTest；云端 runner 只负责生成**未签名**包。Apple
账号登录完全在 Windows 本机完成，GitHub Actions 不需要也不会接触 Apple 密码、验证码、证书或
描述文件。

> **免费 Apple ID 的重要限制**：免费签名有效期受 Apple 限制，通常需要每周重新签名。更关键
> 的是，WDA 的宿主 App 内嵌 UI 测试包 `PlugIns/WebDriverAgentRunner.xctest`；部分 Sideloadly
> 版本只签宿主 App，不签嵌套的 `.xctest`，这会导致 WDA 装上了却无法启动。下文给出排查和
> 社区修复方案，但**免费 Apple ID 重签 XCTest Runner 不是 Appium 官方保证的长期方案**。若
> 多次尝试仍无法启动，最可靠的办法是借一台 Mac 完成首次签名安装，或使用付费开发者账号。

## 一、云端生成未签名 IPA

工作流文件：[.github/workflows/build-unsigned-wda-ipa.yml](../../../.github/workflows/build-unsigned-wda-ipa.yml)。
脚本在 [`Scripts/ci/build-unsigned-ipa.sh`](../Scripts/ci/build-unsigned-ipa.sh)，校验与打包在
[`package_unsigned_wda.py`](../Scripts/ci/package_unsigned_wda.py)。

目前本地仓库的 `origin` 指向官方上游，不能直接往上游推送。请把包含这些修改的分支推到你自己的
GitHub 仓库/fork，并确认该仓库的 **Actions** 已启用。公开仓库使用 GitHub 托管 macOS runner
通常可免费，但会消耗 GitHub Actions 额度；私有仓库的 macOS 分钟数按 GitHub 计费规则结算。

1. 打开你仓库的 **Actions** 页面，选择 **Build unsigned WDA IPA for Windows**。
2. 点击 **Run workflow**，选择包含检查器修改的分支。
3. 输入：
   - `wda_bundle_id`：建议使用你自己的唯一前缀，例如 `com.yourname.wda`；不修改可保留
     `com.facebook.WebDriverAgentRunner`。
   - `xcode_version`：默认 `16.4`（Appium 官方 WDA CI 当前固定版本）。若 runner 上该版本
     不可用，按日志中 `Show toolchain / xcodebuild -showsdks` 选择 runner 已装版本重跑。
4. 等待 `Build unsigned WDA (macOS)` 作业成功。构建会先检查前端资产是否与生成头一致、运行
   Inspector 单元测试和 IPA 打包器测试，再执行真实设备 `generic/platform=iOS` 的 arm64
   构建。
5. 下载产物 **`wda-unsigned-ipa-<run_number>`**。它是由 Actions 打包的 ZIP，解压后应包含：
   - `WebDriverAgentRunner-Runner-unsigned.ipa`
   - `build-info.json`

工作流产物未签名，也**不能直接双击安装**；后续必须在 Windows 上签名。

### 工作流做了什么校验

- 使用 Appium 官方真机布局：`xcodebuild clean build-for-testing -scheme WebDriverAgentRunner
  -destination generic/platform=iOS CODE_SIGNING_ALLOWED=NO ARCHS=arm64`；
- 要求 `UIDeviceFamily` 同时包含 `1`（iPhone）和 `2`（iPad）；一个 IPA 可安装到两台设备；
- 要求真实设备平台 `iPhoneOS`，拒绝模拟器构建；
- 要求存在 `PlugIns/WebDriverAgentRunner.xctest` 以及该测试包内嵌的
  `WebDriverAgentLib.framework`；
- 在编译出的 `WebDriverAgentLib` 中检查 `/inspector/api/snapshot` 字符串，防止把没有检查器
  的旧 WDA 当成自定义构建发布；
- 从打包树移除宿主 App **顶层** `Frameworks/`（使 XCTest 使用设备自带库），但保留
  `PlugIns/WebDriverAgentRunner.xctest/Frameworks/WebDriverAgentLib.framework`；
- 移除所有 `*.dSYM` 调试符号目录（例如 `PlugIns/WebDriverAgentRunner.xctest.dSYM`）。
  它们是调试信息，不需要安装；留在 IPA 中会导致 Sideloadly 对 DWARF 文件签名时报
  `macho sign/edit failed (-40)` / `Failed to process app binary (code -69)`；
- Xcode 构建前显式 `chmod +x` Shell 构建/图标脚本，避免从 Windows 新建 Git 仓库时丢失
  `100755` 可执行位导致 `Scripts/embed-runner-icon.sh: Permission denied`；
- 移除残留 `_CodeSignature` 与 `embedded.mobileprovision`，生成根为
  `Payload/WebDriverAgentRunner-Runner.app` 的真正 IPA，并输出 SHA-256。

`build-info.json` 里重点核对：

```json
{
  "artifact": "WebDriverAgentRunner-Runner-unsigned.ipa",
  "signed": false,
  "bundleId": "com.yourname.wda.xctrunner",
  "appiumUpdatedWdaBundleId": "com.yourname.wda",
  "supportedDeviceFamilies": [1, 2],
  "inspectorMarkerVerified": true,
  "removedDebugSymbolDirs": ["PlugIns/WebDriverAgentRunner.xctest.dSYM"]
}
```

`bundleId` 是编译后实际的 `CFBundleIdentifier`，Xcode 会给 UI Test Bundle 自动追加
`.xctrunner`。`appiumUpdatedWdaBundleId` 是供 Appium 能力使用的原始前缀。

## 二、Windows 上签名并安装到两台设备

### 准备

1. Windows 安装 **Apple Devices**（Microsoft Store）或 Apple 官网的独立版 iTunes，以安装
   Apple Mobile Device USB 驱动。先用数据线连接设备，在设备上点“信任”。
2. 在 iPhone 和 iPad 上分别开启开发者模式：设备连接 Windows 后，在 **设置 → 隐私与安全性 →
   开发者模式** 打开并按提示重启。（若入口隐藏，先让设备成功连接受信任的电脑/开发工具。）
3. 从 [sideloadly.io](https://sideloadly.io/) 安装 Sideloadly。不要从网盘或未知站点下载已
   签名的 WDA。

### 安装

1. 解压 Actions 下载的 ZIP，得到 `WebDriverAgentRunner-Runner-unsigned.ipa`。
2. Sideloadly 选择这个 IPA，选择要安装的设备，用你的免费 Apple ID 登录并点击 Start。
3. 保持设备解锁，等待安装结束；随后在设备 **设置 → 通用 → VPN 与设备管理** 信任对应的开发
   者证书。
4. 对 iPhone 和 iPad 分别重复选择设备/签名的步骤。免费描述文件与设备/时间有关，不能把一个
   已安装的签名当作两台设备永久共用；同一个未签名 IPA 可以重复使用。
5. 不要随意修改 Sideloadly 的 Bundle ID；若修改了，Appium 的 `updatedWDABundleId` 必须跟着
   改，否则 `usePreinstalledWDA` 找不到测试包。更稳妥的做法是重新触发工作流，传入你想要的
   `wda_bundle_id`，保持签名工具不改 Bundle ID。

### Sideloadly 免费签名可能自动追加 Team ID

使用免费 Apple ID 且勾选 **Use automatic bundle ID** 时，Sideloadly 通常会在签名后的 App
的 `CFBundleIdentifier` 末尾追加 Team ID（例如把 `com.criss.wda.xctrunner` 改成
`com.criss.wda.xctrunner.5VW3GCD3DV`）。这与工作流中设置的 `wda_bundle_id`、
`build-info.json` 里的 `bundleId` 和 `appiumUpdatedWdaBundleId` 都不同；Appium 又默认会在
`appium:updatedWDABundleId` 后面再追加 `.xctrunner`。如果只照抄 `build-info.json`，
Appium 会去找一个不存在的包，报 `/status` 或启动错误：

```text
FBSApplicationLibrary returned nil for "com.yourname.wda.xctrunner"
```

应改用设备上**签名后的实际 Bundle ID**，并让 Appium 按这个完整 ID 查找（不再自动追加后缀）：

1. 本次在 iPhone 上实际验证：取消勾选 **Use automatic bundle ID**，保留输入框里的
   `com.criss.wda.xctrunner`（即 `build-info.json` 的 `bundleId`），Sideloadly 会按这个
   固定 ID 签名，安装后的实际 ID 就是 `com.criss.wda.xctrunner`。
2. 如果保留 **Use automatic bundle ID**，Sideloadly 可能把 Team ID 追加到基本 ID 后面，
   例如实际变成 `com.criss.wda.xctrunner.5VW3GCD3DV`。两种方式都可以，**以安装后实际的
   `CFBundleIdentifier` 为准**。
3. 把实际完整 ID 填入 `appium:updatedWDABundleId`，并把
   `appium:updatedWDABundleIdSuffix` 设为空字符串 `""`，阻止 Appium 再追加 `.xctrunner`。
   Appium 官方预装 WDA 指南说明预装包 ID 不一定以 `.xctrunner` 结尾，可用空字符串关闭
   默认后缀。

   ```json
   {
     "appium:updatedWDABundleId": "<Sideloadly 安装后的完整 CFBundleIdentifier>",
     "appium:updatedWDABundleIdSuffix": ""
   }
   ```

   本次取消自动 Bundle ID 后实际使用：

   ```json
   {
     "appium:updatedWDABundleId": "com.criss.wda.xctrunner",
     "appium:updatedWDABundleIdSuffix": ""
   }
   ```

注意：预装 WDA 启动前，Appium 会按 `CFBundleName` 查找同名的
`WebDriverAgentRunner-Runner` 并清理 ID 不匹配的旧 runner。因此一旦用错 Bundle ID
导致启动失败，原已安装的 WDA 可能已被卸载；修正 capabilities 后需要先用 Sideloadly
重新安装同一个 IPA，确认设备上确实存在该 Bundle ID，再创建 session。

### 免费账号的嵌套 `.xctest` 启动问题

Sideloadly 显示安装成功，并不代表 WDA 能启动。若用 Appium 创建 session 时 WDA 始终不响应、
设备闪退或控制台提示测试包/签名无效，而宿主 App 图标能打开，最常见原因就是
`PlugIns/WebDriverAgentRunner.xctest` 没有被一起重签。

社区工具 [SideTap 的 Windows 流程](https://github.com/ucsandman/SideTap/blob/main/docs/setup-windows.md)
提供了针对该问题的 Windows 修复流程 `phone-harness fix-input`：它利用 Sideloadly 成功安装后
留在设备上的描述文件/本机证书，重新签名包括嵌套 `.xctest` 在内的整个 WDA，再安装回设备。
此工具并非 Appium 或本仓库的一部分，使用前请自行审阅其来源/脚本；不要向任何第三方工具提供
Apple ID 密码。若 Sideloadly 安装本身失败，后续重签也无从谈起，此时只能换 Sideloadly
版本/证书，或借 Mac 完成首次安装。

> 本仓库的 Actions 构建只保证生成的是结构正确的**未签名** WDA；是否能被某个 Sideloadly
> 版本完整重签，以及免费描述文件能否稳定启动 XCTest Runner，必须在你的设备和工具版本上验证。

> 本次实测路径（Sideloadly 0.80、Appium 4.1.0、XCUITest 13.12.0、iPhone OS 18.6）：关闭
> **Use automatic bundle ID** 安装本仓库 run 5 IPA → 信任开发者证书 → 挂载 DDI → 创建
> session，WDA 成功启动，未使用 SideTap。其他 Sideloadly 版本或签名设置仍可能不同。

## 三、Windows 上用 Appium 启动 WDA

Appium 当前对 Windows/Linux 宿主提供有限支持：只支持 iOS 18+ 真机，必须显式指定 `udid`，
并使用预装 WDA 或外部已运行的 WDA，不能调用 `xcodebuild`。参考官方
[Non-macOS Hosts](https://appium.github.io/appium-xcuitest-driver/latest/guides/non-macos-hosts/)。

1. 安装 Node.js 22、Appium 及 XCUITest driver：

   ```powershell
   npm install -g appium
   appium driver install xcuitest
   appium driver doctor xcuitest
   ```

   Doctor 中的驱动/RemoteXPC 相关检查应为可通过。出现 Windows 驱动问题（Apple Mobile Device
   drivers）时，重新安装 Apple Devices 或独立版 iTunes。

2. 用**管理员 PowerShell**启动 RemoteXPC 隧道，并保持窗口运行：

   ```powershell
   appium driver run xcuitest tunnel-creation
   ```

   官方的[隧道说明](https://appium.github.io/appium-xcuitest-driver/latest/guides/remotexpc-tunnels-real-devices/)
   要求设备已解锁、配对、信任，并且 tunnel registry 进程在创建 session 前已就绪。可先用
   `appium driver run xcuitest list-real-devices` 确认识别到的 UDID。

3. 在另一个终端启动 Appium 服务：

   ```powershell
   appium
   ```

### 挂载 Developer Disk Image（Windows 必须）

首次创建 session 前，还要在设备上挂载 Developer Disk Image（DDI）。iOS 18+ 的预装 WDA
启动时会加载设备上的 `XCTest.framework`；DDI 未挂载时 WDA 会立即崩溃，Appium 最终报
`Failed to start the preinstalled WebDriverAgent in 60000 ms`（设备的
`WebDriverAgentRunner-Runner-*.ips` 崩溃报告里可见
`Library not loaded: @rpath/XCTest.framework/XCTest`）。本机在 iPhone OS 18.6 上用
Appium 自带 `image-mounter` 验证过以下流程。**每次设备重启或 DDI 被卸载后都要重新挂载**。

先安装下载工具并下载 personalized iOS DDI 资产（约 20 MB）：

```powershell
python -m pip install developer-disk-image
@'
from pathlib import Path
from developer_disk_image.repo import DeveloperDiskImageRepository

out = Path.home() / "wda-ddi"
out.mkdir(parents=True, exist_ok=True)
ddi = DeveloperDiskImageRepository.create().get_personalized_disk_image("iOS")
(out / "Image.dmg").write_bytes(ddi.image)
(out / "BuildManifest.plist").write_bytes(ddi.build_manifest)
(out / "Image.dmg.trustcache").write_bytes(ddi.trustcache)
'@ | python -
```

`developer-disk-image` 从社区镜像下载 Apple 的 DDI 资产；设备专属签名由 Appium 在挂载时
向 Apple 签名服务申请。也可使用其他能挂载 iOS DDI 的第三方工具（如
`pymobiledevice3 mounter auto-mount`）。

然后用当前 RemoteXPC 隧道挂载。**必须使用绝对路径**，因为 Appium 的驱动脚本会以自己的
包目录作为当前工作目录：

```powershell
appium driver run xcuitest image-mounter mount `
  --image "$env:USERPROFILE\wda-ddi\Image.dmg" `
  --manifest "$env:USERPROFILE\wda-ddi\BuildManifest.plist" `
  --trustcache "$env:USERPROFILE\wda-ddi\Image.dmg.trustcache" `
  --udid <设备 UDID>
```

成功日志应包含 `Successfully mounted personalized image` 和
`Image mounted successfully!`。重复执行是安全的；如果报找不到映像，确认传入的是绝对路径。

4. 用任意 WebDriver 客户端向 `http://127.0.0.1:4723` 创建 session。以 iPhone 为例，W3C
   capabilities：

   > 如果使用 Sideloadly 免费签名，先用上一节的方法检查实际 Bundle ID，并用
   > `appium:updatedWDABundleIdSuffix: ""` 配合完整实际 ID；不要直接使用下面示例中的
   > `com.yourname.wda`（它只适用于实际安装 ID 恰好是它加 `.xctrunner` 的情况）。

   ```json
   {
     "capabilities": {
       "alwaysMatch": {
         "platformName": "iOS",
          "appium:automationName": "XCUITest",
          "appium:udid": "<iPhone UDID>",
          "appium:platformVersion": "<实际系统版本，例如 26.0>",
          "appium:usePreinstalledWDA": true,
          "appium:newCommandTimeout": 0,
          "appium:updatedWDABundleId": "com.yourname.wda"
       }
     }
   }
   ```

   如果签名/安装过程没改 Bundle ID，`updatedWDABundleId` 可填 `build-info.json` 的
   `appiumUpdatedWdaBundleId`；使用 Sideloadly 时按上一节，以实际完整 ID 加
   `"appium:updatedWDABundleIdSuffix": ""` 为准。iPad 使用 iPad 的 UDID，其余相同。
   若 Driver 要求指定被测 App，可添加 `"appium:bundleId": "com.apple.Preferences"` 先打开“设置”。

   > Appium 的 `newCommandTimeout` 默认 60 秒；检查器页面直连 WDA，不经过 Appium，不会为
   > 这个计时器续期。想把检查器长时间开着，创建 session 时传
   > `"appium:newCommandTimeout": 0` 关闭该超时，并保持 Appium、隧道和 WDA 进程存活。

5. Appium 通过 RemoteXPC 启动设备上已安装的 Runner。保持 Appium、隧道终端、设备解锁以及
   数据线连接；在 Appium 日志中确认 WDA 启动、端口可用。

6. Windows 浏览器打开：

   ```text
   http://127.0.0.1:8100/inspector
   ```

   8100 是 Appium 默认的 WDA 本地端口；若你在 capabilities 里指定了
   `appium:wdaLocalPort`，把地址改成对应端口。也可以让设备与 PC 同一 Wi-Fi，直接访问
   `http://<设备 IP>:8100/inspector`（Appium 可能设置了端口绑定/转发，优先使用本机端口）。

   > 请使用**不带尾斜杠**的 `/inspector`。当前已安装 WDA 的 `FBRoute` 在合成路由时会去掉
   > 尾斜杠，因此 `/inspector/` 返回 404；源码已补上 `/inspector/` 的兼容路由，但需要重新
   > 构建并安装才能生效。检测时 `/inspector` 可返回页面、而 `/inspector/` 404 是这一限制，
   > 不代表 WDA 没启动。

   页面默认是只读的 **查看** 模式；确认控件和坐标后可切到 **交互** 模式：左键单击点按、
   左键拖动滑动、按住不动/右键长按；操作栏可向选中或聚焦的输入框发送文本，以及发送 Home、
   音量 +/−、回车、删除按键。交互模式会真实操作设备，且动作接口和 WDA 其他接口一样没有
   认证；请仅在受控网络和设备上使用。完整说明见 [docs/inspector.md](inspector.md)。

7. 检查器可用后无需安装额外 PC 服务：HTML、CSS、JS、截图和控件树都由 iPad/iPhone 上运行的
   自定义 WDA 返回。切换设备时创建对应 UDID 的 session；对外部管理且已在运行的 WDA，也可按
   官方说明改用 `appium:webDriverAgentUrl` 附加。

### 不依赖 Appium：用 go-ios 启动已安装的 WDA（可选，iPhone XR / iOS 18.6 实测）

检查器的 HTML、快照和动作接口全部由 WDA 提供；Appium 只负责“启动 XCTest Runner + 转发
8100”。因此可以完全不用 Appium（也就没有 `newCommandTimeout` 的 60 秒限制），改由
[go-ios](https://github.com/danielpaulus/go-ios) 启动同一个已安装的 WDA。本仓库在 Windows、
go-ios v1.3.2、上述 Sideloadly 构建上实测通过（run 11，提交 `7b7c971`）。

保持以下三个窗口/进程运行：

1. 下载 go-ios 的 `go-ios-win.zip` 并解压出 `ios.exe`。仍须先挂载 Developer Disk Image
   （见上文；DDI 与启动器无关，未挂载时 WDA 同样会因缺少 XCTest 崩溃）。
2. 启动 userspace 隧道并保持运行。记下日志里的 `starting it on port NNNNN`，后续命令的
   `--tunnel-info-port` 填这个端口：

   ```powershell
   $env:ENABLE_GO_IOS_AGENT = "user"
   .\ios.exe tunnel start --userspace --udid <UDID>
   ```

3. 启动已安装的 WDA 并保持运行（本次实际 Bundle ID 为 `com.criss.wda.xctrunner`）：

   ```powershell
   .\ios.exe runwda --udid <UDID> `
     --bundleid=com.criss.wda.xctrunner `
     --testrunnerbundleid=com.criss.wda.xctrunner `
     --xctestconfig=WebDriverAgentRunner.xctest `
     --tunnel-info-port=<NNNNN> `
     --env=USE_PORT=8100 --env=MJPEG_SERVER_PORT=9100
   ```

4. 再开窗口转发 WDA 的 8100 端口并保持运行：

   ```powershell
   .\ios.exe forward 8100 8100 --udid <UDID> --tunnel-info-port=<NNNNN>
   ```

5. 访问 `http://127.0.0.1:8100/inspector`。没有 Appium session 时，顶栏显示的是
   **当前前台应用** 而不是 **活跃会话**，这是正常的；快照、手势、文本与按键接口都照常工作。
   需要把“设置”调到前台时可运行
   `.\ios.exe launch com.apple.Preferences --udid <UDID> --tunnel-info-port=<NNNNN>`。

已实测：切到交互模式后空闲 65 秒 WDA 仍在线；点按、滑动、长按/右键、文本输入、删除、回车、
清空、Home、音量键全部通过。WDA 不是普通 App，不能靠点桌面图标启动；go-ios 替代的正是
Appium 的启动与端口转发职责。Appium 与 go-ios 二选一即可。

## 四、常见问题

| 现象 | 排查 |
| --- | --- |
| Actions 无法运行/没有 Run workflow | 工作流必须在默认分支或通过 Actions 页面选择包含它的分支；fork 仓库需手动启用 Actions |
| macOS 作业找不到 Xcode 版本 | 看 `Show toolchain` 的输出，改用 runner 已安装的 `xcode_version`；默认按 Appium 官方 CI 用 16.4 |
| macOS 构建报 `Scripts/embed-runner-icon.sh: Permission denied` | Windows 新建的 Git 仓库可能把 `.sh` 记录成 `100644`。工作流已在构建前 `chmod +x`；本机也可运行 `git update-index --chmod=+x packages/webdriveragent/Scripts/embed-runner-icon.sh packages/webdriveragent/Scripts/build.sh packages/webdriveragent/Scripts/ci/*.sh` 修复 Git 模式后提交 |
| Sideloadly 报 `...WebDriverAgentRunner.xctest.dSYM... macho sign/edit failed (-40)` 或 `Failed to process app binary (code -69)` | 旧 IPA 带了不需要调试符号。拉取包含打包器修复的最新分支、重新手动运行工作流并下载**新** artifact；不要继续用旧 IPA。`build-info.json` 应显示 `removedDebugSymbolDirs`，IPA 内不应有 `.dSYM`，但必须保留 `WebDriverAgentRunner.xctest` |
| Appium 报 `FBSApplicationLibrary returned nil for "<bundle id>.xctrunner"` 或 `Make sure the application ... exists` | 实际安装的 Bundle ID 与 Appium 查找的不一致。勾选 `Use automatic bundle ID` 时，Sideloadly 免费账号可能在签名后 ID 末尾追加 Team ID；本次取消勾选并保留 `build-info.json` 的 `bundleId` 后，实际 ID 就是 `com.criss.wda.xctrunner`。以实际 `CFBundleIdentifier` 为准；如果 WDA 已被 Appium 清理，先用 Sideloadly 重装，再把 `appium:updatedWDABundleId` 设为完整实际 ID、`appium:updatedWDABundleIdSuffix` 设为 `""` 后重试 |
| Appium 报 `invalid code signature, inadequate entitlements or its profile has not been explicitly trusted by the user` | 通常是开发者证书尚未在设备上信任。在 iPhone/iPad 打开 **设置 → 通用 → VPN 与设备管理 → 开发者 App**，选择 Sideloadly 签名所用 Apple ID/团队并点“信任”；然后重新创建 session，无需重装 WDA。若已信任仍失败，继续查 DDI 与嵌套 `.xctest`。 |
| Appium 报 `Failed to start the preinstalled WebDriverAgent in 60000 ms`，设备上可见 `WebDriverAgentRunner-Runner-*.ips`，其中 `termination` 为 `Library not loaded: @rpath/XCTest.framework/XCTest` | 未挂载 Developer Disk Image。按上文“挂载 Developer Disk Image”操作后重试。每次重启设备/DDI 被卸载后都要重新挂载，并确保 Appium、隧道与设备解锁。 |
| 浏览器访问 `http://127.0.0.1:8100/inspector` 失败 | 确认 WDA 已真正启动：Appium session 仍在且 `newCommandTimeout` 未过期，或 go-ios 的 `runwda` 与 `forward` 都在运行；查看日志中的 WDA 本地端口/绑定地址；先试 `/status`。若 `/status` 正常但页面 404，确认设备运行的是含检查器的构建。 |
| 访问 `http://127.0.0.1:8100/inspector/` 返回 404，但 `/inspector` 正常 | 当前已安装构建的 `FBRoute` 会去掉尾斜杠；请使用无尾斜杠的 `/inspector`。源码已为下一版构建加入带尾斜杠的兼容路由。 |
| 检查器打开约 1 分钟后失效或 8100 连接被拒绝 | Appium 的 `newCommandTimeout` 默认 60 秒，且检查器直连 WDA，不会为 Appium 的计时器续期。创建 session 时加 `"appium:newCommandTimeout": 0`（关闭超时）；或按上文用 go-ios 启动，彻底不使用 Appium session。 |
| 构建校验报 `does not contain /inspector/api/snapshot marker` | 分支没有包含本次 WDA 后端修改，或检查器生成的 `FBInspectorAssets.h` 未进入构建；先本地跑 `npm run check-inspector` 并提交全部修改 |
| 打包校验报 `UIDeviceFamily` 错误 | 不是同时支持 iPhone+iPad 的工程配置；确认没有在输入/分支覆盖设备 family |
| Sideloadly 提示签名或安装失败 | 确认使用未签名 IPA、Apple Devices/iTunes 驱动正常、设备已信任电脑并打开开发者模式；先重启 Sideloadly 并尝试官方较新版本。保留 `build-info.json` 和错误信息，不要换未知来源 IPA |
| 安装成功但 Appium 一直等 WDA / Runner 闪退 | 先确认开发者证书已信任、DDI 已挂载；若仍有嵌套 `.xctest` 未签的迹象，按上文 SideTap `fix-input` 社区流程修复，或借 Mac 签名验证。确认 Bundle ID 与 `updatedWDABundleId` 一致，且 IPA 中保留了 `WebDriverAgentRunner.xctest/Frameworks/WebDriverAgentLib.framework` |
| Appium 报找不到设备或隧道不可用 | 更新 XCUITest driver、安装 Apple Mobile Device 驱动、管理员启动 `tunnel-creation` 并保持运行；`appium driver doctor xcuitest` 逐项修复 |
| 过几天后 WDA 不再启动 | 免费描述文件过期。保留本地未签名 IPA，用 Sideloadly（或重签流程）再次签名安装；无需重新跑 CI |
| 只有 iPhone 或只有 iPad | 工作流构建同时支持两者；只需给现有设备签名安装。没有目标设备就不能在 Windows 上产生真机截图/控件树 |

## 五、安全与限制

- 不把 Apple ID 密码、验证码、`.p12`、描述文件提交到仓库或 GitHub Actions。本工作流没有
  Apple 签名密钥或 secrets。
- 下载产物后核对 `build-info.json` 的 SHA-256、`inspectorMarkerVerified: true`、实际
  `bundleId` 与来源 run；Actions artifact 的保留期有限，确认通过后请把未签名 IPA 保存到自己
  的可信位置。
- WDA/检查器不是普通 App，也不提供开机自启；Appium 或 go-ios 的隧道/测试/转发进程结束或设备重启后需要重新
  启动。登录真实 iCloud/银行等敏感 App 前请确认只在自己控制的可信网络中，WDA 接口没有认证。
- 本工作流只适用于 iOS/iPadOS 真机及 iOS 18+ 的 Windows 启动路径，不构建模拟器版本。
