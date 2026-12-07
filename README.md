# pairrun

See what a pull request changes when your app actually runs.

On every pull request, pairrun runs your app's real user flows on the base branch and on the PR, side by side on the same machine. It compares page speed, network calls, errors, database queries and memory, and posts one comment naming the line that caused each problem.

**Status:** early development. Not ready to use yet.

## Development

Needs Node 22+ and pnpm.

```bash
pnpm install
pnpm check
```

## License

[MIT](LICENSE)
