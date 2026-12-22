<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('authors', function (Blueprint $table) {
            $table->id();
            $table->string('name');
        });

        Schema::create('recipes', function (Blueprint $table) {
            $table->id();
            $table->string('name');
            $table->foreignId('author_id')->constrained();
            $table->foreignId('user_id')->nullable()->constrained();
        });

        Schema::create('steps', function (Blueprint $table) {
            $table->id();
            $table->foreignId('recipe_id')->index()->constrained();
            $table->string('text');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('steps');
        Schema::dropIfExists('recipes');
        Schema::dropIfExists('authors');
    }
};
