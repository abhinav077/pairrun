# Puts a Ruby app's own Ruby first on PATH, for pairrun's GitHub Action (spec §13 M34) and its CI.
# GitHub's machines have four Rubies in their tool folder but only Ubuntu's on PATH, which comes
# without Bundler. Sourced, not run:
#
#   pairrun_ruby <the app's folder>     prints the bin folder; nothing when the app has no Gemfile
#
# The version comes from .ruby-version, .tool-versions, mise.toml, the Gemfile or Gemfile.lock. One
# the machine doesn't have is downloaded from ruby/ruby-builder, where GitHub's own images and
# ruby/setup-ruby get theirs. Anything that goes wrong is a warning: the app may not need it.

# The version the app asks for: 3.4.7, 3.4, or nothing.
pairrun_ruby_version() {
  local dir="$1" number='[0-9]+\.[0-9]+(\.[0-9]+)?' found
  # The first line that names one; `jruby-9.4` and `truffleruby-34` don't match.
  for found in \
    "$(sed -nE "s/^[[:space:]]*(ruby-)?($number)([^0-9.].*)?$/\2/p" "$dir/.ruby-version" 2> /dev/null)" \
    "$(sed -nE "s/^ruby[[:space:]]+($number)([^0-9.].*)?$/\1/p" "$dir/.tool-versions" 2> /dev/null)" \
    "$(sed -nE "s/^ruby[[:space:]]*=[[:space:]]*[\"']($number)[\"'].*/\1/p" "$dir/mise.toml" 2> /dev/null)" \
    "$(sed -nE "s/^[[:space:]]*ruby[[:space:](]+[\"']($number)[\"'].*/\1/p" "$dir/Gemfile" 2> /dev/null)" \
    "$(sed -nE "/^RUBY VERSION/,\$s/^[[:space:]]+ruby ($number).*/\1/p" "$dir/Gemfile.lock" 2> /dev/null)"; do
    found="${found%%$'\n'*}"
    if [ -n "$found" ]; then
      echo "$found"
      return
    fi
  done
}

pairrun_ruby() {
  local dir="$1" tools="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}/Ruby" arch=x64 version home system
  if ! [ -f "$dir/Gemfile" ] || ! [ -d "$tools" ]; then return 0; fi
  if [ "$(uname -m)" = aarch64 ]; then arch=arm64; fi
  version=$(pairrun_ruby_version "$dir")
  # The newest one that fits. With no version named: 3.4, which every Rails since 7.1 runs on.
  home=$(find "$tools" -mindepth 1 -maxdepth 1 \( -name "${version:-3.4}" -o -name "${version:-3.4}.*" \) | sort -V | tail -n 1)
  if [ -z "$home" ] && [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    home="$tools/$version"
    # Older patch versions were never built for the newest Ubuntu; the ones for 24.04 run on it.
    for system in "$(. /etc/os-release && echo "$VERSION_ID")" 24.04; do
      rm -rf "$home"
      if mkdir -p "$home" && curl --silent --show-error --fail --location --retry 3 \
        "https://github.com/ruby/ruby-builder/releases/download/ruby-$version/ruby-$version-ubuntu-$system-$arch.tar.gz" 2> /dev/null |
        tar --extract --gzip --directory "$home" 2> /dev/null && "$home/$arch/bin/ruby" --version > /dev/null 2>&1; then
        break
      fi
      rm -rf "$home"
    done
  fi
  if [ -n "$home" ] && [ -x "$home/$arch/bin/ruby" ]; then
    echo "pairrun: the app gets Ruby $(basename "$home")${version:+ (it asks for $version)}." >&2
    echo "$home/$arch/bin"
  else
    echo "::warning title=pairrun::The app needs Ruby ${version:-3.4}, which this machine doesn't have and ruby/ruby-builder has no build of. Run the app with Docker Compose (app.compose) if it needs that version." >&2
  fi
}
