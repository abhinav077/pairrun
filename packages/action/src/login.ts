/** Whether a GitHub user is this one. GitHub's user names ignore case: `My-Bot` is `my-bot`. */
export function isLogin(
  user: { readonly login?: string } | null | undefined,
  login: string,
): boolean {
  return user?.login?.toLowerCase() === login.toLowerCase();
}
