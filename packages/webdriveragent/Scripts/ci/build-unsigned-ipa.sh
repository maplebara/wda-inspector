#!/usr/bin/env bash
#
# Build WebDriverAgent for real iOS/iPadOS devices on macOS, without signing,
# and package it as an IPA suitable for a Windows signer such as Sideloadly.
#
# This follows Appium's real-device build layout:
#   - generic/platform=iOS + ARCHS=arm64;
#   - CODE_SIGNING_ALLOWED=NO;
#   - strip the runner's top-level Frameworks so the device's XCTest libraries
#     are used, while keeping WebDriverAgentLib.framework inside the .xctest.
#
# Usage (from packages/webdriveragent or anywhere):
#   WDA_BUNDLE_ID=com.yourname.wda bash Scripts/ci/build-unsigned-ipa.sh
#   OUTPUT_DIR=/absolute/output bash Scripts/ci/build-unsigned-ipa.sh
#
# Required on the host: macOS, Xcode, xcodebuild, python3.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${PACKAGE_DIR}"

DERIVED_DATA_PATH="${DERIVED_DATA_PATH:-${PACKAGE_DIR}/build/unsigned-wda-derived-data}"
OUTPUT_DIR="${OUTPUT_DIR:-${PACKAGE_DIR}/build/unsigned-wda}"
WDA_BUNDLE_ID="${WDA_BUNDLE_ID:-com.facebook.WebDriverAgentRunner}"

if [[ ! "${WDA_BUNDLE_ID}" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]]; then
  echo "ERROR: WDA_BUNDLE_ID must be a reverse-DNS bundle identifier, got: ${WDA_BUNDLE_ID}" >&2
  exit 2
fi

if [[ ! -x "$(command -v xcodebuild)" ]]; then
  echo "ERROR: xcodebuild is required to build WDA. Run this script on the macOS CI runner." >&2
  exit 2
fi
if [[ ! -x "$(command -v python3)" ]]; then
  echo "ERROR: python3 is required to package the IPA." >&2
  exit 2
fi

mkdir -p "${OUTPUT_DIR}"
BUILD_LOG="${OUTPUT_DIR}/xcodebuild.log"

echo "==> Building WDA (real device, unsigned)"
echo "    bundle identifier: ${WDA_BUNDLE_ID}"
echo "    derived data:      ${DERIVED_DATA_PATH}"
echo "    output:            ${OUTPUT_DIR}"
echo "    xcodebuild:        $(xcodebuild -version | tr '\n' ' ')"

# Keep Appium's validated build flags. PRODUCT_BUNDLE_IDENTIFIER overrides the
# target setting; Xcode appends .xctrunner to the final UI-test bundle id.
xcodebuild clean build-for-testing \
  -project WebDriverAgent.xcodeproj \
  -derivedDataPath "${DERIVED_DATA_PATH}" \
  -scheme WebDriverAgentRunner \
  -configuration Debug \
  -destination "generic/platform=iOS" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  ARCHS=arm64 \
  ONLY_ACTIVE_ARCH=NO \
  PRODUCT_BUNDLE_IDENTIFIER="${WDA_BUNDLE_ID}" \
  | tee "${BUILD_LOG}"

APP_PATH="${DERIVED_DATA_PATH}/Build/Products/Debug-iphoneos/WebDriverAgentRunner-Runner.app"
if [[ ! -d "${APP_PATH}" ]]; then
  echo "ERROR: xcodebuild succeeded but did not produce ${APP_PATH}" >&2
  exit 1
fi

echo "==> Validating and packaging unsigned IPA"
python3 "${SCRIPT_DIR}/package_unsigned_wda.py" \
  --app "${APP_PATH}" \
  --output-dir "${OUTPUT_DIR}"

echo "==> Done"
ls -lh "${OUTPUT_DIR}/WebDriverAgentRunner-Runner-unsigned.ipa" "${OUTPUT_DIR}/build-info.json"
