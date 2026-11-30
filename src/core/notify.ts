// The shared send-email tool requires every message to be attributed, so the app must say who it is.
export const NOTIFY_CALLER = 'Rednote Scout';

/**
 * Arguments for the tool: `--as <caller> [--to <recipient>] <subject> <body>`. Kept here (not inline in
 * main.ts) so a missing `--as` — which makes the tool refuse to send — breaks a test instead of a night.
 */
export function notifyArgs(subject: string, body: string, recipient?: string | null): string[] {
  return ['--as', NOTIFY_CALLER, ...(recipient ? ['--to', recipient] : []), subject, body];
}
