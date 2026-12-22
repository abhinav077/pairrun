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
# Gradle files (with gradle.properties and the version catalog), also in the folders above, up to the
# repository's. Java runs what was built for an older one, so the app gets the smallest that is new
# enough for both base and the PR. When a build names a version in a way this can't read, the
# machine's own Java stays. Nothing is downloaded. Anything that goes wrong is a warning.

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

# The scripts a Gradle build brings along for its parts, in one folder: one path per line.
pairrun_java_scripts() {
  find "$1/buildSrc" "$1/build-logic" "$1/buildLogic" -type f \
    \( -name '*.gradle' -o -name '*.gradle.kts' -o -name '*.kt' -o -name '*.groovy' -o -name '*.java' \) \
    -not -path '*/build/*' 2> /dev/null | sort || true
}

# A folder's Gradle files, without lines that are comments.
pairrun_java_gradle() {
  local scripts
  mapfile -t scripts < <(pairrun_java_scripts "$1")
  pairrun_java_read "$1/build.gradle" "$1/build.gradle.kts" ${scripts[@]+"${scripts[@]}"} |
    sed -E 's/^[[:space:]]*(\/\/|\*).*//'
}

# The name behind a version that isn't a number: `java` for libs.versions.java.get(), `javaVersion`
# for property("javaVersion"), `jdk` for ${jdk}. Reads the text around it, one per line.
pairrun_java_names() {
  sed -nE '
    /JavaVersion\.current|JavaVersion\.VERSION_|^[[:space:]]*["'"'"']?[0-9]/d
    s/.*\.versions\.([A-Za-z0-9_.]+).*/\1/; t catalog
    s/.*\$\{([A-Za-z0-9_.-]+)\}.*/\1/p; t
    s/.*["'"'"']([A-Za-z][A-Za-z0-9_.-]*)["'"'"'].*/\1/p; t
    s/^([A-Za-z.]+\()*(project\.|rootProject\.|ext\.|extra\.)*([A-Za-z_][A-Za-z0-9_]*).*/\3/p
    d
    :catalog
    s/\.(get|asProvider|to[A-Z]|map|orNull|requiredVersion).*//
    p'
}

# The number behind such a name, in the files of a folder and of those above it.
pairrun_java_lookup() {
  local dir="$1" root="$2" name number='([0-9]+(\.[0-9]+)*)' found
  # `.`, `-` and `_` are the same in a catalog's names.
  name=$(sed -E 's/[-_.]/[-_.]/g' <<< "$3")
  while :; do
    found=$({
      pairrun_java_read "$dir/gradle.properties" "$dir/gradle/libs.versions.toml" |
        sed -nE "s/^[[:space:]]*[\"']?$name[\"']?[[:space:]]*[=:][[:space:]]*(\{[^\"']*)?[\"']?$number.*/\2/p"
      pairrun_java_gradle "$dir" |
        sed -nE "s/.*(^|[^A-Za-z0-9_])$name([^A-Za-z0-9_=][^=]*)?=[[:space:]]*(JavaVersion\.VERSION_)?[\"']?([0-9]+([._][0-9]+)*).*/\4/p" | tr _ .
      pairrun_java_read "$dir/pom.xml" | sed -nE "s/.*<$name>[[:space:]]*$number[[:space:]]*<\/$name>.*/\1/p"
    } | pairrun_java_main)
    if [ -n "$found" ] || [ "$dir" = "$root" ] || [ "$dir" = / ]; then break; fi
    dir=$(dirname "$dir")
  done
  if [ -n "$found" ]; then echo "$found"; fi
}

# What one folder's files ask for: 21, or nothing, or `?` when they name one that can't be read. The
# second argument is the last folder to look in. A file about the version says more than a build.
pairrun_java_folder() {
  local dir="$1" root="$2" number='([0-9]+(\.[0-9]+)*)' found expression named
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
      pairrun_java_gradle "$dir" |
        sed -nE "s/.*(JavaLanguageVersion\.of|jvmToolchain)\([[:space:]]*[\"']?$number.*/\2/p; s/.*(sourceCompatibility|targetCompatibility)[[:space:]]*=?[[:space:]]*(JavaVersion\.(VERSION_|toVersion\())?[\"']?([0-9]+([._][0-9]+)*).*/\4/p" |
        tr _ .
    } | pairrun_java_main)
  fi
  if [ -z "$found" ]; then
    # Not a number: the name of one, somewhere else.
    while read -r named; do
      found=$(pairrun_java_lookup "$dir" "$root" "$named")
      if [ -n "$found" ]; then break; fi
      found='?'
    done < <({
      local name
      for name in maven.compiler.release java.version maven.compiler.target maven.compiler.source release target; do
        pairrun_java_read "$dir/pom.xml" | sed -nE "s/.*<$name>[[:space:]]*(\\$\{[^}<]*\})[[:space:]]*<\/$name>.*/\1/p"
      done
      pairrun_java_gradle "$dir" |
        sed -nE 's/.*(JavaLanguageVersion\.of|jvmToolchain)\([[:space:]]*(.*)/\2/p; s/.*(source|target)Compatibility[[:space:]]*=?[[:space:]]*(.*)/\2/p'
    } | pairrun_java_names)
  fi
  if [ -n "$found" ]; then echo "$found"; fi
}

# What the app asks for, or nothing, or `?`. The second argument is the last folder to look in.
pairrun_java_version() {
  local dir root found
  dir=$(cd "$1" && pwd) || return 0
  root=$(cd "${2:-$1}" && pwd) || return 0
  while :; do
    found=$(pairrun_java_folder "$dir" "$root")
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
    while read -r name; do
      mkdir -p "$copy/$folder/$(dirname "$name")"
      git -C "$root" show "$commit:./$folder/$name" > "$copy/$folder/$name"
    done < <(git -C "$root" ls-tree -r --name-only "$commit:./$folder" 2> /dev/null |
      grep -E '^(\.java-version|\.sdkmanrc|\.tool-versions|\.?mise\.toml|pom\.xml|build\.gradle(\.kts)?|gradle\.properties|gradle/libs\.versions\.toml|(buildSrc|build-logic|buildLogic)/.*\.(gradle|kts|kt|groovy|java))$' || true)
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

# The commands that pairrun.yml runs the app with: app.build, app.start and app.seed, also over
# several lines. A flow named docs/java, say, isn't one.
pairrun_java_commands() {
  tr -d '\r' < "$1" | awk '
    /^[^[:space:]#]/ { inside = ($0 ~ /^app:/); if (inside && $0 ~ /\{/) print; next }
    !inside { next }
    /^[[:space:]]*#/ { next }
    {
      match($0, /^[[:space:]]*/); depth = RLENGTH
      if (taking && $0 !~ /^[[:space:]]*$/ && depth <= at) taking = 0
      if ($0 ~ /^[[:space:]]+(build|start|seed):/) { taking = 1; at = depth; sub(/^[^:]*:/, "") }
      if (taking) { sub(/[[:space:]]#.*/, ""); print }
    }'
}

# Whether JAVA_HOME comes from a step of the workflow: the user's choice. actions/setup-java sets
# JAVA_HOME_21_X64 too, like the machine's own, so only the folder tells: the machine's are in one.
pairrun_java_chosen() {
  if [ -z "${JAVA_HOME:-}" ] || ! [ -x "$JAVA_HOME/bin/java" ]; then return 1; fi
  if [ -n "${RUNNER_TOOL_CACHE:-}" ] && [[ "$JAVA_HOME" == "$RUNNER_TOOL_CACHE"/* ]]; then return 0; fi
  [[ "$JAVA_HOME" != "${PAIRRUN_JVM_DIR:-/usr/lib/jvm}"/* ]]
}

pairrun_java() {
  local dir="$1" config="${2:-}" base="${3:-}" root wanted before='' unread='' least version home there
  if [ -f "$config" ]; then
    if grep -qE '^[[:space:]]+compose:[[:space:]]*[^[:space:]#]' "$config"; then return 0; fi
    if ! pairrun_java_commands "$config" |
      grep -qE '(^|[^[:alnum:]_-])(java|mvn|mvnw|gradle|gradlew)([^[:alnum:]_/-]|$)'; then return 0; fi
  elif ! [ -f "$dir/pom.xml" ] && ! [ -f "$dir/build.gradle" ] && ! [ -f "$dir/build.gradle.kts" ]; then
    return 0
  fi
  root=$(git -C "$dir" rev-parse --show-toplevel 2> /dev/null) || root="$dir"
  wanted=$(pairrun_java_version "$dir" "$root")

  if [ -n "$base" ]; then before=$(pairrun_java_version_at "$base" "$dir" "$root"); fi
  if [ "$wanted" = '?' ] || [ "$before" = '?' ]; then unread=1; fi
  if [ "$wanted" = '?' ]; then wanted=''; fi
  if [ "$before" = '?' ]; then before=''; fi

  if pairrun_java_chosen || { [ -n "$unread" ] && [ -x "${JAVA_HOME:-}/bin/java" ]; }; then
    there=$(sed -nE 's/^JAVA_VERSION="([^"]*)".*/\1/p' "$JAVA_HOME/release" 2> /dev/null | pairrun_java_main) || there=''
    if pairrun_java_chosen; then
      echo "pairrun: the app gets the Java ${there:+$there }that is set up already${wanted:+ (it asks for $wanted)}." >&2
    else
      echo "::notice title=pairrun::The app's build names a Java version in a way pairrun can't read, so it gets this machine's own${there:+, $there}. For another one, add a .java-version file or a step with actions/setup-java." >&2
    fi
    pairrun_java_key "${there:-own}"
    return 0
  fi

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
