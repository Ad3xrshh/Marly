import type {
  ThinkActionApproveResult,
  ThinkActionRecordDTO,
  ThinkActionRejectResult,
  ThinkContextSource,
  ThinkConversationDetail,
  ThinkConversationSummary,
  ThinkPrebuiltVoiceName,
  ThinkQuotaStatus,
  ThinkSendMessageResult,
  ThinkSpeechAudioResult,
  ThinkTranscribeVoiceResult,
} from '../types/think';
import {
  estimateDecodedBase64Bytes,
  normalizeVoiceMimeType,
  VOICE_MAX_AUDIO_BYTES,
  VOICE_MIN_AUDIO_BYTES,
} from '../features/think/utils/voiceRecording';

export class ThinkApiError extends Error {
  status: number;
  code?: string;
  retryAfterSeconds?: number;
  quota?: ThinkQuotaStatus;
  details?: Array<{ path: string; message: string }>;
  action?: ThinkActionRecordDTO;

  constructor(params: {
    message: string;
    status: number;
    code?: string;
    retryAfterSeconds?: number;
    quota?: ThinkQuotaStatus;
    details?: Array<{ path: string; message: string }>;
    action?: ThinkActionRecordDTO;
  }) {
    super(params.message);
    this.name = 'ThinkApiError';
    this.status = params.status;
    this.code = params.code;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.quota = params.quota;
    this.details = params.details;
    this.action = params.action;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function createInvalidResponseError(status = 502): ThinkApiError {
  return new ThinkApiError({
    message: 'Received an unexpected or empty response from THINK. Please retry.',
    status: status >= 400 ? status : 502,
    code: 'INVALID_RESPONSE',
  });
}

async function requestJson<T>(url: string, token: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...init,
    headers,
  });

  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';
  let payload: unknown = null;
  let rawText = '';

  if (typeof response.text === 'function') {
    rawText = await response.text().catch(() => '');
    if (rawText.trim().length > 0) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        payload = null;
      }
    }
  } else if (typeof response.json === 'function') {
    payload = await response.json().catch(() => null);
  }

  if (!response.ok) {
    const errObj = isPlainObject(payload) ? payload : null;
    const message =
      errObj && typeof errObj.error === 'string'
        ? errObj.error
        : `Request failed with status ${response.status}`;

    throw new ThinkApiError({
      message,
      status: response.status,
      code: errObj && typeof errObj.code === 'string' ? errObj.code : undefined,
      retryAfterSeconds:
        errObj && typeof errObj.retryAfterSeconds === 'number'
          ? errObj.retryAfterSeconds
          : undefined,
      quota: errObj && isPlainObject(errObj.quota) ? (errObj.quota as unknown as ThinkQuotaStatus) : undefined,
      details:
        errObj && Array.isArray(errObj.details)
          ? (errObj.details as Array<{ path: string; message: string }>)
          : undefined,
      action:
        errObj && isPlainObject(errObj.action)
          ? (errObj.action as unknown as ThinkActionRecordDTO)
          : undefined,
    });
  }

  if (!isPlainObject(payload)) {
    const trimmedText = rawText.trimStart();
    if (contentType.includes('text/html') || trimmedText.startsWith('<')) {
      const isWarmupPage =
        rawText.includes('warmup_start_time') || rawText.includes('Starting Server');
      throw new ThinkApiError({
        message: isWarmupPage
          ? 'THINK was temporarily unavailable or restarting while processing your request. Please retry.'
          : 'THINK received an unexpected HTML response instead of API data. Please retry.',
        status: 502,
        code: 'UNEXPECTED_HTML_RESPONSE',
      });
    }
    throw createInvalidResponseError(response.status);
  }

  return payload as T;
}

export async function fetchThinkConversations(token: string): Promise<{
  conversations: ThinkConversationSummary[];
  quota: ThinkQuotaStatus;
}> {
  const data = await requestJson<{
    conversations: ThinkConversationSummary[];
    quota: ThinkQuotaStatus;
  }>('/api/think/conversations', token, { method: 'GET' });
  if (!Array.isArray(data.conversations) || !isPlainObject(data.quota)) {
    throw createInvalidResponseError();
  }
  return data;
}

export async function createThinkConversationRequest(
  token: string,
  input?: { title?: string; contextSource?: ThinkContextSource }
): Promise<ThinkConversationSummary> {
  const data = await requestJson<{ conversation: ThinkConversationSummary }>(
    '/api/think/conversations',
    token,
    {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    }
  );
  if (!isPlainObject(data.conversation) || typeof data.conversation.id !== 'number') {
    throw createInvalidResponseError();
  }
  return data.conversation;
}

export async function fetchThinkConversationDetail(
  token: string,
  conversationId: number
): Promise<ThinkConversationDetail & { quota: ThinkQuotaStatus }> {
  const data = await requestJson<ThinkConversationDetail & { quota: ThinkQuotaStatus }>(
    `/api/think/conversations/${conversationId}`,
    token,
    { method: 'GET' }
  );
  if (
    !isPlainObject(data.conversation) ||
    !Array.isArray(data.messages) ||
    !isPlainObject(data.quota)
  ) {
    throw createInvalidResponseError();
  }
  return data;
}

export async function updateThinkConversationContextRequest(
  token: string,
  conversationId: number,
  contextSource: ThinkContextSource
): Promise<ThinkConversationSummary> {
  const data = await requestJson<{ conversation: ThinkConversationSummary }>(
    `/api/think/conversations/${conversationId}`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify({ contextSource }),
    }
  );
  if (!isPlainObject(data.conversation) || typeof data.conversation.id !== 'number') {
    throw createInvalidResponseError();
  }
  return data.conversation;
}

export async function deleteThinkConversationRequest(
  token: string,
  conversationId: number
): Promise<{ deleted: boolean; id: number }> {
  const data = await requestJson<{ deleted: boolean; id: number }>(
    `/api/think/conversations/${conversationId}`,
    token,
    { method: 'DELETE' }
  );
  if (typeof data.deleted !== 'boolean' || typeof data.id !== 'number') {
    throw createInvalidResponseError();
  }
  return data;
}

export async function sendThinkMessageRequest(
  token: string,
  conversationId: number,
  content: string,
  options?: { clientRequestId?: string }
): Promise<ThinkSendMessageResult> {
  const data = await requestJson<ThinkSendMessageResult>(
    `/api/think/conversations/${conversationId}/messages`,
    token,
    {
      method: 'POST',
      body: JSON.stringify(
        options?.clientRequestId
          ? { content, clientRequestId: options.clientRequestId }
          : { content }
      ),
    }
  );
  if (
    !isPlainObject(data.conversation) ||
    typeof data.conversation.id !== 'number' ||
    !isPlainObject(data.userMessage) ||
    typeof data.userMessage.id !== 'number' ||
    !isPlainObject(data.assistantMessage) ||
    typeof data.assistantMessage.id !== 'number' ||
    !isPlainObject(data.quota)
  ) {
    throw createInvalidResponseError();
  }
  return data;
}

export async function approveThinkActionRequest(
  token: string,
  actionId: number,
  editedPayload?: Record<string, unknown>
): Promise<ThinkActionApproveResult> {
  const data = await requestJson<ThinkActionApproveResult>(
    `/api/think/actions/${actionId}/approve`,
    token,
    {
      method: 'POST',
      body: JSON.stringify(editedPayload !== undefined ? { editedPayload } : {}),
    }
  );
  if (!isPlainObject(data.action) || typeof data.action.id !== 'number') {
    throw createInvalidResponseError();
  }
  return data;
}

export async function rejectThinkActionRequest(
  token: string,
  actionId: number
): Promise<ThinkActionRejectResult> {
  const data = await requestJson<ThinkActionRejectResult>(
    `/api/think/actions/${actionId}/reject`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  );
  if (!isPlainObject(data.action) || typeof data.action.id !== 'number') {
    throw createInvalidResponseError();
  }
  return data;
}

export async function transcribeThinkVoiceRequest(
  token: string,
  input: { audioBase64: string; mimeType: string },
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<ThinkTranscribeVoiceResult> {
  const normalizedMimeType = normalizeVoiceMimeType(input.mimeType);
  if (!normalizedMimeType) {
    throw new ThinkApiError({
      message: 'Unsupported audio format for transcription.',
      status: 400,
      code: 'UNSUPPORTED_VOICE_MIME',
    });
  }

  const trimmedBase64 = input.audioBase64.trim();
  if (!trimmedBase64 || trimmedBase64.startsWith('data:')) {
    throw new ThinkApiError({
      message: 'Recorded audio payload is invalid.',
      status: 400,
      code: 'INVALID_VOICE_PAYLOAD',
    });
  }

  const estimatedBytes = estimateDecodedBase64Bytes(trimmedBase64);
  if (estimatedBytes < VOICE_MIN_AUDIO_BYTES) {
    throw new ThinkApiError({
      message: 'Recorded audio is too short or empty. Please try speaking again.',
      status: 400,
      code: 'VOICE_AUDIO_TOO_SHORT',
    });
  }
  if (estimatedBytes > VOICE_MAX_AUDIO_BYTES) {
    throw new ThinkApiError({
      message: 'Voice recording exceeds the 4 MB upload limit. Please record a shorter clip.',
      status: 413,
      code: 'VOICE_AUDIO_TOO_LARGE',
    });
  }

  if (options?.signal?.aborted) {
    const abortErr = new Error('Transcription cancelled');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const timeoutMs = options?.timeoutMs ?? 35_000;
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort();
  };
  options?.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const timeoutHandle = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const data = await requestJson<ThinkTranscribeVoiceResult>(
      '/api/think/voice/transcribe',
      token,
      {
        method: 'POST',
        body: JSON.stringify({
          audioBase64: trimmedBase64,
          mimeType: normalizedMimeType,
        }),
        signal: controller.signal,
      }
    );

    if (
      typeof data.transcript !== 'string' ||
      typeof data.truncated !== 'boolean' ||
      typeof data.model !== 'string'
    ) {
      throw createInvalidResponseError();
    }

    return data;
  } catch (error) {
    if (timedOut && !(options?.signal?.aborted)) {
      throw new ThinkApiError({
        message: 'Voice transcription timed out. Please try again or type your prompt.',
        status: 408,
        code: 'VOICE_TRANSCRIBE_TIMEOUT',
      });
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeoutHandle);
    options?.signal?.removeEventListener('abort', onCallerAbort);
  }
}

export async function fetchThinkSpeechAudio(
  token: string,
  messageId: number,
  options?: {
    voiceName?: ThinkPrebuiltVoiceName;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
): Promise<ThinkSpeechAudioResult> {
  if (!Number.isInteger(messageId) || messageId <= 0) {
    throw new ThinkApiError({
      message: 'A valid persisted assistant message ID is required for spoken playback.',
      status: 400,
      code: 'INVALID_MESSAGE_ID',
    });
  }

  if (options?.signal?.aborted) {
    const abortErr = new Error('Speech synthesis cancelled');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const timeoutMs = options?.timeoutMs ?? 40_000;
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort();
  };
  options?.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const timeoutHandle = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch('/api/think/voice/speak', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(
        options?.voiceName
          ? { messageId, voiceName: options.voiceName }
          : { messageId }
      ),
      signal: controller.signal,
    });

    const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';

    if (!response.ok) {
      let payload: unknown = null;
      let rawText = '';
      if (typeof response.text === 'function') {
        rawText = await response.text().catch(() => '');
        if (rawText.trim().length > 0) {
          try {
            payload = JSON.parse(rawText);
          } catch {
            payload = null;
          }
        }
      }

      if (
        !isPlainObject(payload) &&
        (contentType.includes('text/html') || rawText.trimStart().startsWith('<'))
      ) {
        const isWarmupPage =
          rawText.includes('warmup_start_time') || rawText.includes('Starting Server');
        throw new ThinkApiError({
          message: isWarmupPage
            ? 'THINK was temporarily unavailable or restarting while generating speech. Please retry.'
            : 'THINK received an unexpected HTML response instead of audio. Please retry.',
          status: 502,
          code: 'UNEXPECTED_HTML_RESPONSE',
        });
      }

      const errObj = isPlainObject(payload) ? payload : null;
      const message =
        errObj && typeof errObj.error === 'string'
          ? errObj.error
          : `Speech synthesis failed with status ${response.status}`;

      throw new ThinkApiError({
        message,
        status: response.status,
        code: errObj && typeof errObj.code === 'string' ? errObj.code : undefined,
        retryAfterSeconds:
          errObj && typeof errObj.retryAfterSeconds === 'number'
            ? errObj.retryAfterSeconds
            : undefined,
      });
    }

    if (contentType.includes('text/html')) {
      const rawText = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
      const isWarmupPage =
        rawText.includes('warmup_start_time') || rawText.includes('Starting Server');
      throw new ThinkApiError({
        message: isWarmupPage
          ? 'THINK was temporarily unavailable or restarting while generating speech. Please retry.'
          : 'THINK received an unexpected HTML response instead of audio. Please retry.',
        status: 502,
        code: 'UNEXPECTED_HTML_RESPONSE',
      });
    }

    if (contentType && !contentType.includes('audio/')) {
      throw new ThinkApiError({
        message: 'THINK returned an invalid audio response format. Please try again.',
        status: 502,
        code: 'INVALID_AUDIO_RESPONSE',
      });
    }

    if (typeof response.blob !== 'function') {
      throw new ThinkApiError({
        message: 'Browser response could not be decoded into audio.',
        status: 502,
        code: 'INVALID_AUDIO_RESPONSE',
      });
    }

    const blob = await response.blob();
    if (!blob || blob.size === 0) {
      throw new ThinkApiError({
        message: 'THINK returned an empty audio clip. Please try again.',
        status: 502,
        code: 'EMPTY_AUDIO_RESPONSE',
      });
    }

    const modelHeader = response.headers?.get?.('x-think-voice-model') ?? null;
    const truncatedHeader =
      response.headers?.get?.('x-think-speech-truncated')?.toLowerCase() === 'true';

    return {
      blob,
      mimeType: contentType.split(';')[0]?.trim() || blob.type || 'audio/wav',
      model: modelHeader,
      truncated: truncatedHeader,
    };
  } catch (error) {
    if (timedOut && !(options?.signal?.aborted)) {
      throw new ThinkApiError({
        message: 'Spoken reply generation timed out. Please try again.',
        status: 408,
        code: 'VOICE_SPEAK_TIMEOUT',
      });
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeoutHandle);
    options?.signal?.removeEventListener('abort', onCallerAbort);
  }
}


