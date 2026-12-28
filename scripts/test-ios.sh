#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ -n "${IOS_SIMULATOR_DESTINATION:-}" ]]; then
  DESTINATION="$IOS_SIMULATOR_DESTINATION"
  echo "Using iOS simulator destination from IOS_SIMULATOR_DESTINATION: $DESTINATION"
else
  SIM_INFO="$(
    xcrun simctl list devices available -j | node -e '
      const data = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const parseVersion = (runtime) => {
        const match = runtime.match(/SimRuntime\.iOS-(.+)$/);
        if (!match) return null;
        return match[1].split("-").map((n) => Number.parseInt(n, 10) || 0);
      };
      const compareVersions = (a, b) => {
        const len = Math.max(a.length, b.length);
        for (let i = 0; i < len; i++) {
          const diff = (b[i] || 0) - (a[i] || 0);
          if (diff !== 0) return diff;
        }
        return 0;
      };
      const candidates = [];
      for (const [runtime, devices] of Object.entries(data.devices || {})) {
        const version = parseVersion(runtime);
        if (!version) continue;
        for (const device of devices) {
          if (
            device.isAvailable !== false &&
            typeof device.name === "string" &&
            device.name.startsWith("iPhone")
          ) {
            candidates.push({
              udid: device.udid,
              name: device.name,
              state: device.state,
              version,
              runtimeLabel: `iOS ${version.join(".")}`,
            });
          }
        }
      }
      candidates.sort((a, b) => {
        const bootedDiff = Number(b.state === "Booted") - Number(a.state === "Booted");
        if (bootedDiff !== 0) return bootedDiff;
        return compareVersions(a.version, b.version);
      });
      const picked = candidates[0];
      if (picked) {
        process.stdout.write(
          `${picked.udid}\t${picked.name}\t${picked.runtimeLabel}\t${picked.state}`
        );
      }
    '
  )"

  if [[ -z "$SIM_INFO" ]]; then
    echo "Error: No available iPhone simulator found. Install an iOS Simulator runtime in Xcode or set IOS_SIMULATOR_DESTINATION." >&2
    exit 1
  fi

  IFS=$'\t' read -r SIM_ID SIM_NAME SIM_RUNTIME SIM_STATE <<< "$SIM_INFO"
  DESTINATION="id=$SIM_ID"
  echo "Using iOS simulator: $SIM_NAME ($SIM_RUNTIME, $SIM_STATE, $SIM_ID)"
fi

cd "$ROOT_DIR/example/ios"
exec xcodebuild test \
  -workspace NitroSseExample.xcworkspace \
  -scheme NitroSse-Unit-Tests \
  -sdk iphonesimulator \
  -destination "$DESTINATION" \
  "$@"
