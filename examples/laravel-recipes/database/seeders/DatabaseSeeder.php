<?php

namespace Database\Seeders;

use App\Models\User;
use Illuminate\Database\Seeder;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/** The same data every time: 8 authors, 200 recipes with 10 steps each, and one demo user. */
class DatabaseSeeder extends Seeder
{
    public function run(): void
    {
        // Works on Postgres and on MySQL, whose TRUNCATE can't be part of a transaction.
        Schema::withoutForeignKeyConstraints(function (): void {
            foreach (['steps', 'recipes', 'authors', 'users'] as $table) {
                DB::table($table)->truncate();
            }
        });
        DB::transaction(function (): void {
            // The demo login the flows use (login.setup.ts). It opens only this example's own data.
            $demo = User::create([
                'name' => 'Demo',
                'email' => 'demo@example.com',
                'password' => 'recipes-demo-password',
            ]);
            DB::table('authors')->insert(array_map(
                fn (int $n): array => ['name' => "Author {$n}"],
                range(1, 8),
            ));
            DB::table('recipes')->insert(array_map(fn (int $n): array => [
                'name' => "Recipe {$n}",
                'author_id' => $n % 8 + 1,
                'user_id' => $n <= 5 ? $demo->id : null,
            ], range(1, 200)));
            foreach (range(1, 200) as $recipe) {
                DB::table('steps')->insert(array_map(fn (int $n): array => [
                    'recipe_id' => $recipe,
                    'text' => "Step {$n} of recipe {$recipe}",
                ], range(1, 10)));
            }
        });
    }
}
