import { lookup } from "./db";
import {
  highlight,
  indexCapturedMenus,
  menuSource,
  selectedArticle,
  withoutMenuScroll,
} from "./menu";
import { readText } from "./store";
import { htmlEscape, menuPath, normalizedContent, wrapperPath } from "./urls";

const publishedContent = /^(?:\.\.\/|\/)?content\/(?:1031|1033)\/[\w./%-]+$/;
const menuParameters = new Set(["id", "content", "noHl", "ancRel"]);

function storedHtml(key: string) {
  const resource = lookup(key);
  return resource?.status === 200 && /html/i.test(resource.type)
    ? readText(resource, true)
    : undefined;
}

export async function navigation(url: URL, offline: boolean) {
  const params = url.searchParams;
  if (wrapperPath.test(url.pathname) && params.has("content")) {
    const value = params.get("content")!;
    const key = normalizedContent(value);
    const requested = params.get("id") || "";
    const published = publishedContent.test(value);
    if (
      !offline &&
      (!key ||
        !published ||
        !lookup(key) ||
        !/^\d*$/.test(requested) ||
        [...params.keys()].some((k) => k !== "content" && k !== "id"))
    )
      return;
    const template = await storedHtml(url.pathname);
    if (!template || !key) return template;
    const id = /^[1-9]\d*$/.test(requested) ? requested : "";
    const language = url.pathname.toLowerCase() === "/english.php" ? "english" : "german";
    const content = htmlEscape(published ? value : key);
    return template
      .replace(
        /(<frame name="frame_left"[^>]*?src=")[^"]*/i,
        (_, prefix: string) =>
          prefix +
          "/" +
          language +
          "/menu/menu.php?content=" +
          (published ? content : ".." + content) +
          "&id=" +
          id,
      )
      .replace(/(<frame name="main"[^>]*?src=")[^"]*/i, (_, prefix: string) => prefix + content);
  }
  if (!menuPath.test(url.pathname) || !url.search) return;
  const id = params.get("id") || "";
  // An article can occur under several branches. Only the server's path
  // lookup selects the canonical one. Its ID may differ from meta[primaryid].
  const content = params.get("content");
  if (!id && content?.startsWith("../../")) return;
  if (!/^\d*$/.test(id)) return;
  const occurrence = content !== null && id !== "";
  const article =
    occurrence && /^(?:\.\.\/){1,2}content\/10(?:31|33)\/[\w./%-]+\.html?$/i.test(content)
      ? normalizedContent(content)
      : undefined;
  if (
    !offline &&
    ([...params.keys()].some((k) => !menuParameters.has(k)) ||
      (content !== null && (occurrence ? !article : !publishedContent.test(content))) ||
      ["noHl", "ancRel"].some((k) => params.has(k) && !/^[01]$/.test(params.get(k)!)))
  )
    return;
  const key = url.pathname + (id && id !== "0" ? "?id=" + id : "");
  let markup = await storedHtml(key);
  if (markup === undefined && id && id !== "0") {
    let captured = menuSource(key);
    if (!captured) {
      await indexCapturedMenus(readText);
      captured = menuSource(key);
    }
    if (captured) markup = withoutMenuScroll(await readText(captured, true));
  }
  if (markup === undefined) return;
  if (!offline && occurrence && selectedArticle(markup, url.pathname, id) !== article) return;
  if (params.get("noHl") === "1") markup = markup.replace(highlight, "");
  if (params.get("ancRel") === "1" && id && id !== "0" && markup.includes('name="a' + id + '"')) {
    markup = markup.replace(
      "</body>",
      '<script type="text/javascript">anchorRefresh(\'a' + id + "');</script></body>",
    );
  }
  return markup;
}
