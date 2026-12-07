import { ThinkApiError } from '../../../services/thinkApi';
import type {
  ThinkMessageDTO,
  ThinkPrebuiltVoiceName,
  ThinkSpeechAudioResult,
} from '../../../types/think';

export const MAX_VOICE_PLAYBACK_CACHE_ENTRIES = 12;

export type VoicePlayerStatus = 'idle' | 'loading' | 'playing' | 'stopped' | 'error';

export type VoicePlayerErrorCode =
  | 'TTS_UNAVAILABLE'
  | 'MESSAGE_NOT_FOUND'
  | 'EMPTY_SPEECH_TEXT'
  | 'RATE_LIMITED'
  | 'NETWORK_TIMEOUT'
  | 'INVALID_AUDIO_RESPONSE'
  | 'EMPTY_AUDIO_RESPONSE'
  | 'AUTOPLAY_BLOCKED'
  | 'PLAYBACK_FAILED'
  | 'UNSUPPORTED_BROWSER';

export interface VoicePlayerErrorInfo {
  code: VoicePlayerErrorCode;
  message: string;
  messageId: number;
}

export type VoiceTurnOrigin = 'typed' | 'voice';

export interface CachedSpeechAudioEntry {
  messageId: number;
  blobUrl: string;
  mimeType: string;
  truncated: boolean;
}

export interface SpeechAudioCache {
  get: (messageId: number) => CachedSpeechAudioEntry | undefined;
  set: (
    messageId: number,
    data: { blob: Blob; mimeType: string; truncated: boolean }
  ) => CachedSpeechAudioEntry;
  has: (messageId: number) => boolean;
  clear: () => void;
  size: () => number;
  keys: () => number[];
}

export interface AudioElementLike {
  src: string;
  currentTime: number;
  play: () => Promise<void> | void;
  pause: () => void;
  load?: () => void;
  removeAttribute?: (qualifiedName: string) => void;
  onended: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
}

export function isVoicePlaybackSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof Audio !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    typeof URL.revokeObjectURL === 'function'
  );
}

export function isAssistantMessageEligibleForSpeech(
  message: Pick<ThinkMessageDTO, 'id' | 'role' | 'content'> | null | undefined
): boolean {
  if (!message) return false;
  return (
    message.role === 'assistant' &&
    typeof message.id === 'number' &&
    Number.isInteger(message.id) &&
    message.id > 0 &&
    typeof message.content === 'string' &&
    message.content.trim().length > 0
  );
}

export function shouldAutoSpeakTurnResponse(params: {
  origin: VoiceTurnOrigin;
  speakRepliesEnabled: boolean;
  assistantMessage: Pick<ThinkMessageDTO, 'id' | 'conversationId' | 'role' | 'content'>;
  activeConversationId: number | null;
  alreadyAutoSpokenIds: ReadonlySet<number>;
}): boolean {
  if (!params.speakRepliesEnabled) return false;
  if (params.origin !== 'voice') return false;
  if (params.activeConversationId === null) return false;
  if (params.assistantMessage.conversationId !== params.activeConversationId) return false;
  if (!isAssistantMessageEligibleForSpeech(params.assistantMessage)) return false;
  if (params.alreadyAutoSpokenIds.has(params.assistantMessage.id)) return false;
  return true;
}

export function createBoundedSpeechAudioCache(options?: {
  maxEntries?: number;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
}): SpeechAudioCache {
  const maxEntries = Math.max(1, options?.maxEntries ?? MAX_VOICE_PLAYBACK_CACHE_ENTRIES);
  const createObjectUrl =
    options?.createObjectUrl ??
    ((blob: Blob) => {
      if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        throw new Error('Object URL creation is unavailable in this environment.');
      }
      return URL.createObjectURL(blob);
    });
  const revokeObjectUrl =
    options?.revokeObjectUrl ??
    ((url: string) => {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revocation failures during cleanup
        }
      }
    });

  const entries = new Map<number, CachedSpeechAudioEntry>();

  return {
    get(messageId: number) {
      const existing = entries.get(messageId);
      if (!existing) return undefined;
      // Bump to most-recently-used position
      entries.delete(messageId);
      entries.set(messageId, existing);
      return existing;
    },

    set(messageId: number, data: { blob: Blob; mimeType: string; truncated: boolean }) {
      const existing = entries.get(messageId);
      if (existing) {
        entries.delete(messageId);
        revokeObjectUrl(existing.blobUrl);
      }

      while (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldestEntry = entries.get(oldestKey);
        entries.delete(oldestKey);
        if (oldestEntry) {
          revokeObjectUrl(oldestEntry.blobUrl);
        }
      }

      const blobUrl = createObjectUrl(data.blob);
      const entry: CachedSpeechAudioEntry = {
        messageId,
        blobUrl,
        mimeType: data.mimeType,
        truncated: data.truncated,
      };
      entries.set(messageId, entry);
      return entry;
    },

    has(messageId: number) {
      return entries.has(messageId);
    },

    clear() {
      for (const entry of entries.values()) {
        revokeObjectUrl(entry.blobUrl);
      }
      entries.clear();
    },

    size() {
      return entries.size;
    },

    keys() {
      return Array.from(entries.keys());
    },
  };
}

export function mapSpeechSynthesisError(
  error: unknown,
  messageId: number
): VoicePlayerErrorInfo {
  if (error instanceof ThinkApiError) {
    if (error.status === 404) {
      return {
        code: 'MESSAGE_NOT_FOUND',
        message: 'This reply is no longer available for spoken playback.',
        messageId,
      };
    }
    if (error.status === 422 || error.code === 'THINK_EMPTY_SPEECH_TEXT') {
      return {
        code: 'EMPTY_SPEECH_TEXT',
        message: 'This reply does not contain speakable text.',
        messageId,
      };
    }
    if (error.status === 429) {
      return {
        code: 'RATE_LIMITED',
        message: error.message,
        messageId,
      };
    }
    if (error.status === 408 || error.code === 'VOICE_SPEAK_TIMEOUT') {
      return {
        code: 'NETWORK_TIMEOUT',
        message: 'Spoken reply generation timed out. Please try again.',
        messageId,
      };
    }
    if (error.code === 'INVALID_AUDIO_RESPONSE') {
      return {
        code: 'INVALID_AUDIO_RESPONSE',
        message: 'Received an invalid audio response from THINK. Please try again.',
        messageId,
      };
    }
    if (error.code === 'EMPTY_AUDIO_RESPONSE' || error.code === 'GEMINI_EMPTY_AUDIO') {
      return {
        code: 'EMPTY_AUDIO_RESPONSE',
        message: 'Spoken audio was empty. Please try again.',
        messageId,
      };
    }
    if (
      error.code === 'GEMINI_NOT_CONFIGURED' ||
      error.code === 'GEMINI_AUTH_ERROR' ||
      error.code === 'GEMINI_MODEL_UNAVAILABLE' ||
      error.status >= 500
    ) {
      return {
        code: 'TTS_UNAVAILABLE',
        message: 'Spoken playback is temporarily unavailable. You can still read this reply.',
        messageId,
      };
    }
    if (error.code === 'GEMINI_INVALID_ARGUMENT' || error.status === 400) {
      return {
        code: 'TTS_UNAVAILABLE',
        message: 'Spoken playback could not be generated for this reply. You can still read it.',
        messageId,
      };
    }
    return {
      code: 'TTS_UNAVAILABLE',
      message: error.message || 'Unable to generate spoken audio for this reply.',
      messageId,
    };
  }

  return {
    code: 'TTS_UNAVAILABLE',
    message: 'Unable to reach THINK for spoken playback right now. Please try again.',
    messageId,
  };
}

export function mapAudioPlaybackError(
  error: unknown,
  messageId: number
): VoicePlayerErrorInfo {
  const name =
    error && typeof error === 'object' && 'name' in error && typeof error.name === 'string'
      ? error.name
      : '';

  if (name === 'NotAllowedError') {
    return {
      code: 'AUTOPLAY_BLOCKED',
      message: 'Automatic audio playback was blocked by your browser. Press Listen to play.',
      messageId,
    };
  }

  return {
    code: 'PLAYBACK_FAILED',
    message: 'Unable to play spoken audio in this browser. Please try again.',
    messageId,
  };
}

export interface VoicePlayerSnapshot {
  status: VoicePlayerStatus;
  activeMessageId: number | null;
  error: VoicePlayerErrorInfo | null;
  activeMessageTruncated: boolean;
}

export interface VoicePlayerControllerDeps {
  getAccessToken: () => Promise<string | null>;
  fetchSpeechAudio: (
    token: string,
    messageId: number,
    options?: {
      voiceName?: ThinkPrebuiltVoiceName;
      signal?: AbortSignal;
      timeoutMs?: number;
    }
  ) => Promise<ThinkSpeechAudioResult>;
  createAudioElement?: () => AudioElementLike;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
  maxCacheEntries?: number;
  voiceName?: ThinkPrebuiltVoiceName;
  onStatusChange?: (snapshot: VoicePlayerSnapshot) => void;
}

export interface VoicePlayerController {
  getSnapshot: () => VoicePlayerSnapshot;
  subscribe: (listener: (snapshot: VoicePlayerSnapshot) => void) => () => void;
  playMessage: (messageId: number) => Promise<boolean>;
  stop: () => void;
  clearError: () => void;
  clearCache: () => void;
  dispose: () => void;
  getCacheSize: () => number;
  hasCachedMessage: (messageId: number) => boolean;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function createVoicePlayerController(
  deps: VoicePlayerControllerDeps
): VoicePlayerController {
  const cache = createBoundedSpeechAudioCache({
    maxEntries: deps.maxCacheEntries,
    createObjectUrl: deps.createObjectUrl,
    revokeObjectUrl: deps.revokeObjectUrl,
  });

  const listeners = new Set<(snapshot: VoicePlayerSnapshot) => void>();
  const inFlightRequests = new Map<
    number,
    { promise: Promise<CachedSpeechAudioEntry>; controller: AbortController }
  >();

  let snapshot: VoicePlayerSnapshot = {
    status: 'idle',
    activeMessageId: null,
    error: null,
    activeMessageTruncated: false,
  };

  let sessionId = 0;
  let disposed = false;
  let audioElement: AudioElementLike | null = null;

  const emit = (next: VoicePlayerSnapshot) => {
    snapshot = next;
    deps.onStatusChange?.(snapshot);
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const resetAudioElement = () => {
    if (!audioElement) return;
    audioElement.onended = null;
    audioElement.onerror = null;
    try {
      audioElement.pause();
    } catch {
      // Ignore pause errors during cleanup
    }
    try {
      audioElement.currentTime = 0;
    } catch {
      // Ignore currentTime reset errors when audio has no loaded metadata
    }
    try {
      if (typeof audioElement.removeAttribute === 'function') {
        audioElement.removeAttribute('src');
      } else {
        audioElement.src = '';
      }
      audioElement.load?.();
    } catch {
      // Ignore src reset errors
    }
  };

  const abortAllInFlight = (exceptMessageId?: number) => {
    for (const [msgId, entry] of inFlightRequests.entries()) {
      if (exceptMessageId !== undefined && msgId === exceptMessageId) continue;
      inFlightRequests.delete(msgId);
      try {
        entry.controller.abort();
      } catch {
        // Ignore abort errors
      }
    }
  };

  const getOrCreateAudioElement = (): AudioElementLike | null => {
    if (audioElement) return audioElement;
    if (deps.createAudioElement) {
      audioElement = deps.createAudioElement();
      return audioElement;
    }
    if (typeof Audio !== 'undefined') {
      audioElement = new Audio() as unknown as AudioElementLike;
      return audioElement;
    }
    return null;
  };

  const ensureSpeechEntry = async (messageId: number): Promise<CachedSpeechAudioEntry> => {
    const cached = cache.get(messageId);
    if (cached) {
      return cached;
    }

    const existingInFlight = inFlightRequests.get(messageId);
    if (existingInFlight) {
      return existingInFlight.promise;
    }

    const controller = new AbortController();
    const requestPromise = (async () => {
      const token = await deps.getAccessToken();
      if (!token) {
        throw new ThinkApiError({
          message: 'Please sign in again to play spoken replies.',
          status: 401,
          code: 'UNAUTHORIZED',
        });
      }
      if (controller.signal.aborted || disposed) {
        const abortErr = new Error('Speech playback cancelled');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const result = await deps.fetchSpeechAudio(token, messageId, {
        voiceName: deps.voiceName,
        signal: controller.signal,
      });

      if (controller.signal.aborted || disposed) {
        const abortErr = new Error('Speech playback cancelled');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      return cache.set(messageId, {
        blob: result.blob,
        mimeType: result.mimeType,
        truncated: result.truncated,
      });
    })();

    inFlightRequests.set(messageId, { promise: requestPromise, controller });

    try {
      return await requestPromise;
    } finally {
      const current = inFlightRequests.get(messageId);
      if (current && current.controller === controller) {
        inFlightRequests.delete(messageId);
      }
    }
  };

  const playCachedEntry = async (
    entry: CachedSpeechAudioEntry,
    activeSessionId: number
  ): Promise<boolean> => {
    if (disposed || sessionId !== activeSessionId) {
      return false;
    }

    const audio = getOrCreateAudioElement();
    if (!audio) {
      emit({
        status: 'error',
        activeMessageId: entry.messageId,
        error: {
          code: 'UNSUPPORTED_BROWSER',
          message: 'Audio playback is not supported in this browser.',
          messageId: entry.messageId,
        },
        activeMessageTruncated: false,
      });
      return false;
    }

    resetAudioElement();

    let endedBeforePlaySettled = false;
    let erroredBeforePlaySettled = false;

    audio.onended = () => {
      if (disposed || sessionId !== activeSessionId) return;
      endedBeforePlaySettled = true;
      resetAudioElement();
      emit({
        status: 'idle',
        activeMessageId: null,
        error: null,
        activeMessageTruncated: false,
      });
    };

    audio.onerror = () => {
      if (disposed || sessionId !== activeSessionId) return;
      erroredBeforePlaySettled = true;
      resetAudioElement();
      emit({
        status: 'error',
        activeMessageId: entry.messageId,
        error: {
          code: 'PLAYBACK_FAILED',
          message: 'Unable to play spoken audio in this browser. Please try again.',
          messageId: entry.messageId,
        },
        activeMessageTruncated: false,
      });
    };

    audio.src = entry.blobUrl;

    try {
      const maybePromise = audio.play();
      if (maybePromise && typeof (maybePromise as Promise<void>).then === 'function') {
        await maybePromise;
      }

      if (disposed || sessionId !== activeSessionId) {
        resetAudioElement();
        return false;
      }

      if (!endedBeforePlaySettled && !erroredBeforePlaySettled) {
        emit({
          status: 'playing',
          activeMessageId: entry.messageId,
          error: null,
          activeMessageTruncated: entry.truncated,
        });
      }

      return !erroredBeforePlaySettled;
    } catch (playbackError) {
      if (disposed || sessionId !== activeSessionId) {
        resetAudioElement();
        return false;
      }
      resetAudioElement();
      emit({
        status: 'error',
        activeMessageId: entry.messageId,
        error: mapAudioPlaybackError(playbackError, entry.messageId),
        activeMessageTruncated: false,
      });
      return false;
    }
  };

  return {
    getSnapshot() {
      return snapshot;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async playMessage(messageId: number) {
      if (disposed) return false;
      if (!Number.isInteger(messageId) || messageId <= 0) return false;

      // Prevent duplicate concurrent requests/playback for the exact same active message
      if (
        snapshot.activeMessageId === messageId &&
        (snapshot.status === 'loading' || snapshot.status === 'playing')
      ) {
        const activeInFlight = inFlightRequests.get(messageId);
        if (activeInFlight) {
          try {
            await activeInFlight.promise;
          } catch {
            return false;
          }
        }
        return true;
      }

      sessionId += 1;
      const mySessionId = sessionId;

      abortAllInFlight(messageId);
      resetAudioElement();

      const cached = cache.get(messageId);
      if (cached) {
        emit({
          status: 'loading',
          activeMessageId: messageId,
          error: null,
          activeMessageTruncated: cached.truncated,
        });
        return playCachedEntry(cached, mySessionId);
      }

      emit({
        status: 'loading',
        activeMessageId: messageId,
        error: null,
        activeMessageTruncated: false,
      });

      try {
        const entry = await ensureSpeechEntry(messageId);
        if (disposed || sessionId !== mySessionId) {
          return false;
        }
        return await playCachedEntry(entry, mySessionId);
      } catch (error) {
        if (disposed || sessionId !== mySessionId || isAbortError(error)) {
          return false;
        }
        emit({
          status: 'error',
          activeMessageId: messageId,
          error: mapSpeechSynthesisError(error, messageId),
          activeMessageTruncated: false,
        });
        return false;
      }
    },

    stop() {
      if (disposed) return;
      const wasActive = snapshot.status === 'loading' || snapshot.status === 'playing';
      const prevMessageId = snapshot.activeMessageId;

      sessionId += 1;
      abortAllInFlight();
      resetAudioElement();

      if (wasActive) {
        emit({
          status: 'stopped',
          activeMessageId: prevMessageId,
          error: null,
          activeMessageTruncated: false,
        });
      } else if (snapshot.status === 'error') {
        emit({
          status: 'idle',
          activeMessageId: null,
          error: null,
          activeMessageTruncated: false,
        });
      }
    },

    clearError() {
      if (disposed) return;
      if (snapshot.status === 'error' || snapshot.error !== null) {
        emit({
          status: 'idle',
          activeMessageId: null,
          error: null,
          activeMessageTruncated: false,
        });
      }
    },

    clearCache() {
      sessionId += 1;
      abortAllInFlight();
      resetAudioElement();
      cache.clear();
      if (!disposed) {
        emit({
          status: 'idle',
          activeMessageId: null,
          error: null,
          activeMessageTruncated: false,
        });
      }
    },

    dispose() {
      disposed = true;
      sessionId += 1;
      abortAllInFlight();
      resetAudioElement();
      cache.clear();
      listeners.clear();
    },

    getCacheSize() {
      return cache.size();
    },

    hasCachedMessage(messageId: number) {
      return cache.has(messageId);
    },
  };
}
