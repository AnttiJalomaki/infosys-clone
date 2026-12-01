export const source = "https://infosys.beckhoff.com";
export const menuPath = /^\/(english|german)\/menu\/menu\.php$/i;
export const wrapperPath = /^\/(english|index)\.php$/i;
export const searchPage = "/search/default.aspx";
export const documentPath = /(?:\/|\.html?|\.php|\.aspx?)$/i;

export function siteUrl(value: string, base: string | URL = source): URL | undefined {
  try {
    const url = new URL(value, base);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.hostname !== "infosys.beckhoff.com" ||
      url.port ||
      url.username ||
      url.password
    )
      return;
    url.protocol = "https:";
    url.hash = "";
    return url;
  } catch {
    return;
  }
}

// Static IIS documents use ?id= to tell the menu which occurrence to select.
// The browser keeps it in its address. All occurrences share the same file.
export function keyFor(url: URL): string {
  const params = new URLSearchParams(url.search);
  if (url.pathname.toLowerCase() === searchPage)
    return searchPage + "?lg=" + (params.get("lg") === "de" ? "de" : "en");
  if (url.pathname.startsWith("/content/") && /\.html?$/i.test(url.pathname)) params.delete("id");
  if (url.pathname === "/" && [...params.keys()].every((k) => k === "home" || k === "is_mobile"))
    return "/";
  params.sort();
  const query = params.toString();
  return url.pathname + (query ? "?" + query : "");
}

export function asSource(key: string) {
  const url = siteUrl(key);
  if (!url || !key.startsWith("/") || key.startsWith("//")) throw new Error("Invalid InfoSys path");
  return url;
}

export function htmlEscape(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function normalizedContent(value: string | null) {
  if (!value) return;
  const url = siteUrl(value, source + "/");
  if (url?.pathname.startsWith("/content/") && !url.search)
    return url.pathname + new URL(value, source + "/").hash;
}
