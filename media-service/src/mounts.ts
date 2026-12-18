// Where each router is mounted. app.ts mounts from here, and the OpenAPI document and its drift
// test read the same table, so a moved router cannot leave the published spec behind.
export const MOUNTS = {
  playback: '/api/media/playback',
  share: '/api/media/share',
  videos: '/api/media/videos',
  usage: '/api/media/usage',
} as const
