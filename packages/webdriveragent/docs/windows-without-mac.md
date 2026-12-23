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
  ├─ Appium + RemoteXPC 隧道：启动已安装的 WDA
  └─ 浏览器：http://127.0.0.1:8100/inspector/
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

4. 用任意 WebDriver 客户端向 `http://127.0.0.1:4723` 创建 session。以 iPhone 为例，W3C
   capabilities：

   ```json
   {
     "capabilities": {
       "alwaysMatch": {
         "platformName": "iOS",
         "appium:automationName": "XCUITest",
         "appium:udid": "<iPhone UDID>",
         "appium:platformVersion": "<实际系统版本，例如 26.0>",
         "appium:usePreinstalledWDA": true,
         "appium:updatedWDABundleId": "com.yourname.wda"
       }
     }
   }
   ```

   `updatedWDABundleId` 填 `build-info.json` 的 `appiumUpdatedWdaBundleId`（如果签名/安装过程
   没改 Bundle ID）。iPad 使用 iPad 的 UDID，其余相同。若 Driver 要求指定被测 App，可添加
   `"appium:bundleId": "com.apple.Preferences"` 先打开“设置”。

5. Appium 通过 RemoteXPC 启动设备上已安装的 Runner。保持 Appium、隧道终端、设备解锁以及
   数据线连接；在 Appium 日志中确认 WDA 启动、端口可用。

6. Windows 浏览器打开：

   ```text
   http://127.0.0.1:8100/inspector/
   ```

   8100 是 Appium 默认的 WDA 本地端口；若你在 capabilities 里指定了
   `appium:wdaLocalPort`，把地址改成对应端口。也可以让设备与 PC 同一 Wi-Fi，直接访问
   `http://<设备 IP>:8100/inspector/`（Appium 可能设置了端口绑定/转发，优先使用本机端口）。

7. 检查器可用后无需安装额外 PC 服务：HTML、CSS、JS、截图和控件树都由 iPad/iPhone 上运行的
   自定义 WDA 返回。切换设备时创建对应 UDID 的 session；对外部管理且已在运行的 WDA，也可按
   官方说明改用 `appium:webDriverAgentUrl` 附加。

## 四、常见问题

| 现象 | 排查 |
| --- | --- |
| Actions 无法运行/没有 Run workflow | 工作流必须在默认分支或通过 Actions 页面选择包含它的分支；fork 仓库需手动启用 Actions |
| macOS 作业找不到 Xcode 版本 | 看 `Show toolchain` 的输出，改用 runner 已安装的 `xcode_version`；默认按 Appium 官方 CI 用 16.4 |
| macOS 构建报 `Scripts/embed-runner-icon.sh: Permission denied` | Windows 新建的 Git 仓库可能把 `.sh` 记录成 `100644`。工作流已在构建前 `chmod +x`；本机也可运行 `git update-index --chmod=+x packages/webdriveragent/Scripts/embed-runner-icon.sh packages/webdriveragent/Scripts/build.sh packages/webdriveragent/Scripts/ci/*.sh` 修复 Git 模式后提交 |
| Sideloadly 报 `...WebDriverAgentRunner.xctest.dSYM... macho sign/edit failed (-40)` 或 `Failed to process app binary (code -69)` | 旧 IPA 带了不需要调试符号。拉取包含打包器修复的最新分支、重新手动运行工作流并下载**新** artifact；不要继续用旧 IPA。`build-info.json` 应显示 `removedDebugSymbolDirs`，IPA 内不应有 `.dSYM`，但必须保留 `WebDriverAgentRunner.xctest` |
| 构建校验报 `does not contain /inspector/api/snapshot marker` | 分支没有包含本次 WDA 后端修改，或检查器生成的 `FBInspectorAssets.h` 未进入构建；先本地跑 `npm run check-inspector` 并提交全部修改 |
| 打包校验报 `UIDeviceFamily` 错误 | 不是同时支持 iPhone+iPad 的工程配置；确认没有在输入/分支覆盖设备 family |
| Sideloadly 提示签名或安装失败 | 确认使用未签名 IPA、Apple Devices/iTunes 驱动正常、设备已信任电脑并打开开发者模式；先重启 Sideloadly 并尝试官方较新版本。保留 `build-info.json` 和错误信息，不要换未知来源 IPA |
| 安装成功但 Appium 一直等 WDA / Runner 闪退 | 免费签名常见嵌套 `.xctest` 未签；按上文 SideTap `fix-input` 社区流程修复，或借 Mac 签名验证。确认 Bundle ID 与 `updatedWDABundleId` 一致，且 IPA 中保留了 `WebDriverAgentRunner.xctest/Frameworks/WebDriverAgentLib.framework` |
| Appium 报找不到设备或隧道不可用 | 更新 XCUITest driver、安装 Apple Mobile Device 驱动、管理员启动 `tunnel-creation` 并保持运行；`appium driver doctor xcuitest` 逐项修复 |
| 浏览器访问 `127.0.0.1:8100/inspector/` 失败 | 确认 Appium session 已真正启动 WDA；查看日志中的 WDA 本地端口/绑定地址；也可在设备 Wi-Fi IP 上访问；先试 `/status` |
| 过几天后 WDA 不再启动 | 免费描述文件过期。保留本地未签名 IPA，用 Sideloadly（或重签流程）再次签名安装；无需重新跑 CI |
| 只有 iPhone 或只有 iPad | 工作流构建同时支持两者；只需给现有设备签名安装。没有目标设备就不能在 Windows 上产生真机截图/控件树 |

## 五、安全与限制

- 不把 Apple ID 密码、验证码、`.p12`、描述文件提交到仓库或 GitHub Actions。本工作流没有
  Apple 签名密钥或 secrets。
- 下载产物后核对 `build-info.json` 的 SHA-256、`inspectorMarkerVerified: true`、实际
  `bundleId` 与来源 run；Actions artifact 的保留期有限，确认通过后请把未签名 IPA 保存到自己
  的可信位置。
- WDA/检查器不是普通 App，也不提供开机自启；Appium/隧道/测试进程结束或设备重启后需要重新
  启动。登录真实 iCloud/银行等敏感 App 前请确认只在自己控制的可信网络中，WDA 接口没有认证。
- 本工作流只适用于 iOS/iPadOS 真机及 iOS 18+ 的 Windows Appium 路径，不构建模拟器版本。
