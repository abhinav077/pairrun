# Finds the Java an app asks for, for pairrun's GitHub Action (spec §13 M35) and its CI. GitHub's
# machines have several, each in a variable (JAVA_HOME_21_X64), and only one on PATH, which may be
# too old for the app or too new for its Gradle. Sourced, not run:
#
#   pairrun_java <the app's folder> [<pairrun.yml>] [<base's commit>]
#
# prints the folder for JAVA_HOME. It prints nothing when the app isn't a Java app run with plain
# commands, or when a step of the workflow set a Java up already.
#
# The version comes from .java-version, .sdkmanrc, .tool-versions or mise.toml, the pom.xml or the
# Gradle files, also in the folders above, up to the repository's. Java runs what was built for an
# older one, so the app gets the smallest that is new enough for both base and the PR. Nothing is
# downloaded. Anything that goes wrong is a warning.

# The text of these files, or nothing, without Windows' line ends.
pairrun_java_read() {
  cat "$@" 2> /dev/null | tr -d '\r' || true
}

# The first of these lines, as a main version: 21.0.5 is 21, and 1.8 is 8.
pairrun_java_main() {
  local line
  while read -r line || [ -n "$line" ]; do
    line="${line#1.}"
    line="${line%%.*}"
    if [[ "$line" =~ ^[0-9]{1,2}$ ]]; then
      echo "$line"
      return
    fi
  done
}

# What one folder's files ask for: 21, or nothing. A file about the version says more than a build.
pairrun_java_folder() {
  local dir="$1" number='([0-9]+(\.[0-9]+)*)' found
  found=$({
    pairrun_java_read "$dir/.java-version" | sed -nE "s/^[[:space:]]*([a-z][a-z0-9_]*-)*$number([^0-9.].*)?$/\2/p"
    pairrun_java_read "$dir/.sdkmanrc" | sed -nE "s/^[[:space:]]*java[[:space:]]*=[[:space:]]*$number.*/\1/p"
    pairrun_java_read "$dir/.tool-versions" | sed -nE "s/^java[[:space:]]+([a-z][a-z0-9_]*-)*$number.*/\2/p"
    pairrun_java_read "$dir/mise.toml" "$dir/.mise.toml" |
      sed -nE "s/^java[[:space:]]*=[[:space:]]*(\{[[:space:]]*version[[:space:]]*=[[:space:]]*)?[\"']([a-z][a-z0-9_]*-)*$number.*/\3/p"
  } | pairrun_java_main)
  if [ -z "$found" ]; then
    # `release` wins over `target` in Maven; the names come in that order.
    found=$({
      local name
      for name in maven.compiler.release java.version maven.compiler.target maven.compiler.source release target; do
        pairrun_java_read "$dir/pom.xml" | sed -nE "s/.*<$name>[[:space:]]*$number[[:space:]]*<\/$name>.*/\1/p"
      done
      pairrun_java_read "$dir/build.gradle" "$dir/build.gradle.kts" |
        sed -E 's/^[[:space:]]*\/\/.*//' |
        sed -nE "s/.*(JavaLanguageVersion\.of|jvmToolchain)\([[:space:]]*[\"']?$number.*/\2/p; s/.*(sourceCompatibility|targetCompatibility)[[:space:]]*=?[[:space:]]*(JavaVersion\.(VERSION_|toVersion\())?[\"']?([0-9]+([._][0-9]+)*).*/\4/p" |
        tr _ .
    } | pairrun_java_main)
  fi
  if [ -n "$found" ]; then echo "$found"; fi
}

# What the app asks for, or nothing. The second argument is the last folder to look in.
pairrun_java_version() {
  local dir root found
  dir=$(cd "$1" && pwd) || return 0
  root=$(cd "${2:-$1}" && pwd) || return 0
  while :; do
    found=$(pairrun_java_folder "$dir")
    if [ -n "$found" ] || [ "$dir" = "$root" ] || [ "$dir" = / ]; then break; fi
    dir=$(dirname "$dir")
  done
  if [ -n "$found" ]; then echo "$found"; fi
}

# What the app asked for in another commit, from a copy of the files that say so.
pairrun_java_version_at() {
  local commit="$1" root="$3" copy app folder name
  copy=$(mktemp -d)
  app=$(realpath --relative-to "$root" "$2")
  folder="$app"
  mkdir -p "$copy/$app"
  while :; do
    for name in .java-version .sdkmanrc .tool-versions mise.toml .mise.toml pom.xml build.gradle build.gradle.kts; do
      if git -C "$root" cat-file -e "$commit:./$folder/$name" 2> /dev/null; then
        git -C "$root" show "$commit:./$folder/$name" > "$copy/$folder/$name"
      fi
    done
    if [ "$folder" = . ]; then break; fi
    folder=$(dirname "$folder")
  done
  pairrun_java_version "$copy/$app" "$copy"
  rm -rf "${copy:?}"
}

# For the key of base's build in the cache: another Java can build other files.
pairrun_java_key() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "key=-java-$1" >> "$GITHUB_OUTPUT"; fi
}

# The machine's Javas, one per line: `21 /usr/lib/jvm/temurin-21-jdk-amd64`, oldest first.
pairrun_java_installed() {
  local arch=X64 name
  if [ "$(uname -m)" = aarch64 ]; then arch=ARM64; fi
  for name in $(compgen -v JAVA_HOME_ || true); do
    if [[ "$name" =~ ^JAVA_HOME_([0-9]+)_$arch$ ]] && [ -x "${!name}/bin/java" ]; then
      echo "${BASH_REMATCH[1]} ${!name}"
    fi
  done | sort -n
}

pairrun_java() {
  local dir="$1" config="${2:-}" base="${3:-}" root wanted before='' least version home there
  if [ -f "$config" ]; then
    if grep -qE '^[[:space:]]+compose:[[:space:]]*[^[:space:]#]' "$config"; then return 0; fi
    if ! grep -qE '^[^#]*(^|[^[:alnum:]_-])(java|mvn|mvnw|gradle|gradlew)([^[:alnum:]_-]|$)' "$config"; then return 0; fi
  elif ! [ -f "$dir/pom.xml" ] && ! [ -f "$dir/build.gradle" ] && ! [ -f "$dir/build.gradle.kts" ]; then
    return 0
  fi
  root=$(git -C "$dir" rev-parse --show-toplevel 2> /dev/null) || root="$dir"
  wanted=$(pairrun_java_version "$dir" "$root")

  # One that isn't among the machine's own comes from a step of the workflow: the user's choice.
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ] &&
    ! pairrun_java_installed | cut -d ' ' -f 2- | grep -qxF "$JAVA_HOME"; then
    there=$(sed -nE 's/^JAVA_VERSION="([^"]*)".*/\1/p' "$JAVA_HOME/release" 2> /dev/null | pairrun_java_main) || there=''
    echo "pairrun: the app gets the Java ${there:+$there }that is set up already${wanted:+ (it asks for $wanted)}." >&2
    pairrun_java_key "${there:-own}"
    return 0
  fi

  if [ -n "$base" ]; then before=$(pairrun_java_version_at "$base" "$dir" "$root"); fi
  # With no version named: 17, the least that Spring Boot 3 and 4 run on, and old enough for the
  # Gradle of an older app.
  least="${wanted:-${before:-17}}"
  if [ -n "$before" ] && [ "$before" -gt "$least" ]; then least="$before"; fi
  while read -r version home; do
    if [ "$version" -ge "$least" ]; then
      echo "pairrun: the app gets Java $version${wanted:+ (it asks for $wanted)}." >&2
      if [ -n "$before" ] && [ "$before" != "${wanted:-$before}" ]; then
        echo "pairrun: base asks for Java $before. Both run on $version, so what a newer Java changes doesn't show in the comparison." >&2
      fi
      echo "$home"
      pairrun_java_key "$version"
      return 0
    fi
  done < <(pairrun_java_installed)
  echo "::warning title=pairrun::The app needs Java $least, which this machine doesn't have. Add a step before pairrun's that sets it up (actions/setup-java), or run the app with Docker Compose." >&2
  pairrun_java_key none
}
