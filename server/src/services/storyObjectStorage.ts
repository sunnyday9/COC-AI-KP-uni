import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { STORY_OBJECT_PREFIX_PATTERN } from '../../../shared/constants/storyObjectPrefix.js'
import { NotFoundError, UpstreamError } from '../utils/errors.js'
import { logger } from '../utils/logging.js'

function configuration() {
  const Bucket = process.env.STORY_S3_BUCKET?.trim()
  const region = process.env.STORY_S3_REGION?.trim()
  const endpoint = process.env.STORY_S3_ENDPOINT?.trim()
  const pathStyle = process.env.STORY_S3_FORCE_PATH_STYLE?.trim()
  const prefix = process.env.STORY_S3_KEY_PREFIX ?? ''
  if (!Bucket && !region && !endpoint && !pathStyle && !prefix) return
  const url = endpoint ? URL.parse(endpoint) : undefined
  if (!Bucket || !region || (endpoint && (
    !url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
  )) || (pathStyle && !['true', 'false'].includes(pathStyle)) ||
    (prefix && !STORY_OBJECT_PREFIX_PATTERN.test(prefix))) {
    throw new Error('Invalid story object storage configuration')
  }
  return { Bucket, region, endpoint, prefix, forcePathStyle: pathStyle === 'true' }
}

type ObjectStoreConfig = NonNullable<ReturnType<typeof configuration>>
export const ARTIFACT_REQUEST_TIMEOUT_MS = 120_000
let storage: ReturnType<typeof createObjectStore> | undefined

export function getStoryObjectStore() {
  if (storage) return storage
  const config = configuration()
  if (config) storage = createObjectStore(config)
  return storage
}

function createObjectStore({ Bucket, prefix, ...options }: ObjectStoreConfig) {
  const s3 = new S3Client({
    ...options,
    // PUT streams are consumed once. Retrying is a fresh HTTP upload.
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })

  async function remove(key: string): Promise<void> {
    await s3.send(new DeleteObjectCommand({ Bucket, Key: prefix + key }), { abortSignal: AbortSignal.timeout(5_000) })
  }

  return {
    async put(key: string, path: string, size: number, signal: AbortSignal): Promise<void> {
      const stream = createReadStream(path)
      try {
        await s3.send(new PutObjectCommand({
          Bucket, Key: prefix + key, ContentLength: size, ContentType: 'application/octet-stream', Body: stream,
        }), { abortSignal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) })
      } catch {
        throw new UpstreamError('story object upload failed')
      } finally {
        stream.destroy()
      }
    },

    async putArtifact(
      key: string, bytes: Buffer, sha256: string, signal: AbortSignal, onWritten?: () => Promise<void>,
    ): Promise<void> {
      const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(ARTIFACT_REQUEST_TIMEOUT_MS)])
      try {
        await s3.send(new PutObjectCommand({
          Bucket, Key: prefix + key, Body: bytes, ContentLength: bytes.length, IfNoneMatch: '*',
          Metadata: { sha256 }, ContentType: 'application/octet-stream',
        }), { abortSignal })
        await onWritten?.()
        const object = await s3.send(new HeadObjectCommand({ Bucket, Key: prefix + key }), { abortSignal })
        if (object.ContentLength !== bytes.length || object.Metadata?.sha256 !== sha256) {
          throw new Error('artifact verification failed')
        }
      } catch {
        throw new UpstreamError('prepared story object upload failed')
      }
    },

    async get(key: string, size: number, signal: AbortSignal, prefixBytes?: number) {
      try {
        const Range = prefixBytes === undefined ? undefined : `bytes=0-${prefixBytes - 1}`
        const object = await s3.send(new GetObjectCommand({ Bucket, Key: prefix + key, Range }), {
          abortSignal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        })
        if (!(object.Body instanceof Readable) || object.ContentLength !== (prefixBytes ?? size)) {
          if (object.Body instanceof Readable) object.Body.destroy()
          throw new Error('invalid story object response')
        }
        return object.Body
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode
        if (status === 404) throw new NotFoundError('story file missing')
        throw new UpstreamError('story object read failed')
      }
    },

    remove,

    async discard(key: string): Promise<void> {
      try {
        await remove(key)
      } catch {
        logger.warn('story object cleanup failed')
      }
    },
  }
}
