#!/usr/bin/env bash
# Rules for Dependabot's Electron updates to Mail Command Center.
# Used by .github/workflows/mail-command-center-updates.yml.
#
#   mcc-electron-update.sh kind "<pull request title>"
#       -> patch | minor | major, or exits 1 if the title isn't an Electron update
#   mcc-electron-update.sh next-version <latest tag, e.g. mcc-v1.4.0> <kind>
#       -> the app version to release: 1.4.1 for patch/minor Electron updates,
#          1.5.0 for a major Electron update
set -euo pipefail

case "${1:-}" in
  kind)
    # Dependabot titles look like:
    #   "Mail Command Center: Bump electron from 45.6.2 to 45.7.0 in /mail-command-center"
    re='[Bb]ump electron from ([0-9]+)\.([0-9]+)\.([0-9]+) to ([0-9]+)\.([0-9]+)\.([0-9]+)'
    [[ "${2:-}" =~ $re ]] || { echo "not an Electron update: ${2:-}" >&2; exit 1; }
    from=("${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}")
    to=("${BASH_REMATCH[4]}" "${BASH_REMATCH[5]}" "${BASH_REMATCH[6]}")
    if (( to[0] != from[0] )); then echo major
    elif (( to[1] != from[1] )); then echo minor
    else echo patch
    fi
    ;;
  next-version)
    tag="${2:-}"; kind="${3:-}"
    [[ "$tag" =~ ^mcc-v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || { echo "unexpected tag: $tag" >&2; exit 1; }
    maj=${BASH_REMATCH[1]}; min=${BASH_REMATCH[2]}; pat=${BASH_REMATCH[3]}
    case "$kind" in
      patch|minor) echo "$maj.$min.$((pat + 1))" ;;
      major)       echo "$maj.$((min + 1)).0" ;;
      *) echo "unknown kind: $kind" >&2; exit 1 ;;
    esac
    ;;
  *)
    echo "usage: $0 kind <title> | next-version <tag> <kind>" >&2; exit 2 ;;
esac
