/**
 * Runs in <head> before first paint:
 * 1. marks JS as available (html.js);
 * 2. once the HTML is parsed, holds back the scroll reveals below the first screen and lifts each in as it
 *    scrolls into view (globals.css, "Scroll reveals"). What is on the first screen is left alone, so it
 *    paints with the HTML and never waits for the app's scripts. components/motion does the same for
 *    reveals that appear later. Inside an .offscreen section, the section's own position decides first:
 *    measuring what it holds would make the browser lay out the content it is skipping;
 * 3. applies the theme. The clean white design is the default (since 2026-11-26); "dark" (warm charcoal) only
 *    for a visitor who switched to it. The OS setting is not followed. The admin panel (/admin) is always white;
 * 4. on Back and Forward between the site's pages, makes the browser's return to the old scroll position land
 *    where the visitor left: for two frames html carries data-restoring, which lays out every .offscreen
 *    section at its real height (globals.css) instead of the estimate, and scrolling is instant rather than
 *    smooth (an animated restore stops short). Entries without state (in-page #links) are left alone.
 */
export const HEAD_INIT_SCRIPT =
  "document.documentElement.classList.add('js');" +
  "if(window.IntersectionObserver&&!matchMedia('(prefers-reduced-motion: reduce)').matches)document.addEventListener('DOMContentLoaded',function(){" +
  "var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){var el=e.target;el.removeAttribute('data-hold');el.setAttribute('data-shown','');io.unobserve(el)}})},{rootMargin:'0px 0px -10% 0px'});" +
  "var h=innerHeight,els=[].slice.call(document.querySelectorAll('[data-reveal],[data-stagger],[data-words=scroll]')),below=els.map(function(el){return (el.closest('.offscreen')||el).getBoundingClientRect().top>h||el.getBoundingClientRect().top>h});" +
  "els.forEach(function(el,i){if(el.hasAttribute('data-shown'))return;if(below[i]){el.setAttribute('data-hold','');io.observe(el)}else el.setAttribute('data-seen','')})});" +
  "var t=null;try{t=localStorage.getItem('theme')}catch(e){}if(location.pathname.split('/')[1]==='admin')document.documentElement.classList.add('admin-ui');else if(t==='dark')document.documentElement.classList.add('dark');" +
  "(function(){var n=0;addEventListener('popstate',function(e){if(!e.state)return;var d=document.documentElement,k=++n;d.setAttribute('data-restoring','');d.style.scrollBehavior='auto';" +
  "requestAnimationFrame(function(){requestAnimationFrame(function(){if(k!==n)return;d.removeAttribute('data-restoring');d.style.scrollBehavior=''})})})})();";
