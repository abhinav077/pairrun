<?php

namespace App\Http\Controllers;

use App\Models\Recipe;
use Illuminate\Contracts\View\View;

class RecipeController
{
    public function index(): View
    {
        $recipes = Recipe::query()->with('author')->orderBy('id')->limit(30)->get();

        return view('recipes.index', ['recipes' => $recipes]);
    }

    public function show(Recipe $recipe): View
    {
        $recipe->load(['author', 'steps']);

        return view('recipes.show', ['recipe' => $recipe]);
    }
}
