const DATA_URL = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i;

/** ~1.5 MB of image bytes after base64 expansion. */
export const SCREENSHOT_MAX_CHARS = 2_000_000;

export type ScreenshotMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export interface ParsedScreenshot {
  mimeType: ScreenshotMimeType;
  /** Base64 payload without the data-URL prefix. */
  data: string;
}

export function parseScreenshot(value: string): ParsedScreenshot {
  const compact = value.trim().replace(/\s+/g, '');
  const match = DATA_URL.exec(compact);
  const rawType = match?.[1]?.toLowerCase();
  const data = match?.[2];
  if (!rawType || !data) {
    throw new Error('screenshot must be a base64 image data URL (png, jpeg, webp, or gif)');
  }
  const mimeType: ScreenshotMimeType =
    rawType === 'image/jpg' ? 'image/jpeg' : (rawType as ScreenshotMimeType);
  return { mimeType, data };
}
