export function scriptSnippet(shortOrigin: string, slug: string): string {
    // The loader adds the page's URL and referrer: browsers send other sites only the page's origin
    // as the Referer. The #fragment stays behind (sign-in flows put tokens there), and a prerendered
    // page counts only once shown. Both are cut short to fit the 8 KB request line common servers
    // allow.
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
 * <style>. `v=e` marks its views; an image without it is recorded as unknown.
 */
export function emailPixelSnippet(shortOrigin: string, slug: string): string {
    return `<img src="${shortOrigin}/_/p/${slug}.gif?v=e" alt="" width="1" height="1" style="display:block;width:1px;height:1px;border:0">`;
}

/**
 * In <body>, since an <img> isn't allowed inside a <noscript> in <head>. Out of the flow, so it
 * doesn't add a line or a flex/grid item. `v=n` tells its views apart from email opens.
 */
export function noscriptSnippet(shortOrigin: string, slug: string): string {
    return `<noscript><img src="${shortOrigin}/_/p/${slug}.gif?v=n" alt="" width="1" height="1" style="position:absolute;width:1px;height:1px;border:0"></noscript>`;
}
