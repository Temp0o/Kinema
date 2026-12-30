/**
 * What a person types into a link field → a href that works on the published page.
 * `example.com` would otherwise be a relative link to a file of that name.
 */

/** Endings that make a dotted name a file next to the page rather than a web address. */
const FILE_EXT = /\.(html?|xhtml|php|aspx?|jsp|pdf|png|jpe?g|gif|webp|avif|svg|ico|css|js|json|xml|txt|md|csv|zip|docx?|xlsx?|pptx?|mp4|webm|mp3|wav|woff2?)$/i;

export function normalizeLinkInput(input: string): string {
  const v = input.trim();
  if (!v || /^[#/?.]/.test(v)) return v;
  const host = /^[^/?#]*/.exec(v)![0];
  // "localhost:3000" and "example.com:8080" look like they start with a scheme: check addresses first
  if (/^(localhost|(\d{1,3}\.){3}\d{1,3})(:\d+)?$/i.test(host)) return `http://${v}`;
  if (/^[^\s@:]+@[^\s@:]+\.[a-z]{2,}$/i.test(v)) return `mailto:${v}`;
  if (/^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?$/i.test(host) && !FILE_EXT.test(host)) return `https://${v}`;
  return v;
}
