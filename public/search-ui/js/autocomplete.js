jQuery(function ($) {
  const input = $("#solr_contentText");
  const form = input[0].form;
  let pending;

  input.autocomplete({
    minLength: 2,
    delay: 0,
    source({ term }, respond) {
      pending?.abort();
      pending = $.getJSON("/search/SolrProxy.aspx", {
        "facet.prefix": term.toLowerCase(),
        fq: "lang:" + form.elements.lg.value,
      })
        .done((data) => respond(data.facet_counts.facet_fields.content))
        .fail(() => respond([]));
    },
    select(event, { item }) {
      event.preventDefault();
      input.val(item.value).autocomplete("close");
      form.requestSubmit();
    },
  });

  input.autocomplete("instance")._renderItem = function (list, item) {
    const words = this.term.trim().split(/\s+/).filter(Boolean).map($.ui.autocomplete.escapeRegex);
    const parts = words.length
      ? item.label.split(new RegExp("(" + words.join("|") + ")", "gi"))
      : [item.label];
    const link = $("<a>");
    parts.forEach((part, i) => {
      const node = i % 2
        ? $("<span>").addClass("ui-menu-item-highlight").text(part)
        : document.createTextNode(part);
      link.append(node);
    });
    return $("<li>").append(link).appendTo(list);
  };

  input.on("blur", () => pending?.abort());
  input[0].focus();
});
