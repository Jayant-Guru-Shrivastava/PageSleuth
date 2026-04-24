/**
 * InkView Content Extractor
 * Strips ads, navigation, and noise. Keeps article content and images intact.
 */
var InkView = InkView || {};

InkView.extract = function(doc) {
  var clone = doc.cloneNode(true);

  // Remove junk elements
  var remove = [
    'script','style','noscript','link[rel="stylesheet"]',
    'iframe:not([src*="youtube"]):not([src*="vimeo"])',
    // Ads
    'ins.adsbygoogle','[data-ad]','[id*="google_ads"]',
    '[class*="adsbygoogle"]','[class*="ad-container"]','[class*="ad-wrapper"]',
    '[class*="advertisement"]','[id*="sponsored"]','[class*="sponsored"]',
    // Nav / header / footer
    'nav','header','footer',
    '[role="navigation"]','[role="banner"]','[role="contentinfo"]',
    // Sidebar
    'aside','[role="complementary"]',
    '[class*="sidebar"]','[id*="sidebar"]',
    // Noise
    '[class*="modal"]','[class*="popup"]','[class*="overlay"]',
    '[class*="cookie"]','[id*="cookie"]','[class*="consent"]',
    '[class*="newsletter"]','[class*="subscribe"]',
    '[class*="share"]','[class*="social"]','[class*="sharing"]',
    '[class*="comment"]','[id*="comment"]','[id*="disqus"]',
    '[class*="related"]','[class*="recommended"]',
    '[class*="breadcrumb"]','[class*="pagination"]',
    '[class*="widget"]','[role="search"]',
    '[class*="skip-link"]','[aria-hidden="true"]'
  ];

  remove.forEach(function(sel) {
    try {
      clone.querySelectorAll(sel).forEach(function(el) {
        // Don't remove if it contains a LOT of article-like text
        var words = (el.textContent || '').split(/\s+/).length;
        if (words < 150) el.remove();
      });
    } catch(e) {}
  });

  // Find title
  var title = '';
  var og = clone.querySelector('meta[property="og:title"]');
  if (og) title = og.getAttribute('content') || '';
  if (!title) {
    var h1 = clone.querySelector('h1');
    if (h1) title = h1.textContent.trim();
  }
  if (!title) {
    var t = clone.querySelector('title');
    if (t) title = t.textContent.split(/[\|\-\u2013\u2014]/)[0].trim();
  }

  // Site name
  var siteName = '';
  var ogSite = clone.querySelector('meta[property="og:site_name"]');
  if (ogSite) siteName = ogSite.getAttribute('content') || '';

  // Author
  var author = '';
  var authorMeta = clone.querySelector('meta[name="author"]');
  if (authorMeta) author = authorMeta.getAttribute('content') || '';
  if (!author) {
    var authorEl = clone.querySelector('[rel="author"], .author, [itemprop="author"]');
    if (authorEl) author = authorEl.textContent.trim();
  }

  // Date
  var date = '';
  var dateMeta = clone.querySelector('meta[property="article:published_time"], time[datetime]');
  if (dateMeta) {
    var raw = dateMeta.getAttribute('content') || dateMeta.getAttribute('datetime');
    if (raw) {
      try { date = new Date(raw).toLocaleDateString('en-US', { year:'numeric', month:'long', day:'numeric' }); }
      catch(e) { date = raw; }
    }
  }

  // Find main content
  var content = findContent(clone);

  // Clean the content node
  cleanNode(content);

  var text = content.textContent || '';
  var words = text.split(/\s+/).filter(function(w) { return w.length > 0; }).length;

  return {
    title: title,
    siteName: siteName,
    author: author,
    date: date,
    content: content.innerHTML,
    wordCount: words,
    readTime: Math.max(1, Math.ceil(words / 230))
  };

  function findContent(doc) {
    // Try semantic selectors first
    var selectors = [
      'article', '[role="main"]', 'main',
      '.post-content', '.entry-content', '.article-content',
      '.article-body', '.story-body', '.post-body',
      '[itemprop="articleBody"]', '.content-body',
      '#article-body', '.td-post-content'
    ];
    for (var i = 0; i < selectors.length; i++) {
      var el = doc.querySelector(selectors[i]);
      if (el && (el.textContent || '').split(/\s+/).length > 80) return el;
    }

    // Score candidates
    var best = null, bestScore = 0;
    doc.querySelectorAll('div, section').forEach(function(el) {
      var s = score(el);
      if (s > bestScore) { bestScore = s; best = el; }
    });
    return best || doc.body || doc.documentElement;
  }

  function score(el) {
    var txt = el.textContent || '';
    var wc = txt.split(/\s+/).length;
    if (wc < 40) return 0;

    var s = 0;
    s += el.querySelectorAll('p').length * 3;
    s += Math.min(wc / 10, 40);
    s += Math.min(el.querySelectorAll('img').length * 2, 8);

    var id = ((el.id || '') + ' ' + (el.className || '')).toLowerCase();
    ['content','article','post','entry','story','main','text','body'].forEach(function(w) {
      if (id.indexOf(w) !== -1) s += 12;
    });
    ['comment','sidebar','footer','header','nav','menu','ad','widget','share','related'].forEach(function(w) {
      if (id.indexOf(w) !== -1) s -= 15;
    });

    // Penalize if too many links relative to text
    var linkLen = 0;
    el.querySelectorAll('a').forEach(function(a) { linkLen += (a.textContent||'').length; });
    if (linkLen / Math.max(txt.length, 1) > 0.5) s -= 25;

    if (el.tagName === 'BODY') s -= 15;
    return s;
  }

  function cleanNode(node) {
    if (!node) return;
    // Remove remaining noise inside content
    ['script','style','noscript','form','input','button','select','textarea',
     '[class*="newsletter"]','[class*="subscribe"]','[class*="popup"]','[class*="modal"]',
     '[style*="display:none"]','[style*="display: none"]'
    ].forEach(function(sel) {
      try {
        node.querySelectorAll(sel).forEach(function(el) {
          if ((el.textContent||'').split(/\s+/).length < 40) el.remove();
        });
      } catch(e) {}
    });

    // Remove empty divs/spans (but keep ones with images)
    node.querySelectorAll('div, span').forEach(function(el) {
      if (!el.textContent.trim() && !el.querySelector('img,video,audio,svg,picture,figure,canvas')) {
        el.remove();
      }
    });

    // Strip event handlers only (keep classes, styles, structure)
    node.querySelectorAll('*').forEach(function(el) {
      Array.from(el.attributes).forEach(function(attr) {
        if (attr.name.toLowerCase().startsWith('on')) {
          el.removeAttribute(attr.name);
        }
      });
    });
  }
};
