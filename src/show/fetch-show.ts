import { EMPTY_SHOW } from './empty-show.ts';
import { mergePreviousShow } from './merge-previous-show.ts';
import { mergeShow } from './merge-show.ts';
import { parsePodcastFeed, type PodcastFeed } from './parse-podcast-feed.ts';
import { parseYoutubeFeed, type YoutubeFeed } from './parse-youtube-feed.ts';
import { PODCAST_FEED_URL, SPOTIFY_SHOW_URL, YOUTUBE_FEED_URL } from './show-links.ts';
import type { Show } from './show-types.ts';

const USER_AGENT = 'pretty-unfocused-site-build (podcast website generator)';
const MAX_CONCURRENT_IMAGE_CHECKS = 6;
const IMAGE_BASE_URL = 'https://i.ytimg.com/vi';
const NO_PODCAST_FEED: PodcastFeed = { description: '', items: [] };
const NO_YOUTUBE_FEED: YoutubeFeed = { entries: [] };
const SPOTIFY_ARTWORK_PATTERN = /<meta property="og:image" content="(https:\/\/i\.scdn\.co\/image\/[0-9a-f]+)"/;

async function fetchFeedText(
  fetchFunction: typeof fetch,
  url: string,
  feedLabel: string,
): Promise<string> {
  let response: Response;
  try {
    response = await fetchFunction(url, { headers: { 'User-Agent': USER_AGENT } });
  } catch (error) {
    throw new Error(`${feedLabel} request failed: ${String(error)}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(`${feedLabel} request failed with HTTP ${response.status}`);
  }
  return response.text();
}

async function fetchFeedTextOrFallBack(
  fetchFunction: typeof fetch,
  url: string,
  feedLabel: string,
  previousShow: Show,
): Promise<string | undefined> {
  try {
    return await fetchFeedText(fetchFunction, url, feedLabel);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (previousShow.episodes.length === 0 && previousShow.clips.length === 0) {
      throw new Error(`${reason}, and there is no published show to fall back to`, { cause: error });
    }
    console.warn(`${reason}, so the published show data stands in for it`);
    return undefined;
  }
}

async function findVideoIdsWithImage(
  fetchFunction: typeof fetch,
  videoIds: readonly string[],
  imageName: string,
): Promise<Set<string>> {
  const videoIdsWithImage = new Set<string>();
  const pendingVideoIds = videoIds.values();

  async function checkNextVideoIds(): Promise<void> {
    for (const videoId of pendingVideoIds) {
      const response = await fetchFunction(`${IMAGE_BASE_URL}/${videoId}/${imageName}.jpg`, {
        method: 'HEAD',
        headers: { 'User-Agent': USER_AGENT },
      });
      if (response.status === 200) {
        videoIdsWithImage.add(videoId);
      }
    }
  }

  await Promise.all(Array.from({ length: MAX_CONCURRENT_IMAGE_CHECKS }, checkNextVideoIds));
  return videoIdsWithImage;
}

async function findSpotifyArtworkUrl(fetchFunction: typeof fetch): Promise<string | undefined> {
  let response: Response;
  try {
    response = await fetchFunction(SPOTIFY_SHOW_URL, { headers: { 'User-Agent': USER_AGENT } });
  } catch (error) {
    console.warn(`Spotify show page could not be reached, keeping the feed artwork: ${String(error)}`);
    return undefined;
  }
  if (!response.ok) {
    console.warn(`Spotify show page answered HTTP ${response.status}, keeping the feed artwork`);
    return undefined;
  }
  const artworkUrl = SPOTIFY_ARTWORK_PATTERN.exec(await response.text())?.[1];
  if (artworkUrl === undefined) {
    console.warn('Spotify show page has no i.scdn.co og:image, keeping the feed artwork');
  }
  return artworkUrl;
}

/**
 * Builds the show the feeds describe, which the caller then merges with `previousShow`.
 * A feed that cannot be fetched is covered by the published show: a failed YouTube feed counts as having
 * no entries, so that merge restores its videos and clips, and a failed podcast feed is replaced here by
 * `previousShow` itself, refreshed only with the videos and clips that are new.
 * Without a published show there is nothing to fall back to, so a failed feed fails the build.
 */
export async function fetchShow(fetchFunction: typeof fetch, previousShow: Show = EMPTY_SHOW): Promise<Show> {
  const [podcastXml, youtubeXml] = await Promise.all([
    fetchFeedTextOrFallBack(fetchFunction, PODCAST_FEED_URL, 'Podcast feed', previousShow),
    fetchFeedTextOrFallBack(fetchFunction, YOUTUBE_FEED_URL, 'YouTube feed', previousShow),
  ]);
  if (podcastXml === undefined && youtubeXml === undefined) {
    return previousShow;
  }
  const podcast = podcastXml === undefined ? undefined : parsePodcastFeed(podcastXml);
  const youtube = youtubeXml === undefined ? NO_YOUTUBE_FEED : parseYoutubeFeed(youtubeXml);

  const fullVideoIds = youtube.entries.filter((entry) => !entry.isShort).map((entry) => entry.videoId);
  const shortIds = youtube.entries.filter((entry) => entry.isShort).map((entry) => entry.videoId);
  const maxresVideoIds = await findVideoIdsWithImage(fetchFunction, fullVideoIds, 'maxresdefault');
  const oardefaultVideoIds = await findVideoIdsWithImage(fetchFunction, shortIds, 'oardefault');

  const showArtworkUrl = podcast === undefined ? undefined : await findSpotifyArtworkUrl(fetchFunction);

  const show = mergeShow(podcast ?? NO_PODCAST_FEED, youtube, { maxresVideoIds, oardefaultVideoIds, showArtworkUrl });
  return podcast === undefined ? mergePreviousShow(previousShow, show) : show;
}
