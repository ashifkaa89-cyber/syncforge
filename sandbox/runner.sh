#!/bin/bash
# SyncForge sandbox entrypoint. Invoked as: runner.sh <language> <relative-file>
# The process has no network, a read-only base OS, and resource limits from prlimit.
set -eu
cd /workspace
lang="$1"
file="$2"
case "$lang" in
  python)
    export PYTHONUNBUFFERED=1
    dir=$(dirname "$file")
    export PYTHONPATH="${dir}${PYTHONPATH:+:$PYTHONPATH}"
    # Virtual address cap matches the 256 MB memory limit for CPython.
    exec prlimit --as=268435456:268435456 -- python3 -u "$file"
    ;;
  javascript)
    exec /opt/node "$file"
    ;;
  typescript)
    exec /opt/node --experimental-strip-types --no-warnings "$file"
    ;;
  java)
    dir=$(dirname "$file")
    base=$(basename "$file" .java)
    javac="/usr/lib/jvm/java-21-openjdk-amd64/bin/javac"
    java="/usr/lib/jvm/java-21-openjdk-amd64/bin/java"
    if [ ! -x "$javac" ]; then
      javac=$(command -v javac)
      java=$(command -v java)
    fi
    "$javac" "$file"
    exec "$java" -Xmx192m -Xms16m -XX:ActiveProcessorCount=1 -cp "$dir" "$base"
    ;;
  cpp)
    g++ -O0 -std=c++17 -o /tmp/sfmain "$file"
    exec stdbuf -o0 -e0 /tmp/sfmain
    ;;
  go)
    export GO111MODULE=off
    export GOROOT="${GOROOT:-/usr/lib/go-1.22}"
    export GOPROXY=off
    export GOMAXPROCS=1
    export GOPATH=/tmp/gopath
    export GOCACHE=/tmp/gocache
    mkdir -p /tmp/gocache /tmp/gopath
    if [ -d /gocache ]; then
      cp -a /gocache/. /tmp/gocache/ 2>/dev/null || true
    fi
    go build -p 1 -o /tmp/sfmain "$file"
    exec stdbuf -o0 -e0 /tmp/sfmain
    ;;
  shell)
    if command -v socat >/dev/null 2>&1; then
      exec socat STDIO,raw,echo=0 EXEC:"bash --noprofile --norc",pty,setsid,stderr
    fi
    exec bash --noprofile --norc
    ;;
  *)
    echo "unsupported language: $lang" >&2
    exit 2
    ;;
esac
