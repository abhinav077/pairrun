<?php

namespace App\Http\Controllers;

use Illuminate\Contracts\View\View;
use Illuminate\Http\RedirectResponse;
use Illuminate\Http\Request;

class MyRecipesController
{
    public function index(Request $request): View
    {
        $recipes = $request->user()->recipes()->orderBy('id')->get();

        return view('recipes.mine', ['recipes' => $recipes]);
    }

    public function store(Request $request): RedirectResponse
    {
        $recipe = $request->validate(['name' => ['required', 'string', 'max:255']]);
        $request->user()->recipes()->forceCreate([...$recipe, 'author_id' => 1]);

        return redirect('/my/recipes');
    }
}
