@extends('layout')

@section('title', 'Recipes')

@section('main')
  <h1>Recipes</h1>
  <ul>
    @foreach ($recipes as $recipe)
      <li>
        <a href="/recipes/{{ $recipe->id }}">{{ $recipe->name }}</a>,
        {{ $recipe->author->name }}
      </li>
    @endforeach
  </ul>
@endsection
