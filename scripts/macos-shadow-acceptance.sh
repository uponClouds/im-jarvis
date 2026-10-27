#!/bin/sh
set -eu

case "${1:-}" in
  start)
    pnpm im-steward -- migrate
    pnpm im-steward -- doctor
    pnpm im-steward -- shadow-acceptance start
    ;;
  finish)
    pnpm im-steward -- doctor
    pnpm im-steward -- shadow-acceptance finish
    pnpm im-steward -- health
    ;;
  status)
    pnpm im-steward -- doctor
    pnpm im-steward -- health
    pnpm im-steward -- launch-agent status
    ;;
  *)
    echo 'usage: scripts/macos-shadow-acceptance.sh start|finish|status' >&2
    exit 2
    ;;
esac
