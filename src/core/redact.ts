// Text that leaves the app (stderr, notifications) must not carry search keywords or xsec_tokens, which
// live in URL queries and fragments. Keeps scheme, host and path so a message still says what failed.

const URL_QUERY = /\b(https?:\/\/[^\s?#'"]+)[?#][^\s'"]*/g;

/** Replaces the query and fragment of every http(s) URL in `text` with `?…`. */
export function redactUrls(text: string): string {
  return text.replace(URL_QUERY, '$1?…');
}
