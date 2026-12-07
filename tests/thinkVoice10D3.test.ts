import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageList } from '../src/features/think/components/MessageList';
import {
  type AudioElementLike,
  createBoundedSpeechAudioCache,
  createVoicePlayerController,
  isAssistantMessageEligibleForSpeech,
  mapSpeechSynthesisError,
  shouldAutoSpeakTurnResponse,
  type VoicePlayerSnapshot,
} from '../src/features/think/utils/voicePlayback';
import {
  mergeTranscriptIntoComposer,
  normalizeVoiceMimeType,
  pickSupportedAudioMimeType,
} from '../src/features/think/utils/voiceRecording';
import { GeminiApiError, parseAndValidateGeminiPayload } from '../src/lib/gemini';
import { formatReplyForSpeech, synthesizeThinkSpeech } from '../src/lib/thinkVoice';
import { executeThinkVoiceSpeak } from '../src/routes/think';
import {
  fetchThinkSpeechAudio,
  sendThinkMessageRequest,
  ThinkApiError,
  transcribeThinkVoiceRequest,
} from '../src/services/thinkApi';
import type { ThinkMessageDTO } from '../src/types/think';
import {
  sendThinkMessageSchema,
  speakThinkMessageSchema,
  transcribeVoiceSchema,
  validateAndNormalizeActionPayload,
} from '../src/validators/thinkValidator';

function createMockAudioElement(options?: {
  onPlay?: (audio: AudioElementLike) => Promise<void> | void;
}) {
  let playCalls = 0;
  let pauseCalls = 0;
  const audio: AudioElementLike & {
    getPlayCalls: () => number;
    getPauseCalls: () => number;
  } = {
    src: '',
    currentTime: 0,
    onended: null,
    onerror: null,
    play() {
      playCalls += 1;
      if (options?.onPlay) {
        return options.onPlay(audio);
      }
      return Promise.resolve();
    },
    pause() {
      pauseCalls += 1;
    },
    load() {
      // No-op mock reset
    },
    removeAttribute(attr: string) {
      if (attr === 'src') {
        audio.src = '';
      }
    },
    getPlayCalls: () => playCalls,
    getPauseCalls: () => pauseCalls,
  };
  return audio;
}

function makeAssistantMessage(id: number, conversationId = 10, content = 'Here is your plan.'): ThinkMessageDTO {
  return {
    id,
    conversationId,
    role: 'assistant',
    content,
    meta: { highlights: [], followUpSuggestions: [] },
    actions: [],
    createdAt: '2026-12-05T12:00:00.000Z',
  };
}

function makeUserMessage(id: number, conversationId = 10, content = 'Plan my afternoon'): ThinkMessageDTO {
  return {
    id,
    conversationId,
    role: 'user',
    content,
    meta: null,
    actions: [],
    createdAt: '2026-12-05T11:59:00.000Z',
  };
}

async function testBoundedCache() {
  let urlCounter = 0;
  const revokedUrls: string[] = [];
  const cache = createBoundedSpeechAudioCache({
    maxEntries: 2,
    createObjectUrl: () => `blob:test-${++urlCounter}`,
    revokeObjectUrl: (url) => revokedUrls.push(url),
  });

  const entry1 = cache.set(1, { blob: new Blob(['a']), mimeType: 'audio/wav', truncated: false });
  const entry2 = cache.set(2, { blob: new Blob(['b']), mimeType: 'audio/wav', truncated: false });
  assert.equal(cache.size(), 2);
  assert.equal(entry1.blobUrl, 'blob:test-1');
  assert.equal(entry2.blobUrl, 'blob:test-2');

  // Access message 1 so message 2 becomes least-recently-used
  assert.equal(cache.get(1)?.blobUrl, 'blob:test-1');

  const entry3 = cache.set(3, { blob: new Blob(['c']), mimeType: 'audio/wav', truncated: true });
  assert.equal(entry3.blobUrl, 'blob:test-3');
  assert.equal(cache.size(), 2);
  assert.equal(cache.has(2), false);
  assert.equal(cache.has(1), true);
  assert.equal(cache.has(3), true);
  assert.deepEqual(revokedUrls, ['blob:test-2']);

  cache.clear();
  assert.equal(cache.size(), 0);
  assert.deepEqual(revokedUrls, ['blob:test-2', 'blob:test-1', 'blob:test-3']);
}

async function testPlaybackStatesReplayAndCaching() {
  let fetchCalls = 0;
  let urlSeq = 0;
  const revoked: string[] = [];
  const audio = createMockAudioElement();
  const statuses: string[] = [];

  const controller = createVoicePlayerController({
    getAccessToken: async () => 'token-123',
    fetchSpeechAudio: async (_token, messageId) => {
      fetchCalls += 1;
      await Promise.resolve();
      return {
        blob: new Blob([`wav-${messageId}`], { type: 'audio/wav' }),
        mimeType: 'audio/wav',
        model: 'gemini-3.8-flash-lite-tts',
        truncated: false,
      };
    },
    createAudioElement: () => audio,
    createObjectUrl: () => `blob:msg-${++urlSeq}`,
    revokeObjectUrl: (u) => revoked.push(u),
    maxCacheEntries: 3,
    onStatusChange: (snap: VoicePlayerSnapshot) => {
      statuses.push(`${snap.status}:${snap.activeMessageId ?? 'none'}`);
    },
  });

  // Initial play: loading -> playing -> natural end -> idle
  const played = await controller.playMessage(101);
  assert.equal(played, true);
  assert.equal(fetchCalls, 1);
  assert.equal(controller.getSnapshot().status, 'playing');
  assert.equal(controller.getSnapshot().activeMessageId, 101);
  assert.equal(audio.getPlayCalls(), 1);
  assert.equal(audio.src, 'blob:msg-1');

  audio.onended?.();
  assert.equal(controller.getSnapshot().status, 'idle');
  assert.equal(controller.getSnapshot().activeMessageId, null);

  // Replay completed message 101 -> reuses cache without second fetch
  const replayed = await controller.playMessage(101);
  assert.equal(replayed, true);
  assert.equal(fetchCalls, 1);
  assert.equal(controller.getSnapshot().status, 'playing');
  assert.equal(audio.getPlayCalls(), 2);

  // Stop mid-playback
  controller.stop();
  assert.equal(controller.getSnapshot().status, 'stopped');
  assert.ok(audio.getPauseCalls() >= 1);

  // Different message gets separate cache entry
  await controller.playMessage(102);
  assert.equal(fetchCalls, 2);
  assert.equal(controller.getCacheSize(), 2);

  // Dispose revokes all remaining cached URLs
  controller.dispose();
  assert.equal(controller.getCacheSize(), 0);
  assert.deepEqual(revoked, ['blob:msg-1', 'blob:msg-2']);
  assert.ok(statuses.includes('loading:101'));
  assert.ok(statuses.includes('playing:101'));
  assert.ok(statuses.includes('stopped:101'));
}

async function testConcurrentDedupAndInterruption() {
  let fetchCount = 0;
  const fetchResolvers: Array<() => void> = [];
  let abortedSignals = 0;
  const audio = createMockAudioElement();
  const revoked: string[] = [];
  let urlSeq = 0;

  const controller = createVoicePlayerController({
    getAccessToken: async () => 'token-abc',
    fetchSpeechAudio: async (_token, messageId, opts) => {
      fetchCount += 1;
      opts?.signal?.addEventListener('abort', () => {
        abortedSignals += 1;
      });
      await new Promise<void>((resolve, reject) => {
        fetchResolvers.push(resolve);
        opts?.signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true }
        );
      });
      return {
        blob: new Blob([`wav-${messageId}`], { type: 'audio/wav' }),
        mimeType: 'audio/wav',
        model: 'gemini-3.8-flash-lite-tts',
        truncated: false,
      };
    },
    createAudioElement: () => audio,
    createObjectUrl: () => `blob:concurrent-${++urlSeq}`,
    revokeObjectUrl: (u) => revoked.push(u),
  });

  // Duplicate concurrent clicks on same message deduplicate to 1 fetch
  const p1 = controller.playMessage(55);
  const p2 = controller.playMessage(55);
  await Promise.resolve();
  assert.equal(fetchCount, 1);
  assert.equal(controller.getSnapshot().status, 'loading');

  // Stop (e.g. recording started / message sent / conversation switched) aborts in-flight fetch
  controller.stop();
  assert.equal(abortedSignals, 1);
  assert.equal(controller.getSnapshot().status, 'stopped');

  // Even if underlying fetch resolves late, interrupted playback must NOT start or cache
  fetchResolvers.forEach((fn) => fn());
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, false);
  assert.equal(r2, false);
  assert.equal(controller.getSnapshot().status, 'stopped');
  assert.equal(audio.getPlayCalls(), 0);
  assert.equal(controller.hasCachedMessage(55), false);

  // Late audio.play() promise after dispose / interruption cannot restart playback
  const slowPlayResolvers: Array<() => void> = [];
  const slowAudio = createMockAudioElement({
    onPlay: () =>
      new Promise<void>((resolve) => {
        slowPlayResolvers.push(resolve);
      }),
  });
  let slowUrlSeq = 0;
  const slowController = createVoicePlayerController({
    getAccessToken: async () => 'token-slow',
    fetchSpeechAudio: async (_t, id) => ({
      blob: new Blob([`wav-${id}`], { type: 'audio/wav' }),
      mimeType: 'audio/wav',
      model: 'gemini-3.8-flash-lite-tts',
      truncated: false,
    }),
    createAudioElement: () => slowAudio,
    createObjectUrl: () => `blob:slow-${++slowUrlSeq}`,
    revokeObjectUrl: (u) => revoked.push(u),
  });

  const slowPlayPromise = slowController.playMessage(88);
  await new Promise((r) => setTimeout(r, 10));
  slowController.dispose(); // Simulates navigation / unmount before audio.play() resolves
  slowPlayResolvers.forEach((fn) => fn());
  const slowResult = await slowPlayPromise;
  assert.equal(slowResult, false);
  assert.ok(slowAudio.getPauseCalls() >= 1);

  // Switching to message B while message A is loading aborts A and plays B on single audio element
  let createdAudioCount = 0;
  const singleAudio = createMockAudioElement();
  let abortedA = false;
  let resolveA: (() => void) | undefined;
  const switchController = createVoicePlayerController({
    getAccessToken: async () => 'tok-switch',
    fetchSpeechAudio: async (_t, id, opts) => {
      if (id === 1) {
        await new Promise<void>((resolve, reject) => {
          resolveA = resolve;
          opts?.signal?.addEventListener(
            'abort',
            () => {
              abortedA = true;
              const err = new Error('Aborted A');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        });
      }
      return {
        blob: new Blob([`wav-${id}`], { type: 'audio/wav' }),
        mimeType: 'audio/wav',
        model: 'gemini-3.8-flash-lite-tts',
        truncated: false,
      };
    },
    createAudioElement: () => {
      createdAudioCount += 1;
      return singleAudio;
    },
    createObjectUrl: () => `blob:switch-${++slowUrlSeq}`,
    revokeObjectUrl: (u) => revoked.push(u),
  });

  const pA = switchController.playMessage(1);
  await Promise.resolve();
  const pB = switchController.playMessage(2);
  const [resA, resB] = await Promise.all([pA, pB]);
  resolveA?.();
  assert.equal(abortedA, true);
  assert.equal(resA, false);
  assert.equal(resB, true);
  assert.equal(createdAudioCount, 1);
  assert.equal(switchController.getSnapshot().activeMessageId, 2);
  assert.equal(switchController.getSnapshot().status, 'playing');

  // Sign-out clearCache stops playback and revokes all remaining Blob URLs
  const revokedBeforeClear = revoked.length;
  switchController.clearCache();
  assert.equal(switchController.getSnapshot().status, 'idle');
  assert.equal(switchController.getCacheSize(), 0);
  assert.ok(revoked.length > revokedBeforeClear);
  switchController.dispose();
}

async function testErrorHandlingAndAutoplayFallback() {
  const revoked: string[] = [];
  let failOnceWithAutoplay = true;
  let urlSeq = 0;

  const audio = createMockAudioElement({
    onPlay: async () => {
      if (failOnceWithAutoplay) {
        failOnceWithAutoplay = false;
        const err = new Error('play() failed because the user did not interact with the document first.');
        err.name = 'NotAllowedError';
        throw err;
      }
    },
  });

  let fetchCalls = 0;
  const controller = createVoicePlayerController({
    getAccessToken: async () => 'tok',
    fetchSpeechAudio: async (_tok, msgId) => {
      fetchCalls += 1;
      if (msgId === 404) {
        throw new ThinkApiError({ message: 'Assistant message not found', status: 404 });
      }
      if (msgId === 503) {
        throw new ThinkApiError({ message: 'TTS down', status: 500, code: 'GEMINI_NOT_CONFIGURED' });
      }
      return {
        blob: new Blob(['RIFFdata'], { type: 'audio/wav' }),
        mimeType: 'audio/wav',
        model: 'gemini-3.8-flash-lite-tts',
        truncated: false,
      };
    },
    createAudioElement: () => audio,
    createObjectUrl: () => `blob:err-${++urlSeq}`,
    revokeObjectUrl: (u) => revoked.push(u),
  });

  // Failed TTS request is NOT cached
  assert.equal(await controller.playMessage(404), false);
  assert.equal(controller.getSnapshot().status, 'error');
  assert.equal(controller.getSnapshot().error?.code, 'MESSAGE_NOT_FOUND');
  assert.equal(controller.hasCachedMessage(404), false);

  assert.equal(await controller.playMessage(503), false);
  assert.equal(controller.getSnapshot().error?.code, 'TTS_UNAVAILABLE');
  assert.equal(controller.hasCachedMessage(503), false);

  // Autoplay restriction falls back cleanly while preserving valid cached WAV for manual Listen
  assert.equal(await controller.playMessage(77), false);
  assert.equal(controller.getSnapshot().status, 'error');
  assert.equal(controller.getSnapshot().error?.code, 'AUTOPLAY_BLOCKED');
  assert.equal(controller.hasCachedMessage(77), true);
  assert.equal(fetchCalls, 3);

  // Manual Listen click plays from cache without re-fetching
  assert.equal(await controller.playMessage(77), true);
  assert.equal(controller.getSnapshot().status, 'playing');
  assert.equal(fetchCalls, 3);

  const mappedInvalidArg = mapSpeechSynthesisError(
    new ThinkApiError({
      message: 'THINK could not process this request with Gemini. Please adjust your input and try again.',
      status: 400,
      code: 'GEMINI_INVALID_ARGUMENT',
    }),
    88
  );
  assert.equal(mappedInvalidArg.code, 'TTS_UNAVAILABLE');
  assert.equal(mappedInvalidArg.message.toLowerCase().includes('adjust your input'), false);
  assert.ok(mappedInvalidArg.message.includes('Spoken playback could not be generated'));

  controller.dispose();
}

function testAutoSpeakPolicyAndUiRendering() {
  const spokenSet = new Set<number>([10]);
  const msgNew = makeAssistantMessage(11, 5, 'New response');
  const msgOld = makeAssistantMessage(10, 5, 'Already spoken');
  const msgEmpty = makeAssistantMessage(12, 5, '   ');

  // Typed turns never autoplay even when Speak Replies is ON
  assert.equal(
    shouldAutoSpeakTurnResponse({
      origin: 'typed',
      speakRepliesEnabled: true,
      assistantMessage: msgNew,
      activeConversationId: 5,
      alreadyAutoSpokenIds: spokenSet,
    }),
    false
  );

  // Voice turns do not autoplay when Speak Replies is OFF
  assert.equal(
    shouldAutoSpeakTurnResponse({
      origin: 'voice',
      speakRepliesEnabled: false,
      assistantMessage: msgNew,
      activeConversationId: 5,
      alreadyAutoSpokenIds: spokenSet,
    }),
    false
  );

  // Voice turns autoplay when Speak Replies is ON on active thread & unseen ID
  assert.equal(
    shouldAutoSpeakTurnResponse({
      origin: 'voice',
      speakRepliesEnabled: true,
      assistantMessage: msgNew,
      activeConversationId: 5,
      alreadyAutoSpokenIds: spokenSet,
    }),
    true
  );

  // Reopened / already-spoken / mismatched thread / empty reply never autoplay
  assert.equal(
    shouldAutoSpeakTurnResponse({
      origin: 'voice',
      speakRepliesEnabled: true,
      assistantMessage: msgOld,
      activeConversationId: 5,
      alreadyAutoSpokenIds: spokenSet,
    }),
    false
  );
  assert.equal(
    shouldAutoSpeakTurnResponse({
      origin: 'voice',
      speakRepliesEnabled: true,
      assistantMessage: msgNew,
      activeConversationId: 99,
      alreadyAutoSpokenIds: spokenSet,
    }),
    false
  );
  assert.equal(isAssistantMessageEligibleForSpeech(msgEmpty), false);
  assert.equal(isAssistantMessageEligibleForSpeech(makeUserMessage(1, 5)), false);

  // SSR MessageList rendering verifies Listen/Stop only appear on assistant messages
  const htmlListen = renderToStaticMarkup(
    React.createElement(MessageList, {
      messages: [makeUserMessage(1, 5), makeAssistantMessage(2, 5, 'First reply'), makeAssistantMessage(3, 5, 'Second reply')],
      contextSource: 'general',
      entityOptions: { tasks: [], projects: [], goals: [] },
      busyActionIds: {},
      actionErrors: {},
      isLoadingMessages: false,
      isSending: false,
      voicePlayback: {
        isSupported: true,
        status: 'playing',
        activeMessageId: 2,
        error: null,
        onPlayMessage: () => {},
        onStopPlayback: () => {},
        onDismissError: () => {},
      },
      onSelectStarterPrompt: () => {},
      onApproveAction: async () => {},
      onRejectAction: async () => {},
    })
  );
  assert.ok(htmlListen.includes('aria-label="Stop spoken reply"'));
  assert.ok(htmlListen.includes('aria-label="Listen to THINK reply"'));
  assert.equal((htmlListen.match(/Listen to THINK reply/g) ?? []).length, 1);
  assert.equal((htmlListen.match(/Stop spoken reply/g) ?? []).length, 1);
}

async function testFetchSpeechApiAndRegressions() {
  const app = express();
  app.use(express.json());

  app.post('/api/think/voice/speak', (req, res) => {
    const id = req.body?.messageId;
    if (id === 200) {
      res
        .status(200)
        .setHeader('Content-Type', 'audio/wav')
        .setHeader('X-Think-Voice-Model', 'gemini-3.8-flash-lite-tts')
        .setHeader('X-Think-Speech-Truncated', 'true')
        .send(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii'));
      return;
    }
    if (id === 204) {
      res.status(200).setHeader('Content-Type', 'audio/wav').send(Buffer.alloc(0));
      return;
    }
    if (id === 205) {
      res.status(200).json({ unexpected: 'json' });
      return;
    }
    if (id === 206) {
      res.status(200).type('text/html').send('<html><body>Starting Server warmup_start_time</body></html>');
      return;
    }
    if (id === 404) {
      res.status(404).json({ error: 'Assistant message not found' });
      return;
    }
    res.status(500).json({ error: 'TTS failed', code: 'GEMINI_UPSTREAM_ERROR' });
  });

  app.post('/api/think/voice/transcribe', (_req, res) => {
    res.status(200).json({ transcript: 'Schedule gym', truncated: false, model: 'gemini-3.5-transcribe' });
  });

  app.post('/api/think/conversations/:id/messages', (req, res) => {
    res.status(201).json({
      conversation: {
        id: 1,
        title: 'Voice turn',
        contextSource: 'general',
        messageCount: 2,
        lastMessagePreview: 'Done',
        createdAt: '2026-12-05T12:00:00Z',
        updatedAt: '2026-12-05T12:00:00Z',
      },
      userMessage: makeUserMessage(10, 1, req.body.content),
      assistantMessage: makeAssistantMessage(11, 1, 'Done'),
      quota: { dailyLimit: 40, usedToday: 1, remaining: 39, windowHours: 24, resetsAt: null },
    });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const target = urlStr.startsWith('/') ? baseUrl + urlStr : urlStr;
    return origFetch(target, init);
  }) as typeof fetch;

  try {
    const wav = await fetchThinkSpeechAudio('tok-1', 200);
    assert.equal(wav.mimeType, 'audio/wav');
    assert.equal(wav.model, 'gemini-3.8-flash-lite-tts');
    assert.equal(wav.truncated, true);
    assert.ok(wav.blob.size > 0);

    await assert.rejects(
      () => fetchThinkSpeechAudio('tok-1', 204),
      (err: unknown) => err instanceof ThinkApiError && err.code === 'EMPTY_AUDIO_RESPONSE'
    );
    await assert.rejects(
      () => fetchThinkSpeechAudio('tok-1', 205),
      (err: unknown) => err instanceof ThinkApiError && err.code === 'INVALID_AUDIO_RESPONSE'
    );
    await assert.rejects(
      () => fetchThinkSpeechAudio('tok-1', 206),
      (err: unknown) => err instanceof ThinkApiError && err.code === 'UNEXPECTED_HTML_RESPONSE'
    );
    await assert.rejects(
      () => fetchThinkSpeechAudio('tok-1', 404),
      (err: unknown) => err instanceof ThinkApiError && err.status === 404
    );
    await assert.rejects(
      () => fetchThinkSpeechAudio('tok-1', 500),
      (err: unknown) => err instanceof ThinkApiError && err.status === 500 && err.code === 'GEMINI_UPSTREAM_ERROR'
    );

    // 10D.1 backend helper regression
    const formatted = formatReplyForSpeech('## Plan\n- Finish **report** [link](https://example.com)');
    assert.equal(formatted.text.includes('https://'), false);
    assert.equal(formatted.text.includes('**'), false);

    const synth = await synthesizeThinkSpeech({
      text: 'Your tasks are ready.',
      synthesizeFn: async () => ({
        inlineData: {
          mimeType: 'audio/L16;rate=24000',
          data: Buffer.from([1, 0, 2, 0]).toString('base64'),
        },
      }),
    });
    assert.equal(synth.mimeType, 'audio/wav');
    assert.equal(synth.audioBuffer.subarray(0, 4).toString('ascii'), 'RIFF');

    const speakOwnedMissing = await executeThinkVoiceSpeak({
      userId: 1,
      messageId: 999,
      loadMessageFn: async () => null,
    });
    assert.equal(speakOwnedMissing, null);

    // 10D.2 recording/transcribe regressions
    assert.equal(pickSupportedAudioMimeType((m) => m === 'audio/webm;codecs=opus'), 'audio/webm;codecs=opus');
    assert.equal(normalizeVoiceMimeType('audio/mp4;codecs=mp4a.40.2'), 'audio/mp4');
    assert.equal(mergeTranscriptIntoComposer('Today:', 'review tasks'), 'Today: review tasks');

    const sampleAudio = Buffer.alloc(128, 3).toString('base64');
    assert.equal(transcribeVoiceSchema.safeParse({ audioBase64: sampleAudio, mimeType: 'audio/webm' }).success, true);
    assert.equal(speakThinkMessageSchema.safeParse({ messageId: 12 }).success, true);

    const transcribed = await transcribeThinkVoiceRequest('tok-1', {
      audioBase64: sampleAudio,
      mimeType: 'audio/webm',
    });
    assert.equal(transcribed.transcript, 'Schedule gym');

    // 10A/10B/10C regressions
    assert.equal(
      sendThinkMessageSchema.safeParse({ content: 'Hi', clientRequestId: 'req-12345678' }).success,
      true
    );
    const sent = await sendThinkMessageRequest('tok-1', 1, 'Schedule gym', {
      clientRequestId: 'req-12345678',
    });
    assert.equal(sent.assistantMessage.id, 11);

    const parsedGemini = parseAndValidateGeminiPayload(
      JSON.stringify({ reply: 'Ready', highlights: null, proposedActions: [] })
    );
    assert.equal(parsedGemini.reply, 'Ready');

    const actionCheck = validateAndNormalizeActionPayload('create_task', {
      title: 'Review roadmap',
      category: 'Work',
      priority: 'high',
    });
    assert.equal(actionCheck.success, true);

    // Confirm empty text throws GeminiApiError 422 cleanly
    await assert.rejects(
      () =>
        executeThinkVoiceSpeak({
          userId: 1,
          messageId: 10,
          loadMessageFn: async () => ({ id: 10, conversationId: 1, content: 'https://only-url.test' }),
        }),
      (err: unknown) => err instanceof GeminiApiError && err.status === 422
    );
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main() {
  await testBoundedCache();
  await testPlaybackStatesReplayAndCaching();
  await testConcurrentDedupAndInterruption();
  await testErrorHandlingAndAutoplayFallback();
  testAutoSpeakPolicyAndUiRendering();
  await testFetchSpeechApiAndRegressions();
  console.log('PHASE_10D3_ALL_TESTS_PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
