export const source = "https://infosys.beckhoff.com";
export const downloadSource = "https://download.beckhoff.com";
export const downloadMount = "/_beckhoff-downloads";
export const menuPath = /^\/(english|german)\/menu\/menu\.php$/i;
export const wrapperPath = /^\/(english|index)\.php$/i;
export const searchPage = "/search/default.aspx";
const feedPath = /^\/content\/103[13]\/rss\/[^/?#]+\.xml(#identity)?$/i;

// The publisher's gzip and identity RSS responses can contain different issues.
// The fragment distinguishes the stored copies and never goes to the publisher.
export function feedEncoding(key: string) {
  const feed = feedPath.exec(key);
  if (feed) return feed[1] ? "identity" : "gzip";
}

export function feedRequestKey(key: string, acceptEncoding: string | null) {
  if (feedEncoding(key) !== "gzip") return key;
  let wildcard = false;
  for (const entry of (acceptEncoding || "").toLowerCase().split(",")) {
    const [coding, quality = "1"] = entry.trim().split(/\s*;\s*q\s*=\s*/);
    if (coding === "gzip") return Number(quality) > 0 ? key : key + "#identity";
    if (coding === "*") wildcard = Number(quality) > 0;
  }
  return wildcard ? key : key + "#identity";
}

export function anonymousSearchReference(url: URL) {
  const pathname = url.pathname.toLowerCase();
  if (!pathname.startsWith("/search/")) return true;
  if (pathname === searchPage)
    return [...url.searchParams].every(([name, value]) =>
      name === "lg" ? ["", "en", "de"].includes(value) : name === "id" && /^\d*$/.test(value),
    );
  if (/^\/search\/(?:scriptresource|webresource)\.axd$/.test(pathname))
    return [...url.searchParams.keys()].every((name) => name === "d" || name === "t");
  return /\.(?:css|js|gif|ico|jpe?g|png|svg|woff2?|ttf|eot)$/.test(pathname) && !url.search;
}

export const documentPath = /(?:\/|\.html?|\.php|\.aspx?)$/i;
const downloadTypes = /\.(?:zip|t[spn]zip|pdf|exe|xlsx?|mp4)$/i;

export function attachment(url: URL) {
  if (url.origin === downloadSource)
    return (
      /^\/download\/.+\.[a-z0-9]{1,12}$/i.test(url.pathname) && !documentPath.test(url.pathname)
    );
  return downloadTypes.test(url.pathname);
}

export function localPath(url: URL) {
  return (
    (url.hostname === "download.beckhoff.com" ? downloadMount : "") +
    url.pathname +
    url.search +
    url.hash
  );
}

export function siteUrl(value: string, base: string | URL = source): URL | undefined {
  try {
    const url = new URL(value, base);
    if (!["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password)
      return;
    url.protocol = "https:";
    // Both legacy InfoSys hosts redirect to the same path on the current host.
    if (url.hostname === "infosys.beckhoff.de" || url.hostname === "bkinfosys.beckhoff.com")
      url.hostname = "infosys.beckhoff.com";
    if (url.origin === source && url.pathname.startsWith(downloadMount + "/")) {
      url.hostname = "download.beckhoff.com";
      url.pathname = url.pathname.slice(downloadMount.length);
    }
    if (
      url.origin !== source &&
      !(url.origin === downloadSource && (url.pathname === "/robots.txt" || attachment(url)))
    )
      return;
    url.hash = "";
    return url;
  } catch {
    return;
  }
}

// Static IIS documents use ?id= to tell the menu which occurrence to select.
// The browser keeps it in its address. All occurrences share the same file.
export function keyFor(url: URL): string {
  if (url.origin === downloadSource) return downloadMount + url.pathname + url.search;
  if (url.pathname.startsWith(downloadMount + "/")) return url.pathname + url.search;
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
