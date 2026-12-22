<?php

namespace App\Http\Controllers;

use Illuminate\Contracts\View\View;
use Illuminate\Http\Request;

class MyRecipesController
{
    public function __invoke(Request $request): View
    {
        $recipes = $request->user()->recipes()->orderBy('id')->get();

        return view('recipes.mine', ['recipes' => $recipes]);
    }
}
