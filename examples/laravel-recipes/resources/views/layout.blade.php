<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>@yield('title')</title>
    <link rel="icon" href="data:," />
    <style>
      body {
        font:
          16px/1.5 system-ui,
          sans-serif;
        max-width: 44rem;
        margin: 2rem auto;
        padding: 0 1rem;
      }
      nav {
        display: flex;
        gap: 1rem;
      }
      label {
        display: block;
      }
    </style>
  </head>
  <body>
    <nav><a href="/">Recipes</a> <a href="/my/recipes">My recipes</a></nav>
    <main>@yield('main')</main>
  </body>
</html>
