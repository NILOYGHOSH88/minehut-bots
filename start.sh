#!/usr/bin/env bash
# Render entrypoint for the Minehut bot stack.
#
# What it does, in order:
#   1. Starts the tiny health server on $PORT (Render + UptimeRobot need it).
#   2. Downloads a Temurin JRE and ViaProxy.jar into ./vendor if absent
#      (Render's Node runtime has no Java, and the jar is too big to commit).
#   3. Starts ViaProxy headless on 127.0.0.1:25568, targeting
#      bosscitybd.minehut.gg:25565 with target version 26.3.
#   4. Waits until the ViaProxy port accepts connections.
#   5. Runs the bots in the foreground (Render tracks this process).
set -u
cd "$(dirname "$0")"

VENDOR_DIR="$PWD/vendor"
PROXY_DIR="$VENDOR_DIR/viaproxy"
JRE_DIR="$VENDOR_DIR/jre"
VIAPROXY_VERSION="${VIAPROXY_VERSION:-3.4.14}"
PROXY_PORT="${VIAPROXY_PORT:-25568}"

mkdir -p "$PROXY_DIR"

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT INT TERM

echo "[start] starting health server on PORT=${PORT:-10000}"
node health.js &
PIDS+=($!)

# --- Direct mode: skip Java/ViaProxy entirely (1-bot connection tests) --------
if [ "${BOT_DIRECT:-0}" = "1" ]; then
  echo "[start] BOT_DIRECT=1 — skipping ViaProxy; bots connect directly to ${SERVER_HOST:-bosscitybd.aternos.me}:${SERVER_PORT:-16330}"
  exec node bots.js
fi

# --- Java runtime (Temurin JRE 21) -------------------------------------------
JAVA_BIN=""
if command -v java >/dev/null 2>&1; then
  JAVA_BIN="$(command -v java)"
elif [ -x "$JRE_DIR/bin/java" ]; then
  JAVA_BIN="$JRE_DIR/bin/java"
else
  echo "[start] downloading Temurin JRE 21 (one-time per deploy)..."
  mkdir -p "$JRE_DIR"
  curl -fL --retry 3 -o "$VENDOR_DIR/jre.tar.gz" \
    "https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jre/hotspot/normal/eclipse"
  tar -xzf "$VENDOR_DIR/jre.tar.gz" -C "$JRE_DIR" --strip-components=1
  rm -f "$VENDOR_DIR/jre.tar.gz"
  JAVA_BIN="$JRE_DIR/bin/java"
fi
echo "[start] java: $("$JAVA_BIN" -version 2>&1 | head -1)"

# --- ViaProxy jar --------------------------------------------------------------
JAR="$PROXY_DIR/ViaProxy.jar"
if [ ! -s "$JAR" ]; then
  echo "[start] downloading ViaProxy ${VIAPROXY_VERSION}..."
  if ! curl -fL --retry 3 -o "$JAR" \
      "https://github.com/ViaVersion/ViaProxy/releases/download/v${VIAPROXY_VERSION}/ViaProxy-${VIAPROXY_VERSION}.jar"; then
    echo "[start] pinned version failed; resolving latest release from GitHub API..."
    LATEST_URL="$(curl -s https://api.github.com/repos/ViaVersion/ViaProxy/releases/latest \
      | grep -o '"browser_download_url": *"[^"]*\.jar"' \
      | grep -v 'java8' | head -1 | sed 's/.*: *"//; s/"$//')"
    if [ -z "$LATEST_URL" ]; then
      echo "[start] ERROR: could not resolve a ViaProxy download URL" >&2
      exit 1
    fi
    curl -fL --retry 3 -o "$JAR" "$LATEST_URL"
  fi
fi
echo "[start] ViaProxy jar: $(du -h "$JAR" | cut -f1)"

# --- ViaProxy config -----------------------------------------------------------
# Always refresh the config from the bundle copy so repo edits take effect.
cp -f viaproxy.yml "$PROXY_DIR/viaproxy.yml"

# --- Start ViaProxy ------------------------------------------------------------
TARGET_ADDRESS="${TARGET_ADDRESS:-bosscitybd.aternos.me:16330}"
TARGET_VERSION="${TARGET_VERSION:-26.3}"
echo "[start] launching ViaProxy (target ${TARGET_ADDRESS}, version ${TARGET_VERSION})..."
(
  cd "$PROXY_DIR"
  exec "$JAVA_BIN" -Xmx320M -jar ViaProxy.jar cli --bind-address 127.0.0.1:25568 --target-address "${TARGET_ADDRESS}" --target-version "${TARGET_VERSION}" --proxy-online-mode false --auth-method NONE --connect-timeout 30000
) > "$PROXY_DIR/viaproxy.log" 2>&1 &
PIDS+=($!)
echo "[start] ViaProxy log: vendor/viaproxy/viaproxy.log"

# --- Wait for the proxy port ---------------------------------------------------
echo "[start] waiting for ViaProxy on 127.0.0.1:${PROXY_PORT}..."
for i in $(seq 1 90); do
  if (exec 3<>"/dev/tcp/127.0.0.1/${PROXY_PORT}") 2>/dev/null; then
    exec 3>&- 3<&- || true
    echo "[start] ViaProxy is listening after ~$((i * 2))s"
    break
  fi
  if [ "$i" = "90" ]; then
    echo "[start] ERROR: ViaProxy did not open port ${PROXY_PORT} in 180s; last log lines:" >&2
    tail -30 "$PROXY_DIR/viaproxy.log" >&2 || true
    exit 1
  fi
  sleep 2
done

# --- Bots (foreground) -----------------------------------------------------------
echo "[start] starting bots..."
exec node bots.js
