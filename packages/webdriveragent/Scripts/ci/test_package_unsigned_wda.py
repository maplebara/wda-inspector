#!/usr/bin/env python3
"""Cross-platform tests for the WDA unsigned IPA packager (no Mac required)."""

from __future__ import annotations

import hashlib
import json
import plistlib
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.dont_write_bytecode = True

from package_unsigned_wda import (
    APP_NAME,
    FRAMEWORK_NAME,
    INFO_NAME,
    IPA_NAME,
    XCTEST_NAME,
    PackageError,
    package_app,
)


class UnsignedWDAPackagerTests(unittest.TestCase):
    def setUp(self) -> None:
        self._temporary = tempfile.TemporaryDirectory(prefix="wda-packager-test-")
        self.root = Path(self._temporary.name)
        self.app_parent = self.root / "Build" / "Products" / "Debug-iphoneos"
        self.output = self.root / "artifact"

    def tearDown(self) -> None:
        self._temporary.cleanup()

    def _plist(self, path: Path, value: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("wb") as stream:
            plistlib.dump(value, stream, fmt=plistlib.FMT_BINARY)

    def _make_app(self, *, families=(1, 2), marker: bytes = b"/inspector/api/snapshot") -> Path:
        app = self.app_parent / APP_NAME
        (app / "PlugIns" / XCTEST_NAME / "Frameworks" / FRAMEWORK_NAME).mkdir(parents=True)
        self._plist(
            app / "Info.plist",
            {
                "CFBundleIdentifier": "com.example.wda.WebDriverAgentRunner.xctrunner",
                "CFBundleExecutable": "WebDriverAgentRunner-Runner",
                "CFBundleShortVersionString": "17.6.0",
                "CFBundleVersion": "1",
                "MinimumOSVersion": "15.0",
                "UIDeviceFamily": list(families),
                "CFBundleSupportedPlatforms": ["iPhoneOS"],
                "DTPlatformName": "iphoneos",
            },
        )
        (app / "WebDriverAgentRunner-Runner").write_bytes(b"fake runner executable")
        (app / "Assets.car").write_bytes(b"fake assets")
        self._plist(
            app / "PlugIns" / XCTEST_NAME / "Info.plist",
            {
                "CFBundleIdentifier": "com.example.wda.WebDriverAgentRunner.xctrunner",
                "CFBundleExecutable": "WebDriverAgentRunner",
            },
        )
        (app / "PlugIns" / XCTEST_NAME / "WebDriverAgentRunner").write_bytes(b"fake xctest")
        # Xcode 16.4 can embed the UI test's dSYM next to the .xctest. It is
        # debug metadata and previously made Sideloadly fail with code -69/-40.
        dsym_binary = (
            app / "PlugIns" / "WebDriverAgentRunner.xctest.dSYM"
            / "Contents" / "Resources" / "DWARF" / "WebDriverAgentRunner"
        )
        dsym_binary.parent.mkdir(parents=True)
        dsym_binary.write_bytes(b"\xcf\xfa\xed\xfe DWARF debug info, not app code")
        framework = app / "PlugIns" / XCTEST_NAME / "Frameworks" / FRAMEWORK_NAME
        self._plist(
            framework / "Info.plist",
            {
                "CFBundleIdentifier": "com.example.wda.WebDriverAgentLib",
                "CFBundleExecutable": "WebDriverAgentLib",
            },
        )
        (framework / "WebDriverAgentLib").write_bytes(b"\xcf\xfa\xed\xfe fake mach-o " + marker)
        # XCTest copies Xcode embeds here are deliberately omitted from the IPA.
        (app / "Frameworks" / "XCTestCore.framework").mkdir(parents=True)
        (app / "Frameworks" / "XCTestCore.framework" / "XCTestCore").write_bytes(b"host XCTest copy")
        (app / "Frameworks" / "Testing.framework").mkdir()
        (app / "Frameworks" / "Testing.framework" / "Testing").write_bytes(b"host Testing copy")
        # Stale signatures should be scrubbed from the generated unsigned tree.
        (app / "_CodeSignature").mkdir()
        (app / "_CodeSignature" / "CodeResources").write_bytes(b"stale")
        (app / "PlugIns" / XCTEST_NAME / "_CodeSignature").mkdir()
        (app / "PlugIns" / XCTEST_NAME / "_CodeSignature" / "CodeResources").write_bytes(b"stale")
        (app / "embedded.mobileprovision").write_bytes(b"stale profile")
        return app

    def test_packages_real_ipa_layout_and_strips_host_frameworks_and_signatures(self) -> None:
        app = self._make_app()
        info = package_app(app, self.output)
        ipa = self.output / IPA_NAME

        self.assertTrue(ipa.is_file())
        self.assertEqual(info["artifact"], IPA_NAME)
        self.assertEqual(info["sha256"], hashlib.sha256(ipa.read_bytes()).hexdigest())
        self.assertEqual(info["sizeBytes"], ipa.stat().st_size)
        self.assertEqual(info["bundleId"], "com.example.wda.WebDriverAgentRunner.xctrunner")
        self.assertEqual(info["appiumUpdatedWdaBundleId"], "com.example.wda.WebDriverAgentRunner")
        self.assertEqual(info["supportedDeviceFamilies"], [1, 2])
        self.assertFalse(info["signed"])
        self.assertTrue(info["inspectorMarkerVerified"])
        self.assertEqual(info["removedTopLevelFrameworks"], ["Testing.framework", "XCTestCore.framework"])
        self.assertEqual(info["removedDebugSymbolDirs"], ["PlugIns/WebDriverAgentRunner.xctest.dSYM"])
        saved = json.loads((self.output / INFO_NAME).read_text(encoding="utf-8"))
        self.assertEqual(saved["sha256"], info["sha256"])

        prefix = f"Payload/{APP_NAME}/"
        with zipfile.ZipFile(ipa) as archive:
            self.assertIsNone(archive.testzip())
            names = archive.namelist()
            self.assertIn(f"{prefix}Info.plist", names)
            self.assertIn(f"{prefix}WebDriverAgentRunner-Runner", names)
            self.assertIn(f"{prefix}PlugIns/{XCTEST_NAME}/Info.plist", names)
            self.assertIn(f"{prefix}PlugIns/{XCTEST_NAME}/WebDriverAgentRunner", names)
            self.assertIn(
                f"{prefix}PlugIns/{XCTEST_NAME}/Frameworks/{FRAMEWORK_NAME}/WebDriverAgentLib",
                names,
            )
            self.assertFalse(any(name.startswith(f"{prefix}Frameworks/") for name in names))
            self.assertFalse(any(".dSYM" in name for name in names))
            self.assertFalse(any("_CodeSignature" in name for name in names))
            self.assertFalse(any(name.endswith("embedded.mobileprovision") for name in names))
            # The app must be directly under Payload, never doubly nested.
            roots = {name.split("/", 1)[0] for name in names}
            self.assertEqual(roots, {"Payload"})
            self.assertEqual(
                archive.read(f"{prefix}PlugIns/{XCTEST_NAME}/Frameworks/{FRAMEWORK_NAME}/WebDriverAgentLib")
                .split(b"fake mach-o ")[-1],
                b"/inspector/api/snapshot",
            )

    def test_rejects_iphone_only_build(self) -> None:
        app = self._make_app(families=(1,))
        with self.assertRaisesRegex(PackageError, "UIDeviceFamily 1 and 2"):
            package_app(app, self.output)
        self.assertFalse((self.output / IPA_NAME).exists())

    def test_rejects_build_without_custom_inspector_code(self) -> None:
        app = self._make_app(marker=b"stock webdriveragent")
        with self.assertRaisesRegex(PackageError, "does not contain the /inspector/api/snapshot marker"):
            package_app(app, self.output)
        self.assertFalse((self.output / IPA_NAME).exists())

    def test_rejects_missing_nested_xctest(self) -> None:
        app = self._make_app()
        import shutil

        shutil.rmtree(app / "PlugIns" / XCTEST_NAME)
        with self.assertRaisesRegex(PackageError, "missing embedded UI test bundle"):
            package_app(app, self.output)

    def test_rejects_missing_webdriveragent_framework(self) -> None:
        app = self._make_app()
        import shutil

        shutil.rmtree(app / "PlugIns" / XCTEST_NAME / "Frameworks" / FRAMEWORK_NAME)
        with self.assertRaisesRegex(PackageError, "missing WebDriverAgent framework"):
            package_app(app, self.output)

    def test_old_artifact_is_replaced_only_after_successful_rebuild(self) -> None:
        app = self._make_app()
        first = package_app(app, self.output)
        second = package_app(app, self.output)
        self.assertEqual(first["sha256"], second["sha256"])
        self.assertEqual(len(list(self.output.glob("*.ipa"))), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
