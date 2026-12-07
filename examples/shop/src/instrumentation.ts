// Next.js calls register() once when the server starts.
export async function register(): Promise<void> {
  // Only on the Node.js server. Importing the checks here, rather than at the
  // top, keeps Node-only code out of the Edge Runtime build.
  if (process.env.NEXT_RUNTIME === 'nodejs') await import('./instrumentation-node');
}
