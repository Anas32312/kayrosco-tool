# ADR 0008: Processing pipeline

Status: accepted (milestone 4)

## Decisions

**Raw first, key in the queue.** The collect job writes the raw payload to the object
store and queues only its key. Queue messages stay small, a failed job can be replayed
from the stored payload after a parser fix, and Redis never holds content.

**Object store: Versity Gateway instead of MinIO.** The architecture names MinIO. Its
public container image could not be pulled (Docker Hub and Quay) when this was built.
Versity Gateway is free, open source (Apache 2.0) and speaks the S3 API. The code uses
the standard S3 client, so MinIO or any S3 service can replace it by changing
`S3_ENDPOINT`.

**Two kinds of duplicate.** The same source and external id is settled by a unique
index. The same text under another id or on another platform is found with a 64-bit
SimHash over words and word pairs, with hashtags, mentions and links removed first.
Threshold: 8 bits. On sample captions one changed word moved 0 to 8 bits (rarely up to
13), and different texts about the same place differed by 18 or more. Texts under 12
words are not compared. Only items from the last 30 days (at most 2,000) are checked;
this is a table scan in the worker and will need an index structure at larger volume.

**Place linking is rule-based.** Hashtag match 0.85, title 0.75, text 0.55, the watch
target's own place 0.5; agreeing signals raise the score. Below 0.5 no place is set.
The method and confidence are stored so reviewers can see why. Places gained an
`aliases` column for other spellings.

**Retention.** Web pages are "summary and link": title, a 300-character excerpt and the
URL are stored, and the raw copy is deleted once enrichment has run. Google Places is
"id only": nothing is stored or queued. No video or photo is downloaded; thumbnails are
stored as links.

**TikTok embed URL is not stored.** The provider's payload has no documented embed URL
field and we do not invent one. The post URL is stored; the panel can use TikTok's
public oEmbed with it later.

**Enrichment behind a provider interface.** `ENRICHMENT_PROVIDER` selects it.
- `fake` (default): keyword rules, deterministic, free. It does not translate: all four
  summaries are the same excerpt. Its output is marked with model `fake-deterministic`.
- `anthropic`: the official SDK with structured output, default model `claude-opus-5-5`
  (`ANTHROPIC_MODEL`). Paid, so it checks the spend policy before every request and is
  replaced by `fake` at start while `PAID_SERVICES_ENABLED` is false. It has been tested
  only against a stand-in client. **It has never been run against the live API**; the
  first real run should be a small sample, checked by a person.

Enrichments are stored per (item, model, version), so results from a later provider sit
beside the fake ones and do not overwrite them.

**Embeddings are local.** multilingual-e5-large (MIT licence) through
`@huggingface/transformers` and ONNX, quantised, 1024 dimensions to fit the column.
Checked once on a developer machine: 1024 dimensions; an Albanian and an English
sentence about the same beach scored 0.87, an unrelated sentence 0.70. E5 scores sit in
a narrow high band, so rank by similarity and do not use a fixed cut-off. First load
downloads about 0.5 GB and took 3.5 minutes; later loads about 1.5 seconds. The package
is an optional dependency; `EMBEDDINGS_PROVIDER=hash` works without it. The model name
is stored with each vector, because vectors from different models cannot be compared.

**Dead letters.** No separate queue: a job that used all its attempts stays in BullMQ's
failed set, and a command lists and replays them.

## Not done

- Speech-to-text of videos, image understanding, and comment analysis.
- Language detection is a stop-word guess among sq, en, it, de.
- With paid sources off, the pipeline has only been fed YouTube and web samples plus
  recorded TikTok rows.
