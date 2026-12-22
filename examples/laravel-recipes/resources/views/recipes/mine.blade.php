@extends('layout')

@section('title', 'My recipes')

@section('main')
  <h1>My recipes</h1>
  <ul>
    @foreach ($recipes as $recipe)
      <li>{{ $recipe->name }}</li>
    @endforeach
  </ul>
@endsection
