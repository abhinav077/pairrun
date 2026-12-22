<?php

/*
Plants for pairrun's CI (spec §13 M33), as the code changes a developer would make:

    php plant.php n-plus-one     # the list loads each recipe's author on its own
    php plant.php slow-handler   # the list is ranked by a slow scoring loop

Run it on a branch, then commit: pairrun should name the changed lines.
*/

const PLANTS = [
    'n-plus-one' => [
        ["Recipe::query()->with('author')->orderBy('id')", "Recipe::query()->orderBy('id')"],
    ],
    'slow-handler' => [
        [
            <<<'PHP'
                    return view('recipes.index', ['recipes' => $recipes]);
                }

            PHP,
            <<<'PHP'
                    $recipes = $recipes->sortBy(fn (Recipe $recipe): int => $this->score($recipe->name));

                    return view('recipes.index', ['recipes' => $recipes]);
                }

                /** How well a name matches the reader's taste, one letter at a time. */
                private function score(string $name): int
                {
                    $total = 0;
                    for ($turn = 0; $turn < 60_000; $turn++) {
                        $total = ($total * 31 + ord($name[$turn % strlen($name)])) % 1_000_003;
                    }

                    return $total;
                }

            PHP,
        ],
    ],
];

$file = __DIR__.'/app/Http/Controllers/RecipeController.php';
$names = array_slice($argv, 1);
if ($names === [] || array_diff($names, array_keys(PLANTS)) !== []) {
    fwrite(STDERR, 'Usage: php plant.php <'.implode('|', array_keys(PLANTS)).">...\n");
    exit(1);
}
$text = file_get_contents($file);
foreach ($names as $name) {
    foreach (PLANTS[$name] as [$find, $replace]) {
        if (substr_count($text, $find) !== 1) {
            fwrite(STDERR, "{$name}: expected the text once in RecipeController.php: {$find}\n");
            exit(1);
        }
        $text = str_replace($find, $replace, $text);
    }
}
file_put_contents($file, $text);
