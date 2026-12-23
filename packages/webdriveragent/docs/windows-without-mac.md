# 无 Mac：Windows 上为 iPhone / iPad 安装并启动自定义 WDA

适用场景：

- 只有 Windows 电脑、iPhone 和 iPad，没有 Mac；
- iPhone 和 iPad 均为 **iOS/iPadOS 18 或更高版本**；
- 只有免费 Apple ID，没有付费开发者账号；
- 设备上要运行包含本仓库 `WDA Inspector` 的自定义 WDA。

核心流程：

```text
GitHub Actions 的 macOS runner
  └─ 用 Xcode 编译 WDA（不签名）→ WebDriverAgentRunner-Runner-unsigned.ipa
                              │
Windows                      ▼
  ├─ Sideloadly（免费 Apple ID）：签名并安装到 iPhone / iPad
  ├─ go-ios：启动已安装的 WDA，并把设备 8100 端口转发到本机
  └─ 浏览器：http://127.0.0.1:8100/inspector
```

Windows 和 iOS 设备都不能代替 macOS 编译 XCTest；云端 runner 只负责生成**未签名**包。Apple
账号登录完全在 Windows 本机完成，GitHub Actions 不需要也不会接触 Apple 密码、验证码、证书或
描述文件。

> **免费 Apple ID 的限制**：免费签名通常需要每周重新签名。WDA 的宿主 App 内嵌 UI 测试包
> `PlugIns/WebDriverAgentRunner.xctest`；部分 Sideloadly 版本只签宿主 App、不签嵌套的
> `.xctest`，表现为安装成功但 WDA 无法启动。排查方法见下文；若多次尝试仍失败，可借一台 Mac
> 完成首次签名安装，或改用付费开发者账号。

## 一、云端生成未签名 IPA

工作流文件：[.github/workflows/build-unsigned-wda-ipa.yml](../../../.github/workflows/build-unsigned-wda-ipa.yml)。
构建脚本在 [`Scripts/ci/build-unsigned-ipa.sh`](../Scripts/ci/build-unsigned-ipa.sh)，校验与打包在
[`package_unsigned_wda.py`](../Scripts/ci/package_unsigned_wda.py)。

1. 把包含检查器修改的分支推到你自己的 GitHub 仓库/fork，并确认 **Actions** 已启用。
   公开仓库通常可免费使用 GitHub 托管的 macOS runner；私有仓库的 macOS 分钟数按 GitHub
   计费规则结算。
2. 打开仓库的 **Actions** → **Build unsigned WDA IPA for Windows** → **Run workflow**，
   选择对应分支。
3. 填写输入：
   - `wda_bundle_id`：建议用你自己的唯一前缀，例如 `com.yourname.wda`；不改可保留
     `com.facebook.WebDriverAgentRunner`。
   - `xcode_version`：默认 `16.4`。若 runner 上不可用，按日志中
     `Show toolchain / xcodebuild -showsdks` 选择已装版本重跑。
4. 等待 `Build unsigned WDA (macOS)` 成功，下载产物 **`wda-unsigned-ipa-<run_number>`**。
   解压后应包含 `WebDriverAgentRunner-Runner-unsigned.ipa` 和 `build-info.json`。

产物未签名，**不能直接双击安装**；下一步必须在 Windows 上签名。

### 工作流校验

- 使用 WDA 真机布局构建：
  `xcodebuild clean build-for-testing -scheme WebDriverAgentRunner -destination generic/platform=iOS CODE_SIGNING_ALLOWED=NO ARCHS=arm64`；
- 接受真实设备平台 `iPhoneOS`，拒绝模拟器；`UIDeviceFamily` 同时包含 `1`（iPhone）和
  `2`（iPad），同一个 IPA 可安装到两台设备；
- 必须存在 `PlugIns/WebDriverAgentRunner.xctest` 及其内嵌的
  `WebDriverAgentLib.framework`；在 `WebDriverAgentLib` 中检查
  `/inspector/api/snapshot` 字符串，避免发布没有检查器的旧 WDA；
- 移除宿主 App 顶层 `Frameworks/` 和所有 `*.dSYM`（保留嵌套的
  `WebDriverAgentLib.framework`），避免 Sideloadly 对调试符号签名时报
  `macho sign/edit failed (-40)` 或 `Failed to process app binary (code -69)`；
- 构建前显式 `chmod +x` Shell 脚本，清理 `_CodeSignature`、`embedded.mobileprovision`，
  生成根为 `Payload/WebDriverAgentRunner-Runner.app` 的 IPA 并输出 SHA-256。

`build-info.json` 重点核对：

```json
{
  "artifact": "WebDriverAgentRunner-Runner-unsigned.ipa",
  "signed": false,
  "bundleId": "com.yourname.wda.xctrunner",
  "supportedDeviceFamilies": [1, 2],
  "inspectorMarkerVerified": true,
  "removedDebugSymbolDirs": ["PlugIns/WebDriverAgentRunner.xctest.dSYM"]
}
```

`bundleId` 是编译后的实际 `CFBundleIdentifier`（Xcode 会给 UI Test Bundle 自动追加
`.xctrunner`）。安装后设备上的实际 ID 必须与它一致。

## 二、Sideloadly 签名并安装

准备：

1. 安装 **Apple Devices**（Microsoft Store）或 Apple 官网独立版 iTunes，以获得 Apple Mobile
   Device USB 驱动。USB 连接设备并在设备上点“信任”。
2. 在设备上开启开发者模式：**设置 → 隐私与安全性 → 开发者模式**，按提示重启。
3. 从 [sideloadly.io](https://sideloadly.io/) 安装 Sideloadly。不要从网盘或未知站点下载已签名的 WDA。

安装：

1. 解压 Actions 下载的 ZIP，选择 `WebDriverAgentRunner-Runner-unsigned.ipa`。
2. Sideloadly 选择设备，用免费 Apple ID 登录。**取消勾选 `Use automatic bundle ID`**，
   Bundle ID 输入框保留 `com.criss.wda.xctrunner`（即 `build-info.json` 的 `bundleId`），
   点击 Start。这就是本次实测且后续 go-ios 启动使用的 ID。
3. 保持设备解锁并等待安装结束；在设备 **设置 → 通用 → VPN 与设备管理** 信任对应的开发者
   证书。多台设备分别选择设备后重复签名安装。
4. 记下安装后的实际 Bundle ID。如果勾选了 **Use automatic bundle ID**，Sideloadly 可能追加
   Team ID（例如 `com.criss.wda.xctrunner.5VW3GCD3DV`）；此时 go-ios 的 `--bundleid` 和
   `--testrunnerbundleid` 都要填这个**完整实际 ID**。

> 本次实测：Sideloadly 0.80、iPhone XR / iOS 18.6、run 11（提交 `7b7c971`）。取消自动
> Bundle ID、固定 `com.criss.wda.xctrunner` 后，WDA 由 go-ios 启动成功，不需要 SideTap。

## 三、用 go-ios 启动 WDA

检查器页面、快照和动作接口全部由 WDA 提供，不需要额外 WebDriver 会话。Windows 上用
[go-ios](https://github.com/danielpaulus/go-ios) 启动已安装的 WDA 并转发 8100 端口。以下流程
在 Windows、go-ios v1.3.2、iPhone XR / iOS 18.6、run 11 上实测通过。

准备：设备用数据线连接、解锁并已信任此电脑、已开启开发者模式；下载 go-ios 的
`go-ios-win.zip` 并解压出 `ios.exe`（go-ios 是第三方工具，不随本仓库分发）。

以下三个进程都要保持运行：

1. **启动 userspace 隧道**。日志里的 `starting it on port NNNNN` 即端口号，后续命令用
   `--tunnel-info-port=<NNNNN>`（本次为 `60105`）：

   ```powershell
   $env:ENABLE_GO_IOS_AGENT = "user"
   .\ios.exe tunnel start --userspace --udid <UDID>
   ```

2. **挂载 Developer Disk Image（简称 DDI）**。首次会自动联网下载匹配的镜像；设备每次重启或
   DDI 被卸载后都要重新挂载：

   ```powershell
   .\ios.exe image auto --udid <UDID> --tunnel-info-port=<NNNNN>
   ```

   DDI 未挂载时，WDA 可能立即崩溃并报
   `Library not loaded: @rpath/XCTest.framework/XCTest`。

3. **启动已安装的 WDA**（保持运行）：

   ```powershell
   .\ios.exe runwda --udid <UDID> `
     --bundleid=com.criss.wda.xctrunner `
     --testrunnerbundleid=com.criss.wda.xctrunner `
     --xctestconfig=WebDriverAgentRunner.xctest `
     --tunnel-info-port=<NNNNN> `
     --env=USE_PORT=8100 --env=MJPEG_SERVER_PORT=9100
   ```

   如果安装后的实际 Bundle ID 不同，替换 `--bundleid` 和 `--testrunnerbundleid`。

4. **转发 WDA 端口**（另开窗口，保持运行）：

   ```powershell
   .\ios.exe forward 8100 8100 --udid <UDID> --tunnel-info-port=<NNNNN>
   ```

5. 浏览器打开 **<http://127.0.0.1:8100/inspector>**。
   - 顶栏显示 **当前前台应用** 是正常的（页面不依赖 WebDriver 会话）。
   - 需要把“设置”调到前台时可运行
     `.\ios.exe launch com.apple.Preferences --udid <UDID> --tunnel-info-port=<NNNNN>`。
   - 页面默认是只读的 **查看** 模式；切到 **交互** 后可点按、滑动、长按/右键、输入文本和发送
     按键。完整说明见 [inspector.md](inspector.md)。

WDA 不是普通 App，不能靠点桌面图标启动；关掉 tunnel、`runwda` 或 `forward` 任一进程都会导致
检查器不可用。

## 四、常见问题

| 现象 | 排查 |
| --- | --- |
| Actions 无法运行 / 没有 Run workflow | 工作流必须在包含它的分支上；fork 仓库需手动启用 Actions |
| macOS 作业找不到 Xcode 版本 | 看 `Show toolchain` 输出，改用 runner 已装版本重跑 `xcode_version` |
| macOS 构建报 `Scripts/embed-runner-icon.sh: Permission denied` | 工作流已 `chmod +x`；本机可运行 `git update-index --chmod=+x` 修复脚本的 Git 可执行位后提交 |
| 构建校验报缺少 `/inspector/api/snapshot` 或 `UIDeviceFamily` 错误 | 确认分支含检查器代码、已提交 `FBInspectorAssets.h`；确认工程同时支持 iPhone 和 iPad |
| Sideloadly 报 `...dSYM... macho sign/edit failed (-40)` 或 `Failed to process app binary (code -69)` | 旧 IPA 带了调试符号；用包含打包修复的新构建，`build-info.json` 应含 `removedDebugSymbolDirs` |
| Sideloadly 提示签名或安装失败 | 确认使用未签名 IPA、Apple Devices/iTunes 驱动正常、设备已解锁并信任电脑、开发者模式已开启；可重启 Sideloadly 或更新版本 |
| 安装成功但 WDA 不启动或闪退 | 先信任开发者证书、确认 DDI 已挂载；查看 `ios runwda` 日志和 WDA 崩溃报告。若提示嵌套 `.xctest` 签名无效，可参考 [SideTap 的 Windows 流程](https://github.com/ucsandman/SideTap/blob/main/docs/setup-windows.md)；并确认 `--bundleid` / `--testrunnerbundleid` 与安装后的实际 Bundle ID 一致。若仍失败，换 Sideloadly 版本/证书，或借 Mac 首次安装 |
| `ios list` 找不到设备，或 tunnel 报 503 / 连接失败 | 检查数据线、解锁并信任电脑、安装 Apple Mobile Device 驱动；确认 `tunnel start` 正在运行，且各命令的 `--tunnel-info-port` 等于它日志里的端口（可用 `ios tunnel ls --tunnel-info-port=<NNNNN>` 查看） |
| DDI 挂载失败，或 WDA 报 `Library not loaded: @rpath/XCTest.framework/XCTest` | 用 `ios image auto --udid <UDID> --tunnel-info-port=<NNNNN>` 重新挂载；确认隧道和网络正常；设备重启后必须重新挂载 |
| 浏览器访问 `http://127.0.0.1:8100/inspector` 失败 | 确认 `tunnel`、`runwda`、`forward` 三个进程都在运行；先试 `/status`。若 `/status` 正常但页面 404，说明设备上不是包含检查器的构建 |
| 访问 `http://127.0.0.1:8100/inspector/` 返回 404 | 当前构建请使用**不带尾斜杠**的 `/inspector` |
| 过几天后 WDA 不再启动 | 免费描述文件过期；保留未签名 IPA，用 Sideloadly 重新签名安装即可，无需重新构建 |
| 只有 iPhone 或只有 iPad | 工作流构建同时支持两者；只需给现有设备签名安装 |

## 五、安全与限制

- 不把 Apple ID 密码、验证码、`.p12`、描述文件提交到仓库或 GitHub Actions。本工作流没有
  Apple 签名密钥或 secrets。
- 下载产物后核对 `build-info.json` 的 SHA-256、`inspectorMarkerVerified: true`、实际
  `bundleId` 与来源 run；Actions artifact 的保留期有限，确认通过后请把未签名 IPA 保存到可信位置。
- WDA/检查器不是普通 App，也不提供开机自启；go-ios 的 tunnel、`runwda`、`forward` 进程结束
  或设备重启后需要重新启动。登录真实 iCloud/银行等敏感 App 前请确认只在自己控制的可信网络中；
  WDA 接口没有认证。
- 本工作流只适用于 iOS/iPadOS 真机及 iOS 18+ 的 Windows 启动路径，不构建模拟器版本。
