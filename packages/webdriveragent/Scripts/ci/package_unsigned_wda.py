#!/usr/bin/env python3
"""Validate a real-device WDA build and package it as an unsigned IPA.

This script is intentionally dependency-free so it can run both on the macOS
GitHub Actions runner and in local tests on Windows or Linux. It mirrors
Appium's real-device layout:

* device-family 1 and 2 (iPhone and iPad);
* the runner's top-level Frameworks directory is removed so XCTest resolves
  Apple's frameworks from the device instead of bundled copies;
* PlugIns/WebDriverAgentRunner.xctest/Frameworks/WebDriverAgentLib.framework
  is kept, because it contains WebDriverAgent itself;
* stale signatures and embedded profiles are removed, leaving a clean input
  for a Windows signer such as Sideloadly;
* .dSYM debug-symbol bundles are removed. Xcode may embed an .xctest.dSYM
  beside the test bundle, and Windows signers fail while trying to Mach-O
  sign its DWARF file instead of treating it as debug metadata.

The resulting zip is a real IPA (Payload/<Runner>.app at its root), not a
renamed app archive. It is NOT signed.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import stat
import sys
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

APP_NAME = "WebDriverAgentRunner-Runner.app"
XCTEST_NAME = "WebDriverAgentRunner.xctest"
FRAMEWORK_NAME = "WebDriverAgentLib.framework"
IPA_NAME = "WebDriverAgentRunner-Runner-unsigned.ipa"
INFO_NAME = "build-info.json"
INSPECTOR_MARKER = b"/inspector/api/snapshot"


class PackageError(RuntimeError):
    """The build tree cannot be safely packaged as a WDA IPA."""


def _load_plist(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise PackageError(f"missing plist: {path}")
    try:
        with path.open("rb") as stream:
            value = plistlib.load(stream)
    except Exception as exc:  # plistlib raises several exception types
        raise PackageError(f"cannot parse plist {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise PackageError(f"plist root must be a dictionary: {path}")
    return value


def _require_file(path: Path, description: str) -> None:
    if not path.is_file():
        raise PackageError(f"missing {description}: {path}")


def _framework_bundle(root: Path, description: str) -> dict[str, Any]:
    info_path = root / "Info.plist"
    info = _load_plist(info_path)
    executable = info.get("CFBundleExecutable")
    if not isinstance(executable, str) or not executable:
        raise PackageError(f"{description} has no CFBundleExecutable: {root}")
    _require_file(root / executable, f"{description} executable")
    return info


def validate_built_app(app: Path) -> dict[str, Any]:
    """Validate the app before and after trimming, returning build metadata."""
    if not app.is_dir():
        raise PackageError(f"built app does not exist: {app}")
    if app.name != APP_NAME:
        raise PackageError(f"unexpected app bundle name {app.name!r}; expected {APP_NAME!r}")

    info = _load_plist(app / "Info.plist")
    bundle_id = info.get("CFBundleIdentifier")
    executable = info.get("CFBundleExecutable")
    if not isinstance(bundle_id, str) or not bundle_id:
        raise PackageError("app Info.plist has no CFBundleIdentifier")
    if not isinstance(executable, str) or not executable:
        raise PackageError("app Info.plist has no CFBundleExecutable")
    _require_file(app / executable, "runner executable")

    families = info.get("UIDeviceFamily")
    if not isinstance(families, list) or not {1, 2}.issubset(set(families)):
        raise PackageError(
            f"WDA must target both iPhone and iPad (UIDeviceFamily 1 and 2), got {families!r}"
        )

    platforms = info.get("CFBundleSupportedPlatforms")
    if isinstance(platforms, list) and "iPhoneOS" not in platforms:
        raise PackageError(f"not a real-device iOS build: CFBundleSupportedPlatforms={platforms!r}")
    platform_name = info.get("DTPlatformName")
    if isinstance(platform_name, str) and platform_name.lower() != "iphoneos":
        raise PackageError(f"not an iphoneos build: DTPlatformName={platform_name!r}")

    xctest = app / "PlugIns" / XCTEST_NAME
    if not xctest.is_dir():
        raise PackageError(f"missing embedded UI test bundle: {xctest}")
    xctest_info_path = xctest / "Info.plist"
    xctest_info = _load_plist(xctest_info_path)
    xctest_executable = xctest_info.get("CFBundleExecutable")
    if not isinstance(xctest_executable, str) or not xctest_executable:
        raise PackageError("embedded .xctest has no CFBundleExecutable")
    _require_file(xctest / xctest_executable, ".xctest executable")

    framework = xctest / "Frameworks" / FRAMEWORK_NAME
    if not framework.is_dir():
        raise PackageError(f"missing WebDriverAgent framework: {framework}")
    _framework_bundle(framework, "WebDriverAgentLib.framework")
    framework_executable = framework / _load_plist(framework / "Info.plist")["CFBundleExecutable"]
    needle = INSPECTOR_MARKER
    with framework_executable.open("rb") as stream:
        if needle not in stream.read():
            raise PackageError(
                "built WebDriverAgentLib does not contain the /inspector/api/snapshot marker; "
                "refusing to publish a stock or stale WDA as the custom inspector build"
            )

    return {
        "bundleId": bundle_id,
        "executable": executable,
        "version": info.get("CFBundleShortVersionString"),
        "build": info.get("CFBundleVersion"),
        "minimumOSVersion": info.get("MinimumOSVersion"),
        "supportedDeviceFamilies": families,
        "xctest": XCTEST_NAME,
        "xctestExecutable": xctest_executable,
        "framework": FRAMEWORK_NAME,
    }


def _remove_if_exists(path: Path) -> bool:
    if path.is_symlink() or path.is_file():
        path.unlink()
        return True
    if path.is_dir():
        shutil.rmtree(path)
        return True
    return False


def stage_clean_app(app: Path, destination_parent: Path) -> tuple[Path, list[str], list[str]]:
    """Copy app to Payload, returning the copy, removed frameworks and dSYMs."""
    destination_parent.mkdir(parents=True, exist_ok=True)
    staged = destination_parent / APP_NAME
    # Dereference framework version symlinks while staging. The resulting
    # archive is self-contained and works with ZIP/signers that do not create
    # Unix symlinks when unpacking an IPA.
    shutil.copytree(app, staged, symlinks=False)

    removed_top_level: list[str] = []
    top_level_frameworks = staged / "Frameworks"
    if top_level_frameworks.exists():
        removed_top_level = sorted(
            entry.name for entry in top_level_frameworks.iterdir() if _is_bundle_entry(entry)
        )
        if top_level_frameworks.is_symlink():
            top_level_frameworks.unlink()
        else:
            shutil.rmtree(top_level_frameworks)

    # CODE_SIGNING_ALLOWED=NO normally emits no signatures. Remove any residue
    # so the Windows signer starts from a wholly unsigned tree.
    for directory in sorted(staged.rglob("_CodeSignature"), reverse=True):
        if directory.is_dir() and not directory.is_symlink():
            shutil.rmtree(directory)
        elif directory.exists() or directory.is_symlink():
            directory.unlink()
    for profile in sorted(staged.rglob("embedded.mobileprovision")):
        profile.unlink()

    # UI-test builds can place <bundle>.xctest.dSYM next to the .xctest inside
    # PlugIns. dSYM is local debug metadata, not part of the runnable app.
    # Sideloadly otherwise attempts to code-sign its DWARF Mach-O and fails
    # with "macho sign/edit failed (-40)".
    removed_dsyms: list[str] = []
    dsym_paths = sorted(staged.rglob("*.dSYM"), key=lambda path: (len(path.parts), path.as_posix()))
    for dsym in dsym_paths:
        if not dsym.exists() and not dsym.is_symlink():
            continue  # Already removed together with an enclosing .dSYM.
        removed_dsyms.append(dsym.relative_to(staged).as_posix())
        if dsym.is_dir() and not dsym.is_symlink():
            shutil.rmtree(dsym)
        else:
            dsym.unlink()

    validate_built_app(staged)
    if (staged / "Frameworks").exists():
        raise PackageError("top-level Frameworks survived staging cleanup")
    if not (staged / "PlugIns" / XCTEST_NAME / "Frameworks" / FRAMEWORK_NAME).is_dir():
        raise PackageError("nested WebDriverAgentLib.framework was removed by staging cleanup")
    if any(path.name.endswith(".dSYM") for path in staged.rglob("*")):
        raise PackageError("debug-symbol .dSYM bundles survived staging cleanup")
    return staged, removed_top_level, removed_dsyms


def _is_bundle_entry(path: Path) -> bool:
    # Hidden AppleDouble metadata files created on FAT volumes are not bundles.
    return not path.name.startswith(".")


def _zip_info_for_dir(arcname: str, mode: int) -> zipfile.ZipInfo:
    info = zipfile.ZipInfo(arcname.rstrip("/") + "/")
    info.external_attr = ((mode & 0xFFFF) << 16) | 0x10
    info.create_system = 3
    return info


def write_ipa(payload_parent: Path, ipa_path: Path) -> None:
    """Write a deterministic file list/compression IPA with POSIX paths."""
    payload = payload_parent / "Payload"
    if not payload.is_dir():
        raise PackageError(f"missing Payload directory: {payload}")
    ipa_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = ipa_path.with_name(ipa_path.name + ".tmp")
    try:
        with zipfile.ZipFile(temporary, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            for current, directory_names, file_names in os.walk(payload):
                directory_names.sort()
                file_names.sort()
                current_path = Path(current)
                for directory_name in directory_names:
                    entry = current_path / directory_name
                    arcname = entry.relative_to(payload_parent).as_posix()
                    mode = entry.stat(follow_symlinks=False).st_mode
                    archive.writestr(_zip_info_for_dir(arcname, mode), b"")
                for file_name in file_names:
                    entry = current_path / file_name
                    arcname = entry.relative_to(payload_parent).as_posix()
                    archive.write(entry, arcname)
        temporary.replace(ipa_path)
    finally:
        if temporary.exists():
            temporary.unlink()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def package_app(app: Path, output_dir: Path) -> dict[str, Any]:
    app = app.resolve()
    output_dir = output_dir.resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    metadata = validate_built_app(app)

    with tempfile.TemporaryDirectory(prefix=".wda-ipa-", dir=output_dir) as temporary:
        temp_root = Path(temporary)
        staged, removed_frameworks, removed_dsyms = stage_clean_app(app, temp_root / "Payload")
        ipa_path = output_dir / IPA_NAME
        write_ipa(temp_root, ipa_path)

    with zipfile.ZipFile(ipa_path, "r") as archive:
        names = archive.namelist()
        prefix = f"Payload/{APP_NAME}/"
        if prefix not in names:
            raise PackageError("IPA verification failed: runner app directory is not at Payload/ root")
        if f"{prefix}Frameworks/" in names:
            raise PackageError("IPA verification failed: top-level Frameworks is still present")
        if any(part.endswith(".dSYM") for name in names for part in name.split("/")):
            raise PackageError("IPA verification failed: debug-symbol .dSYM content is still present")
        nested = f"{prefix}PlugIns/{XCTEST_NAME}/Frameworks/{FRAMEWORK_NAME}/"
        if nested not in names:
            raise PackageError("IPA verification failed: nested WebDriverAgentLib.framework is missing")
        bad = archive.testzip()
        if bad is not None:
            raise PackageError(f"IPA verification failed: CRC error for {bad}")

    digest = sha256_file(ipa_path)
    updated_wda_bundle_id = metadata["bundleId"]
    if updated_wda_bundle_id.endswith(".xctrunner"):
        updated_wda_bundle_id = updated_wda_bundle_id[: -len(".xctrunner")]
    build_info: dict[str, Any] = {
        "schemaVersion": 1,
        "artifact": ipa_path.name,
        "sha256": digest,
        "sizeBytes": ipa_path.stat().st_size,
        "signed": False,
        "builtAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "inspectorMarkerVerified": True,
        "removedTopLevelFrameworks": removed_frameworks,
        "removedDebugSymbolDirs": removed_dsyms,
        **metadata,
        "appiumUpdatedWdaBundleId": updated_wda_bundle_id,
        "source": {
            "sha": os.environ.get("GITHUB_SHA"),
            "repository": os.environ.get("GITHUB_REPOSITORY"),
            "runId": os.environ.get("GITHUB_RUN_ID"),
        },
    }
    info_path = output_dir / INFO_NAME
    info_path.write_text(json.dumps(build_info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return build_info


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", required=True, type=Path, help="built WebDriverAgentRunner-Runner.app")
    parser.add_argument("--output-dir", required=True, type=Path, help="directory for IPA and build-info.json")
    args = parser.parse_args(argv)
    try:
        info = package_app(args.app, args.output_dir)
    except PackageError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    print(f"Created unsigned IPA: {args.output_dir / IPA_NAME}")
    print(f"Bundle identifier: {info['bundleId']}")
    print(f"Devices families: {info['supportedDeviceFamilies']}")
    print(f"SHA-256: {info['sha256']}")
    print(f"Size: {info['sizeBytes']} bytes")
    print("Signature: none (must be signed on Windows before installation)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
