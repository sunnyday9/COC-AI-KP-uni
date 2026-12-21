import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'

const { send } = vi.hoisted(() => ({ send: vi.fn() }))
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...await importOriginal<typeof import('@aws-sdk/client-s3')>(),
  S3Client: class { send = send },
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
  send.mockReset()
})

it.each(['', 'stage126/run-1/'])('uses the configured key prefix %j for every request', async (prefix) => {
  vi.stubEnv('STORY_S3_BUCKET', 'fixture')
  vi.stubEnv('STORY_S3_REGION', 'test')
  vi.stubEnv('STORY_S3_KEY_PREFIX', prefix)
  const { getStoryObjectStore } = await import('../storyObjectStorage.js')
  const store = getStoryObjectStore()!
  send.mockImplementation(async (command) => {
    const key = command.input.Key
    expect(key).toBe(prefix + 'stories/example')
    return { Body: Readable.from(['a']), ContentLength: 1, Metadata: { sha256: 'test-sha' } }
  })
  const signal = new AbortController().signal
  await store.putArtifact('stories/example', Buffer.from('a'), 'test-sha', signal)
  await store.get('stories/example', 1, signal)
  await store.remove('stories/example')
  expect(send.mock.calls.map(([command]) => command.constructor.name)).toEqual([
    'PutObjectCommand', 'HeadObjectCommand', 'GetObjectCommand', 'DeleteObjectCommand',
  ])
})
