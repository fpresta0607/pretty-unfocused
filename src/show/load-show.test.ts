import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildFixtureShow } from './build-fixture-show.ts';
import { fetchPreviousShow, loadPublishedShow } from './load-show.ts';
import { PREVIOUS_SHOW_URL, PODCAST_FEED_URL, SPOTIFY_SHOW_URL, YOUTUBE_FEED_URL } from './show-links.ts';
import { readFixture } from './read-fixture.ts';
import type { Show } from './show-types.ts';

function makeFetch(answers: Record<string, () => Response>): typeof fetch {
  return vi.fn<typeof fetch>((input) => {
    const url = input instanceof Request ? input.url : String(input);
    const answer = answers[url];
    if (answer === undefined) {
      return Promise.reject(new Error(`Unexpected request to ${url}`));
    }
    return Promise.resolve(answer());
  });
}

function makeFeedAnswers(): Record<string, () => Response> {
  return {
    [PODCAST_FEED_URL]: () => new Response(readFixture('podcast-feed.xml')),
    [YOUTUBE_FEED_URL]: () => new Response(readFixture('youtube-feed.xml')),
    [SPOTIFY_SHOW_URL]: () => new Response('<html></html>'),
  };
}

function makeImageAnswers(fetchFunction: typeof fetch): typeof fetch {
  return vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('https://i.ytimg.com/')) {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    return fetchFunction(input, init);
  });
}

const SPOTIFY_ARTWORK_PAGE =
  '<meta property="og:image" content="https://i.scdn.co/image/ab6765630000ba8a8a5ad1a6dbabbba0e074814c"/>';

const FEED_FAILURES: [string, string, () => Response | Promise<never>][] = [
  ['a YouTube 503', YOUTUBE_FEED_URL, () => new Response('down', { status: 503 })],
  ['a YouTube network error', YOUTUBE_FEED_URL, () => Promise.reject(new TypeError('fetch failed'))],
  ['a podcast 503', PODCAST_FEED_URL, () => new Response('down', { status: 503 })],
  ['a podcast network error', PODCAST_FEED_URL, () => Promise.reject(new TypeError('fetch failed'))],
];

function makeFetchWithFeedFailures(
  previousShow: Show | undefined,
  failures: Record<string, () => Response | Promise<never>> = {},
): typeof fetch {
  const answers: Record<string, () => Response | Promise<never>> = {
    ...makeFeedAnswers(),
    [SPOTIFY_SHOW_URL]: () => new Response(SPOTIFY_ARTWORK_PAGE),
    [PREVIOUS_SHOW_URL]: () =>
      previousShow === undefined ? new Response('not found', { status: 404 }) : new Response(JSON.stringify(previousShow)),
    ...failures,
  };
  return makeImageAnswers(
    vi.fn<typeof fetch>((input) => {
      const url = input instanceof Request ? input.url : String(input);
      const answer = answers[url];
      if (answer === undefined) {
        return Promise.reject(new Error(`Unexpected request to ${url}`));
      }
      return Promise.resolve(answer());
    }),
  );
}

const OLD_EPISODE: Show['episodes'][number] = {
  id: 'dropped-out-of-the-feed',
  title: 'An old episode',
  publishedAt: '2020-01-06T12:00:00.000Z',
  description: 'Long ago',
  youtubeUrl: 'https://www.youtube.com/watch?v=dropped',
  youtubeVideoId: 'dropped',
  thumbnail: { src: 'https://i.ytimg.com/vi/dropped/hqdefault.jpg', width: 480, height: 360 },
};

describe('fetchPreviousShow', () => {
  it('reads the published show.json', async () => {
    const show = buildFixtureShow();
    const fetchFunction = makeFetch({ [PREVIOUS_SHOW_URL]: () => new Response(JSON.stringify(show)) });

    expect(await fetchPreviousShow(fetchFunction)).toEqual(show);
  });

  it('counts a 404, the very first build, as an empty previous show', async () => {
    const fetchFunction = makeFetch({ [PREVIOUS_SHOW_URL]: () => new Response('not found', { status: 404 }) });

    expect(await fetchPreviousShow(fetchFunction)).toEqual({ description: '', episodes: [], clips: [] });
  });

  it.each([
    ['a server error', () => new Response('boom', { status: 500 }), 'HTTP 500'],
    ['an access error', () => new Response('no', { status: 403 }), 'HTTP 403'],
    ['text that is not JSON', () => new Response('<html>maintenance</html>'), 'not valid JSON'],
    ['JSON that is not a show', () => new Response('{"episodes":"none"}'), 'show.description must be a string'],
  ])('fails loudly on %s', async (_name, answer, message) => {
    const fetchFunction = makeFetch({ [PREVIOUS_SHOW_URL]: answer });

    await expect(fetchPreviousShow(fetchFunction)).rejects.toThrow(message);
  });

  it('fails loudly when the network is down', async () => {
    const fetchFunction = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed'));

    await expect(fetchPreviousShow(fetchFunction)).rejects.toThrow('fetch failed');
  });
});

describe('loadPublishedShow', () => {
  it('keeps an episode the new feeds no longer list', async () => {
    const answers = { ...makeFeedAnswers(), [PREVIOUS_SHOW_URL]: () => new Response(JSON.stringify({ description: 'x', episodes: [OLD_EPISODE], clips: [] })) };

    const show = await loadPublishedShow(makeImageAnswers(makeFetch(answers)));

    expect(show.episodes.map((episode) => episode.id)).toContain(OLD_EPISODE.id);
    expect(show.episodes.length).toBeGreaterThan(1);
  });

  it('builds from the feeds alone on the very first build', async () => {
    const answers = { ...makeFeedAnswers(), [PREVIOUS_SHOW_URL]: () => new Response('not found', { status: 404 }) };

    const show = await loadPublishedShow(makeImageAnswers(makeFetch(answers)));

    expect(show.episodes.map((episode) => episode.id)).not.toContain(OLD_EPISODE.id);
    expect(show.episodes.length).toBeGreaterThan(0);
  });

  it('fails the build, rather than publish a half empty page, when the previous show cannot be read', async () => {
    const answers = { ...makeFeedAnswers(), [PREVIOUS_SHOW_URL]: () => new Response('down', { status: 503 }) };

    await expect(loadPublishedShow(makeImageAnswers(makeFetch(answers)))).rejects.toThrow('HTTP 503');
  });
});

describe('loadPublishedShow when a feed cannot be fetched', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function loadNormalShow(): Promise<Show> {
    return loadPublishedShow(makeFetchWithFeedFailures(undefined));
  }

  it.each(FEED_FAILURES)('publishes the same show as a normal build on %s', async (_label, feedUrl, failure) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const normalShow = await loadNormalShow();

    const show = await loadPublishedShow(makeFetchWithFeedFailures(normalShow, { [feedUrl]: failure }));

    expect(show).toEqual(normalShow);
    expect(show.description).not.toBe('');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      feedUrl === YOUTUBE_FEED_URL ? /^YouTube feed request failed/ : /^Podcast feed request failed/,
    );
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/published show data stands in for it$/);
  });

  it('publishes the published show when both feeds fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const normalShow = await loadNormalShow();
    const fetchFunction = makeFetchWithFeedFailures(normalShow, {
      [PODCAST_FEED_URL]: () => new Response('down', { status: 503 }),
      [YOUTUBE_FEED_URL]: () => new Response('down', { status: 503 }),
    });

    const show = await loadPublishedShow(fetchFunction);

    expect(show).toEqual(normalShow);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each(FEED_FAILURES)('still fails the build on %s when nothing has been published', async (_label, feedUrl, failure) => {
    await expect(loadPublishedShow(makeFetchWithFeedFailures(undefined, { [feedUrl]: failure }))).rejects.toThrow(
      /request failed.*no published show to fall back to/,
    );
  });

  it('lists a new podcast episode without a video when YouTube fails, and loses no published episode', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const normalShow = await loadNormalShow();
    const newPodcastEpisode = normalShow.episodes.find((episode) => episode.spotifyUrl !== undefined);
    if (newPodcastEpisode === undefined) {
      throw new Error('The fixture feeds have no podcast episode');
    }
    const publishedBefore: Show = {
      ...normalShow,
      episodes: normalShow.episodes.filter((episode) => episode !== newPodcastEpisode),
    };
    const failure = { [YOUTUBE_FEED_URL]: () => new Response('down', { status: 503 }) };

    const show = await loadPublishedShow(makeFetchWithFeedFailures(publishedBefore, failure));

    expect(show.episodes).toHaveLength(normalShow.episodes.length);
    expect(show.episodes.map((episode) => episode.title).sort()).toEqual(
      normalShow.episodes.map((episode) => episode.title).sort(),
    );
    const listedEpisode = show.episodes.find((episode) => episode.title === newPodcastEpisode.title);
    expect(listedEpisode?.spotifyUrl).toBe(newPodcastEpisode.spotifyUrl);
    expect(listedEpisode?.youtubeVideoId).toBeUndefined();
  });

  it('lists an episode once when its video arrived after the published show, and the podcast feed fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const normalShow = await loadNormalShow();
    const episodeWithVideo = normalShow.episodes.find(
      (episode) => episode.spotifyUrl !== undefined && episode.youtubeVideoId !== undefined,
    );
    if (episodeWithVideo === undefined) {
      throw new Error('The fixture feeds have no episode on both platforms');
    }
    const episodeWithoutVideo = { ...episodeWithVideo, id: 'podcast-guid' };
    delete episodeWithoutVideo.youtubeUrl;
    delete episodeWithoutVideo.youtubeVideoId;
    const publishedBeforeTheVideo: Show = {
      ...normalShow,
      episodes: normalShow.episodes.map((episode) =>
        episode === episodeWithVideo ? episodeWithoutVideo : episode,
      ),
    };
    const failure = { [PODCAST_FEED_URL]: () => new Response('down', { status: 503 }) };

    const show = await loadPublishedShow(makeFetchWithFeedFailures(publishedBeforeTheVideo, failure));

    expect(show.episodes.filter((episode) => episode.title === episodeWithVideo.title)).toHaveLength(1);
    expect(show.episodes.find((episode) => episode.title === episodeWithVideo.title)).toMatchObject({
      spotifyUrl: episodeWithVideo.spotifyUrl,
      youtubeVideoId: episodeWithVideo.youtubeVideoId,
    });
    expect(show.episodes).toHaveLength(normalShow.episodes.length);
    expect(show.description).toBe(normalShow.description);
  });

  it('adds a video and a clip that are new when the podcast feed fails, and loses no published episode', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const normalShow = await loadNormalShow();
    const publishedBefore: Show = {
      description: normalShow.description,
      episodes: normalShow.episodes.filter((episode) => episode.youtubeVideoId !== 'fN3NtGR3Nnk'),
      clips: normalShow.clips.slice(1),
    };
    const failure = { [PODCAST_FEED_URL]: () => new Response('down', { status: 503 }) };

    const show = await loadPublishedShow(makeFetchWithFeedFailures(publishedBefore, failure));

    expect(show).toEqual(normalShow);
  });
});
