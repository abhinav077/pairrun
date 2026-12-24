<?php

use App\Http\Controllers\LoginController;
use App\Http\Controllers\MyRecipesController;
use App\Http\Controllers\RecipeController;
use Illuminate\Support\Facades\Route;

Route::get('/', [RecipeController::class, 'index']);
Route::resource('recipes', RecipeController::class)->only('show')->whereNumber('recipe');

Route::get('/login', [LoginController::class, 'create'])->name('login');
Route::post('/login', [LoginController::class, 'store']);

Route::middleware('auth')->prefix('my')->group(function (): void {
    Route::get('/recipes', [MyRecipesController::class, 'index']);
    Route::post('/recipes', [MyRecipesController::class, 'store']);
});
