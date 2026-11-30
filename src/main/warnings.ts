import { redactUrls } from '../core/redact.js';

/**
 * Electron reports a failed load with process.emitWarning("Failed to load URL: <url> with error: ..."),
 * which Node prints to stderr (launchd.err.log) with the full URL, keyword included. Redact URLs in every
 * warning before Node prints it. Installed once, first thing in the main process.
 */
export function installWarningRedaction(proc: NodeJS.Process = process) {
  const original = proc.emitWarning.bind(proc) as (warning: string | Error, ...rest: unknown[]) => void;
  proc.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (typeof warning === 'string') return original(redactUrls(warning), ...rest);
    if (warning instanceof Error) {
      const copy = new Error(redactUrls(warning.message));
      copy.name = warning.name;
      return original(copy, ...rest);
    }
    return original(warning, ...rest);
  }) as NodeJS.Process['emitWarning'];
}
