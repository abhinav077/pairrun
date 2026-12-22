import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

/**
 * Plants for pairrun's CI (spec §13 M35), as the code changes a developer would make:
 *
 * <pre>
 *   java Plant.java n-plus-one     # the list loads each trail's region on its own
 *   java Plant.java slow-handler   # the list is ranked by a slow scoring loop
 * </pre>
 *
 * Run it on a branch, then commit: pairrun should name the changed lines.
 */
class Plant {
  record Change(String file, String find, String replace) {}

  static final Map<String, Change> PLANTS =
      Map.of(
          "n-plus-one",
          new Change(
              "TrailRepository.java",
              """
                @EntityGraph(attributePaths = "region")
                List<Trail> findFirst30ByOrderById();
              """,
              """
                List<Trail> findFirst30ByOrderById();
              """),
          "slow-handler",
          new Change(
              "TrailController.java",
              """
                  model.addAttribute("trails", trails.findFirst30ByOrderById());
                  return "trails/index";
                }
              """,
              """
                  var ranked = trails.findFirst30ByOrderById().stream();
                  model.addAttribute("trails", ranked.sorted(comparing(this::score)).toList());
                  return "trails/index";
                }

                /** How well a name matches the reader's taste, one letter at a time. */
                private int score(Trail trail) {
                  var name = trail.getName();
                  var total = 0;
                  for (var turn = 0; turn < 100_000; turn++) {
                    total = (total * 31 + name.charAt(turn % name.length())) % 1_000_003;
                  }
                  return total;
                }
              """));

  public static void main(String[] names) throws Exception {
    if (names.length == 0 || !PLANTS.keySet().containsAll(java.util.List.of(names))) {
      System.err.println("Usage: java Plant.java " + String.join("|", PLANTS.keySet()));
      System.exit(1);
    }
    for (var name : names) {
      var plant = PLANTS.get(name);
      var file = Path.of("src/main/java/dev/example/trails", plant.file());
      var text = Files.readString(file);
      if (text.split(java.util.regex.Pattern.quote(plant.find()), -1).length != 2) {
        System.err.println(name + ": expected the text once in " + file + ":\n" + plant.find());
        System.exit(1);
      }
      text = text.replace(plant.find(), plant.replace());
      if (name.equals("slow-handler")) {
        text = text.replace("import java.security", "import static java.util.Comparator.comparing;\n\nimport java.security");
      }
      Files.writeString(file, text);
    }
  }
}
