import { SUMMARY_LANGUAGES } from '@hub/core';
import { describe, expect, it } from 'vitest';
import { EMBEDDING_DIMENSIONS, HashEmbedder, createEmbedder } from '../src/pipeline/embeddings.js';
import { CATEGORIES, FakeEnrichmentProvider, SUMMARY_MAX_CHARS } from '../src/pipeline/enrichment.js';
import { WEB_EXCERPT_CHARS, isoDurationSeconds, normalise, webLink } from '../src/pipeline/normalise.js';
import { albanianForms, MIN_LINK_CONFIDENCE, linkPlace, placeKeys, type PlaceRef } from '../src/pipeline/place-linking.js';
import { articleTitle, detectLanguage, excerpt, fold, hamming, hashtagsIn, htmlToText, metaContent, pageLanguage, simhash } from '../src/pipeline/text.js';
import { tiktokRow, webPage, youtubeVideo } from './samples.js';

describe('text helpers', () => {
  it('folds case, accents and punctuation', () => {
    expect(fold('Sarandë — Plazhi i Ksamilit!')).toBe('sarande plazhi i ksamilit');
    expect(fold('  DURRËS  ')).toBe('durres');
  });

  it('finds hashtags', () => {
    expect(hashtagsIn('Sunset #Ksamil #Sarandë #albania2026 and #ksamil again')).toEqual(['ksamil', 'sarande', 'albania2026']);
  });

  it('guesses the language among sq, en, it, de and admits when it cannot', () => {
    expect(detectLanguage('This is the best beach in the south of Albania and you are going to love it')).toBe('en');
    expect(detectLanguage('Ky është plazhi më i bukur në jug dhe është shumë i pastër për të gjithë')).toBe('sq');
    expect(detectLanguage('Questa è la spiaggia più bella del sud e non è molto affollata')).toBe('it');
    expect(detectLanguage('Das ist der schönste Strand im Süden und er ist nicht sehr voll')).toBe('de');
    expect(detectLanguage('Ksamil 2026')).toBeUndefined();
  });

  it('reduces a page to its visible article text', () => {
    const text = htmlToText('<html><head><style>p{}</style><script>var x="<p>no</p>"</script></head><body><nav>Menu</nav><article><h1>Title</h1><p>First &amp; second.</p><p>Third&nbsp;one.</p></article><footer>Foot</footer></body></html>');
    expect(text).toBe('Title\nFirst & second.\nThird one.');
  });

  // The shape of a real page-builder site seen in the first live run: no <article> or
  // <main>, the body in a "post-content" widget, then a list of related posts that is
  // the same on every article, and <html lang="en-US"> on Albanian text.
  const builderPage = (title: string, body: string) => `<!doctype html><html lang="en-US"><head><title>${title} - Faqja Zyrtare</title>
<meta property="og:title" content="${title} - Faqja Zyrtare"><meta property="og:site_name" content="Faqja Zyrtare"></head><body>
<a href="#content">Skip to content</a><div class="menu"><a href="/">Home</a> » ${title}</div>
<div class="elementor-widget elementor-widget-theme-post-title"><h1>${title}</h1></div>
<div class="elementor-element elementor-widget elementor-widget-theme-post-content"><div class="elementor-widget-container">${body}</div></div>
<div class="share">Share Facebook LinkedIn Email X</div>
<div class="related"><h2>Postime të ngjashme</h2>${Array.from({ length: 10 }, (_, i) => `<div class="card"><span>Lajme</span><a href="/l${i}">Shqipëria forcon bashkëpunimin në turizëm me vendin numër ${i}</a></div>`).join('')}</div>
</body></html>`;
  const bodyA = '<p>Plazhi i Ksamilit është një nga më të bukurit në jug të vendit dhe ka katër ishuj të vegjël që arrihen me varkë.</p><p>Uji është shumë i pastër dhe restorantet pranë bregut shërbejnë peshk të freskët për të gjithë vizitorët që vijnë nga Saranda.</p><div><p>Autobusi i fundit për në qytet niset në orën shtatë të mbrëmjes.</p></div>';
  const bodyB = '<p>Kalaja e Beratit ngrihet mbi lumin Osum dhe është një nga të paktat kala në Evropë ku ende jetojnë familje brenda mureve.</p><p>Muzeu Onufri ruan ikona të shekullit të gjashtëmbëdhjetë, ndërsa lagjja Mangalem njihet për dritaret e shumta të shtëpive të saj.</p>';

  it('takes the article body from a page-builder page, not the menus and related posts around it', () => {
    const text = htmlToText(builderPage('Ksamili', bodyA));
    expect(text.startsWith('Plazhi i Ksamilit')).toBe(true);
    expect(text.endsWith('orën shtatë të mbrëmjes.')).toBe(true);
    expect(text).not.toMatch(/Skip to content|Facebook|Postime|numër/);
  });

  it('does not take two different articles of one site for duplicates because of shared page furniture', () => {
    const a = simhash(htmlToText(builderPage('Ksamili', bodyA)))!;
    const b = simhash(htmlToText(builderPage('Berati', bodyB)))!;
    expect(hamming(a, b)).toBeGreaterThan(12);
  });

  it('falls back to running paragraphs when nothing marks the article', () => {
    const page = `<html><body><ul>${'<li><a href="/x">Menu entry</a></li>'.repeat(20)}</ul><div><p>${'This is the first real paragraph of the story about the old town. '.repeat(3)}</p><p>Short.</p><p>${'And this is the second paragraph with more to say about the castle. '.repeat(2)}</p></div></body></html>`;
    const text = htmlToText(page);
    expect(text).not.toMatch(/Menu entry|Short\./);
    expect(text.split('\n')).toHaveLength(2);
  });

  it('keeps the whole element when the article contains nested blocks of the same tag', () => {
    const text = htmlToText(`<div class="entry-content"><div><p>${'Inner part one of the article text. '.repeat(4)}</p></div><div><p>${'Inner part two of the article text. '.repeat(4)}</p></div></div><div>Outside</div>`);
    expect(text).toMatch(/part one/);
    expect(text).toMatch(/part two/);
    expect(text).not.toMatch(/Outside/);
  });

  it('believes clear text over the language a page declares, and the declaration when the text is unclear', () => {
    expect(pageLanguage(htmlToText(builderPage('Ksamili', bodyA)), 'en')).toBe('sq');
    expect(pageLanguage('Ksamil 2026', 'en')).toBe('en');
    // French is not one of the four: nothing is clear, so the page's own word stands.
    expect(pageLanguage('La plage de Ksamil se trouve au sud du pays, près de Saranda. '.repeat(5), 'fr')).toBe('fr');
    expect(pageLanguage('This is the best beach in the south of Albania and you are going to love it. '.repeat(4), undefined)).toBe('en');
  });

  it('removes the site name from a page title', () => {
    expect(articleTitle('Ksamili - Faqja Zyrtare', 'Faqja Zyrtare', undefined)).toBe('Ksamili');
    expect(articleTitle('Ksamili | Blog', undefined, 'Ksamili')).toBe('Ksamili');
    expect(articleTitle('Faqja Zyrtare', 'Faqja Zyrtare', undefined)).toBe('Faqja Zyrtare');
    expect(articleTitle('Berat - a town of windows', 'Blog', undefined)).toBe('Berat - a town of windows');
    expect(articleTitle(undefined, 'Blog', 'From the feed')).toBe('From the feed');
  });

  it('reads meta tags in either attribute order', () => {
    expect(metaContent('<meta property="og:title" content="A &amp; B">', 'og:title')).toBe('A & B');
    expect(metaContent("<meta content='Desc' name='description'>", 'description')).toBe('Desc');
    expect(metaContent('<meta name="x" content="y">', 'og:title')).toBeUndefined();
  });

  it('cuts an excerpt at a sentence or a word, never mid-word', () => {
    expect(excerpt('Short text.', 100)).toBe('Short text.');
    const long = 'Ksamil has four small islands. You can swim to two of them. The water is clear and shallow near the shore and gets deep quickly further out.';
    expect(excerpt(long, 70)).toBe('Ksamil has four small islands. You can swim to two of them.');
    expect(excerpt('word '.repeat(50), 23)).toBe('word word word word…');
  });

  describe('simhash', () => {
    const a = 'Ksamil is a village on the Albanian Riviera with four small islands you can swim to, white sand and very clear water. It gets busy in August so come early in the morning.';
    it('is stable, and close for texts that differ a little', () => {
      expect(simhash(a)).toMatch(/^[0-9a-f]{16}$/);
      expect(simhash(a)).toBe(simhash(a));
      // A repost with other hashtags, a mention and a link is the same text.
      expect(simhash(`${a} #ksamil #albania @visit.south https://example.al/x`)).toBe(simhash(a));
      // A small edit moves a few bits; an unrelated text moves many more.
      const edited = a.replace('very clear water', 'really clear water');
      const unrelated = 'Berat is called the city of a thousand windows and its castle is still lived in today, with small churches and a museum inside the walls.';
      expect(hamming(simhash(a)!, simhash(edited)!)).toBeLessThanOrEqual(12);
      expect(hamming(simhash(a)!, simhash(unrelated)!)).toBeGreaterThan(16);
    });
    it('is far for different texts', () => {
      const b = 'Gjirokastër is a stone city in the south with an old bazaar, a castle on the hill and Ottoman houses that are open to visitors all year round. Try the local qifqi.';
      expect(hamming(simhash(a)!, simhash(b)!)).toBeGreaterThan(16);
    });
    it('is not computed for texts too short to compare', () => {
      expect(simhash('Ksamil beach sunset')).toBeUndefined();
    });
  });
});

describe('links taken from collected data', () => {
  it('keeps absolute http(s) links and resolves relative ones against the page', () => {
    expect(webLink('https://example.al/a.jpg')).toBe('https://example.al/a.jpg');
    expect(webLink(' http://example.al/a ')).toBe('http://example.al/a');
    expect(webLink('/img/a.jpg', 'https://example.al/blog/post')).toBe('https://example.al/img/a.jpg');
  });

  it('drops anything a browser could run or that hides a login', () => {
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', 'file:///etc/passwd', 'not a link', '', 42, null, 'https://user:pw@example.al/', `https://example.al/${'a'.repeat(2100)}`]) {
      expect(webLink(bad), String(bad).slice(0, 40)).toBeUndefined();
    }
    expect(webLink('javascript:alert(1)', 'https://example.al/')).toBeUndefined();
  });
});

describe('normalise', () => {
  it('YouTube: metadata, link and embed, counts as numbers, nothing copied', () => {
    const result = normalise('youtube', youtubeVideo('abc123'));
    expect(result).toMatchObject({
      ok: true,
      item: {
        type: 'video',
        source: 'youtube',
        externalId: 'abc123',
        url: 'https://www.youtube.com/watch?v=abc123',
        embedUrl: 'https://www.youtube.com/embed/abc123',
        title: 'Ksamil beach in 4K: the Albanian Riviera',
        language: 'en',
        publishedAt: new Date('2026-07-10T09:00:00Z'),
        author: { handle: 'UCchannel1', displayName: 'Balkan Trips', profileUrl: 'https://www.youtube.com/channel/UCchannel1' },
        engagement: { views: 15234, likes: 812, comments: 47 },
        thumbnailUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
        metadata: { durationSeconds: 754, embeddable: true },
      },
    });
    if (result.ok) {
      expect(result.item.hashtags).toEqual(expect.arrayContaining(['ksamil', 'albania', 'sarande']));
      expect(result.item.metadata).not.toHaveProperty('madeForKids');
    }
  });

  it('YouTube: a private video is skipped; a non-embeddable one is link-only; made-for-kids is flagged', () => {
    expect(normalise('youtube', youtubeVideo('p', { status: { privacyStatus: 'private' } }))).toEqual({ ok: false, reason: 'not_public' });
    const linkOnly = normalise('youtube', youtubeVideo('n', { status: { privacyStatus: 'public', embeddable: false, madeForKids: true } }));
    expect(linkOnly.ok && linkOnly.item.embedUrl).toBeUndefined();
    expect(linkOnly.ok && linkOnly.item.metadata).toMatchObject({ embeddable: false, madeForKids: true });
  });

  it('TikTok: creator credit and link; private accounts are skipped', () => {
    const result = normalise('tiktok', tiktokRow('7301'));
    expect(result).toMatchObject({
      ok: true,
      item: {
        type: 'video',
        source: 'tiktok',
        externalId: '7301',
        url: 'https://www.tiktok.com/@visit.south/video/7301',
        author: { handle: 'visit.south', displayName: 'Visit South', followers: 5400 },
        engagement: { views: 120000, likes: 9800, comments: 210, shares: 340 },
        hashtags: ['ksamil', 'albania'],
        publishedAt: new Date('2026-07-12T18:30:00.000Z'),
      },
    });
    expect(result.ok && result.item.embedUrl).toBeUndefined();
    expect(normalise('tiktok', tiktokRow('x', { authorMeta: { name: 'p', privateAccount: true } }))).toEqual({ ok: false, reason: 'not_public' });
  });

  it('web: stores a short excerpt and the link, never the article', () => {
    const result = normalise('web', webPage('https://blog.example.al/ksamil-guide'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const item = result.item;
    expect(item).toMatchObject({
      type: 'article',
      source: 'web',
      externalId: 'https://blog.example.al/ksamil-guide',
      url: 'https://blog.example.al/ksamil-guide',
      title: 'A weekend in Ksamil',
      language: 'en',
      author: { handle: 'blog.example.al', displayName: 'Example Travel Blog' },
      thumbnailUrl: 'https://blog.example.al/img/ksamil.jpg',
      publishedAt: new Date('2026-07-01T08:00:00Z'),
    });
    expect(item.text!.length).toBeLessThanOrEqual(WEB_EXCERPT_CHARS + 1);
    // The article body is available to enrichment only, and is much longer than what is stored.
    expect(item.fullText).toContain('The last bus back to Sarandë leaves at seven');
    expect(item.text).not.toContain('The last bus back');
    expect(item.fullText).not.toContain('Subscribe to our newsletter');
  });

  it('rejects malformed payloads and sources it has no parser for', () => {
    expect(normalise('youtube', { id: 'x' })).toEqual({ ok: false, reason: 'malformed' });
    expect(normalise('tiktok', null)).toEqual({ ok: false, reason: 'malformed' });
    expect(normalise('web', { url: 'not a url', html: '' })).toEqual({ ok: false, reason: 'malformed' });
    expect(normalise('instagram', {})).toEqual({ ok: false, reason: 'unsupported_source' });
  });

  it('reads ISO 8601 durations', () => {
    expect(isoDurationSeconds('PT12M34S')).toBe(754);
    expect(isoDurationSeconds('PT1H')).toBe(3600);
    expect(isoDurationSeconds('nonsense')).toBeUndefined();
  });
});

describe('place linking', () => {
  const places: PlaceRef[] = [
    { id: 'ksamil', slug: 'ksamil', names: { sq: 'Ksamil', en: 'Ksamil' }, aliases: ['ksamili', 'ksamil beach'], type: 'village', city: 'Sarandë' },
    { id: 'sarande', slug: 'sarande', names: { sq: 'Sarandë', en: 'Saranda' }, type: 'city', city: 'Sarandë' },
    { id: 'theth', slug: 'theth', names: { sq: 'Theth' }, aliases: ['thethi'], type: 'village' },
    { id: 'blue-eye', slug: 'blue-eye', names: { sq: 'Syri i Kaltër', en: 'Blue Eye' }, type: 'attraction' },
    { id: 'bar', slug: 'bar', names: { en: 'Bar' }, type: 'village' },
  ];

  it('builds keys from every name, the slug and aliases, without accents', () => {
    expect(placeKeys(places[1]!)).toEqual(['sarande', 'saranda', 'sarandes', 'saranden']);
    expect(placeKeys(places[3]!)).toEqual(['syri i kalter', 'blue eye', 'syrit te kalter', 'syrin e kalter']);
  });

  it('links by hashtag, title or text, with rising confidence when they agree', () => {
    const tag = linkPlace({ hashtags: ['ksamil'], title: 'Sunset', text: '' }, places);
    expect(tag).toMatchObject({ placeId: 'ksamil', method: 'hashtag' });
    const titled = linkPlace({ hashtags: [], title: 'A day in Theth', text: '' }, places);
    expect(titled).toMatchObject({ placeId: 'theth', method: 'title' });
    const both = linkPlace({ hashtags: ['thethi'], title: 'A day in Theth', text: 'Theth is quiet.' }, places);
    expect(both!.confidence).toBeGreaterThan(tag!.confidence);
    expect(both!.confidence).toBeLessThanOrEqual(0.99);
  });

  it('matches multi-word names and other-language names', () => {
    expect(linkPlace({ hashtags: [], title: 'Visiting the Blue Eye spring', text: '' }, places)?.placeId).toBe('blue-eye');
    expect(linkPlace({ hashtags: ['syriikalter'], text: '' }, places)?.placeId).toBe('blue-eye');
    expect(linkPlace({ hashtags: [], title: 'Pushime në Sarandë', text: '' }, places)?.placeId).toBe('sarande');
  });

  it('prefers the specific place when a post names it and its town', () => {
    const link = linkPlace({ hashtags: ['ksamil', 'saranda'], title: 'Ksamil, near Saranda', text: '' }, places);
    expect(link?.placeId).toBe('ksamil');
  });

  it("uses the watch target's place as a prior, but the item's own words can overrule it", () => {
    const silent = linkPlace({ hashtags: [], title: 'Best sunset ever', text: '' }, places, 'ksamil');
    expect(silent).toMatchObject({ placeId: 'ksamil', method: 'target', confidence: 0.5 });
    const overruled = linkPlace({ hashtags: ['theth'], title: 'Hiking in Theth', text: 'Theth valley' }, places, 'ksamil');
    expect(overruled?.placeId).toBe('theth');
  });

  it('does not match parts of words or very short names', () => {
    expect(linkPlace({ hashtags: [], title: 'Thethered boats and a bar', text: 'We went to a bar.' }, places)).toBeUndefined();
  });

  it('returns nothing when no place is mentioned, and lowers confidence when two places tie', () => {
    expect(linkPlace({ hashtags: ['travel'], title: 'Packing tips', text: 'What to bring.' }, places)).toBeUndefined();
    const tie = linkPlace({ hashtags: [], title: 'Theth or Ksamil?', text: '' }, places);
    expect(tie === undefined || tie.confidence < 0.75).toBe(true);
    expect(MIN_LINK_CONFIDENCE).toBe(0.5);
  });
});

describe('fake enrichment provider', () => {
  const provider = new FakeEnrichmentProvider();
  const input = {
    source: 'youtube' as const,
    url: 'https://www.youtube.com/watch?v=abc123',
    title: 'Ksamil beach in 4K: the Albanian Riviera',
    text: 'The most beautiful beach in Albania. Crystal clear sea, white sand and four small islands you can swim to. We loved it. #ksamil #albania',
    hashtags: ['ksamil', 'albania'],
    placeName: 'Ksamil',
  };

  it('is free, local and deterministic', async () => {
    expect(provider).toMatchObject({ id: 'fake', model: 'fake-deterministic', billing: 'free' });
    const first = await provider.enrich(input);
    expect(await provider.enrich(input)).toEqual(first);
  });

  it('returns every field the review queue needs', async () => {
    const result = await provider.enrich(input);
    expect(CATEGORIES).toContain(result.category);
    expect(result.category).toBe('beach');
    expect(result.sentiment).toBeGreaterThan(0);
    expect(result.quality).toBeGreaterThan(0.5);
    expect(result.quality).toBeLessThanOrEqual(1);
    expect(result.relevant).toBe(true);
    expect(result.language).toBe('en');
    expect(result.topics).toContain('beach');
    expect(Object.keys(result.summaries).sort()).toEqual([...SUMMARY_LANGUAGES].sort());
    for (const summary of Object.values(result.summaries)) {
      expect(summary.length).toBeGreaterThan(10);
      expect(summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS + 1);
      expect(summary).not.toContain('#');
    }
  });

  it('tells topics and tone apart', async () => {
    const hike = await provider.enrich({ source: 'web', url: 'https://x.example', text: 'The hiking trail from Theth to Valbona crosses the mountain pass in the Albanian Alps. A wonderful hike past a waterfall.', hashtags: [] });
    expect(hike.category).toBe('hiking');
    const castle = await provider.enrich({ source: 'web', url: 'https://x.example', text: 'Berat castle and the Ottoman houses of the old town are a UNESCO heritage site in Albania.', hashtags: [] });
    expect(castle.category).toBe('history');
    const stay = await provider.enrich({ source: 'web', url: 'https://x.example', text: 'A small hotel in Himara, Albania: the room was clean and the guesthouse next door is cheaper.', hashtags: [] });
    expect(stay.category).toBe('hotel');
    const complaint = await provider.enrich({ source: 'tiktok', url: 'https://x.example', text: 'The beach in Durres was dirty, crowded and overpriced. Avoid it in August. Albania deserves better.', hashtags: [] });
    expect(complaint.sentiment).toBeLessThan(0);
  });

  it('uses the one category list shared with the API and the panel', async () => {
    const core = await import('@hub/core');
    expect(CATEGORIES).toBe(core.CATEGORIES);
    expect([...CATEGORIES]).toEqual(['beach', 'hiking', 'food', 'nightlife', 'history', 'hotel', 'event', 'other']);
  });

  it('says the title once when the text already starts with it', async () => {
    const title = 'Berat, the city of a thousand windows';
    const lines = (...parts: string[]) => parts.join(String.fromCharCode(10));
    const result = await provider.enrich({ source: 'youtube', url: 'https://x.example', title, text: lines(title, 'A walk through the old town of Berat in Albania. #berat'), hashtags: ['berat'] });
    expect(result.summaries.en).toBe('Berat, the city of a thousand windows. A walk through the old town of Berat in Albania.');
    const page = await provider.enrich({ source: 'web', url: 'https://x.example', title: 'A weekend in Ksamil', text: lines('A weekend in Ksamil', 'A weekend in Ksamil', 'Ksamil is a small village in Albania.'), hashtags: [] });
    expect(page.summaries.en).toBe('A weekend in Ksamil. Ksamil is a small village in Albania.');
    const separate = await provider.enrich({ source: 'youtube', url: 'https://x.example', title: 'Ksamil!', text: 'Three days by the sea in Albania.', hashtags: [] });
    expect(separate.summaries.en).toBe('Ksamil! Three days by the sea in Albania.');
  });

  it('a summary keeps the first sentence whole when the article opens with its own title', async () => {
    const page = await provider.enrich({ source: 'web', url: 'https://x.example.al/a', title: 'Xhamia e Plumbit', text: 'Xhamia e Plumbit\nXhamia e Plumbit u ndërtua në shekullin e tetëmbëdhjetë pranë kalasë.', hashtags: [] });
    expect(page.summaries.en).toBe('Xhamia e Plumbit u ndërtua në shekullin e tetëmbëdhjetë pranë kalasë.');
  });

  it('a page on an Albanian site about a church or a beach is on topic without naming the country', async () => {
    const input = { source: 'web' as const, title: 'Kulla e vjetër', text: 'Kulla është shpallur monument kulture dhe ndodhet pranë lumit, në një fshat me shtëpi guri.', hashtags: [] };
    expect(await provider.enrich({ ...input, url: 'https://turizmi.example.al/kulla' })).toMatchObject({ relevant: true, category: 'history' });
    expect((await provider.enrich({ ...input, url: 'https://blog.example.com/kulla' })).relevant).toBe(false);
  });

  it('scores off-topic content low and marks it as not relevant', async () => {
    const spam = await provider.enrich({ source: 'tiktok', url: 'https://x.example', text: 'Buy followers now, link in bio', hashtags: ['fyp'] });
    expect(spam).toMatchObject({ category: 'other', relevant: false });
    expect(spam.quality).toBeLessThan(0.2);
  });

  // Both from the first live run: Albanian word endings, and a news feed that also
  // carries the organisation's vacancy notices.
  it('recognises Albanian travel words in their inflected forms', async () => {
    const news = await provider.enrich({ source: 'web', url: 'https://x.example', title: 'Promovimi i turizmit', text: 'Shqipëria synon të zgjerojë bashkëpunimin në fushën e turizmit, përmes promovimit të destinacioneve dhe rritjes së numrit të vizitorëve.', hashtags: [] });
    expect(news.relevant).toBe(true);
  });

  it('does not take a vacancy notice for travel content, though it names Albania and tourism', async () => {
    const notice = await provider.enrich({ source: 'web', url: 'https://x.example', title: 'NJOFTIM PËR VEND TË LIRË PUNE', text: 'Specialist në Agjencinë Kombëtare të Turizmit, në zbatim të Kodit të Punës të Republikës së Shqipërisë.', hashtags: [] });
    expect(notice.relevant).toBe(false);
    expect(notice.quality).toBeLessThan(0.3);
  });
});

describe('embeddings', () => {
  const embedder = new HashEmbedder();
  const dot = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i]!, 0);

  it('the hash embedder gives unit vectors of the column size, deterministically', async () => {
    const [a, again] = await embedder.embed(['Ksamil beach with white sand', 'Ksamil beach with white sand']);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(EMBEDDING_DIMENSIONS).toBe(1024);
    expect(a).toEqual(again);
    expect(dot(a!, a!)).toBeCloseTo(1, 6);
  });

  it('similar texts are closer than unrelated ones', async () => {
    const [a, b, c] = await embedder.embed(['Ksamil beach with white sand and clear water', 'White sand and clear water at Ksamil beach', 'Bus timetable from Tirana to Shkodër in winter']);
    expect(dot(a!, b!)).toBeGreaterThan(dot(a!, c!) + 0.3);
  });

  it('the provider is chosen by one setting; no hosted service exists as an option', () => {
    expect(createEmbedder({ EMBEDDINGS_PROVIDER: 'off', EMBEDDINGS_DTYPE: 'q8' })).toBeUndefined();
    expect(createEmbedder({ EMBEDDINGS_PROVIDER: 'hash', EMBEDDINGS_DTYPE: 'q8' })?.model).toBe('hash-bow-1024');
    // Constructing the local embedder loads nothing; the model loads on first use.
    expect(createEmbedder({ EMBEDDINGS_PROVIDER: 'local', EMBEDDINGS_DTYPE: 'q8' })).toMatchObject({ model: 'Xenova/multilingual-e5-large', dimensions: 1024 });
  });
});

describe('Albanian place names in running text', () => {
  const place = (slug: string, sq: string) => ({ id: slug, slug, names: { sq }, type: 'city' });
  it('knows the endings a name takes', () => {
    expect(albanianForms('Tiranë')).toEqual(['Tirana', 'Tiranës', 'Tiranën']);
    expect(albanianForms('Shkodër')).toEqual(['Shkodra', 'Shkodrës', 'Shkodrën']);
    expect(albanianForms('Berat')).toEqual(['Berati', 'Beratit', 'Beratin']);
    expect(albanianForms('Burrel')).toEqual(['Burreli', 'Burrelit', 'Burrelin']);
    expect(albanianForms('Liqeni i Shkodrës')).toEqual(['Liqenit të Shkodrës', 'Liqenin e Shkodrës']);
    expect(albanianForms('Kalaja e Beratit')).toEqual(['Kalasë së Beratit', 'Kalanë e Beratit']);
    expect(albanianForms('Xhamia Mbret')).toEqual(['Xhamisë Mbret', 'Xhaminë Mbret']);
    expect(albanianForms('Kisha e Shën Kollit')).toEqual(['Kishës së Shën Kollit', 'Kishën e Shën Kollit']);
    expect(albanianForms('Blue Eye')).toEqual([]);
  });

  it('links a text that names the place only in an inflected form', () => {
    const places = [place('shkoder', 'Shkodër'), place('berat', 'Berat'), place('tirana', 'Tiranë')];
    expect(linkPlace({ title: 'Ishulli', text: 'Ishulli ndodhet aty ku lumi buron nga Liqeni i Shkodrës.', hashtags: [] }, places)).toMatchObject({ placeId: 'shkoder', method: 'text' });
    expect(linkPlace({ title: 'Kalaja e Beratit', text: 'Një kala mbi lumë.', hashtags: [] }, places)).toMatchObject({ placeId: 'berat', method: 'title' });
    expect(linkPlace({ title: 'Mali', text: 'Një mal larg qyteteve.', hashtags: [] }, places)).toBeUndefined();
  });

  it('a city inside the name of an airport, a university or an embassy is not a mention of the city', () => {
    const places = [place('tirana', 'Tiranë')];
    const lead = 'Agjencia zhvilloi një takim së bashku me një përfaqësues të';
    expect(linkPlace({ title: 'Takim për turizmin', text: `${lead} Aeroportit Ndërkombëtar të Tiranës (TIA).`, hashtags: [] }, places)).toBeUndefined();
    expect(linkPlace({ title: 'Meeting', text: 'The head of Tirana International Airport spoke first.', hashtags: [] }, [{ ...place('tirana', 'Tiranë'), names: { sq: 'Tiranë', en: 'Tirana' } }])).toBeUndefined();
    expect(linkPlace({ title: 'Takim', text: `${lead} bashkisë, në qendër të Tiranës.`, hashtags: [] }, places)).toMatchObject({ placeId: 'tirana' });
  });

  it('a place named once, in passing, deep in a long article is not what the article is about', () => {
    const places = [place('durres', 'Durrës'), place('shkoder', 'Shkodër')];
    const filler = 'Kalaja ka mure të larta dhe kulla të shumta, të ndërtuara në periudha të ndryshme. '.repeat(6);
    expect(linkPlace({ title: 'Kalaja e vjetër', text: `${filler}Rruga e lashtë niste nga Durrësi.`, hashtags: [] }, places)).toBeUndefined();
    expect(linkPlace({ title: 'Kalaja e vjetër', text: `${filler}Rruga niste nga Durrësi. ${filler}Sot autobusët nisen nga Durrësi çdo orë.`, hashtags: [] }, places)).toMatchObject({ placeId: 'durres' });
  });
});
