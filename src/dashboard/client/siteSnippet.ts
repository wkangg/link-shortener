// The snippets a tracked site's pages embed (redirect/handler.ts serves them).

/** The script tag a site's pages load (redirect/handler.ts serves and records it). */
export function scriptSnippet(shortOrigin: string, slug: string): string {
    // The loader adds the page's URL and referrer, which the script's own request can't
    // carry: browsers send other sites only the page's origin as the Referer.
    return `<script>
(function (d, s) {
    s = d.createElement('script');
    s.async = true;
    s.src = '${shortOrigin}/_/t/${slug}.js?u=' + encodeURIComponent(location.href) +
        '&r=' + encodeURIComponent(d.referrer);
    (d.head || d.documentElement).appendChild(s);
})(document);
</script>`;
}

/** The image pixel for emails, which can't run scripts. Inline styles: email clients drop <style>. */
export function emailPixelSnippet(shortOrigin: string, slug: string): string {
    return `<img src="${shortOrigin}/_/p/${slug}.gif" alt="" width="1" height="1" style="display:block;width:1px;height:1px;border:0">`;
}
