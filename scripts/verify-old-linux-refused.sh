#!/usr/bin/env bash
# Release gate: a Linux system too old for the app refuses its package.
#
# Runs as root inside a container of such a system (release.yml). Passes only when
# the install fails, names the C library as the reason, and leaves nothing installed.
# A deb is also installed over an older kangentic with the commands electron-updater
# runs. That one must still be there afterwards, because after the minimum is raised it
# is the version that works.
#
# Usage: verify-old-linux-refused.sh <deb|rpm> <package file>
set -uo pipefail

package_type="$1"
package_file="$2"
export DEBIAN_FRONTEND=noninteractive LC_ALL=C

fail() {
  echo "::error::$1"
  exit 1
}

# Runs an install that must fail and name the C library.
expect_refusal() {
  local reason="$1"
  shift
  echo "+ $*"
  local output status
  output=$("$@" 2>&1)
  status=$?
  printf '%s\n' "$output"
  [ "$status" -ne 0 ] || fail "'$*' installed the package on a system that cannot run it."
  grep -qE "$reason" <<< "$output" || fail "'$*' failed, but not for the C library's version."
}

echo "This system: $(ldd --version 2>&1 | head -n 1)"

case "$package_type" in
  deb)
    reason='libc6 \(>= [0-9.]+\)'
    apt-get update -qq || fail "apt-get update failed, so nothing was tested."
    expect_refusal "$reason" apt-get install -y "$package_file"
    [[ "$(dpkg-query -W -f='${Status}' kangentic 2>/dev/null)" != *' installed' ]] || fail "The refused deb is installed."

    older=$(mktemp -d)
    mkdir -p "$older/DEBIAN" "$older/opt/Kangentic"
    echo older > "$older/opt/Kangentic/marker"
    printf 'Package: kangentic\nVersion: 0.0.1\nArchitecture: %s\nMaintainer: Kangentic <hello@kangentic.com>\nDescription: Stands in for a version that runs here\n' \
      "$(dpkg --print-architecture)" > "$older/DEBIAN/control"
    dpkg-deb -b "$older" /tmp/older.deb > /dev/null || fail "Could not build the older package."
    dpkg -i /tmp/older.deb > /dev/null || fail "Could not install the older package."
    expect_refusal "$reason" dpkg -i "$package_file"
    apt-get install -f -y || fail "apt-get install -f failed after the refused update."
    [ "$(dpkg-query -W -f='${Status} ${Version}' kangentic)" = 'install ok installed 0.0.1' ] || fail "The refused update did not leave the older version installed."
    [ -f /opt/Kangentic/marker ] || fail "The refused update removed the older version's files."
    ;;
  rpm)
    expect_refusal 'libc\.so\.6\(GLIBC_[0-9.]+\)' dnf install -y --nogpgcheck "$package_file"
    rpm -q kangentic > /dev/null && fail "The refused rpm is installed."
    ;;
  *)
    fail "Unknown package type '$package_type'."
    ;;
esac

echo "Refused, as it should be."
