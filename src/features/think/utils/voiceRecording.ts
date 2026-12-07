import type { ThinkAllowedVoiceMimeType } from '../../../types/think';

export const VOICE_MAX_DURATION_SECONDS = 60;
export const VOICE_MIN_AUDIO_BYTES = 64;
export const VOICE_MAX_AUDIO_BYTES = 4 * 1024 * 1024; // 4 MB decoded binary audio

export const VOICE_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4',
  'audio/wav',
] as const;

const VOICE_MIME_ALIAS_MAP: Record<string, ThinkAllowedVoiceMimeType> = {
  'audio/webm': 'audio/webm',
  'audio/mp4': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/ogg': 'audio/ogg',
  'audio/wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
};

export type VoiceRecorderErrorCode =
  | 'UNSUPPORTED_BROWSER'
  | 'PERMISSION_DENIED'
  | 'NO_MICROPHONE'
  | 'DEVICE_BUSY'
  | 'UNSUPPORTED_MIME'
  | 'EMPTY_AUDIO'
  | 'AUDIO_TOO_LARGE'
  | 'RECORDING_FAILED';

export interface VoiceRecorderErrorInfo {
  code: VoiceRecorderErrorCode;
  message: string;
}

export interface RecordedVoiceClip {
  blob: Blob;
  mimeType: ThinkAllowedVoiceMimeType;
  durationSeconds: number;
  byteLength: number;
}

export function isVoiceRecordingSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function pickSupportedAudioMimeType(
  isTypeSupported?: (mimeType: string) => boolean
): string | undefined {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
      ? (mime: string) => MediaRecorder.isTypeSupported(mime)
      : undefined);

  if (!checker) return undefined;

  for (const candidate of VOICE_MIME_CANDIDATES) {
    try {
      if (checker(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore browser-specific errors from isTypeSupported probes
    }
  }

  return undefined;
}

export function normalizeVoiceMimeType(rawMime: string | null | undefined): ThinkAllowedVoiceMimeType | null {
  if (!rawMime || typeof rawMime !== 'string') return null;
  const baseMime = rawMime.split(';')[0]?.trim().toLowerCase();
  if (!baseMime) return null;
  return VOICE_MIME_ALIAS_MAP[baseMime] ?? null;
}

export function estimateDecodedBase64Bytes(base64: string): number {
  const trimmed = base64.trim();
  if (!trimmed) return 0;
  let padding = 0;
  if (trimmed.endsWith('==')) padding = 2;
  else if (trimmed.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts: string[] = [];

  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }

  const binary = parts.join('');
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export async function blobToBase64Audio(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return arrayBufferToBase64(buffer);
}

export function formatRecordingDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function mapVoiceRecorderError(error: unknown): VoiceRecorderErrorInfo {
  const name =
    error && typeof error === 'object' && 'name' in error && typeof error.name === 'string'
      ? error.name
      : '';

  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return {
        code: 'PERMISSION_DENIED',
        message:
          'Microphone permission was denied. Allow microphone access in your browser settings to record voice prompts.',
      };
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return {
        code: 'NO_MICROPHONE',
        message: 'No microphone was detected on this device.',
      };
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return {
        code: 'DEVICE_BUSY',
        message:
          'Your microphone could not be started because another app or tab is using it.',
      };
    case 'NotSupportedError':
      return {
        code: 'UNSUPPORTED_BROWSER',
        message: 'Audio recording is not supported in this browser.',
      };
    default:
      return {
        code: 'RECORDING_FAILED',
        message: 'Unable to record audio right now. You can continue typing your prompt below.',
      };
  }
}

export function mergeTranscriptIntoComposer(currentText: string, transcript: string): string {
  const cleanTranscript = transcript.trim();
  if (!cleanTranscript) return currentText;
  if (!currentText.trim()) return cleanTranscript;
  const separator = /\s$/.test(currentText) ? '' : ' ';
  return `${currentText}${separator}${cleanTranscript}`;
}
