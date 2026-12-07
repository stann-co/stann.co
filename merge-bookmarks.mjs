// merges every already-cleaned json in "new bookmarks/" with the gallery feed.
// usage:  node merge-bookmarks.mjs
// reads  new bookmarks/*.json  (cleaned exports, same shape as the feed)
//   →  merges them with  public/art-bookmarks/data/bookmarks.clean.json
// newest bookmark_date always ends up at the front.

import { readFile, writeFile, readdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const NEW_DIR = join(root, "new bookmarks");
const FEED = join(root, "public", "art-bookmarks", "data", "bookmarks.clean.json");

// ── twitter embed lookup ────────────────────────────────────────────────────
// cdn.syndication.twimg.com is what embedded tweets use: no login needed. the
// token is the same derived value twitter's own embed script computes.
async function fetchTweet(id) {
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
  const res = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token}`);
  if (!res.ok) throw new Error(`http ${res.status}`);
  const text = await res.text();
  if (!text) throw new Error("empty response (deleted or private?)");
  const tweet = JSON.parse(text);
  // a tombstone means embeds won't show it — usually twitter's sensitive /
  // age-restricted flag (needs a login to view), sometimes deleted or private.
  if (tweet.__typename === "TweetTombstone") throw new Error("hidden from embeds (sensitive, deleted or private)");
  return tweet;
}

// picks the highest-bitrate mp4 variant (skips the hls .m3u8 stream).
const bestVideoUrl = (variants = []) =>
  variants
    .filter((v) => v.content_type === "video/mp4")
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0]?.url ?? null;

// fills b.media (and a blank author name) in place from the embed endpoint.
// tags / nsfw the extension put on the old images carry over to the new ones.
// on failure b is left untouched.
async function fillMedia(b) {
  const id = b.tweet_url.match(/status\/(\d+)/)?.[1];
  if (!id) throw new Error("no tweet id in url");
  const t = await fetchTweet(id);
  const old = b.media ?? [];
  const oldTags = old.find((m) => Array.isArray(m.tags))?.tags;
  const oldNsfw = old.some((m) => m.nsfw);
  const media = (t.mediaDetails ?? []).map((m) => {
    const out = {
      type: m.type, // photo | video | animated_gif
      url: m.media_url_https,
      width: m.original_info?.width ?? null,
      height: m.original_info?.height ?? null,
    };
    if (m.type !== "photo") out.video_url = bestVideoUrl(m.video_info?.variants);
    if (oldTags) out.tags = [...oldTags];
    if (oldNsfw) out.nsfw = true;
    return out;
  });
  if (!media.length) throw new Error("tweet has no media");
  b.media = media;
  if (b.author && !b.author.name && t.user?.name) b.author.name = t.user.name;
  if (!b.tweeted_at && t.created_at) b.tweeted_at = t.created_at;
}

// most recent bookmark_date first (falls back to tweeted_at).
const newestFirst = (a, b) =>
  new Date(b.bookmark_date || b.tweeted_at || 0) -
  new Date(a.bookmark_date || a.tweeted_at || 0);

// collect every bookmark from every json file in "new bookmarks/".
const allFiles = (await readdir(NEW_DIR)).filter((f) => f.endsWith(".json"));
const files = []; // parsed cleanly — these get merged & deleted
const skipped = []; // empty/invalid — left in place for inspection
const incoming = [];
for (const f of allFiles) {
  const text = (await readFile(join(NEW_DIR, f), "utf8")).trim();
  let arr;
  try {
    if (!text) throw new Error("empty file");
    arr = JSON.parse(text);
    if (!Array.isArray(arr)) throw new Error("not a JSON array");
  } catch (err) {
    skipped.push(`${f} (${err.message})`);
    continue;
  }
  files.push(f);
  incoming.push(...arr);
}
incoming.sort(newestFirst);

const existing = JSON.parse(await readFile(FEED, "utf8"));

// skip anything already in the feed (matched by tweet_url).
const seen = new Set(existing.map((b) => b.tweet_url));
const hasMedia = (b) => (b.media ?? []).some((m) => m.url && m.width && m.height);
const candidates = incoming.filter((b) => !seen.has(b.tweet_url));

// an x/twitter bookmark is complete when every image has a url + size and every
// video a playable mp4. the extension's page-scraping fallback can miss some
// of that (or all images), so fill incomplete ones from twitter's public embed
// endpoint. if that fails, whatever the extension did capture is kept.
const isComplete = (b) =>
  b.source || // non-twitter posts can't be looked up; take them as they are
  (hasMedia(b) &&
    b.media.every((m) => m.url && m.width && m.height && (m.type === "photo" || m.video_url)));
const missing = candidates.filter((b) => !isComplete(b));
if (missing.length) console.log(`fetching: images for ${missing.length} bookmarks from twitter…`);
let done = 0;
for (const b of missing) {
  try {
    await fillMedia(b);
  } catch (err) {
    console.log(`  failed: ${b.tweet_url} (${err.message})`);
  }
  if (++done % 25 === 0) console.log(`  ${done} / ${missing.length}`);
  await new Promise((r) => setTimeout(r, 150)); // be gentle with the endpoint
}

// newer exports also put tags / nsfw on the post, but the gallery reads them
// per image — copy them down onto each image that doesn't have its own.
for (const b of candidates) {
  for (const m of b.media ?? []) {
    if (!m.tags && Array.isArray(b.tags)) m.tags = [...b.tags];
    if (m.nsfw === undefined && b.nsfw) m.nsfw = true;
  }
}

// bookmarks still without usable images never show in the gallery — and if
// merged, they'd block a later, complete export of the same post (deduped by
// tweet_url). so leave them out and report them instead.
const noMedia = candidates.filter((b) => !hasMedia(b));
const fresh = candidates.filter((b) => hasMedia(b));

// newly added bookmarks default to reviewed ("seen") — only the existing backlog
// needs the manual tagging pass, so freshly-merged posts shouldn't show up in the
// "hide reviewed" queue. (the flag is dev-only; it has no effect in production.)
for (const b of fresh) {
  for (const m of b.media ?? []) m.checked = true;
}

const merged = [...fresh, ...existing];
await writeFile(FEED, JSON.stringify(merged), "utf8");

// remove the source files now that they've been merged in.
for (const f of files) {
  await rm(join(NEW_DIR, f));
}

// park image-less bookmarks back in "new bookmarks/" so they aren't lost:
// every later merge retries them, and they go in once images can be found.
const PARKED = join(NEW_DIR, "_no-images.json");
if (noMedia.length) await writeFile(PARKED, JSON.stringify(noMedia), "utf8");

console.log(`files:    ${files.length} merged & deleted (${incoming.length} bookmarks)`);
console.log(`new:      ${fresh.length} merged (${incoming.length - fresh.length - noMedia.length} dupes skipped)`);
if (noMedia.length) {
  console.log(`WARNING:  ${noMedia.length} bookmarks had NO images in the export and were left out.`);
  console.log(`          kept in "new bookmarks/_no-images.json" and retried on every merge. e.g.:`);
  for (const b of noMedia.slice(0, 5)) console.log(`            ${b.tweet_url}`);
}
console.log(`feed:     ${existing.length} → ${merged.length} → ${FEED}`);
if (skipped.length) {
  console.log(`skipped:  ${skipped.length} left in place → ${skipped.join(", ")}`);
}
