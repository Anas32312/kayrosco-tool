/**
 * Sample provider payloads for pipeline tests. Hand-written in the shapes documented in
 * the connector READMEs (not captured from live calls), with invented content.
 */

type Json = Record<string, unknown>;

/** A `video` resource as returned by YouTube's videos.list. */
export function youtubeVideo(id: string, over: Json = {}): Json {
  return {
    kind: 'youtube#video',
    id,
    snippet: {
      publishedAt: '2026-07-10T09:00:00Z',
      channelId: 'UCchannel1',
      channelTitle: 'Balkan Trips',
      title: 'Ksamil beach in 4K: the Albanian Riviera',
      description:
        'We spent three days in Ksamil in the south of Albania. The beach is beautiful and the water is crystal clear. You can swim to the small islands and the seafood is great. #ksamil #albania #sarande',
      tags: ['Ksamil', 'Albania', 'travel'],
      thumbnails: { default: { url: `https://i.ytimg.com/vi/${id}/default.jpg` }, high: { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } },
      defaultAudioLanguage: 'en',
    },
    contentDetails: { duration: 'PT12M34S' },
    statistics: { viewCount: '15234', likeCount: '812', favoriteCount: '0', commentCount: '47' },
    status: { privacyStatus: 'public', embeddable: true, madeForKids: false },
    ...over,
  };
}

/** One dataset row from the Apify TikTok actor. */
export function tiktokRow(id: string, over: Json = {}): Json {
  return {
    id,
    text: 'Morning swim in Ksamil before the crowds arrive #ksamil #albania',
    textLanguage: 'en',
    createTimeISO: '2026-07-12T18:30:00.000Z',
    webVideoUrl: `https://www.tiktok.com/@visit.south/video/${id}`,
    authorMeta: { name: 'visit.south', nickName: 'Visit South', profileUrl: 'https://www.tiktok.com/@visit.south', fans: 5400, privateAccount: false },
    videoMeta: { duration: 21, coverUrl: 'https://p16.example-cdn.com/cover.jpg' },
    playCount: 120000,
    diggCount: 9800,
    commentCount: 210,
    shareCount: 340,
    hashtags: [{ name: 'ksamil' }, { name: 'albania' }],
    ...over,
  };
}

/** What the web connectors yield for one article. */
export function webPage(url: string, over: Json = {}): Json {
  return {
    url,
    title: 'A weekend in Ksamil',
    html: `<!doctype html><html lang="en"><head>
<title>A weekend in Ksamil | Example Travel Blog</title>
<meta property="og:title" content="A weekend in Ksamil">
<meta property="og:site_name" content="Example Travel Blog">
<meta property="og:image" content="https://blog.example.al/img/ksamil.jpg">
<meta name="description" content="Two days on the Albanian Riviera: where to swim, where to eat and how to get there.">
<meta property="article:published_time" content="2026-07-01T08:00:00Z">
<script>window.tracker = "<p>ignore me</p>";</script>
</head><body>
<nav><a href="/">Home</a> <a href="/about">About</a></nav>
<article>
<h1>A weekend in Ksamil</h1>
<p>Ksamil is a small village south of Sarandë in Albania, known for its beach, clear sea and four small islands. We stayed for two days in early July.</p>
<p>Arrive before ten if you want a quiet spot on the sand. The seafood restaurants along the main road are good and not expensive.</p>
<p>The last bus back to Sarandë leaves at seven in the evening, so check the timetable at the stop before you settle in for the sunset.</p>
<p>From Ksamil it is a short drive to Butrint, the ancient city and UNESCO site, which is worth a morning of your trip.</p>
</article>
<footer>Subscribe to our newsletter</footer>
</body></html>`,
    truncated: false,
    discoveredVia: 'feed',
    fetchedWith: 'http',
    fetchedAt: '2026-07-15T12:00:00.000Z',
    ...over,
  };
}
