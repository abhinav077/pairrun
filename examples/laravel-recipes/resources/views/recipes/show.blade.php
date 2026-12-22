@extends('layout')

@section('title', $recipe->name)

@section('main')
  <h1>{{ $recipe->name }}</h1>
  <p>{{ $recipe->author->name }}</p>
  <ol>
    @foreach ($recipe->steps as $step)
      <li>{{ $step->text }}</li>
    @endforeach
  </ol>
@endsection
