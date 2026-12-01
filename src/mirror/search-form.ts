import { htmlEscape, searchPage } from "./urls";

const labels = {
  en: {
    search: "Search",
    intro: "Here you can search within the Beckhoff Information System web pages for that pages that contain information about the items or products you are looking for.",
    banner: "search_e.jpg",
    empty: "Please enter a search term",
  },
  de: {
    search: "Suche",
    intro: "Hier können Sie innerhalb der Beckhoff Information System Webseiten nach den Seiten suchen, die Informationen über die von Ihnen gesuchten Begriffe oder Produkte enthalten.",
    banner: "search_d.jpg",
    empty: "Bitte geben sie einen Suchbegriff ein",
  },
};

export function searchForm(language: keyof typeof labels, query: string, results: string) {
  const { search, intro, banner, empty } = labels[language];
  const title = "Beckhoff Information System " + search;
  return `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="${language}">
<head>
  <meta charset="utf-8"><title>${title}</title>
  <link rel="icon" href="/search-ui/img/favicon.ico">
  <link rel="stylesheet" href="/search-ui/css/style.css">
  <link rel="stylesheet" href="/search-ui/css/dropdown.css">
  <link rel="stylesheet" href="/search-ui/css/jquery-ui.custom.css">
  <link rel="stylesheet" href="/search-ui/css/beckhoff/basic.css">
  <link rel="stylesheet" href="/search-ui/css/search.css">
  <script defer src="/search-ui/js/jquery-3.5.1.min.js"></script>
  <script defer src="/search-ui/js/jquery-ui-1.12.1.custom.js"></script>
  <script defer src="/search-ui/js/autocomplete.js"></script>
</head>
<body>
  <div id="frame_wrapper">
    <div id="frame_teaser">
      <div class="lt"><img title="${title}" alt="${title}" src="/search-ui/img/${banner}"></div>
      <div class="clr"></div>
    </div>
    <div id="frame_left_wide"><div id="frame_cnt_wide">
      <div class="content-cols content-2-cols margin_top_0 margin_bottom_1">
        <div class="col-padding-first floatLeft" style="width:557px"><div class="col-inner">
          <div class="u_text"><p>${intro}</p></div>
        </div></div>
        <div class="clearLeft"></div>
      </div>
      <form method="get" action="${searchPage}" id="beckhoffsearch">
        <input type="hidden" name="lg" value="${language}">
        <div id="UpdatePanel1">
          <label for="solr_contentText" style="font-weight:bold; clear:none; width:auto; float:none;">${search}</label>
          <span id="Label1"></span>
          <div class="search-list-form" id="suggestbox">
            <div class="floatLeft" style="width:166px;"><input name="q" type="text" autocomplete="off" id="solr_contentText" class="ac_input" value="${htmlEscape(query)}"></div>
            <div class="floatLeft"><input type="image" name="button1" id="button1" src="/search-ui/img/go.gif" style="border-width:0px;border-style:None;">&nbsp; </div>
            <div class="clearLeft">
              <span id="RegularExpressionValidator1" style="display:none;">${empty}</span><span id="RequiredFieldValidator1" style="display:none;">${empty}</span><br>
              <span id="ErrorLabel" style="color:Red;"></span>
            </div>
            <ul id="Result"></ul>
          </div>
          ${results}
          <div class="clr"></div><div class="footer"></div><div class="goToPage"></div>
        </div>
      </form>
    </div></div>
  </div>
</body>
</html>`;
}
