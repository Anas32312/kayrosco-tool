/**
 * Raw payload storage: "store raw first, parse second". The stored object is the replay
 * point: when a parser is fixed, the item is re-read from here, not collected again.
 *
 * Only provider payloads (JSON, page HTML) are stored. Videos and photos never are.
 */
import { createHash } from 'node:crypto';
import { CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import type { Source } from '@hub/core';

export interface RawStore {
  put(key: string, payload: unknown): Promise<void>;
  /** Undefined when the object does not exist (deleted by retention, or never stored). */
  get(key: string): Promise<unknown>;
  delete(key: string): Promise<void>;
}

/** Same item, same key: collecting an item again overwrites, it does not pile up. */
export function rawKey(p: { tenantId: string; source: Source; externalId: string }): string {
  return `raw/${p.tenantId}/${p.source}/${createHash('sha256').update(p.externalId).digest('hex')}.json`;
}

export class InMemoryRawStore implements RawStore {
  readonly objects = new Map<string, string>();
  async put(key: string, payload: unknown) {
    this.objects.set(key, JSON.stringify(payload));
  }
  async get(key: string) {
    const body = this.objects.get(key);
    return body === undefined ? undefined : (JSON.parse(body) as unknown);
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** Any S3-compatible store. Locally: the `s3` service in docker-compose. */
export class S3RawStore implements RawStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3Config) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      // Self-hosted stores are addressed as endpoint/bucket, not bucket.endpoint.
      forcePathStyle: true,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    });
  }

  /** Creates the bucket when it is missing. Safe to call on every start. */
  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      if (!(err instanceof S3ServiceException) || (err.$metadata.httpStatusCode !== 404 && err.name !== 'NotFound' && err.name !== 'NoSuchBucket')) throw err;
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  async put(key: string, payload: unknown): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: JSON.stringify(payload), ContentType: 'application/json' }));
  }

  async get(key: string): Promise<unknown> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const body = await res.Body?.transformToString('utf8');
      return body === undefined ? undefined : (JSON.parse(body) as unknown);
    } catch (err) {
      if (err instanceof S3ServiceException && (err.name === 'NoSuchKey' || err.$metadata.httpStatusCode === 404)) return undefined;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  close(): void {
    this.client.destroy();
  }
}
