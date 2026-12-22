@extends('layout')

@section('title', 'Log in')

@section('main')
  <h1>Log in</h1>
  <form method="post">
    @csrf
    @error('email')
      <p role="alert">{{ $message }}</p>
    @enderror
    <label>Email <input name="email" type="email" value="{{ old('email') }}" autocomplete="username" required /></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" required /></label>
    <button>Log in</button>
  </form>
@endsection
