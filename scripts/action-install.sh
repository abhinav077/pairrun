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

# Playwright's Chromium, the version the installed pairrun's Playwright expects.
install_pairrun_browser() {
  (cd "$PAIRRUN_ROOT" && npx --no-install playwright install --with-deps chromium)
}
