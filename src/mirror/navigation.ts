import { getResource, readText } from "./store";
import { htmlEscape, menuPath, normalizedContent, wrapperPath } from "./urls";

export async function navigation(url: URL, offline: boolean) {
  const params = url.searchParams;
  if (wrapperPath.test(url.pathname) && params.has("content")) {
    const key = normalizedContent(params.get("content"));
    if (!key) return readText(await getResource(url.pathname, offline));
    const template = await readText(await getResource(url.pathname, offline));
    const requested = params.get("id") || "";
    const id = /^[1-9]\d*$/.test(requested) ? requested : "";
    const language = url.pathname.toLowerCase() === "/english.php" ? "english" : "german";
    const content = htmlEscape(key);
    return template
      .replace(
        /(<frame name="frame_left"[^>]*?src=")[^"]*/i,
        "$1/" + language + "/menu/menu.php?content=.." + content + "&amp;id=" + id,
      )
      .replace(/(<frame name="main"[^>]*?src=")[^"]*/i, "$1" + content);
  }
  if (!menuPath.test(url.pathname) || !url.search) return;
  const id = params.get("id") || "";
  // An article can occur under several branches. Only the server's path
  // lookup selects the canonical one. Its ID may differ from meta[primaryid].
  if (!id && params.get("content")?.startsWith("../../")) return;
  if (!/^\d*$/.test(id)) return;
  const key = url.pathname + (id && id !== "0" ? "?id=" + id : "");
  let markup = await readText(await getResource(key, offline));
  if (params.get("noHl") === "1")
    markup = markup.replace(/style="color:#ef0000;font-weight:bold;"/i, "");
  if (params.get("ancRel") === "1" && id && id !== "0" && markup.includes('name="a' + id + '"')) {
    markup = markup.replace(
      "</body>",
      '<script type="text/javascript">anchorRefresh(\'a' + id + "');</script></body>",
    );
  }
  return markup;
}
