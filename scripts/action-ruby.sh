# Puts a Ruby app's own Ruby first on PATH, for pairrun's GitHub Action (spec §13 M34) and its CI.
# GitHub's machines have four Rubies in their tool folder but only Ubuntu's on PATH, which comes
# without Bundler. Sourced, not run:
#
#   pairrun_ruby <the app's folder> [<pairrun.yml>] [<base's commit>]
#
# prints the bin folder to put on PATH. It prints nothing when the app isn't a Ruby app run with
# plain commands, or when a Ruby that fits is on PATH already.
#
# The version comes from .ruby-version, .tool-versions or mise.toml (also in the folders above, up to
# the repository's), the Gemfile or Gemfile.lock. One the machine doesn't have is downloaded from
# ruby/ruby-builder, where GitHub's own images and ruby/setup-ruby get theirs. Anything that goes
# wrong is a warning: the app may not need it.

# The text of these files, or nothing, without Windows' line ends.
pairrun_ruby_read() {
  cat "$@" 2> /dev/null | tr -d '\r' || true
}

# The version one folder's version files ask for: 3.4.7, 3.4, `jruby`, or nothing.
pairrun_ruby_file() {
  local dir="$1" number='[0-9]+\.[0-9]+(\.[0-9]+)?' other='(jruby|truffleruby|mruby|rbx)' found
  local value="(ruby-)?($number|$other)([^0-9.].*)?"
  # The first line that names one.
  for found in \
    "$(pairrun_ruby_read "$dir/.ruby-version" | sed -nE "s/^[[:space:]]*$value$/\2/p")" \
    "$(pairrun_ruby_read "$dir/.tool-versions" | sed -nE "s/^ruby[[:space:]]+$value$/\2/p")" \
    "$(pairrun_ruby_read "$dir/mise.toml" "$dir/.mise.toml" | sed -nE "s/^ruby[[:space:]]*=[[:space:]]*(\{[[:space:]]*version[[:space:]]*=[[:space:]]*)?[\"']$value[\"'].*/\3/p")"; do
    found="${found%%$'\n'*}"
    if [ -n "$found" ]; then
      echo "$found"
      return
    fi
  done
}

# The Ruby that wrote Gemfile.lock.
pairrun_ruby_locked() {
  pairrun_ruby_read "$1/Gemfile.lock" |
    sed -nE '/^RUBY VERSION/,$s/^[[:space:]]+ruby ([0-9]+\.[0-9]+\.[0-9]+).*/\1/p'
}

# What the Gemfile asks for: 3.4.7, `jruby`, or ranges as Bundler writes them (`~> 3.3.0,< 3.3.9`).
pairrun_ruby_gemfile() {
  local line
  line=$(pairrun_ruby_read "$1/Gemfile" | sed -nE 's/^[[:space:]]*ruby[[:space:](]+//p')
  line="${line%%$'\n'*}"
  if [[ "$line" =~ engine[^#]*(jruby|truffleruby) ]]; then
    echo "${BASH_REMATCH[1]}"
    return
  fi
  # Every version in quotes, before a comment or an option such as `patchlevel:`. To Bundler, 3.4 is
  # 3.4.0 and nothing else.
  sed -E "s/#.*//; s/:?[a-z_]+:?[[:space:]]*(=>)?[[:space:]]*[\"'].*//" <<< "$line" |
    { grep -oE "[\"'][[:space:]]*([~<>=!]+[[:space:]]*)?[0-9][0-9.]*[[:space:]]*[\"']" || true; } |
    sed -E "s/[\"']//g; s/^[[:space:]]+|[[:space:]]+$//g; s/^=[[:space:]]*//; s/^([0-9]+\.[0-9]+)$/\1.0/" |
    paste -sd, -
}

# What the app asks for, in one of the forms above, or nothing. The second argument is the last
# folder to look in.
pairrun_ruby_version() {
  local dir root found above=''
  dir=$(cd "$1" && pwd) || return 0
  root=$(cd "${2:-$1}" && pwd) || return 0
  found=$(pairrun_ruby_file "$dir")
  if [ -z "$found" ]; then found=$(pairrun_ruby_gemfile "$dir"); fi
  # A folder above says less than an exact version in the Gemfile, and more than a range.
  if ! [[ "$found" =~ ^[0-9a-z][^,]*$ ]]; then
    while [ -z "$above" ] && [ "$dir" != "$root" ] && [ "$dir" != / ]; do
      dir=$(dirname "$dir")
      above=$(pairrun_ruby_file "$dir")
    done
    found="${above:-$found}"
  fi
  if [ -z "$found" ]; then found=$(pairrun_ruby_locked "$1"); fi
  if [ -n "$found" ]; then echo "$found"; fi
}

# One number to compare: 3.4.13 is 3004013.
pairrun_ruby_number() {
  local major minor patch
  IFS=. read -r major minor patch _ <<< "$1"
  echo $((10#${major:-0} * 1000000 + 10#${minor:-0} * 1000 + 10#${patch:-0}))
}

# Whether a version (3.4.13) is one the app asks for.
pairrun_ruby_fits() {
  local version part limit number parts
  version=$(pairrun_ruby_number "$1")
  IFS=, read -r -a parts <<< "$2"
  for part in "${parts[@]}"; do
    limit="${part##*[~<>=! ]}"
    if ! [[ "$limit" =~ ^[0-9]+(\.[0-9]+)*$ ]]; then return 1; fi
    number=$(pairrun_ruby_number "$limit")
    case "${part%%[0-9]*}" in
      '~>'*)
        if [ "$version" -lt "$number" ]; then return 1; fi
        # ~> 3.3.0 is 3.3 and nothing later; ~> 3.3 is 3 and nothing later.
        case "$limit" in
          *.*.*) if [ $((version / 1000)) -ne $((number / 1000)) ]; then return 1; fi ;;
          *) if [ $((version / 1000000)) -ne $((number / 1000000)) ]; then return 1; fi ;;
        esac
        ;;
      '>='*) if [ "$version" -lt "$number" ]; then return 1; fi ;;
      '<='*) if [ "$version" -gt "$number" ]; then return 1; fi ;;
      '!='*) if [ "$version" -eq "$number" ]; then return 1; fi ;;
      '>'*) if [ "$version" -le "$number" ]; then return 1; fi ;;
      '<'*) if [ "$version" -ge "$number" ]; then return 1; fi ;;
      *) case "$1." in "$limit".*) ;; *) return 1 ;; esac ;;
    esac
  done
}

# The best of the versions on standard input: the newest of the preferred line (3.4) that fits, else
# the newest that fits.
pairrun_ruby_best() {
  local wanted="$1" prefer="$2" version best='' preferred=''
  while read -r version; do
    if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then continue; fi
    if [ -n "$wanted" ] && ! pairrun_ruby_fits "$version" "$wanted"; then continue; fi
    best="$version"
    case "$version" in "$prefer".*) preferred="$version" ;; esac
  done < <(sort -V)
  echo "${preferred:-$best}"
}

pairrun_ruby_download() {
  local version="$1" home="$2" arch="$3" system temporary
  temporary=$(mktemp -d "$(dirname "$home")/.pairrun-XXXXXX") || return 1
  # Older patch versions were never built for the newest Ubuntu; the ones for 24.04 run on it.
  for system in "$(. /etc/os-release && echo "$VERSION_ID")" 24.04; do
    mkdir -p "$temporary/$system"
    if curl --silent --fail --location --retry 2 --connect-timeout 10 --max-time 120 --output "$temporary/$system.tar.gz" \
      "https://github.com/ruby/ruby-builder/releases/download/ruby-$version/ruby-$version-ubuntu-$system-$arch.tar.gz" 2> /dev/null &&
      tar --extract --gzip --file "$temporary/$system.tar.gz" --directory "$temporary/$system" 2> /dev/null; then
      # Into its place in one step, so nobody finds half a Ruby. It only works from there, so one
      # that doesn't start is moved out again. So is what a broken setup left there.
      mkdir -p "$home"
      if [ -e "$home/$arch" ]; then mv "$home/$arch" "$temporary/$system-before"; fi
      mv "$temporary/$system/$arch" "$home/$arch"
      if "$home/$arch/bin/ruby" -ropenssl -ryaml -e 1 > /dev/null 2>&1; then
        touch "$home/$arch.complete"
        rm -rf "${temporary:?}"
        return 0
      fi
      mv "$home/$arch" "$temporary/$system-broken"
    fi
  done
  rm -rf "${temporary:?}"
  return 1
}

# What the app asked for in another commit, from a copy of the files that say so.
pairrun_ruby_version_at() {
  local commit="$1" root="$3" copy app folder name
  copy=$(mktemp -d)
  app=$(realpath --relative-to "$root" "$2")
  folder="$app"
  mkdir -p "$copy/$app"
  while :; do
    for name in .ruby-version .tool-versions mise.toml .mise.toml Gemfile Gemfile.lock; do
      if git -C "$root" cat-file -e "$commit:./$folder/$name" 2> /dev/null; then
        git -C "$root" show "$commit:./$folder/$name" > "$copy/$folder/$name"
      fi
    done
    if [ "$folder" = . ]; then break; fi
    folder=$(dirname "$folder")
  done
  pairrun_ruby_version "$copy/$app" "$copy"
  rm -rf "${copy:?}"
}

# For the key of base's build in the cache: gems only work with the Ruby that installed them.
pairrun_ruby_key() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "key=-ruby-$1" >> "$GITHUB_OUTPUT"; fi
}

pairrun_ruby() {
  local dir="$1" config="${2:-}" base="${3:-}" tools="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}/Ruby"
  local arch=x64 root wanted prefer version='' there before
  if ! [ -f "$dir/Gemfile" ]; then return 0; fi
  if [ -f "$config" ] && grep -qE '^[[:space:]]+compose:[[:space:]]*[^[:space:]#]' "$config"; then return 0; fi
  # A Gemfile alone may be only for a tool (CocoaPods, Jekyll).
  if ! [ -f "$dir/config/application.rb" ] &&
    ! { [ -f "$config" ] && grep -qE '^[^#]*\b(ruby|bundle|bundler|rails|rake|puma|rackup)\b' "$config"; }; then
    return 0
  fi
  if [ "$(uname -m)" = aarch64 ]; then arch=arm64; fi
  root=$(git -C "$dir" rev-parse --show-toplevel 2> /dev/null) || root="$dir"
  wanted=$(pairrun_ruby_version "$dir" "$root")
  if [[ "$wanted" =~ ^[a-z] ]]; then
    echo "pairrun: the app asks for $wanted, which pairrun doesn't set up. A step before pairrun's can." >&2
    pairrun_ruby_key "$wanted"
    return 0
  fi

  # One that works with Bundler and fits: a setup step of the workflow, or the machine's own.
  there=$(cd "$dir" && ruby -e 'print RUBY_VERSION if RUBY_ENGINE == "ruby"' 2> /dev/null) || there=''
  if [ -n "$there" ] && { [ -z "$wanted" ] || pairrun_ruby_fits "$there" "$wanted"; } &&
    (cd / && bundle --version) > /dev/null 2>&1; then
    version="$there"
    echo "pairrun: the app gets Ruby $version, which is on PATH already${wanted:+ (it asks for $wanted)}." >&2
  else
    # With no version named: 3.4, which every Rails since 7.1 runs on. In a range: the line of
    # Gemfile.lock's Ruby, if it has one.
    prefer=$(pairrun_ruby_locked "$dir")
    prefer="${prefer:-3.4.0}"
    prefer="${prefer%.*}"
    if [ -d "$tools" ]; then
      version=$(for there in "$tools"/*/"$arch"/bin/ruby; do
        if [ -x "$there" ]; then basename "${there%/"$arch"/bin/ruby}"; fi
      done | pairrun_ruby_best "$wanted" "$prefer")
      if [ -z "$version" ]; then
        version="$wanted"
        if ! [[ "$wanted" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
          # Every version ruby/ruby-builder has; JRuby's and TruffleRuby's are in lists of their own.
          version=$(curl --silent --fail --location --retry 2 --connect-timeout 10 --max-time 30 \
            https://raw.githubusercontent.com/ruby/setup-ruby/master/ruby-builder-versions.json 2> /dev/null |
            sed -n '1,/\]/p' | { grep -oE '"[0-9]+\.[0-9]+\.[0-9]+"' || true; } | tr -d '"' |
            pairrun_ruby_best "${wanted:-3.4}" "$prefer") || version=''
        fi
        if [ -n "$version" ] && ! pairrun_ruby_download "$version" "$tools/$version" "$arch"; then version=''; fi
      fi
    fi
    if [ -z "$version" ]; then
      echo "::warning title=pairrun::The app needs Ruby ${wanted:-3.4} with Bundler. This machine doesn't have it, and pairrun couldn't download it from ruby/ruby-builder. Add a step before pairrun's that sets it up (ruby/setup-ruby), or run the app with Docker Compose (app.compose)." >&2
      pairrun_ruby_key none
      return 0
    fi
    echo "pairrun: the app gets Ruby $version${wanted:+ (it asks for $wanted)}." >&2
    echo "$tools/$version/$arch/bin"
  fi
  pairrun_ruby_key "$version"
  if [ -n "$base" ]; then
    before=$(pairrun_ruby_version_at "$base" "$dir" "$root")
    if [ -n "$before" ] && [ "$before" != "$wanted" ] && ! pairrun_ruby_fits "$version" "$before"; then
      echo "::warning title=pairrun::This PR changes the app's Ruby: base asks for $before, the PR gets $version. pairrun runs both on $version, so base may not build (\"Your Ruby version is $version, but your Gemfile specified…\"), and that is no fault of the PR. To measure the rest, change Ruby's version in a PR of its own." >&2
    fi
  fi
}
