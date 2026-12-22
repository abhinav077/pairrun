# Installs pairrun for its GitHub Actions (action.yml, report/action.yml and
# calibrate/action.yml). Sourced, not run: it sets PAIRRUN_BIN, PAIRRUN_APP_MODE,
# PAIRRUN_REPORT_MAIN, PAIRRUN_CALIBRATE_MAIN and PAIRRUN_ROOT for the steps
# after it.
#
#   install_pairrun <wanted> <action checkout> <cache folder> [report|calibrate]
#
# <wanted> is the pairrun-version input:
#   ''        the npm release whose version this checkout's packages/cli/package.json
#             names; if npm doesn't have it (main between releases), this checkout
#             built from source instead
#   1.2.3     exactly that npm release; failing to install it is an error
#   source    this checkout built from source (pairrun's own CI, testing a change)
# `report` builds only what the report step needs when building from source.
# `calibrate` needs a release with action/calibrate-main.js (1.2.0 and newer).
#
# npm runs no install scripts (--ignore-scripts): nothing pairrun depends on
# needs them, and the report step has a write token.

install_pairrun() {
  local wanted="$1" checkout="$2" cache="$3" what="${4:-all}"
  local version
  version=$(node -p 'require(process.argv[1]).version' "$checkout/packages/cli/package.json")

  if [ "$wanted" != source ]; then
    local target="${wanted:-$version}"
    if ! [[ "$target" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
      echo "::error title=pairrun::pairrun-version must be a version like 1.2.3, or source; got \"$wanted\"."
      return 1
    fi
    local prefix="$cache/npm/$target"
    local home="$prefix/node_modules/pairrun"
    if [ -f "$home/package.json" ] ||
      npm install --prefix "$prefix" --no-save --no-package-lock --no-audit --no-fund \
        --ignore-scripts --loglevel=error "pairrun@$target" > /dev/null; then
      # 1.0.x has no action/ scripts; before 1.2.0 there's no calibrate-main.
      local needs="$home/dist/action/app-mode.js" oldest=1.1.0
      if [ "$what" = calibrate ]; then
        needs="$home/dist/action/calibrate-main.js"
        oldest=1.2.0
      fi
      if [ -f "$needs" ]; then
        PAIRRUN_ROOT="$prefix"
        PAIRRUN_BIN="$home/dist/bin.js"
        PAIRRUN_APP_MODE="$home/dist/action/app-mode.js"
        PAIRRUN_REPORT_MAIN="$home/dist/action/report-main.js"
        PAIRRUN_CALIBRATE_MAIN="$home/dist/action/calibrate-main.js"
        echo "pairrun: using pairrun $target from npm."
        return 0
      fi
      if [ -n "$wanted" ]; then
        echo "::error title=pairrun::pairrun $target is too old for this Action (it needs $oldest or newer)."
        return 1
      fi
    elif [ -n "$wanted" ]; then
      echo "::error title=pairrun::Couldn't install pairrun $target from npm."
      return 1
    fi
    echo "pairrun: no usable pairrun $target on npm (yet), so building this Action's own code instead."
  fi

  (
    cd "$checkout"
    npx --yes "${PNPM:-pnpm@11.9.0}" install --frozen-lockfile --store-dir "$cache/pnpm-store"
    if [ "$what" = report ]; then
      npx --yes "${PNPM:-pnpm@11.9.0}" exec tsc --build packages/action
    else
      npx --yes "${PNPM:-pnpm@11.9.0}" build
    fi
  )
  PAIRRUN_ROOT="$checkout"
  PAIRRUN_BIN="$checkout/packages/cli/dist/bin.js"
  PAIRRUN_APP_MODE="$checkout/packages/action/dist/app-mode-run.js"
  PAIRRUN_REPORT_MAIN="$checkout/packages/action/dist/report-run.js"
  PAIRRUN_CALIBRATE_MAIN="$checkout/packages/action/dist/calibrate-run.js"
  echo "pairrun: built pairrun $version from source."
}

# Playwright's Chromium, the version the installed pairrun's Playwright expects, with the system
# packages Playwright asks for. GitHub's machines already have the libraries Chromium needs, so
# what's left is mostly fonts, and Ubuntu's mirror is now and then very slow (11 minutes for
# 22 MB, on 22 December 2026). So: 2 minutes for the packages, and then on without them when no
# library is missing. A machine without sudo, or with a library missing, waits as long as it takes.
install_pairrun_browser() {
  (
    cd "$PAIRRUN_ROOT"
    npx --no-install playwright install chromium
    local code=0
    if sudo -n true 2> /dev/null && command -v timeout > /dev/null; then
      # As root from the start: a user's timeout can't stop an apt-get that sudo started.
      # timeout signals the whole group, so no download goes on beside the measurement.
      sudo -n -H env "PATH=$PATH" timeout --kill-after=20 "${PAIRRUN_DEPS_SECONDS:-120}" \
        npx --no-install playwright install-deps chromium || code=$?
      if [ "$code" = 0 ]; then return 0; fi
      sudo -n dpkg --configure -a || true
      if { [ "$code" = 124 ] || [ "$code" = 137 ]; } && pairrun_browser_has_libraries; then
        echo "::notice title=pairrun::Ubuntu's package server is slow right now, so pairrun went on without some extra fonts. Base and the PR are drawn with the same fonts either way."
        return 0
      fi
    fi
    npx --no-install playwright install-deps chromium
  )
}

# Whether every installed Chromium finds all its shared libraries (ldd names those it doesn't).
pairrun_browser_has_libraries() {
  local folder file output found=1
  while read -r folder; do
    while read -r file; do
      output=$(ldd "$file" 2>&1) || return 1
      if [[ "$output" == *'not found'* ]]; then return 1; fi
      found=0
    done < <(find "$folder" -type f \( -name chrome -o -name headless_shell -o -name chrome-headless-shell \) 2> /dev/null)
  done < <(npx --no-install playwright install --dry-run chromium | sed -n 's/^ *Install location: *//p')
  return "$found"
}
