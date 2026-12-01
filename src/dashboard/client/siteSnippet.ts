// The snippets a tracked site's pages embed (redirect/handler.ts serves them).

/** The script tag a site's pages load (redirect/handler.ts serves and records it). */
export function scriptSnippet(shortOrigin: string, slug: string): string {
    // The loader adds the page's URL and referrer, which the script's own request can't
    // carry: browsers send other sites only the page's origin as the Referer. The #fragment
    // stays behind (sign-in flows put tokens there), and a prerendered page counts only
    // once it's shown. Both are cut short so the request, encoded, stays under the 8 KB
    // request line common servers allow.
    return `<script>
(function (d) {
    function load() {
        var s = d.createElement('script');
        s.async = true;
        s.src = '${shortOrigin}/_/t/${slug}.js?u=' + encodeURIComponent(location.href.split('#')[0].slice(0, 1500)) +
            '&r=' + encodeURIComponent(d.referrer.slice(0, 1000));
        (d.head || d.documentElement).appendChild(s);
    }
    if (d.prerendering) d.addEventListener('prerenderingchange', load, { once: true });
    else load();
})(document);
</script>`;
}

/**
 * The image pixel for emails, which can't run scripts. Inline styles: email clients drop
 * <style>. `via=email` marks its views (one without it, from an older email, counts as one too).
 */
export function emailPixelSnippet(shortOrigin: string, slug: string): string {
    return `<img src="${shortOrigin}/_/p/${slug}.gif?via=email" alt="" width="1" height="1" style="display:block;width:1px;height:1px;border:0">`;
}

/**
 * The same image for visitors with JavaScript off, who never run the script tag. It
 * goes in <body>: an <img> isn't allowed inside a <noscript> in <head>. Taken out of
 * the flow, so it doesn't add a line or a flex/grid item to the page. `via=noscript`
 * tells its views apart from email opens.
 */
export function noscriptSnippet(shortOrigin: string, slug: string): string {
    return `<noscript><img src="${shortOrigin}/_/p/${slug}.gif?via=noscript" alt="" width="1" height="1" style="position:absolute;width:1px;height:1px;border:0"></noscript>`;
}
