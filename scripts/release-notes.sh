#!/bin/sh
# Print the release notes of one version: the lines of CHANGELOG.md under the heading "## [VERSION] - DATE", up to the
# next "## " heading. The release workflow uses the output as the text of the GitHub release.
# Usage: sh scripts/release-notes.sh VERSION [CHANGELOG]
# Exit codes: 0 notes printed; 1 no heading for the version, or the section is empty; 2 bad arguments.
set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: release-notes.sh VERSION [CHANGELOG]" >&2
  exit 2
fi
version="$1"
changelog="${2:-CHANGELOG.md}"

if ! printf '%s\n' "$version" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$'; then
  echo "release-notes.sh: '$version' is not X.Y.Z or X.Y.Z-pre.N" >&2
  exit 2
fi
if [ ! -f "$changelog" ]; then
  echo "release-notes.sh: $changelog is not a file" >&2
  exit 2
fi

# The heading must be "## [VERSION] - " exactly, so 0.2.0 does not match 0.2.0-rc.1 or 10.2.0.
notes="$(awk -v heading="## [$version] - " '
  index($0, heading) == 1 { found = 1; next }
  found && /^## / { exit }
  found { print }
' "$changelog")"

# Remove the blank lines at the start and at the end.
notes="$(printf '%s\n' "$notes" | awk 'NF { started = 1 } started' | awk '{ lines[NR] = $0 } NF { last = NR } END { for (i = 1; i <= last; i++) print lines[i] }')"

if [ -z "$notes" ]; then
  echo "release-notes.sh: $changelog has no non-empty section \"## [$version] - <date>\"" >&2
  exit 1
fi
printf '%s\n' "$notes"
